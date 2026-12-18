-- SeedHunter companion mod (Repentance+).
-- Scans seeds with the game's own generator and writes what it finds to log.txt
-- as lines tagged "[SH]". The SeedHunter app controls it by writing a JSON
-- command into this mod's save data (data/seedhunter/saveN.dat).
--
-- Line kinds written to the log:
--   [SH]H{...}  heartbeat (mod version, difficulty, character, state)
--   [SH]S{...}  scan state changes (start / stop / errors)
--   [SH]R{...}  one scanned seed with every floor and room
--   [SH]C{...}  a chunk of the item catalog (id, name, quality, type)

local mod = RegisterMod("SeedHunter", 1)
local json = require("json")
local game = Game()

local VERSION = "1.1.0"
local TAG = "[SH]"
local CMD_MAX_AGE = 600 -- seconds a command sent by the app stays valid
-- Repentance+ has 637 achievements; a save with all of them is "100%".
local ACH_TOTAL = 637

-- RoomType values that can hold collectibles before anything is fought.
local DEFAULT_ROOMS = { 2, 4, 7, 8, 10, 12, 24 }
local MODE_NAMES = { [0] = "Normal", [1] = "Dificil", [2] = "Greed", [3] = "Greedier" }

local S = {
  running = false,
  phase = nil,      -- "await_level" | "settle" | "visiting" | "transition"
  wait = 0,
  timer = 0,        -- frames spent in the current phase
  queue = {},
  current = nil,
  record = nil,
  floor = nil,
  scan = nil,       -- active scan settings
  done = 0,
  hits = 0,
  rng = nil,
  seedList = nil,
  startedAt = 0,
  lastCmdId = nil,
  baselineSet = false,
  pollTimer = 0,
  beatTimer = 0,
  catalogSent = false,
  msg = nil,
  msgTimer = 0,
  lastHit = nil,
}

------------------------------------------------------------------------------
-- helpers
------------------------------------------------------------------------------

local function now()
  if os and os.time then
    local ok, t = pcall(os.time)
    if ok then return t end
  end
  return nil
end

local function emit(kind, data)
  local ok, s = pcall(json.encode, data)
  if ok then Isaac.DebugString(TAG .. kind .. s) end
end

local function flash(text, frames)
  S.msg = text
  S.msgTimer = frames or 240
end

local function contains(list, v)
  if not list then return true end
  for _, x in ipairs(list) do
    if x == v then return true end
  end
  return false
end

local function normSeed(s)
  return (tostring(s or ""):upper():gsub("[^%w]", ""))
end

local function playerName()
  local p = Isaac.GetPlayer(0)
  if p then return p:GetName() end
  return "?"
end

local function stageLimit()
  if game:IsGreedMode() then return 6 end
  return 8
end

-- Achievements unlocked in the current save (nil if the API is missing).
-- Item pools depend on them, so every record says what save it came from.
local function unlockedCount()
  if not Isaac.GetPersistentGameData then return nil end
  local ok, pgd = pcall(Isaac.GetPersistentGameData)
  if not ok or not pgd then return nil end
  local n = 0
  for id = 1, ACH_TOTAL do
    local ok2, u = pcall(pgd.Unlocked, pgd, id)
    if ok2 and u then n = n + 1 end
  end
  return n
end

------------------------------------------------------------------------------
-- item catalog
------------------------------------------------------------------------------

local function prettyKey(key)
  local k = key:gsub("_NAME$", ""):gsub("_", " "):lower()
  k = k:gsub("(%a)([%w']*)", function(a, b) return a:upper() .. b end)
  return k
end

local function itemName(cfg)
  local n = cfg.Name or ("#" .. tostring(cfg.ID))
  if n:sub(1, 1) ~= "#" then return n end
  local key = n:sub(2)
  if Isaac.GetLocalizedString then
    for _, lang in ipairs({ "en", "en_us" }) do
      local ok, s = pcall(Isaac.GetLocalizedString, "Items", key, lang)
      if ok and type(s) == "string" and s ~= "" and s ~= key and s ~= n
        and not s:find("StringTable", 1, true) then
        return s
      end
    end
  end
  return prettyKey(key)
end

