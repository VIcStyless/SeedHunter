// Servidor estático mínimo para probar la versión web: node scripts/serve.mjs [puerto]
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
const root = new URL("../web/", import.meta.url).pathname;
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".lua": "text/plain", ".xml": "text/xml" };
const port = +(process.argv[2] || 5173);
createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[\/\\])+/, "");
  const file = path.endsWith("/") ? path + "index.html" : path;
  try {
    const body = await readFile(join(root, file));
    res.writeHead(200, { "content-type": (types[extname(file)] || "application/octet-stream") + "; charset=utf-8" });
    res.end(body);
  } catch {
    res.writeHead(404).end("404");
  }
}).listen(port, "127.0.0.1", () => console.log(`SeedHunter web en http://127.0.0.1:${port}/`));
