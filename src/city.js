// city.js — the fixed fractal city, train schedules, routing and run generation.
// Pure logic, no DOM. Works in the browser (window.Subway) and in Node (module.exports).
(function (global) {
  'use strict';

  // ---------------------------------------------------------------------------
  // Tunables. All times are in "city seconds"; the game runs N city seconds per
  // real second (see game.js).
  // ---------------------------------------------------------------------------
  const GRID = 54;            // city spans 0..GRID on both axes
  const DWELL = 20;           // every train waits this long at every stop
  const WALK_BASE = 12;       // cross-platform walk
  const WALK_PER = 14;        // extra walk per tier of depth difference

  // The skip list. Tier t corridors run every `lineEvery` units in both axes and
  // stop every `stopEvery` units. Higher tiers are faster, rarer and deeper.
  const TIERS = {
    1: { tier: 1, name: 'Local',    short: 'L', lineEvery: 3,  stopEvery: 1,  pace: 16,  headway: 120, color: '#b8c0cc', width: 1.1 },
    2: { tier: 2, name: 'Express',  short: 'X', lineEvery: 9,  stopEvery: 3,  pace: 9,   headway: 150, color: '#33c3b0', width: 1.7 },
    3: { tier: 3, name: 'Rapid',    short: 'R', lineEvery: 9,  stopEvery: 9,  pace: 5.5, headway: 180, color: '#a083ff', width: 2.3 },
    4: { tier: 4, name: 'Meridian', short: 'M', lineEvery: 27, stopEvery: 27, pace: 3.2, headway: 240, color: '#ff8a3d', width: 3.0 },
  };
  for (const t of [1, 2, 3, 4]) {
    const T = TIERS[t];
    T.depth = t;
    T.desc = `stops every ${T.stopEvery} · every ${T.headway / 60} min`;
  }
  const TIER_IDS = [1, 2, 3, 4];

  // The intercity: the top tier, deepest of all, on its own tunnel.
  const IC = { depth: 5, pace: 2.4, dwell: 45, color: '#f5cf4a', name: 'Intercity', lead: 12 };

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

  function ordinal(n) {
    const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  function walkTime(d1, d2) { return WALK_BASE + WALK_PER * Math.abs(d1 - d2); }

  function fmtClock(t) {
    t = Math.floor(t);
    const h = Math.floor(t / 3600) % 24, m = Math.floor(t / 60) % 60, s = t % 60;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }
  function fmtDur(d) {
    const neg = d < 0; d = Math.abs(Math.round(d));
    const m = Math.floor(d / 60), s = d % 60;
    return (neg ? '-' : '') + m + ':' + String(s).padStart(2, '0');
  }

  // ---------------------------------------------------------------------------
  // Names
  // ---------------------------------------------------------------------------
  const SYL_A = ['Ash', 'Bram', 'Cal', 'Dun', 'Elm', 'Fen', 'Gall', 'Har', 'Iver', 'Jess', 'Kell', 'Lom', 'Marr',
    'Nether', 'Orr', 'Pell', 'Quill', 'Ross', 'Sall', 'Tamb', 'Ulm', 'Vey', 'Wex', 'Yarr', 'Zell', 'Brack',
    'Corv', 'Dray', 'Fallow', 'Gloam', 'Hollin', 'Lark', 'Mire', 'Nimb', 'Pike', 'Rook', 'Sable', 'Thorn',
    'Wren', 'Cinder', 'Moth', 'Lantern', 'Brine', 'Vesper', 'Gant', 'Oril'];
  const SYL_B = ['ford', 'wick', 'mere', 'gate', 'vale', 'row', 'burn', 'ley', 'ton', 'more', 'field', 'holm',
    'crest', 'well', 'by', 'dale', 'marsh', 'hythe', 'combe', 'stead', 'hollow', 'reach'];
  const HUB3 = ['Junction', 'Interchange', 'Cross', 'Vaults', 'Hall', 'Concourse', 'Exchange', 'Deep',
    'Arcade', 'Stair', 'Gallery', 'Well'];
  const HUB4 = ['Cathedral', 'Great Hall', 'Abyss', 'Grand Terminal', 'Rotunda', 'Undercroft', 'Basilica',
    'Atrium', 'Spire'];

  function nameMaker(rng) {
    const used = new Set();
    return function () {
      for (let i = 0; i < 1000; i++) {
        const n = pick(rng, SYL_A) + pick(rng, SYL_B);
        if (!used.has(n)) { used.add(n); return n; }
      }
      throw new Error('ran out of names');
    };
  }

  // ---------------------------------------------------------------------------
  // City generation (deterministic: the city is the same every run)
  // ---------------------------------------------------------------------------
  function buildCity(seed) {
    const rng = mulberry32(seed == null ? 1 : seed);
    const byKey = new Map();
    const stations = [];
    const lines = [];

    function station(x, y) {
      const k = x + ',' + y;
      let s = byKey.get(k);
      if (!s) {
        s = { idx: stations.length, key: k, x, y, lines: [], depth: 0, tiers: [], name: '' };
        byKey.set(k, s); stations.push(s);
      }
      return s;
    }

    const newName = nameMaker(rng);
    const streets = [];  // row y -> street name
    for (let y = 0; y <= GRID; y++) streets.push(newName());
    const avenues = [];  // col x -> avenue label
    for (let x = 0; x <= GRID; x++) avenues.push(ordinal(x + 1));

    for (const t of TIER_IDS) {
      const T = TIERS[t];
      for (let i = 0; i <= GRID; i += T.lineEvery) {
        for (const orient of ['H', 'V']) {
          const stops = [];
          for (let p = 0; p <= GRID; p += T.stopEvery) {
            stops.push(orient === 'H' ? station(p, i) : station(i, p));
          }
          // lanes: a corridor holds tiers 1..n side by side
          const n = i % 27 === 0 ? 4 : i % 9 === 0 ? 3 : 1;
          const slot = n === 1 ? 0 : t - 1;
          const line = {
            id: lines.length, tier: t, orient, idx: i, stops,
            headway: T.headway, pace: T.pace, lane: (slot - (n - 1) / 2) * (orient === 'H' ? 1 : -1),
            phase: [rng() * T.headway, rng() * T.headway],
            name: orient === 'H' ? streets[i] + ' St' : avenues[i] + ' Av',
          };
          finalizeLine(line);
          lines.push(line);
          stops.forEach((s, k) => {
            s.lines.push({ line, k });
            s.depth = Math.max(s.depth, t);
            if (!s.tiers.includes(t)) s.tiers.push(t);
          });
        }
      }
    }
    for (const s of stations) s.tiers.sort();

    // Names: hubs (depth >= 3) get grand proper names, the rest are intersections.
    const used = new Set();
    for (const s of stations) {
      if (s.depth >= 3) {
        let n;
        do { n = newName() + ' ' + pick(rng, s.depth >= 4 ? HUB4 : HUB3); } while (used.has(n));
        used.add(n); s.name = n; s.hub = true; s.major = s.depth >= 4;
      } else {
        s.name = streets[s.y] + ' St & ' + avenues[s.x];
      }
    }

    return {
      kind: 'grid', seed, stations, byKey, lines, streets, avenues, GRID,
      tiers: TIERS, tierIds: TIER_IDS, icDepth: IC.depth,
      bounds: { minX: 0, minY: 0, maxX: GRID, maxY: GRID },
      // run generation: IC stops are drawn from these, starts from non-hubs far away
      icCandidates: stations.filter((s) => s.depth >= 3),
    };
  }

  // ---------------------------------------------------------------------------
  // Line timetable + geometry. Each segment takes dist * pace seconds, each stop DWELL.
  // offs[dir][i] = arrival offset at travel index i from the train's first arrival.
  // normals[k] = unit offset direction at stop k (for drawing parallel lanes).
  // ---------------------------------------------------------------------------
  function finalizeLine(line) {
    const st = line.stops, n = st.length;
    const seg = [];
    for (let k = 0; k < n - 1; k++) seg.push(Math.hypot(st[k + 1].x - st[k].x, st[k + 1].y - st[k].y) * line.pace + (line.accel || 0));
    const fwd = [0];
    for (let k = 0; k < n - 1; k++) fwd.push(fwd[k] + DWELL + seg[k]);
    const back = [0];
    for (let i = 0; i < n - 1; i++) back.push(back[i] + DWELL + seg[n - 2 - i]);
    line.seg = seg;
    line.offs = [fwd, back];
    line.length = seg.reduce((a, b) => a + b, 0);
    const nrm = [];
    for (let k = 0; k < n; k++) {
      let nx = 0, ny = 0;
      for (const [a, b] of [[k - 1, k], [k, k + 1]]) {
        if (a < 0 || b >= n) continue;
        const dx = st[b].x - st[a].x, dy = st[b].y - st[a].y, L = Math.hypot(dx, dy) || 1;
        nx += -dy / L; ny += dx / L;
      }
      const L = Math.hypot(nx, ny) || 1;
      nrm.push([nx / L, ny / L]);
    }
    line.normals = nrm;
    if (line.lane == null) line.lane = 0;
    return line;
  }

  // ---------------------------------------------------------------------------
  // Schedules. Trains on (line, dir) arrive at their first stop at phase + j*headway for
  // every integer j, then follow line.offs[dir]. dir 0 = the order of line.stops, dir 1 =
  // reversed. `i` is a travel-order index.
  // ---------------------------------------------------------------------------
  function travelIdx(line, dir, k) { return dir === 0 ? k : line.stops.length - 1 - k; }
  function stopAtTravel(line, dir, i) { return line.stops[dir === 0 ? i : line.stops.length - 1 - i]; }
  function trainArr(line, dir, j, i) { return line.phase[dir] + j * line.headway + line.offs[dir][i]; }

  // Earliest train whose departure from travel index i is at or after time t.
  function nextTrain(line, dir, i, t) {
    const base = line.phase[dir] + line.offs[dir][i];
    const j = Math.ceil((t - DWELL - base) / line.headway);
    const arr = base + j * line.headway;
    return { j, arr, dep: arr + DWELL };
  }

  // Where a specific train is at time t. frac is progress along the segment i -> i+1.
  function trainState(line, dir, j, t) {
    const o = line.offs[dir], n = o.length;
    const rel = t - (line.phase[dir] + j * line.headway);
    let lo = 0, hi = n - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (o[mid] <= rel) lo = mid; else hi = mid - 1; }
    const i = lo, w = rel - o[i];
    if (i === n - 1) return { i, doorsOpen: w < DWELL, ended: w >= DWELL, doorsLeft: DWELL - w, frac: 0 };
    if (w < DWELL) return { i, doorsOpen: true, doorsLeft: DWELL - w, frac: 0 };
    const segT = o[i + 1] - o[i] - DWELL;
    return { i, doorsOpen: false, frac: Math.min(1, (w - DWELL) / segT) };
  }

  function dirLabel(line, dir) {
    if (!line.orient) return '';
    if (line.orient === 'H') return dir === 0 ? 'East' : 'West';
    return dir === 0 ? 'South' : 'North';
  }

  // ---------------------------------------------------------------------------
  // Earliest-arrival routing (time-dependent Dijkstra). Nodes are
  // (station, depth): depth 0 = street/concourse, 1..4 = that tier's platforms.
  // ---------------------------------------------------------------------------
  class MinHeap {
    constructor() { this.k = []; this.v = []; }
    get size() { return this.k.length; }
    push(key, val) {
      const k = this.k, v = this.v; let i = k.length; k.push(key); v.push(val);
      while (i > 0) {
        const p = (i - 1) >> 1; if (k[p] <= key) break;
        k[i] = k[p]; v[i] = v[p]; i = p;
      }
      k[i] = key; v[i] = val;
    }
    pop() {
      const k = this.k, v = this.v; const rk = k[0], rv = v[0];
      const lk = k.pop(), lv = v.pop();
      if (k.length) {
        let i = 0; const n = k.length;
        for (;;) {
          let c = 2 * i + 1; if (c >= n) break;
          if (c + 1 < n && k[c + 1] < k[c]) c++;
          if (k[c] >= lk) break;
          k[i] = k[c]; v[i] = v[c]; i = c;
        }
        k[i] = lk; v[i] = lv;
      }
      return [rk, rv];
    }
  }

  const NODE_D = 6;

  function route(city, start, startDepth, t0) {
    const N = city.stations.length;
    const best = new Float64Array(N * NODE_D).fill(Infinity);
    const parent = new Array(N * NODE_D);
    const heap = new MinHeap();
    const id0 = start.idx * NODE_D + startDepth;
    best[id0] = t0; parent[id0] = null; heap.push(t0, id0);
    while (heap.size) {
      const [t, id] = heap.pop();
      if (t > best[id]) continue;
      const s = city.stations[(id / NODE_D) | 0], d = id % NODE_D;
      for (const { line, k } of s.lines) {
        const n = line.stops.length;
        for (let dir = 0; dir < 2; dir++) {
          const i = travelIdx(line, dir, k);
          if (i >= n - 1) continue;
          const nt = nextTrain(line, dir, i, t + walkTime(d, line.tier));
          for (let i2 = i + 1; i2 < n; i2++) {
            const a = trainArr(line, dir, nt.j, i2);
            const id2 = stopAtTravel(line, dir, i2).idx * NODE_D + line.tier;
            if (a < best[id2]) {
              best[id2] = a;
              parent[id2] = { from: id, line, dir, j: nt.j, i, i2, dep: nt.dep, arr: a };
              heap.push(a, id2);
            }
          }
        }
      }
    }
    return { best, parent, t0, start };
  }

  // Earliest time you can be standing on the platform of depth `depth` at station s.
  function earliestOnPlatform(city, r, s, depth) {
    let bestT = Infinity, bestNode = -1;
    for (let d = 0; d < NODE_D; d++) {
      const id = s.idx * NODE_D + d;
      const t = r.best[id] + (d === depth ? 0 : walkTime(d, depth));
      if (t < bestT) { bestT = t; bestNode = id; }
    }
    return { t: bestT, node: bestNode };
  }

  function pathTo(city, r, node) {
    const legs = [];
    let id = node;
    while (r.parent[id]) {
      const p = r.parent[id];
      legs.push({
        line: p.line, dir: p.dir, dep: p.dep, arr: p.arr,
        from: stopAtTravel(p.line, p.dir, p.i), to: stopAtTravel(p.line, p.dir, p.i2),
      });
      id = p.from;
    }
    return legs.reverse();
  }

  // ---------------------------------------------------------------------------
  // A run: start point, the intercity's route + timetable. The city never changes.
  // ---------------------------------------------------------------------------
  const DIFFICULTY = { relaxed: 0.45, normal: 0.25, tight: 0.12 };

  function makeRun(city, seed, difficulty) {
    const rng = mulberry32((seed >>> 0) * 2654435761 + 7);
    const hubs = city.icCandidates;
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const B = city.bounds, span = Math.max(B.maxX - B.minX, B.maxY - B.minY);

    // Intercity route: 3-4 hubs in order along a random heading.
    let stops = null, heading = null;
    for (let tries = 0; tries < 500 && !stops; tries++) {
      const m = rng() < 0.5 ? 3 : 4;
      const ang = rng() * Math.PI * 2;
      const dx = Math.cos(ang), dy = Math.sin(ang);
      const sorted = hubs.slice().sort((a, b) => (a.x * dx + a.y * dy) - (b.x * dx + b.y * dy));
      const cand = [];
      for (let b = 0; b < m; b++) {
        const lo = Math.floor((b * sorted.length) / m), hi = Math.floor(((b + 1) * sorted.length) / m);
        cand.push(sorted[lo + Math.floor(rng() * (hi - lo))]);
      }
      let ok = true;
      for (let b = 1; b < m; b++) if (dist(cand[b - 1], cand[b]) < span * 0.26) ok = false;
      if (ok) { stops = cand; heading = { dx, dy }; }
    }

    // Start: a minor station well away from every intercity stop.
    const minor = city.stations.filter((s) => !s.hub);
    let far = [];
    for (let f = 0.36; f > 0.05 && far.length < 5; f -= 0.04) far = minor.filter((s) => stops.every((h) => dist(s, h) >= span * f));
    const start = far.length ? pick(rng, far) : pick(rng, minor);

    const t0 = 23 * 3600 + 4 * 60 + Math.floor(rng() * 120);
    const r = route(city, start, 0, t0);
    const opt = stops.map((s) => earliestOnPlatform(city, r, s, city.icDepth));

    // Intercity timetable: offsets between stops come from its own tunnel.
    const off = [0];
    for (let b = 1; b < stops.length; b++) off.push(off[b - 1] + dist(stops[b - 1], stops[b]) * IC.pace + IC.dwell);
    const optBest = Math.min(...opt.map((o) => o.t)) - t0;
    const slack = Math.max(45, (DIFFICULTY[difficulty] ?? DIFFICULTY.normal) * optBest);
    const T = slack - Math.max(...off.map((o, b) => o - opt[b].t));
    const D = off.map((o) => T + o);

    const first = stops[0], last = stops[stops.length - 1];
    const lead = span * 0.22;
    const entry = { x: first.x - heading.dx * lead, y: first.y - heading.dy * lead };
    const exit = { x: last.x + heading.dx * lead, y: last.y + heading.dy * lead };

    return { seed, difficulty, start, t0, route: r, opt, ic: { stops, D, entry, exit, lead } };
  }

  // Intercity position at time t, as a point (may be off-grid while approaching/leaving).
  function icPosition(run, t) {
    const { stops, D, entry, exit } = run.ic;
    const lead = run.ic.lead;
    // times: arrival at stop b = D[b] - dwell
    const firstArr = D[0] - IC.dwell;
    const tEntry = firstArr - lead * IC.pace;
    if (t <= tEntry) return { x: entry.x, y: entry.y, state: 'approaching', at: -1 };
    if (t < firstArr) {
      const f = (t - tEntry) / (firstArr - tEntry);
      return lerpPt(entry, stops[0], f, 'approaching', -1);
    }
    for (let b = 0; b < stops.length; b++) {
      const arr = D[b] - IC.dwell;
      if (t >= arr && t <= D[b]) return { x: stops[b].x, y: stops[b].y, state: 'at', at: b };
      const nextArr = b + 1 < stops.length ? D[b + 1] - IC.dwell : D[b] + lead * IC.pace;
      if (t > D[b] && t < nextArr) {
        const to = b + 1 < stops.length ? stops[b + 1] : exit;
        return lerpPt(stops[b], to, (t - D[b]) / (nextArr - D[b]), b + 1 < stops.length ? 'between' : 'gone', b);
      }
    }
    return { x: exit.x, y: exit.y, state: 'gone', at: stops.length };
    function lerpPt(a, b, f, state, at) { return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, state, at }; }
  }

  const api = {
    GRID, DWELL, WALK_BASE, WALK_PER, TIERS, TIER_IDS, IC, DIFFICULTY,
    mulberry32, ordinal, walkTime, fmtClock, fmtDur, pick, nameMaker, finalizeLine, SYL_A, SYL_B, HUB3, HUB4,
    buildCity, travelIdx, stopAtTravel, trainArr, nextTrain, trainState, dirLabel,
    route, earliestOnPlatform, pathTo, makeRun, icPosition,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.Subway = api;
})(typeof window !== 'undefined' ? window : globalThis);
