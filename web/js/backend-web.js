/* Web backend: the browser cannot see the game's folders on its own, so the
 * user hands it two files once:
 *   - log.txt (read live, polled every second, through the File System Access
 *     API on Chromium; other browsers can import it one-shot),
 *   - the mod's save file (data/seedhunter/save1.dat), written to send commands;
 *     without the API the file is downloaded instead.
 * Scanned seeds and the catalog live in IndexedDB. */
(function () {
  "use strict";

  var DB_NAME = "seedhunter";
  var hasFS = typeof window.showOpenFilePicker === "function";

  function idb() {
    return new Promise(function (ok, fail) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        db.createObjectStore("records", { autoIncrement: true });
        db.createObjectStore("kv");
      };
      req.onsuccess = function () { ok(req.result); };
      req.onerror = function () { fail(req.error); };
    });
  }

  function tx(db, store, mode, fn) {
    return new Promise(function (ok, fail) {
      var t = db.transaction(store, mode);
      var res = fn(t.objectStore(store));
      t.oncomplete = function () { ok(res && res.result !== undefined ? res.result : undefined); };
      t.onerror = function () { fail(t.error); };
    });
  }

  function kvGet(db, key) {
    return new Promise(function (ok) {
      var r = db.transaction("kv").objectStore("kv").get(key);
      r.onsuccess = function () { ok(r.result); };
      r.onerror = function () { ok(undefined); };
    });
  }
  function kvSet(db, key, val) {
    return tx(db, "kv", "readwrite", function (s) { s.put(val, key); });
  }

  /* ---------- tiny STORE-only zip writer for the mod download ---------- */
  var CRC = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(u8) {
    var c = 0xffffffff;
    for (var i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function zip(files) {
    var enc = new TextEncoder();
    var parts = [], central = [], offset = 0;
    files.forEach(function (f) {
      var name = enc.encode(f.name), data = f.data, crc = crc32(data);
      var h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
      h.setUint16(8, 0, true); h.setUint32(14, crc, true);
      h.setUint32(18, data.length, true); h.setUint32(22, data.length, true);
      h.setUint16(26, name.length, true);
      parts.push(new Uint8Array(h.buffer), name, data);
      var c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true); c.setUint32(16, crc, true);
      c.setUint32(20, data.length, true); c.setUint32(24, data.length, true);
      c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
      central.push(new Uint8Array(c.buffer), name);
      offset += 30 + name.length + data.length;
    });
    var size = central.reduce(function (a, b) { return a + b.length; }, 0);
    var e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true);
    e.setUint16(10, files.length, true); e.setUint32(12, size, true); e.setUint32(16, offset, true);
    return new Blob(parts.concat(central, [new Uint8Array(e.buffer)]), { type: "application/zip" });
  }

  function download(blob, name) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  function pickText(accept) {
    return new Promise(function (ok) {
      var inp = document.createElement("input");
      inp.type = "file";
      inp.accept = accept || ".txt,.jsonl,.json,.log";
      inp.onchange = function () {
        var f = inp.files && inp.files[0];
        if (!f) return ok(null);
        f.text().then(function (t) { ok({ name: f.name, text: t }); });
      };
      inp.click();
    });
  }

  async function ensurePermission(handle, mode) {
    if (!handle || !handle.queryPermission) return false;
    var opts = { mode: mode };
    if ((await handle.queryPermission(opts)) === "granted") return true;
    return (await handle.requestPermission(opts)) === "granted";
  }

  function createWeb(h) {
    var db = null;
    var logHandle = null, cfgHandle = null;
    var offset = 0, rest = "", lastSize = -1, pollTimer = null, logName = null, lastMod = 0;
    var queue = [], flushTimer = null;

    function logStatus(extra) {
      h.onLog(Object.assign({
        found: !!logHandle,
        path: logName,
        live: !!logHandle,
        configLinked: !!cfgHandle,
        fsAccess: hasFS,
        size: lastSize < 0 ? 0 : lastSize,
        modified: lastMod,
      }, extra || {}));
    }

    async function poll() {
      if (!logHandle) return;
      try {
        var file = await logHandle.getFile();
        lastMod = file.lastModified;
        if (file.size < offset) { offset = 0; rest = ""; } // game restarted: new log
        if (file.size > offset) {
          var text = await file.slice(offset).text();
          offset = file.size;
          var lines = (rest + text).split(/\r?\n/);
          rest = lines.pop();
          var out = [];
          for (var i = 0; i < lines.length; i++) {
            var at = lines[i].indexOf("[SH]");
            if (at >= 0) out.push(lines[i].slice(at + 4));
          }
          if (out.length) h.onLines(out);
        }
        if (file.size !== lastSize) { lastSize = file.size; logStatus(); }
      } catch (e) {
        logHandle = null;
        logStatus({ error: "Se perdió el acceso a log.txt: vuelve a conectarlo." });
        return;
      }
      pollTimer = setTimeout(poll, 1000);
    }

    function startPolling() {
      clearTimeout(pollTimer);
      offset = 0; rest = ""; lastSize = -1;
      logStatus();
      poll();
    }

    var api = {
      kind: "web",
      hasFS: hasFS,

      init: async function () {
        db = await idb();
        var records = await new Promise(function (ok) {
          var out = [];
          var cur = db.transaction("records").objectStore("records").openCursor();
          cur.onsuccess = function () {
            var c = cur.result;
            if (c) { out.push(c.value); c.continue(); } else ok(out.join("\n"));
          };
          cur.onerror = function () { ok(out.join("\n")); };
        });
        var catalog = (await kvGet(db, "catalog")) || null;
        if (hasFS) {
          var lh = await kvGet(db, "logHandle");
          if (lh && (await lh.queryPermission({ mode: "read" })) === "granted") {
            logHandle = lh;
            logName = lh.name;
          } else if (lh) {
            h.onLog({ found: false, reconnect: true, fsAccess: true });
          }
          var ch = await kvGet(db, "cfgHandle");
          if (ch && (await ch.queryPermission({ mode: "readwrite" })) === "granted") cfgHandle = ch;
          else if (ch) api._pendingCfg = ch;
          api._pendingLog = !logHandle && lh ? lh : null;
        }
        if (logHandle) startPolling(); else logStatus();
        return { records: records, catalog: catalog, paths: null };
      },

      persistsRecords: false,
      persistRecords: function (lines) {
        for (var i = 0; i < lines.length; i++) queue.push(lines[i]);
        if (flushTimer) return;
        flushTimer = setTimeout(function () {
          flushTimer = null;
          var batch = queue;
          queue = [];
          tx(db, "records", "readwrite", function (s) {
            for (var j = 0; j < batch.length; j++) s.add(batch[j]);
          });
        }, 400);
      },
      saveCatalog: function (cat) { if (db) kvSet(db, "catalog", cat); },

      connectLog: async function () {
        if (!hasFS) {
          var f = await pickText(".txt,.log");
          if (f) {
            var out = [];
            f.text.split(/\r?\n/).forEach(function (l) {
              var at = l.indexOf("[SH]");
              if (at >= 0) out.push(l.slice(at + 4));
            });
            h.onLines(out);
            logName = f.name;
            logStatus({ found: true, live: false });
          }
          return;
        }
        if (api._pendingLog && (await ensurePermission(api._pendingLog, "read"))) {
          logHandle = api._pendingLog;
        } else {
          var picked = await window.showOpenFilePicker({
            id: "isaac-log",
            types: [{ description: "log.txt del juego", accept: { "text/plain": [".txt", ".log"] } }],
          });
          logHandle = picked[0];
        }
        api._pendingLog = null;
        logName = logHandle.name;
        await kvSet(db, "logHandle", logHandle);
        startPolling();
      },

      connectConfig: async function () {
        if (!hasFS) return false;
        if (api._pendingCfg && (await ensurePermission(api._pendingCfg, "readwrite"))) {
          cfgHandle = api._pendingCfg;
        } else {
          cfgHandle = await window.showSaveFilePicker({
            id: "isaac-moddata",
            suggestedName: "save1.dat",
            types: [{ description: "Datos del mod (save1.dat)", accept: { "application/octet-stream": [".dat"] } }],
          });
        }
        api._pendingCfg = null;
        await kvSet(db, "cfgHandle", cfgHandle);
        logStatus();
        return true;
      },

      sendCommand: async function (cfg) {
        var text = JSON.stringify(cfg);
        if (cfgHandle) {
          try {
            if (await ensurePermission(cfgHandle, "readwrite")) {
              var w = await cfgHandle.createWritable();
              await w.write(text);
              await w.close();
              return { written: [cfgHandle.name], via: "fs" };
            }
          } catch (e) { /* fall through to download */ }
        }
        download(new Blob([text], { type: "application/octet-stream" }), "save1.dat");
        return { written: [], via: "download" };
      },

      downloadMod: async function () {
        var names = ["main.lua", "metadata.xml"];
        var files = await Promise.all(names.map(async function (n) {
          var r = await fetch("mod/seedhunter/" + n, { cache: "no-store" });
          return { name: "seedhunter/" + n, data: new Uint8Array(await r.arrayBuffer()) };
        }));
        download(zip(files), "seedhunter-mod.zip");
      },

      launchGame: function () {
        window.location.href = "steam://rungameid/250900";
        return Promise.resolve();
      },

      clearDB: function () {
        return tx(db, "records", "readwrite", function (s) { s.clear(); });
      },
      exportDB: function (text) {
        download(new Blob([text], { type: "application/x-ndjson" }), "seedhunter-semillas.jsonl");
        return Promise.resolve("descarga");
      },
      importDB: async function () {
        var f = await pickText(".jsonl,.json,.txt,.log");
        return f ? f.text : null;
      },
      copy: function (text) { return navigator.clipboard.writeText(text); },
    };
    return api;
  }

  window.SHBackends = window.SHBackends || {};
  window.SHBackends.web = createWeb;
})();
