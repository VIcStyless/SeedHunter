/* Desktop backend: talks to the Rust side through Tauri's global API.
 * Rust tails log.txt, stores every scanned seed and writes commands into the
 * mod's save data, so this file only forwards calls and events. */
(function () {
  "use strict";

  function createDesktop(h) {
    var T = window.__TAURI__;
    var invoke = T.core.invoke;

    var api = {
      kind: "desktop",

      init: async function () {
        await T.event.listen("sh-lines", function (e) { h.onLines(e.payload || []); });
        await T.event.listen("sh-log", function (e) { h.onLog(e.payload); });
        var boot = await invoke("boot");
        h.onLog(boot.log);
        return { records: boot.records, catalog: boot.catalog, paths: boot.paths };
      },

      persistsRecords: true,
      persistRecords: function () {},
      saveCatalog: function () {},

      sendCommand: function (cfg) { return invoke("send_command", { config: cfg }); },
      getPaths: function () { return invoke("get_paths"); },
      setPaths: function (p) { return invoke("set_paths", { gameDir: p.gameDir || null, logPath: p.logPath || null }); },
      pickFolder: function () { return invoke("pick_folder"); },
      pickLog: function () { return invoke("pick_log"); },
      installMod: function () { return invoke("install_mod"); },
      launchGame: function () { return invoke("launch_game"); },
      clearDB: function () { return invoke("clear_db"); },
      exportDB: function (text) { return invoke("export_db", { text: text }); },
      importDB: function () { return invoke("import_db"); },
      openDataDir: function () { return invoke("open_data_dir"); },
      copy: function (text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          return navigator.clipboard.writeText(text).catch(function () { return invoke("copy_text", { text: text }); });
        }
        return invoke("copy_text", { text: text });
      },
    };
    return api;
  }

  window.SHBackends = window.SHBackends || {};
  window.SHBackends.desktop = createDesktop;
})();
