/* Search worker: owns the index so parsing and queries never block the UI. */
importScripts("engine.js");

var engine = new self.SHEngine();

self.onmessage = function (e) {
  var m = e.data;
  var out = { id: m.id };
  try {
    switch (m.type) {
      case "addText":
        out.added = engine.addText(m.text);
        break;
      case "add":
        out.added = engine.addMany(m.records);
        break;
      case "search":
        out.result = engine.search(m.query);
        break;
      case "stats":
        out.stats = engine.stats();
        break;
      case "export":
        out.text = engine.exportText();
        break;
      case "clear":
        engine = new self.SHEngine();
        break;
    }
    if (m.type !== "stats" && m.type !== "export") out.stats = engine.stats();
  } catch (err) {
    out.error = String(err && err.message || err);
  }
  self.postMessage(out);
};
