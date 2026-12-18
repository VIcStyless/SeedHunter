// Prueba y mide el motor de búsqueda con semillas sintéticas (IDs al azar,
// no datos reales del juego): node scripts/engine-test.mjs [n]
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ctx = { self: {}, performance };
vm.runInNewContext(readFileSync(new URL("../web/js/engine.js", import.meta.url), "utf8"), ctx);
const Engine = ctx.self.SHEngine;
const assert = (c, m) => { if (!c) { console.error("FALLO:", m); process.exit(1); } };

// Comprobaciones de exactitud.
const e = new Engine();
e.add({ s: "AAAA AAAA", d: 1, c: "Isaac", f: [{ n: 1, r: [{ k: 4, i: [10] }] }, { n: 2, r: [{ k: 2, i: [20, 30] }] }] });
e.add({ s: "BBBB BBBB", d: 1, c: "Eve", f: [{ n: 1, r: [{ k: 4, i: [20] }] }] });
e.add({ s: "CCCC CCCC", d: 2, c: "Isaac", f: [{ n: 1, r: [{ k: 4, i: [10, 20] }] }] });
assert(e.search({ mode: 1, items: [{ id: 10 }, { id: 20 }] }).matches === 1, "todos");
assert(e.search({ mode: 1, match: "any", items: [{ id: 10 }, { id: 20 }] }).matches === 2, "alguno");
assert(e.search({ mode: 1, items: [{ id: 20, maxStage: 1 }] }).results[0].s === "BBBB BBBB", "piso máximo");
assert(e.search({ mode: 1, items: [{ id: 20, rooms: [2] }] }).results[0].s === "AAAA AAAA", "tipo de sala");
assert(e.search({ mode: 1, character: "Eve", items: [{ id: 20 }] }).matches === 1, "personaje");
assert(e.search({ mode: 2, items: [{ id: 10 }, { id: 20 }] }).matches === 1, "modo");
// Un escaneo más profundo de la misma semilla sustituye al anterior.
e.add({ s: "BBBB BBBB", d: 1, c: "Eve", f: [{ n: 1, r: [{ k: 4, i: [20] }] }, { n: 2, r: [{ k: 4, i: [99] }] }] });
assert(e.search({ mode: 1, items: [{ id: 20 }] }).matches === 2, "sin duplicados");
assert(e.search({ mode: 1, items: [{ id: 99 }] }).matches === 1, "sustitución");
assert(e.exportText().trim().split("\n").length === 3, "exportar");
assert(e.addText('[INFO] - Lua Debug: [SH]R{"s":"DDDD DDDD","d":0,"c":"Cain","f":[]}\n') === 1, "leer log");
const f100 = new Engine();
f100.add({ s: "FULL FULL", d: 0, c: "Isaac", u: 637, ut: 637, f: [{ n: 1, r: [{ k: 4, i: [5] }] }] });
f100.add({ s: "HALF HALF", d: 0, c: "Isaac", u: 300, ut: 637, f: [{ n: 1, r: [{ k: 4, i: [5] }] }] });
f100.add({ s: "NONE NONE", d: 0, c: "Isaac", f: [{ n: 1, r: [{ k: 4, i: [5] }] }] });
const full = f100.search({ mode: 0, fullOnly: true, items: [{ id: 5 }] });
assert(full.matches === 1 && full.results[0].s === "FULL FULL", "solo 100%");
assert(f100.search({ mode: 0, items: [{ id: 5 }] }).matches === 3, "sin filtro 100%");
console.log("Exactitud: OK");

// Rendimiento.
const N = +(process.argv[2] || 200000);
let x = 2463534242;
const rnd = (m) => ((x ^= x << 13, x ^= x >>> 17, x ^= x << 5) >>> 0) % m;
const big = new Engine();
const t0 = performance.now();
for (let i = 0; i < N; i++) {
  const f = [];
  for (let n = 1; n <= 3; n++) f.push({ n, r: [{ k: 4, i: [1 + rnd(730)] }, { k: 2, i: [1 + rnd(730), 1 + rnd(730)] }] });
  big.add({ s: "S" + i, d: 1, c: "Isaac", f });
}
const t1 = performance.now();
const qs = [[{ id: 118 }], [{ id: 118 }, { id: 182 }], [{ id: 118, maxStage: 1 }]];
for (const items of qs) {
  const r = big.search({ mode: 1, items });
  console.log(`  ${JSON.stringify(items)} → ${r.matches} coincidencias en ${r.ms.toFixed(2)} ms`);
}
console.log(`Indexadas ${N.toLocaleString("es")} semillas en ${(t1 - t0).toFixed(0)} ms`);
