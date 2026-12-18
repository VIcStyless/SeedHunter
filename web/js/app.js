/* SeedHunter — lógica de la interfaz (compartida por la web y la app de escritorio). */
(function () {
  "use strict";

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var MODES = ["Normal", "Difícil", "Greed", "Greedier"];
  var ROOMS = {
    4: { n: "Tesoro", c: "#ffc56b" },
    2: { n: "Tienda", c: "#7dd3fc" },
    24: { n: "Planetario", c: "#8fa6ff" },
    12: { n: "Biblioteca", c: "#4fe3a0" },
    10: { n: "Maldición", c: "#ff5d73" },
    7: { n: "Secreta", c: "#b9b3c7" },
    8: { n: "Supersecreta", c: "#c48bff" },
  };
  var ROOM_ORDER = [4, 2, 24, 12, 10, 7, 8];
  var TOTALS = [25, 50, 100, 250, 500, 1000, 2500, 5000, 0];
  var STORE_KEY = "seedhunter.ui.v1";
  var RELEASES = "https://github.com/VIcStyless/SeedHunter/releases/latest";

  var state = Object.assign({
    mode: 1, items: [], match: "all", character: "", totalIdx: 2, depth: 2,
    rooms: ROOM_ORDER.slice(), stopOnHit: false, sort: "best", view: "seeds", fullOnly: false,
  }, loadUI());

  var catalog = new Map();      // id -> { n, q, t }
  var catalogList = [];         // para el autocompletado
  var stats = { count: [0, 0, 0, 0], chars: [[], [], [], []] };
  var backend, eng;
  var logInfo = {};
  var lastLive = 0, lastBeat = null;
  var scan = { running: false, done: 0, total: 0, hits: 0, times: [], seed: "", pendingSince: 0, replayStart: null };
  var fresh = new Set();
  var limit = 150;
  var lastResult = null;

  function loadUI() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (e) { return {}; }
  }
  function saveUI() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* lleno o bloqueado */ }
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fold(s) {
    return String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  }
  function itemName(id) {
    var c = catalog.get(id);
    return c ? c.n : "Objeto #" + id;
  }
  function maxDepth() { return state.mode >= 2 ? 6 : 8; }

  /* ------------------------------------------------------------------ */
  /* motor de búsqueda: Worker si se puede, si no en el hilo principal   */
  /* ------------------------------------------------------------------ */
  function makeEngine() {
    var worker = null, seq = 0, pend = new Map(), local = null;

    function useLocal() {
      if (worker) { try { worker.terminate(); } catch (e) { /* ya cerrado */ } }
      worker = null;
      local = new window.SHEngine();
    }
    function runLocal(m) {
      var out = { id: m.id };
      switch (m.type) {
        case "addText": out.added = local.addText(m.text); break;
        case "add": out.added = local.addMany(m.records); break;
        case "search": out.result = local.search(m.query); break;
        case "export": out.text = local.exportText(); break;
        case "clear": local = new window.SHEngine(); break;
      }
      out.stats = local.stats();
      return out;
    }

    return {
      start: function () {
        return new Promise(function (ok) {
          try {
            worker = new Worker("js/worker.js");
          } catch (e) {
            useLocal();
            return ok();
          }
          var t = setTimeout(function () { useLocal(); ok(); }, 2500);
          worker.onerror = function () { clearTimeout(t); useLocal(); ok(); };
          worker.onmessage = function (e) {
            if (e.data.id === 0) { clearTimeout(t); ok(); return; }
            var p = pend.get(e.data.id);
            pend.delete(e.data.id);
            if (p) p(e.data);
          };
          worker.postMessage({ id: 0, type: "stats" });
        });
      },
      call: function (type, payload) {
        var m = Object.assign({ id: ++seq, type: type }, payload || {});
        if (local) return Promise.resolve(runLocal(m));
        return new Promise(function (ok) { pend.set(m.id, ok); worker.postMessage(m); });
      },
      get kind() { return local ? "hilo principal" : "Web Worker"; },
    };
  }

  /* ------------------------------------------------------------------ */
  /* avisos                                                             */
  /* ------------------------------------------------------------------ */
  function toast(msg, kind, ms) {
    var el = document.createElement("div");
    el.className = "toast " + (kind || "");
    el.innerHTML = msg;
    $("#toasts").appendChild(el);
    setTimeout(function () {
      el.classList.add("out");
      el.addEventListener("animationend", function () { el.remove(); });
    }, ms || 4200);
  }

  /* ------------------------------------------------------------------ */
  /* controles segmentados con indicador deslizante                     */
  /* ------------------------------------------------------------------ */
  function segmented(root, value, onPick) {
    var thumb = root.querySelector(".thumb");
    function place() {
      var on = root.querySelector('button[aria-checked="true"]');
      if (!on) return;
      thumb.style.width = on.offsetWidth + "px";
      thumb.style.transform = "translateX(" + on.offsetLeft + "px)";
    }
    function set(v) {
      root.querySelectorAll("button").forEach(function (b) {
        b.setAttribute("aria-checked", String(b.dataset.v === String(v)));
      });
      place();
    }
    root.addEventListener("click", function (e) {
      var b = e.target.closest("button");
      if (!b) return;
      set(b.dataset.v);
      onPick(b.dataset.v);
    });
    window.addEventListener("resize", place);
    set(value);
    requestAnimationFrame(place);
    return { set: set, place: place };
  }

  /* ------------------------------------------------------------------ */
  /* sliders y salas                                                    */
  /* ------------------------------------------------------------------ */
  function paintRange(r) {
    var p = ((r.value - r.min) / (r.max - r.min)) * 100;
    r.style.setProperty("--p", p + "%");
  }
  function syncScanControls() {
    var t = $("#total"), d = $("#depth");
    t.value = state.totalIdx;
    d.max = maxDepth();
    if (state.depth > maxDepth()) state.depth = maxDepth();
    d.value = state.depth;
    var total = TOTALS[state.totalIdx];
    $("#totalOut").textContent = total ? total.toLocaleString("es") : "sin límite";
    $("#depthOut").textContent = state.depth === 1 ? "solo el 1" : "del 1 al " + state.depth;
    paintRange(t);
    paintRange(d);
    $("#stopOnHit").checked = !!state.stopOnHit;
    var pills = $("#roomPills");
    if (!pills.children.length) {
      ROOM_ORDER.forEach(function (k) {
        var b = document.createElement("button");
        b.className = "pill";
        b.dataset.k = k;
        b.style.setProperty("--c", ROOMS[k].c);
        b.textContent = ROOMS[k].n;
        pills.appendChild(b);
      });
    }
    pills.querySelectorAll(".pill").forEach(function (b) {
      b.classList.toggle("on", state.rooms.indexOf(+b.dataset.k) >= 0);
    });
  }

  /* ------------------------------------------------------------------ */
  /* objetos buscados (chips)                                           */
  /* ------------------------------------------------------------------ */
  function stageOptions(sel) {
    var out = '<option value="">Cualquier piso</option>';
    for (var i = 1; i <= maxDepth(); i++) {
      out += '<option value="' + i + '"' + (sel === i ? " selected" : "") + ">" +
        (i === 1 ? "En el piso 1" : "Hasta el piso " + i) + "</option>";
    }
    return out;
  }
  function roomOptions(sel) {
    var cur = sel && sel.length === 1 ? sel[0] : "";
    var out = '<option value="">Cualquier sala</option>';
    ROOM_ORDER.forEach(function (k) {
      out += '<option value="' + k + '"' + (cur === k ? " selected" : "") + ">" + ROOMS[k].n + "</option>";
    });
    return out;
  }
  function renderChips() {
    var box = $("#chips");
    var have = new Map();
    box.querySelectorAll(".chip:not(.leaving)").forEach(function (el) { have.set(+el.dataset.id, el); });
    state.items.forEach(function (w) {
      var el = have.get(w.id);
      var c = catalog.get(w.id);
      var html =
        '<span class="q q' + (c ? c.q : 0) + '"></span>' +
        '<span class="chip-name">' + esc(itemName(w.id)) + "<small>#" + w.id + "</small></span>" +
        '<button class="chip-x" title="Quitar" aria-label="Quitar">✕</button>' +
        '<div class="chip-opts"><select class="select" data-f="stage">' + stageOptions(w.maxStage) +
        '</select><select class="select" data-f="room">' + roomOptions(w.rooms) + "</select></div>";
      if (!el) {
        el = document.createElement("div");
        el.className = "chip";
        el.dataset.id = w.id;
        el.innerHTML = html;
        box.appendChild(el);
      } else {
        el.innerHTML = html;
        have.delete(w.id);
      }
    });
    have.forEach(function (el) { el.remove(); });
  }
  function addItem(id) {
    id = +id;
    if (!id || id < 1) return;
    if (state.items.some(function (w) { return w.id === id; })) {
      toast("Ya está en la lista: <b>" + esc(itemName(id)) + "</b>");
      return;
    }
    if (state.items.length >= 12) { toast("Máximo 12 objetos por búsqueda", "err"); return; }
    state.items.push({ id: id });
    saveUI();
    renderChips();
    search(true);
  }

  /* ------------------------------------------------------------------ */
  /* autocompletado                                                     */
  /* ------------------------------------------------------------------ */
  var sugIndex = -1, sugItems = [];
  function rebuildCatalogList() {
    catalogList = [];
    catalog.forEach(function (c, id) { catalogList.push({ id: id, n: c.n, f: fold(c.n), q: c.q }); });
    catalogList.sort(function (a, b) { return a.id - b.id; });
    var hint = $("#catalogHint");
    hint.textContent = catalog.size
      ? ""
      : "El catálogo de objetos llega desde el juego: abre una partida con el mod activo y se cargará solo. Mientras tanto puedes añadir objetos por su número de ID.";
  }
  function highlight(name, q) {
    if (!q) return esc(name);
    var i = fold(name).indexOf(q);
    if (i < 0) return esc(name);
    return esc(name.slice(0, i)) + "<mark>" + esc(name.slice(i, i + q.length)) + "</mark>" + esc(name.slice(i + q.length));
  }
  function suggest() {
    var raw = $("#itemInput").value.trim();
    var q = fold(raw);
    var list = $("#suggest");
    sugItems = [];
    if (!q) { list.classList.remove("open"); return; }
    if (/^#?\d+$/.test(q)) {
      var id = +q.replace("#", "");
      sugItems.push({ id: id, n: catalog.get(id) ? catalog.get(id).n : "Objeto con ID " + id, q: catalog.get(id) ? catalog.get(id).q : 0 });
    }
    var starts = [], words = [], inside = [];
    for (var i = 0; i < catalogList.length && starts.length < 12; i++) {
      var it = catalogList[i];
      var at = it.f.indexOf(q);
      if (at === 0) starts.push(it);
      else if (at > 0 && it.f.charAt(at - 1) === " ") words.push(it);
      else if (at > 0) inside.push(it);
    }
    sugItems = sugItems.concat(starts, words, inside).slice(0, 10);
    sugIndex = sugItems.length ? 0 : -1;
    list.innerHTML = sugItems.length
      ? sugItems.map(function (it, k) {
          return '<li role="option" data-id="' + it.id + '" class="' + (k === 0 ? "active" : "") + '"><span class="q q' + (it.q || 0) +
            '"></span><span>' + highlight(it.n, q) + '</span><span class="id">#' + it.id + "</span></li>";
        }).join("")
      : '<li class="empty">Sin resultados' + (catalog.size ? "" : " (el catálogo aún no se ha cargado)") + "</li>";
    list.classList.add("open");
  }
  function moveSug(d) {
    var lis = $("#suggest").querySelectorAll("li[data-id]");
    if (!lis.length) return;
    sugIndex = (sugIndex + d + lis.length) % lis.length;
    lis.forEach(function (li, k) { li.classList.toggle("active", k === sugIndex); });
    lis[sugIndex].scrollIntoView({ block: "nearest" });
  }
  function pickSug(id) {
    addItem(id);
    $("#itemInput").value = "";
    $("#suggest").classList.remove("open");
  }

  /* ------------------------------------------------------------------ */
  /* búsqueda y resultados                                              */
  /* ------------------------------------------------------------------ */
  var searchTimer = null, searchSig = "";
  function queryObj() {
    return {
      mode: state.mode,
      match: state.match,
      character: state.character || undefined,
      fullOnly: !!state.fullOnly,
      sort: state.sort,
      limit: limit,
      items: state.items.map(function (w) {
        var o = { id: w.id };
        if (w.maxStage) o.maxStage = w.maxStage;
        if (w.rooms && w.rooms.length) o.rooms = w.rooms;
        return o;
      }),
    };
  }
  function search(reset) {
    if (reset) limit = 150;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      var q = queryObj();
      eng.call("search", { query: q }).then(function (m) {
        if (m.stats) stats = m.stats;
        lastResult = m.result;
        renderResults(q, m.result);
        renderCharacters();
      });
    }, reset ? 0 : 150);
  }

  var cardCache = new Map();
  function renderResults(q, res) {
    var box = $("#results");
    var sig = JSON.stringify([q.mode, q.match, q.items, q.character, q.sort, q.fullOnly, state.view]);
    box.classList.toggle("seeds-view", state.view === "seeds" && q.items.length > 0);
    if (sig !== searchSig) { cardCache.clear(); box.innerHTML = ""; searchSig = sig; }
    var total = stats.count[q.mode] || 0;
    var totalAll = stats.count.reduce(function (a, b) { return a + b; }, 0);

    if (!q.items.length) {
      $("#resTitle").textContent = "Resultados";
      $("#resSub").textContent = total.toLocaleString("es") + " semillas escaneadas en " + MODES[q.mode] +
        (totalAll !== total ? " · " + totalAll.toLocaleString("es") + " en total" : "");
      cardCache.clear();
      box.innerHTML = onboarding();
      return;
    }
    $("#resTitle").innerHTML = '<span class="count">' + res.matches.toLocaleString("es") + "</span> " +
      (res.matches === 1 ? "semilla encontrada" : "semillas encontradas");
    $("#resSub").textContent = "de " + total.toLocaleString("es") + " escaneadas en " + MODES[q.mode] +
      " · búsqueda en " + (res.ms < 1 ? res.ms.toFixed(2) : res.ms.toFixed(1)) + " ms (" + eng.kind + ")";

    if (!res.results.length) {
      cardCache.clear();
      box.innerHTML =
        '<div class="empty-state"><div class="big">' + ICON_SEARCH + "</div><h3>" +
        (total ? "Ninguna semilla escaneada lo tiene" : "Aún no hay semillas de " + MODES[q.mode]) + "</h3><p>" +
        (total
          ? "Pulsa <b>Escanear en el juego</b> para revisar más semillas; los resultados aparecerán aquí en directo."
          : "Empieza una partida en modo <b>" + MODES[q.mode] + "</b> con el mod activo y pulsa <b>Escanear en el juego</b>.") +
        "</p></div>";
      return;
    }

    var keep = new Map();
    var frag = document.createDocumentFragment();
    var wanted = new Set(q.items.map(function (w) { return w.id; }));
    res.results.forEach(function (r, i) {
      var key = window.SHEngine.keyOf(r) + "|" + r.f.length;
      var el = cardCache.get(key);
      if (!el) {
        el = state.view === "seeds" ? seedRow(r, q) : card(r, wanted, q);
        el.style.setProperty("--i", Math.min(i, 14));
        el.addEventListener("animationend", function () { el.style.animation = "none"; }, { once: true });
      }
      el.classList.toggle("fresh", fresh.has(r.s));
      keep.set(key, el);
      frag.appendChild(el);
    });
    cardCache = keep;
    box.innerHTML = "";
    box.appendChild(frag);
    if (res.matches > res.results.length) {
      var more = document.createElement("button");
      more.className = "btn more";
      more.textContent = "Mostrar más (" + (res.matches - res.results.length).toLocaleString("es") + " restantes)";
      more.onclick = function () { limit += 150; search(); };
      box.appendChild(more);
    }
  }

  function unlockBadge(r) {
    if (!r.ut) return "";
    return r.u >= r.ut ? '<span class="badge full">100%</span>' : '<span class="badge part" title="Logros desbloqueados al escanear">' + r.u + "/" + r.ut + "</span>";
  }

  /* Vista compacta: solo el código, dónde sale lo buscado y los botones. */
  function seedRow(r, q) {
    var el = document.createElement("div");
    el.className = "seedrow";
    var where = q.items.map(function (w) {
      var n = window.SHEngine.firstHit(r, w);
      return n ? "piso " + n : null;
    }).filter(Boolean);
    var full = r.ut && r.u >= r.ut;
    el.innerHTML =
      '<button class="seed" data-copy="' + esc(r.s) + '" title="Copiar semilla"><span>' + esc(r.s) + "</span>" + ICON_COPY + "</button>" +
      '<span class="meta">' + esc(r.c) + (r.ut ? " · " + (full ? "<b>100%</b>" : r.u + "/" + r.ut) : "") +
      "<br>" + (where.length ? "en el " + esc(where.join(" y ")) : "") + "</span>" +
      '<button class="btn sm primary" data-test="' + esc(r.s) + '" data-mode="' + r.d + '" title="Cargar en el juego">' + ICON_PLAY + "</button>";
    return el;
  }

  function card(r, wanted, q) {
    var el = document.createElement("article");
    el.className = "card";
    var depth = r.f.length ? r.f[r.f.length - 1].n : 0;
    var html =
      '<div class="card-head"><button class="seed" data-copy="' + esc(r.s) + '" title="Copiar semilla"><span>' + esc(r.s) +
      "</span>" + ICON_COPY + "</button>" +
      '<span class="badge">' + esc(r.c) + "</span>" +
      '<span class="badge">' + MODES[r.d] + "</span>" +
      '<span class="badge">pisos 1–' + depth + "</span>" + unlockBadge(r) +
      '<span class="spacer"></span>' +
      '<button class="btn sm primary" data-test="' + esc(r.s) + '" data-mode="' + r.d + '">' + ICON_PLAY + "Probar</button></div>" +
      '<div class="floors">';
    r.f.forEach(function (fl, i) {
      var rooms = (fl.r || []).slice().sort(function (a, b) { return ROOM_ORDER.indexOf(a.k) - ROOM_ORDER.indexOf(b.k); });
      html += '<div class="floor' + (rooms.length ? "" : " empty") + '"><div class="floor-label"><b>' + (fl.n || i + 1) + "</b>" +
        esc(fl.nm || "Piso " + (fl.n || i + 1)) + (fl.b ? "<small>Jefe: " + esc(fl.b) + "</small>" : "") +
        '</div><div class="rooms">';
      if (!rooms.length) html += "Sin objetos en las salas revisadas";
      rooms.forEach(function (rm) {
        var info = ROOMS[rm.k] || { n: "Sala " + rm.k, c: "#888" };
        html += '<div class="room" style="--c:' + info.c + '"><span class="room-k">' + info.n + "</span>";
        rm.i.forEach(function (id) {
          var c = catalog.get(id);
          html += '<span class="item' + (wanted.has(id) ? " want" : "") + '"><span class="q q' + (c ? c.q : 0) + '"></span>' +
            esc(itemName(id)) + "<i>#" + id + "</i></span>";
        });
        html += "</div>";
      });
      html += "</div></div>";
    });
    el.innerHTML = html + "</div>";
    return el;
  }

  function onboarding() {
    var web = backend.kind === "web";
    var steps = web
      ? [
          "Descarga el mod en <b>Conexión y datos</b> y descomprímelo en la carpeta <code>mods</code> del juego.",
          "Conecta el <code>log.txt</code> del juego (y, si tu navegador lo permite, el archivo de comandos del mod).",
          "Empieza una partida en el modo elegido y pulsa <b>Escanear en el juego</b> (o <b>F7</b> dentro del juego).",
          "Añade arriba los objetos que quieres: verás en qué semillas, pisos y salas salen.",
        ]
      : [
          "Abre <b>Conexión y datos</b> y pulsa <b>Instalar mod</b>; la carpeta del juego se detecta sola.",
          "Abre el juego, activa <b>SeedHunter</b> en MODS y empieza una partida en el modo elegido.",
          "Pulsa <b>Escanear en el juego</b>: el mod recorre semillas y las verás llegar en directo.",
          "Añade arriba los objetos que quieres: verás en qué semillas, pisos y salas salen.",
        ];
    return '<div class="empty-state"><div class="big">' + ICON_SEED + "</div><h3>Busca semillas por sus objetos</h3>" +
      "<p>El mod escanea semillas con el generador real del juego. Aquí eliges qué objetos quieres y en qué piso.</p>" +
      '<ol class="steps">' + steps.map(function (s) { return "<li><span>" + s + "</span></li>"; }).join("") + "</ol></div>";
  }

  function renderCharacters() {
    var sel = $("#charSel");
    var list = (stats.chars && stats.chars[state.mode]) || [];
    var html = '<option value="">Cualquiera</option>';
    var found = false;
    list.forEach(function (p) {
      if (p[0] === state.character) found = true;
      html += '<option value="' + esc(p[0]) + '">' + esc(p[0]) + " (" + p[1].toLocaleString("es") + ")</option>";
    });
    if (state.character && !found) html += '<option value="' + esc(state.character) + '">' + esc(state.character) + " (0)</option>";
    if (sel.innerHTML !== html) sel.innerHTML = html;
    sel.value = state.character || "";
  }

  /* ------------------------------------------------------------------ */
  /* líneas del mod                                                     */
  /* ------------------------------------------------------------------ */
  var catalogDirty = false;
  function onLines(lines, replay) {
    if (!replay) lastLive = Date.now();
    var recs = [], raw = [];
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i], kind = l.charAt(0), body = l.slice(1), o;
      try { o = JSON.parse(body); } catch (e) { continue; }
      if (kind === "R") {
        recs.push(o);
        raw.push(body);
        if (!replay) onRecord(o);
      } else if (kind === "C") {
        onCatalog(o);
      } else if (kind === "S") {
        if (replay) scan.replayStart = o.state === "start" ? o : o.state === "stop" ? null : scan.replayStart;
        else onScanState(o);
      } else if (kind === "H" && !replay) {
        lastBeat = o;
        if (o.run && !scan.running) setRunning(true);
        if (o.run && o.done !== undefined) {
          scan.done = Math.max(scan.done, o.done);
          scan.hits = Math.max(scan.hits, o.hits || 0);
          renderProgress();
        }
      }
    }
    if (recs.length) {
      if (!backend.persistsRecords) backend.persistRecords(raw);
      eng.call("add", { records: recs }).then(function (m) {
        if (m.stats) stats = m.stats;
        search();
      });
    }
    renderStatus();
  }

  function onRecord(r) {
    if (!scan.running) {
      setRunning(true);
      if (scan.replayStart) scan.total = scan.replayStart.total || 0;
    }
    scan.done++;
    scan.seed = r.s;
    var now = Date.now();
    scan.times.push(now);
    while (scan.times.length && now - scan.times[0] > 60000) scan.times.shift();
    var q = queryObj();
    if (r.d === q.mode && q.items.length && (!q.character || q.character === r.c) &&
        (!q.fullOnly || (r.ut && r.u >= r.ut)) && matches(r, q)) {
      scan.hits++;
      fresh.add(r.s);
      toast("✦ Nueva semilla: <b style=\"font-family:var(--mono)\">" + esc(r.s) + "</b> tiene lo que buscas", "ok", 5200);
    } else if (r.h) {
      scan.hits++;
    }
    renderProgress();
  }

  function matches(r, q) {
    var n = 0;
    for (var i = 0; i < q.items.length; i++) if (window.SHEngine.firstHit(r, q.items[i])) n++;
    return q.match === "any" ? n > 0 : n === q.items.length;
  }

  function onScanState(o) {
    if (o.state === "start") {
      scan.done = 0; scan.hits = 0; scan.times = []; scan.total = o.total || 0;
      scan.pendingSince = 0;
      setRunning(true);
      toast("Escaneando en el juego: " + MODES[o.d] + " · " + esc(o.c || ""), "ok");
    } else if (o.state === "stop") {
      setRunning(false);
      var why = { done: "Tanda terminada", hit: "Semilla encontrada y cargada", user: "Escaneo detenido", exit: "Saliste de la partida", test: "Escaneo detenido para probar una semilla", restart: "Escaneo reiniciado" }[o.reason] || "Escaneo detenido";
      if (o.reason !== "restart") toast(why + " · " + (o.done || 0) + " semillas, " + (o.hits || 0) + " coincidencias", o.reason === "hit" ? "ok" : "");
    } else if (o.state === "error") {
      scan.pendingSince = 0;
      setRunning(false);
      if (o.reason === "mode") toast("El juego está en <b>" + MODES[o.have] + "</b>: empieza una partida en <b>" + MODES[o.want] + "</b> para escanear ese modo.", "err", 7000);
      else if (o.reason === "unlocks") toast("Tu partida tiene <b>" + o.u + "/" + o.ut + "</b> logros. Con «Solo 100%» activado el mod solo escanea con un archivo al 100%.", "err", 8000);
      else if (o.reason === "challenge") toast("Sal del desafío y empieza una partida normal para escanear.", "err", 6000);
    }
    renderProgress();
  }

  function onCatalog(o) {
    if (o.items) {
      o.items.forEach(function (it) { catalog.set(it[0], { n: it[1], q: it[2], t: it[3] }); });
      catalogDirty = true;
    }
    if (o.done && catalogDirty) {
      catalogDirty = false;
      rebuildCatalogList();
      backend.saveCatalog(catalogObj());
      renderChips();
      cardCache.clear();
      searchSig = "";
      search();
    }
  }
  function catalogObj() {
    var out = {};
    catalog.forEach(function (c, id) { out[id] = [c.n, c.q, c.t]; });
    return out;
  }
  function loadCatalog(obj) {
    if (!obj) return;
    Object.keys(obj).forEach(function (id) {
      var v = obj[id];
      catalog.set(+id, { n: v[0], q: v[1], t: v[2] });
    });
  }

  /* ------------------------------------------------------------------ */
  /* estado del escaneo                                                 */
  /* ------------------------------------------------------------------ */
  function setRunning(on) {
    scan.running = on;
    var b = $("#btnScan");
    b.classList.toggle("running", on);
    $(".cta-label", b).textContent = on ? "Detener escaneo" : "Escanear en el juego";
    renderProgress();
    renderStatus();
  }
  function renderProgress() {
    var p = $("#progress");
    var show = scan.running || scan.done > 0 || scan.pendingSince;
    p.classList.toggle("show", !!show);
    p.classList.toggle("indeterminate", !!scan.pendingSince && !scan.running);
    $("#pDone").textContent = scan.done.toLocaleString("es");
    $("#pTotal").textContent = scan.total ? " / " + scan.total.toLocaleString("es") : scan.running ? " / ∞" : "";
    $("#pHits").textContent = scan.hits.toLocaleString("es");
    var perMin = scan.times.length > 1 ? (scan.times.length - 1) / ((scan.times[scan.times.length - 1] - scan.times[0]) / 60000) : 0;
    var eta = "";
    if (perMin > 0 && scan.total && scan.running) {
      var left = (scan.total - scan.done) / perMin;
      eta = " · faltan " + (left < 1 ? "<1 min" : left < 90 ? Math.round(left) + " min" : (left / 60).toFixed(1) + " h");
    }
    $("#pRate").textContent = perMin ? perMin.toFixed(1) + " semillas/min" + eta : scan.pendingSince && !scan.running ? "esperando al juego…" : "–";
    $("#pSeed").textContent = scan.seed ? "Última: " + scan.seed : "";
    var frac = scan.total ? Math.min(1, scan.done / scan.total) : scan.running ? 0.25 : 0;
    $("#ringFg").style.strokeDashoffset = String(119.4 * (1 - frac));
  }

  function renderStatus() {
    var el = $("#status"), txt = $("#statusText");
    el.className = "status";
    var live = Date.now() - lastLive < 20000;
    if (scan.running) {
      el.classList.add("busy");
      txt.textContent = "Escaneando · " + scan.done.toLocaleString("es") + " semillas";
    } else if (live && lastBeat) {
      el.classList.add("ok");
      txt.textContent = "Juego conectado · " + MODES[lastBeat.d] + " · " + lastBeat.c +
        (lastBeat.ut && lastBeat.u != null ? " · " + (lastBeat.u >= lastBeat.ut ? "100%" : lastBeat.u + "/" + lastBeat.ut + " logros") : "");
    } else if (logInfo.found) {
      el.classList.add("idle");
      txt.textContent = logInfo.live === false ? "log.txt importado (sin directo)" : "Esperando al juego";
    } else {
      el.classList.add("warn");
      txt.textContent = backend && backend.kind === "web" ? "Conecta log.txt" : "No encuentro log.txt";
    }
    el.title = logInfo.path || "";
  }

  /* ------------------------------------------------------------------ */
  /* órdenes al mod                                                     */
  /* ------------------------------------------------------------------ */
  var cmdSeq = Date.now();
  function scanSettings() {
    var q = queryObj();
    return {
      mode: state.mode,
      total: TOTALS[state.totalIdx],
      maxStage: state.depth,
      rooms: state.rooms.slice(),
      stopOnHit: !!state.stopOnHit,
      fullOnly: !!state.fullOnly,
      query: { match: q.match, items: q.items },
    };
  }
  function send(cmd) {
    cmd.id = String(++cmdSeq);
    cmd.at = Math.floor(Date.now() / 1000);
    return backend.sendCommand({ cmd: cmd, scan: scanSettings() }).then(function (r) {
      if (r && r.via === "download") {
        toast("Tu navegador no deja escribir archivos: se ha descargado <code>save1.dat</code>. Cópialo en <code>…/The Binding of Isaac Rebirth/data/seedhunter/</code>.", "", 9000);
      } else if (r && r.written && !r.written.length) {
        toast("No encuentro la carpeta del juego. Configúrala en <b>Conexión y datos</b>.", "err", 7000);
        return false;
      }
      return true;
    }).catch(function (e) {
      toast("No se pudo enviar la orden: " + esc(e && e.message || e), "err", 7000);
      return false;
    });
  }

  function toggleScan() {
    if (scan.running) {
      send({ type: "stop" });
      return;
    }
    if (!state.rooms.length) { toast("Elige al menos un tipo de sala", "err"); return; }
    send({ type: "scan", scan: scanSettings() }).then(function (ok) {
      if (!ok) return;
      scan.pendingSince = Date.now();
      renderProgress();
      var connected = Date.now() - lastLive < 20000;
      toast(connected
        ? "Orden enviada. El mod empezará en un segundo."
        : "Orden enviada. Abre el juego con el mod y empieza una partida en <b>" + MODES[state.mode] + "</b>: arrancará solo.", "", 6500);
      setTimeout(function () {
        if (scan.pendingSince && !scan.running && Date.now() - scan.pendingSince >= 25000) {
          scan.pendingSince = 0;
          renderProgress();
          if (Date.now() - lastLive < 20000) toast("El mod no ha empezado. ¿Estás dentro de una partida (no en el menú)?", "err", 7000);
        }
      }, 25500);
    });
  }

  function testSeed(seed, mode) {
    backend.copy(seed).catch(function () {});
    send({ type: "test", seed: seed, mode: mode }).then(function (ok) {
      if (!ok) return;
      var connected = Date.now() - lastLive < 20000;
      if (!connected) backend.launchGame().catch(function () {});
      toast((connected ? "Cargando " : "Abriendo el juego. Empieza una partida en <b>" + MODES[mode] + "</b> y se cargará ") +
        '<b style="font-family:var(--mono)">' + esc(seed) + "</b> (copiada al portapapeles)", "ok", 7000);
    });
  }

  /* ------------------------------------------------------------------ */
  /* panel de conexión y datos                                          */
  /* ------------------------------------------------------------------ */
  function openDrawer() {
    $("#drawer").classList.add("open");
    $("#scrim").classList.add("open");
    renderDrawer();
  }
  function closeDrawer() {
    $("#drawer").classList.remove("open");
    $("#scrim").classList.remove("open");
  }

  function dbSection() {
    var total = stats.count.reduce(function (a, b) { return a + b; }, 0);
    return '<div class="dsec"><h3>Base de datos de semillas</h3>' +
      '<div class="kv">' + MODES.map(function (m, i) { return "<span>" + m + "</span><span>" + stats.count[i].toLocaleString("es") + " semillas</span>"; }).join("") +
      "<span>Objetos en catálogo</span><span>" + catalog.size + "</span><span>Motor</span><span>" + eng.kind + "</span></div>" +
      "<p>Todo lo escaneado se guarda y se vuelve a buscar al instante. Puedes compartir la base con otros (exportar/importar en <code>.jsonl</code>).</p>" +
      '<div class="btns"><button class="btn sm" data-act="import">Importar</button><button class="btn sm" data-act="export"' + (total ? "" : " disabled") + '>Exportar</button>' +
      (backend.kind === "desktop" ? '<button class="btn sm" data-act="opendata">Abrir carpeta</button>' : "") +
      '<button class="btn sm danger" data-act="clear"' + (total ? "" : " disabled") + ">Borrar todo</button></div></div>";
  }

  function renderDrawer() {
    var body = $("#drawerBody");
    if (backend.kind === "desktop") {
      body.innerHTML = '<div class="dsec"><p>Cargando…</p></div>';
      backend.getPaths().then(function (p) {
        body.innerHTML =
          '<div class="dsec"><h3>Juego</h3>' +
          '<div class="path' + (p.gameDir ? "" : " missing") + '">' + esc(p.gameDir || "No encontrado") + "</div>" +
          '<div class="btns"><button class="btn sm" data-act="pickgame">Elegir carpeta…</button><button class="btn sm" data-act="detect">Detectar de nuevo</button></div></div>' +
          '<div class="dsec"><h3>Mod SeedHunter ' + (p.modInstalled ? '<span class="ok-tag">● instalado</span>' : '<span class="bad-tag">● no instalado</span>') + "</h3>" +
          "<p>Se copia a <code>mods/seedhunter</code>. En el juego, actívalo en el menú MODS. Dentro de una partida, <b>F7</b> empieza o detiene un escaneo.</p>" +
          '<div class="btns"><button class="btn sm primary" data-act="install"' + (p.gameDir ? "" : " disabled") + ">" + (p.modInstalled ? "Actualizar mod" : "Instalar mod") + "</button>" +
          '<button class="btn sm" data-act="launch">Abrir el juego</button></div></div>' +
          '<div class="dsec"><h3>log.txt ' + (logInfo.found ? '<span class="ok-tag">● leyendo</span>' : '<span class="bad-tag">● no encontrado</span>') + "</h3>" +
          '<div class="path' + (p.logPath ? "" : " missing") + '">' + esc(p.logPath || "No encontrado") + "</div>" +
          "<p>El juego lo crea al abrirse. En Linux con Proton está dentro de <code>compatdata/250900</code>.</p>" +
          '<div class="btns"><button class="btn sm" data-act="picklog">Elegir log.txt…</button></div></div>' +
          '<div class="dsec"><h3>Órdenes al mod</h3><p>La app las escribe en:</p>' +
          (p.dataDirs.length ? p.dataDirs.map(function (d) { return '<div class="path">' + esc(d) + "</div>"; }).join("") : '<div class="path missing">Sin carpeta del juego</div>') +
          "</div>" + dbSection();
      });
    } else {
      var fs = backend.hasFS;
      body.innerHTML =
        '<div class="dsec"><h3>1 · Mod para el juego</h3><p>Descomprime el .zip en la carpeta <code>mods</code> del juego (queda <code>mods/seedhunter/main.lua</code>) y actívalo en el menú MODS.</p>' +
        '<div class="btns"><button class="btn sm primary" data-act="dlmod">Descargar mod (.zip)</button></div></div>' +
        '<div class="dsec"><h3>2 · log.txt ' + (logInfo.found ? '<span class="ok-tag">● ' + (logInfo.live ? "en directo" : "importado") + "</span>" : '<span class="bad-tag">● sin conectar</span>') + "</h3>" +
        "<p>" + (fs ? "Elige el archivo una vez y se leerá en directo mientras el juego escanea." : "Tu navegador no permite leer archivos en directo (usa Chrome/Edge o la app de escritorio); puedes importarlo cuando acabes.") + "</p>" +
        '<p class="small">Windows: <code>Documentos\\My Games\\Binding of Isaac Repentance+\\log.txt</code><br>Linux (Proton): <code>~/.local/share/Steam/steamapps/compatdata/250900/pfx/drive_c/users/steamuser/Documents/My Games/Binding of Isaac Repentance+/log.txt</code></p>' +
        '<div class="btns"><button class="btn sm" data-act="connectlog">' + (logInfo.found ? "Cambiar" : fs ? "Conectar log.txt" : "Importar log.txt") + "</button></div></div>" +
        '<div class="dsec"><h3>3 · Archivo de órdenes ' + (logInfo.configLinked ? '<span class="ok-tag">● vinculado</span>' : "") + "</h3>" +
        "<p>Para que los botones Escanear y Probar lleguen al juego, la web escribe en <code>…/The Binding of Isaac Rebirth/data/seedhunter/save1.dat</code> (lo crea el mod la primera vez que juegas con él)." +
        (fs ? "" : " Sin acceso a archivos se descargará y tendrás que copiarlo tú.") + "</p>" +
        (fs ? '<div class="btns"><button class="btn sm" data-act="connectcfg">Elegir save1.dat…</button></div>' : "") +
        "<p class=\"small\">Sin esto también puedes escanear: dentro de la partida pulsa <b>F7</b>.</p></div>" +
        dbSection() +
        '<div class="dsec"><h3>App de escritorio</h3><p>La versión para Windows y GNU/Linux detecta el juego sola, instala el mod con un clic y no necesita permisos de archivos.</p>' +
        '<div class="btns"><a class="btn sm" href="' + RELEASES + '" target="_blank" rel="noopener">Descargar</a></div></div>';
    }
  }

  function drawerAction(act) {
    var p;
    switch (act) {
      case "install":
        p = backend.installMod().then(function (dir) { toast("Mod instalado en <code>" + esc(dir) + "</code>. Actívalo en el menú MODS del juego.", "ok", 6000); });
        break;
      case "launch": p = backend.launchGame(); break;
      case "detect": p = backend.setPaths({}).then(function () { toast("Rutas detectadas de nuevo"); }); break;
      case "pickgame":
        p = backend.pickFolder().then(function (d) { if (d) return backend.setPaths({ gameDir: d, logPath: null }); });
        break;
      case "picklog":
        p = backend.pickLog().then(function (f) { if (f) return backend.getPaths().then(function (cur) { return backend.setPaths({ gameDir: cur.gameDirOverride, logPath: f }); }); });
        break;
      case "opendata": p = backend.openDataDir(); break;
      case "dlmod": p = backend.downloadMod(); break;
      case "connectlog": p = backend.connectLog(); break;
      case "connectcfg": p = backend.connectConfig().then(function () { toast("Archivo de órdenes vinculado", "ok"); }); break;
      case "export":
        p = eng.call("export").then(function (m) { return backend.exportDB(m.text); }).then(function (where) {
          if (where) toast("Base exportada" + (where !== "descarga" ? " en <code>" + esc(where) + "</code>" : ""), "ok");
        });
        break;
      case "import":
        p = backend.importDB().then(function (text) {
          if (!text) return;
          return eng.call("addText", { text: text }).then(function (m) {
            stats = m.stats;
            if (!backend.persistsRecords) {
              var lines = text.split(/\r?\n/).map(function (l) {
                var at = l.indexOf("[SH]R");
                return at >= 0 ? l.slice(at + 5) : l.charAt(0) === "{" ? l : null;
              }).filter(Boolean);
              backend.persistRecords(lines);
            }
            toast(m.added.toLocaleString("es") + " semillas nuevas importadas", "ok");
            search(true);
          });
        });
        break;
      case "clear":
        if (!confirm("¿Borrar todas las semillas escaneadas? No se puede deshacer.")) return;
        p = backend.clearDB().then(function () { return eng.call("clear"); }).then(function (m) {
          stats = m.stats;
          toast("Base de datos borrada");
          search(true);
        });
        break;
    }
    if (p && p.then) {
      p.then(function () { renderDrawer(); }).catch(function (e) {
        if (e && e.name === "AbortError") return;
        toast(esc(e && e.message || e), "err", 7000);
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* iconos                                                             */
  /* ------------------------------------------------------------------ */
  var ICON_COPY = '<svg viewBox="0 0 24 24"><path d="M8 3h9a2 2 0 0 1 2 2v11h-2V5H8zm-3 4h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zm0 2v10h9V9z"/></svg>';
  var ICON_PLAY = '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg>';
  var ICON_SEARCH = '<svg viewBox="0 0 24 24"><path d="M10 3a7 7 0 0 1 5.6 11.2l5.1 5.1-1.4 1.4-5.1-5.1A7 7 0 1 1 10 3zm0 2a5 5 0 1 0 0 10 5 5 0 0 0 0-10z"/></svg>';
  var ICON_SEED = '<svg viewBox="0 0 24 24"><path d="M12 2c-4.5 5-6 9-6 12a6 6 0 0 0 12 0c0-3-1.5-7-6-12zm0 15.5a2 2 0 1 1 0-4 2 2 0 0 1 0 4z"/></svg>';

  /* ------------------------------------------------------------------ */
  /* eventos                                                            */
  /* ------------------------------------------------------------------ */
  function wire() {
    var modeSeg = segmented($("#modeSeg"), state.mode, function (v) {
      state.mode = +v;
      state.character = "";
      if (state.depth > maxDepth()) state.depth = maxDepth();
      state.items.forEach(function (w) { if (w.maxStage > maxDepth()) w.maxStage = maxDepth(); });
      saveUI();
      syncScanControls();
      renderChips();
      search(true);
    });
    var viewSeg = segmented($("#viewSeg"), state.view, function (v) { state.view = v; saveUI(); search(true); });
    $("#fullOnly").checked = !!state.fullOnly;
    $("#fullOnly").addEventListener("change", function (e) { state.fullOnly = e.target.checked; saveUI(); search(true); });
    window.addEventListener("load", function () { viewSeg.place(); });
    var matchSeg = segmented($("#matchSeg"), state.match, function (v) { state.match = v; saveUI(); search(true); });
    window.addEventListener("load", function () { modeSeg.place(); matchSeg.place(); });

    var input = $("#itemInput");
    input.addEventListener("input", suggest);
    input.addEventListener("focus", suggest);
    input.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") { e.preventDefault(); moveSug(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); moveSug(-1); }
      else if (e.key === "Enter") {
        var act = $("#suggest li.active");
        if (act && act.dataset.id) pickSug(act.dataset.id);
      } else if (e.key === "Escape") $("#suggest").classList.remove("open");
    });
    input.addEventListener("blur", function () { setTimeout(function () { $("#suggest").classList.remove("open"); }, 150); });
    $("#suggest").addEventListener("mousedown", function (e) {
      var li = e.target.closest("li[data-id]");
      if (li) { e.preventDefault(); pickSug(li.dataset.id); }
    });

    $("#chips").addEventListener("click", function (e) {
      var x = e.target.closest(".chip-x");
      if (!x) return;
      var chip = x.closest(".chip");
      var id = +chip.dataset.id;
      state.items = state.items.filter(function (w) { return w.id !== id; });
      saveUI();
      chip.classList.add("leaving");
      chip.addEventListener("animationend", function () { chip.remove(); }, { once: true });
      search(true);
    });
    $("#chips").addEventListener("change", function (e) {
      var sel = e.target.closest("select");
      if (!sel) return;
      var id = +sel.closest(".chip").dataset.id;
      var w = state.items.find(function (it) { return it.id === id; });
      if (!w) return;
      if (sel.dataset.f === "stage") w.maxStage = sel.value ? +sel.value : undefined;
      else w.rooms = sel.value ? [+sel.value] : undefined;
      saveUI();
      search(true);
    });

    $("#charSel").addEventListener("change", function (e) { state.character = e.target.value; saveUI(); search(true); });
    $("#sortSel").value = state.sort;
    $("#sortSel").addEventListener("change", function (e) { state.sort = e.target.value; saveUI(); search(true); });

    $("#total").addEventListener("input", function (e) { state.totalIdx = +e.target.value; saveUI(); syncScanControls(); });
    $("#depth").addEventListener("input", function (e) { state.depth = +e.target.value; saveUI(); syncScanControls(); });
    $("#stopOnHit").addEventListener("change", function (e) { state.stopOnHit = e.target.checked; saveUI(); });
    $("#roomPills").addEventListener("click", function (e) {
      var b = e.target.closest(".pill");
      if (!b) return;
      var k = +b.dataset.k;
      var i = state.rooms.indexOf(k);
      if (i >= 0) state.rooms.splice(i, 1); else state.rooms.push(k);
      saveUI();
      syncScanControls();
    });
    $("#btnScan").addEventListener("click", toggleScan);

    $("#results").addEventListener("click", function (e) {
      var c = e.target.closest("[data-copy]");
      if (c) {
        backend.copy(c.dataset.copy).then(function () { toast("Semilla <b style=\"font-family:var(--mono)\">" + esc(c.dataset.copy) + "</b> copiada"); });
        return;
      }
      var t = e.target.closest("[data-test]");
      if (t) testSeed(t.dataset.test, +t.dataset.mode);
    });

    $("#btnSettings").addEventListener("click", openDrawer);
    $("#btnCloseDrawer").addEventListener("click", closeDrawer);
    $("#scrim").addEventListener("click", closeDrawer);
    $("#drawerBody").addEventListener("click", function (e) {
      var b = e.target.closest("[data-act]");
      if (b) drawerAction(b.dataset.act);
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeDrawer();
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); input.focus(); }
    });

    // Soltar un log.txt o un .jsonl en la ventana lo importa.
    document.addEventListener("dragover", function (e) { e.preventDefault(); });
    document.addEventListener("drop", function (e) {
      e.preventDefault();
      var f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      f.text().then(function (text) {
        var lines = [];
        text.split(/\r?\n/).forEach(function (l) {
          var at = l.indexOf("[SH]");
          if (at >= 0) lines.push(l.slice(at + 4));
          else if (l.charAt(0) === "{") lines.push("R" + l);
        });
        onLines(lines, true);
        toast("Importado <b>" + esc(f.name) + "</b>", "ok");
      });
    });

    setInterval(renderStatus, 5000);
  }

  /* ------------------------------------------------------------------ */
  /* arranque                                                           */
  /* ------------------------------------------------------------------ */
  async function boot() {
    var isDesktop = !!(window.__TAURI__ && window.__TAURI__.core);
    document.documentElement.dataset.platform = isDesktop ? "desktop" : "web";
    backend = (isDesktop ? window.SHBackends.desktop : window.SHBackends.web)({
      onLines: function (payload) {
        if (Array.isArray(payload)) onLines(payload, false);
        else onLines(payload.lines || [], !!payload.replay);
      },
      onLog: function (info) {
        logInfo = Object.assign({}, logInfo, info || {});
        renderStatus();
        if (info && info.reconnect) toast("Pulsa <b>Conexión y datos → Conectar log.txt</b> para volver a leer el juego en directo.", "", 7000);
      },
    });
    eng = makeEngine();
    syncScanControls();
    wire();
    rebuildCatalogList();
    renderChips();
    renderStatus();
    await eng.start();
    try {
      var init = await backend.init();
      loadCatalog(init.catalog);
      rebuildCatalogList();
      renderChips();
      if (init.records) {
        var m = await eng.call("addText", { text: init.records });
        stats = m.stats;
      }
    } catch (e) {
      toast("Error al iniciar: " + esc(e && e.message || e), "err", 9000);
    }
    search(true);
  }

  boot();
})();
