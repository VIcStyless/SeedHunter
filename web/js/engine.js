/* SeedHunter search engine. Classic script: loaded by the worker with
 * importScripts() and by the page itself as a fallback, so it must not use
 * ES module syntax.
 *
 * A record is one scanned seed, as the mod writes it:
 *   { s: "ABCD EFGH", d: difficulty 0-3, c: character, m: max stage scanned,
 *     f: [ { n: stage, t: stageType, nm: name, b: boss, r: [ { k: roomType, i: [ids] } ] } ] }
 *
 * The index keeps, per difficulty, a posting list item id -> record numbers
 * (Int32Array grown by doubling, ascending), so a query only touches the
 * seeds that contain its rarest item before checking floors and rooms.
 */
(function (root) {
  "use strict";

  function keyOf(r) {
    return r.s + "|" + r.d + "|" + r.c;
  }

  function Posting() {
    this.a = new Int32Array(8);
    this.n = 0;
  }
  Posting.prototype.push = function (v) {
    if (this.n && this.a[this.n - 1] === v) return;
    if (this.n === this.a.length) {
      var b = new Int32Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = v;
  };

  function Engine() {
    this.records = [];
    this.alive = [];
    this.byKey = new Map();
    this.post = [new Map(), new Map(), new Map(), new Map()];
    this.count = [0, 0, 0, 0];
    this.chars = [new Map(), new Map(), new Map(), new Map()];
  }

  function valid(r) {
    return r && typeof r.s === "string" && r.d >= 0 && r.d <= 3 && Array.isArray(r.f);
  }

  /** Adds or replaces a record; returns true when the index changed. */
  Engine.prototype.add = function (r) {
    if (!valid(r)) return false;
    if (typeof r.c !== "string") r.c = "?";
    var key = keyOf(r);
    var prev = this.byKey.get(key);
    if (prev !== undefined) {
      if (this.records[prev].f.length >= r.f.length) return false;
      this.alive[prev] = false;
      this.count[r.d]--;
      var cm = this.chars[r.d];
      cm.set(r.c, cm.get(r.c) - 1);
    }
    var idx = this.records.length;
    this.records.push(r);
    this.alive.push(true);
    this.byKey.set(key, idx);
    this.count[r.d]++;
    var chars = this.chars[r.d];
    chars.set(r.c, (chars.get(r.c) || 0) + 1);
    var post = this.post[r.d];
    for (var i = 0; i < r.f.length; i++) {
      var rooms = r.f[i].r || [];
      for (var j = 0; j < rooms.length; j++) {
        var ids = rooms[j].i || [];
        for (var k = 0; k < ids.length; k++) {
          var p = post.get(ids[k]);
          if (!p) post.set(ids[k], (p = new Posting()));
          p.push(idx);
        }
      }
    }
    return true;
  };

  Engine.prototype.addMany = function (list) {
    var n = 0;
    for (var i = 0; i < list.length; i++) if (this.add(list[i])) n++;
    return n;
  };

  /** Parses JSON-lines text (records.jsonl or raw log lines). */
  Engine.prototype.addText = function (text) {
    var out = [];
    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var at = line.indexOf("[SH]R");
      var json = at >= 0 ? line.slice(at + 5) : line.charAt(0) === "{" ? line : null;
      if (!json) continue;
      try {
        out.push(JSON.parse(json));
      } catch (e) {
        /* torn line */
      }
    }
    return this.addMany(out);
  };

  /* Earliest floor (stage number) where the wanted item appears, or 0. */
  function firstHit(r, want) {
    for (var i = 0; i < r.f.length; i++) {
      var fl = r.f[i];
      if (want.maxStage && fl.n > want.maxStage) continue;
      var rooms = fl.r || [];
      for (var j = 0; j < rooms.length; j++) {
        var rm = rooms[j];
        if (want.rooms && want.rooms.length && want.rooms.indexOf(rm.k) < 0) continue;
        if (rm.i.indexOf(want.id) >= 0) return fl.n || i + 1;
      }
    }
    return 0;
  }

  /**
   * query = { mode: 0-3, match: "all"|"any", items: [{id, maxStage?, rooms?}],
   *           character?: string, sort?: "best"|"new", limit?: number }
   */
  Engine.prototype.search = function (q) {
    var t0 = now();
    var d = q.mode | 0;
    var items = (q.items || []).filter(function (w) { return w && w.id > 0; });
    var res = { total: this.count[d], matches: 0, results: [], ms: 0 };
    if (!items.length) {
      res.ms = now() - t0;
      return res;
    }
    var post = this.post[d];
    var any = q.match === "any";
    var candidates;

    if (any) {
      var seen = new Uint8Array(this.records.length);
      candidates = [];
      for (var a = 0; a < items.length; a++) {
        var pa = post.get(items[a].id);
        if (!pa) continue;
        for (var x = 0; x < pa.n; x++) {
          if (!seen[pa.a[x]]) {
            seen[pa.a[x]] = 1;
            candidates.push(pa.a[x]);
          }
        }
      }
    } else {
      // Intersect posting lists from the shortest one up.
      var lists = [];
      for (var b = 0; b < items.length; b++) {
        var pb = post.get(items[b].id);
        if (!pb) {
          res.ms = now() - t0;
          return res;
        }
        lists.push(pb);
      }
      lists.sort(function (u, v) { return u.n - v.n; });
      candidates = Array.prototype.slice.call(lists[0].a.subarray(0, lists[0].n));
      for (var l = 1; l < lists.length && candidates.length; l++) {
        candidates = intersect(candidates, lists[l]);
      }
    }

    var hits = [];
    for (var c = 0; c < candidates.length; c++) {
      var idx = candidates[c];
      if (!this.alive[idx]) continue;
      var r = this.records[idx];
      if (q.character && r.c !== q.character) continue;
      if (q.fullOnly && !(r.ut && r.u >= r.ut)) continue;
      var score = 0, found = 0;
      for (var w = 0; w < items.length; w++) {
        var h = firstHit(r, items[w]);
        if (h) {
          found++;
          score += h;
        } else if (!any) {
          found = -1;
          break;
        } else {
          score += 20;
        }
      }
      if (found > 0) hits.push({ idx: idx, score: any ? score - found * 100 : score });
    }

    if (q.sort === "new") hits.sort(function (u, v) { return v.idx - u.idx; });
    else hits.sort(function (u, v) { return u.score - v.score || v.idx - u.idx; });

    res.matches = hits.length;
    var limit = q.limit || 150;
    for (var o = 0; o < hits.length && o < limit; o++) {
      res.results.push(this.records[hits[o].idx]);
    }
    res.ms = now() - t0;
    return res;
  };

  function intersect(arr, posting) {
    var out = [], i = 0, j = 0, b = posting.a, n = posting.n;
    while (i < arr.length && j < n) {
      if (arr[i] === b[j]) {
        out.push(arr[i]);
        i++;
        j++;
      } else if (arr[i] < b[j]) i++;
      else j++;
    }
    return out;
  }

  Engine.prototype.stats = function () {
    var chars = this.chars.map(function (m) {
      var out = [];
      m.forEach(function (n, name) { if (n > 0) out.push([name, n]); });
      out.sort(function (a, b) { return b[1] - a[1]; });
      return out;
    });
    var itemCounts = this.post.map(function (m) { return m.size; });
    return { count: this.count.slice(), chars: chars, distinctItems: itemCounts };
  };

  /** Deduplicated JSON lines, newest version of each seed. */
  Engine.prototype.exportText = function () {
    var out = [];
    for (var i = 0; i < this.records.length; i++) {
      if (this.alive[i]) out.push(JSON.stringify(this.records[i]));
    }
    return out.join("\n") + (out.length ? "\n" : "");
  };

  function now() {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
  }

  Engine.keyOf = keyOf;
  Engine.firstHit = firstHit;
  root.SHEngine = Engine;
})(typeof self !== "undefined" ? self : this);