local function sendCatalog()
  local ic = Isaac.GetItemConfig()
  local size = ic:GetCollectibles().Size
  local chunk, part = {}, 0
  for id = 1, size - 1 do
    local c = ic:GetCollectible(id)
    if c and not c.Hidden then
      chunk[#chunk + 1] = { id, itemName(c), c.Quality or 0, c.Type or 0 }
      if #chunk >= 30 then
        part = part + 1
        emit("C", { p = part, items = chunk })
        chunk = {}
      end
    end
  end
  if #chunk > 0 then
    part = part + 1
    emit("C", { p = part, items = chunk })
  end
  emit("C", { done = true, parts = part, max = size - 1 })
  S.catalogSent = true
end

------------------------------------------------------------------------------
-- matching (same rules as the app's engine)
------------------------------------------------------------------------------

local function recordMatches(rec, q)
  if not q or not q.items or #q.items == 0 then return false end
  local found = 0
  for _, want in ipairs(q.items) do
    local hit = false
    for _, fl in ipairs(rec.f) do
      if not want.maxStage or fl.n <= want.maxStage then
        for _, rm in ipairs(fl.r) do
          if (not want.rooms or #want.rooms == 0 or contains(want.rooms, rm.k)) then
            for _, id in ipairs(rm.i) do
              if id == want.id then hit = true break end
            end
          end
          if hit then break end
        end
      end
      if hit then break end
    end
    if hit then found = found + 1 end
  end
  if q.match == "any" then return found > 0 end
  return found == #q.items
end

------------------------------------------------------------------------------
-- scanning
------------------------------------------------------------------------------

local function nextSeedString()
  if S.seedList and #S.seedList > 0 then
    return table.remove(S.seedList, 1)
  end
  local n = 0
  while n == 0 do n = S.rng:Next() end
  return Seeds.Seed2String(n)
end

local function setPhase(p, wait)
  S.phase = p
  S.wait = wait or 0
  S.timer = 0
end

local stopScan -- forward

local function startSeed(seedStr)
  S.record = {
    s = seedStr,
    d = game.Difficulty,
    c = playerName(),
    m = S.scan.maxStage,
    u = S.unlocked,
    ut = S.unlocked and ACH_TOTAL or nil,
    f = {},
  }
  setPhase("await_level", 2)
  Isaac.ExecuteCommand("seed " .. seedStr)
end

local function startScan(scan)
  if S.running then return end
  scan = scan or {}
  if Isaac.GetChallenge() ~= 0 then
    flash("SeedHunter: sal del desafio y empieza una partida normal")
    emit("S", { state = "error", reason = "challenge" })
    return
  end
  if scan.mode ~= nil and scan.mode ~= game.Difficulty then
    flash("SeedHunter: empieza una partida en modo " .. (MODE_NAMES[scan.mode] or "?") ..
      " (ahora: " .. (MODE_NAMES[game.Difficulty] or "?") .. ")", 420)
    emit("S", { state = "error", reason = "mode", want = scan.mode, have = game.Difficulty })
    return
  end
  local limit = stageLimit()
  scan.maxStage = math.max(1, math.min(tonumber(scan.maxStage) or 2, limit))
  scan.total = tonumber(scan.total) or 100
  scan.rooms = (scan.rooms and #scan.rooms > 0) and scan.rooms or DEFAULT_ROOMS
  S.scan = scan
  S.done, S.hits, S.lastHit = 0, 0, nil
  S.seedList = nil
  if scan.seeds and #scan.seeds > 0 then
    S.seedList = {}
    for _, s in ipairs(scan.seeds) do S.seedList[#S.seedList + 1] = s end
    scan.total = #S.seedList
  end
  S.rng = RNG()
  local base = (Random() ~ ((now() or 0) * 2654435761)) & 0xFFFFFFFF
  if base == 0 then base = 0x9E3779B9 end
  S.rng:SetSeed(base, 35)
  S.unlocked = unlockedCount()
  if scan.fullOnly and S.unlocked and S.unlocked < ACH_TOTAL then
    flash("SeedHunter: esta partida no esta al 100% (" .. S.unlocked .. "/" .. ACH_TOTAL .. " logros)", 420)
    emit("S", { state = "error", reason = "unlocks", u = S.unlocked, ut = ACH_TOTAL })
    return
  end
  S.running = true
  S.startedAt = Isaac.GetFrameCount()
  emit("S", { state = "start", total = scan.total, maxStage = scan.maxStage, d = game.Difficulty, c = playerName() })
  startSeed(nextSeedString())
end

stopScan = function(reason, keepSeed)
  if not S.running then return end
  S.running = false
  S.phase = nil
  emit("S", { state = "stop", reason = reason or "user", done = S.done, hits = S.hits })
  flash("SeedHunter: escaneo detenido (" .. S.done .. " semillas, " .. S.hits .. " coincidencias)")
  if keepSeed then
    Isaac.ExecuteCommand("seed " .. keepSeed)
  end
end

local function finishSeed()
  local rec = S.record
  local hit = recordMatches(rec, S.scan.query)
  rec.h = hit or nil
  emit("R", rec)
  S.done = S.done + 1
  if hit then
    S.hits = S.hits + 1
    S.lastHit = rec.s
  end
  if hit and S.scan.stopOnHit then
    stopScan("hit", rec.s)
    flash("SeedHunter: encontrada " .. rec.s .. " - a jugar!", 480)
    return
  end
  if S.scan.total > 0 and S.done >= S.scan.total then
    stopScan("done")
    return
  end
  startSeed(nextSeedString())
end

local function beginFloor()
  local level = game:GetLevel()
  local want = normSeed(S.record.s)
  if normSeed(game:GetSeeds():GetStartSeedString()) ~= want then
    setPhase("await_level", 2) -- the restart has not happened yet
    return
  end
  S.floor = {
    n = level:GetStage(),
    t = level:GetStageType(),
    nm = level:GetName(),
    r = {},
  }
  S.queue = {}
  local rooms = level:GetRooms()
  for i = 0, rooms.Size - 1 do
    local desc = rooms:Get(i)
    local data = desc and desc.Data
    if data then
      if data.Type == RoomType.ROOM_BOSS and not S.floor.b then
        S.floor.b = data.Name
      end
      if contains(S.scan.rooms, data.Type) then
        S.queue[#S.queue + 1] = { idx = desc.SafeGridIndex, list = desc.ListIndex, k = data.Type }
      end
    end
  end
  setPhase("visiting", 0)
  S.current = nil
end

local function collectRoom(k)
  local items = {}
  for _, e in ipairs(Isaac.FindByType(EntityType.ENTITY_PICKUP, PickupVariant.PICKUP_COLLECTIBLE, -1, false, false)) do
    if e.SubType > 0 then items[#items + 1] = e.SubType end
  end
  if #items > 0 then
    S.floor.r[#S.floor.r + 1] = { k = k, i = items }
  end
end

local function finishFloor()
  local rec = S.record
  rec.f[#rec.f + 1] = S.floor
  local level = game:GetLevel()
  if level:GetStage() >= S.scan.maxStage or level:GetStage() >= stageLimit() then
    finishSeed()
  else
    setPhase("transition", 0)
    game:StartStageTransition(false, 0, Isaac.GetPlayer(0))
  end
end

local function visitStep()
  local level = game:GetLevel()
  if S.current then
    local cur = level:GetCurrentRoomDesc()
    if cur and cur.ListIndex == S.current.list then
      collectRoom(S.current.k)
      S.current = nil
    elseif S.timer < 45 then
      return
    else
      S.current = nil -- room never loaded; skip it
    end
  end
  if #S.queue == 0 then
    finishFloor()
    return
  end
  S.current = table.remove(S.queue, 1)
  S.timer = 0
  S.wait = 1
  game:ChangeRoom(S.current.idx)
end

local function scanUpdate()
  S.timer = S.timer + 1
  if S.wait > 0 then
    S.wait = S.wait - 1
    return
  end
  if S.phase == "settle" then
    beginFloor()
  elseif S.phase == "visiting" then
    visitStep()
  elseif S.phase == "await_level" or S.phase == "transition" then
    if S.timer > 900 then -- 30 s with no new floor: skip this seed
      emit("S", { state = "skip", seed = S.record and S.record.s })
      startSeed(nextSeedString())
    end
  end
end

------------------------------------------------------------------------------
-- commands from the app
------------------------------------------------------------------------------

local function readConfig()
  if not mod:HasData() then return nil end
  local ok, data = pcall(json.decode, mod:LoadData())
  if ok and type(data) == "table" then return data end
  return nil
end

local function handleCommand(cmd, cfg)
  local t = cmd.type
  if t == "scan" then
    if S.running then stopScan("restart") end
    startScan(cmd.scan or cfg.scan)
  elseif t == "stop" then
    stopScan("user")
  elseif t == "test" and cmd.seed then
    if S.running then stopScan("test") end
    local mode = cmd.mode
    if mode ~= nil and mode ~= game.Difficulty then
      flash("SeedHunter: la semilla " .. cmd.seed .. " es de modo " .. (MODE_NAMES[mode] or "?") ..
        ". Empieza una partida en ese modo.", 480)
      return false -- keep it pending until the right mode
    end
    flash("SeedHunter: cargando semilla " .. cmd.seed, 240)
    Isaac.ExecuteCommand("seed " .. cmd.seed)
  elseif t == "catalog" then
    sendCatalog()
  end
  return true
end

local function pollConfig()
  local cfg = readConfig()
  if not cfg or type(cfg.cmd) ~= "table" then
    S.baselineSet = true
    return
  end
  local cmd = cfg.cmd
  if cmd.id == S.lastCmdId then return end
  local t = now()
  local fresh = (t == nil) or (cmd.at == nil) or (math.abs(t - (tonumber(cmd.at) or 0)) <= CMD_MAX_AGE)
  if not S.baselineSet then
    S.baselineSet = true
    if not fresh then
      S.lastCmdId = cmd.id
      return
    end
  end
  if not fresh then
    S.lastCmdId = cmd.id
    return
  end
  if handleCommand(cmd, cfg) ~= false then
    S.lastCmdId = cmd.id
  end
end

------------------------------------------------------------------------------
-- callbacks
------------------------------------------------------------------------------

mod:AddCallback(ModCallbacks.MC_POST_GAME_STARTED, function()
  if not mod:HasData() then
    -- Creates data/seedhunter/saveN.dat so the app knows where to write.
    mod:SaveData(json.encode({ hello = VERSION }))
  end
  if not S.catalogSent then sendCatalog() end
  S.unlocked = unlockedCount()
  emit("H", { v = VERSION, d = game.Difficulty, c = playerName(), run = S.running, u = S.unlocked, ut = ACH_TOTAL })
end)

mod:AddCallback(ModCallbacks.MC_POST_NEW_LEVEL, function()
  if S.running and (S.phase == "await_level" or S.phase == "transition") then
    setPhase("settle", 3)
  end
end)

mod:AddCallback(ModCallbacks.MC_POST_UPDATE, function()
  S.pollTimer = S.pollTimer + 1
  if S.pollTimer >= 30 then
    S.pollTimer = 0
    pollConfig()
  end
  S.beatTimer = S.beatTimer + 1
  if S.beatTimer >= 300 then
    S.beatTimer = 0
    emit("H", { v = VERSION, d = game.Difficulty, c = playerName(), run = S.running, done = S.done, hits = S.hits, u = S.unlocked, ut = ACH_TOTAL })
  end
  if S.running then scanUpdate() end
end)

-- Nothing hurts the player while the mod is jumping between rooms.
mod:AddCallback(ModCallbacks.MC_ENTITY_TAKE_DMG, function()
  if S.running then return false end
end, EntityType.ENTITY_PLAYER)

mod:AddCallback(ModCallbacks.MC_POST_RENDER, function()
  if Input.IsButtonTriggered(Keyboard.KEY_F7, 0) then
    if S.running then
      stopScan("user")
    else
      local cfg = readConfig()
      startScan(cfg and cfg.scan or { mode = game.Difficulty })
    end
  end

  local y = 30
  if S.running then
    local total = (S.scan.total and S.scan.total > 0) and tostring(S.scan.total) or "inf"
    local secs = math.max(1, (Isaac.GetFrameCount() - S.startedAt) / 60)
    local rate = S.done / secs * 60
    Isaac.RenderText(string.format("SeedHunter  %d/%s  coincidencias: %d  (%.1f semillas/min)",
      S.done, total, S.hits, rate), 60, y, 1, 0.75, 0.35, 1)
    y = y + 12
    local fl = S.record and #S.record.f + 1 or 1
    Isaac.RenderText("semilla " .. (S.record and S.record.s or "") .. "  piso " .. fl ..
      "/" .. S.scan.maxStage .. "   [F7 detener]", 60, y, 1, 1, 1, 0.7)
    y = y + 12
    if S.lastHit then
      Isaac.RenderText("ultima coincidencia: " .. S.lastHit, 60, y, 0.45, 1, 0.55, 1)
      y = y + 12
    end
  end
  if S.msgTimer > 0 then
    S.msgTimer = S.msgTimer - 1
    local a = math.min(1, S.msgTimer / 30)
    Isaac.RenderText(S.msg or "", 60, y, 1, 0.9, 0.5, a)
  end
end)

mod:AddCallback(ModCallbacks.MC_PRE_GAME_EXIT, function()
  if S.running then
    S.running = false
    emit("S", { state = "stop", reason = "exit", done = S.done, hits = S.hits })
  end
end)
