// hubcity.js — a hub-graph city instead of a lattice.
//
//   1. Scatter hubs irregularly; connect them with a Gabriel graph, pruned to degree ~3–5.
//   2. A few hubs are major. Express tunnels run straight between majors and ignore everything else.
//   3. Lines are paths through these graphs, built by an edge cover that prefers going straight.
//      Each tier is a corridor archetype with its own character:
//        Local   frequent, slow, meanders through many small stations     -> low variance
//        Metro   medium, few stops between hubs; some lines branch, so a  -> medium-high variance,
//                given destination is only served by every other train      the board tells you which
//        Express rare, fast, majors only                                  -> high variance
//   4. Transfers exist only at hubs. Lines can cross elsewhere without a station.
//
// Same interface as the grid city (stations, lines with offs/normals, tiers, bounds, icCandidates).
(function (global) {
  'use strict';
  const S = (typeof module !== 'undefined' && module.exports) ? require('./city.js') : global.Subway;
  const { mulberry32, pick, nameMaker, finalizeLine, HUB3, HUB4 } = S;

  const HUB_TIERS = {
    1: { tier: 1, depth: 1, name: 'Local', short: 'L', pace: 7.5, accel: 0, headway: 120, color: '#b8c0cc', width: 1.3, desc: 'slow, every 2 min, stops everywhere' },
    2: { tier: 2, depth: 2, name: 'Metro', short: 'M', pace: 4.6, accel: 6, headway: 300, color: '#33c3b0', width: 2.0, desc: 'every 5 min; branches alternate, so each branch every 10' },
    3: { tier: 3, depth: 3, name: 'Express', short: 'X', pace: 3.5, accel: 10, headway: 600, color: '#ff8a3d', width: 2.8, desc: 'fast, every 10 min, major hubs only' },
  };

  const DEFAULTS = {
    width: 100, height: 80,
    hubs: 28, hubMinDist: 13,
    maxEdge: 38, prune: 0.45,          // Gabriel-graph pruning
    majors: 11, majorMinDist: 18,
    expressMaxEdge: 62,
    localSpacing: 4.5, localBulge: 0.45, localMaxLen: 6,
    metroShare: 0.95, metroMaxLen: 5, metroBranch: 1,
    expressMaxLen: 6,
    turnMax: 80,                         // degrees; lines prefer to go straight through hubs
    tiers: {},                           // per-tier overrides, e.g. { 3: { pace: 4, headway: 600 } }
  };

  const MINOR = ['Street', 'Market', 'Square', 'Park', 'Road', 'Lane', 'Yard', 'Gardens', 'Hill', 'Bridge',
    'Row', 'Wharf', 'Common', 'Steps', 'Green', 'Gate', 'Mews', 'Quay'];

  const d2 = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
  const dist = (a, b) => Math.sqrt(d2(a, b));
  const ekey = (a, b) => (a.i < b.i ? a.i + '-' + b.i : b.i + '-' + a.i);

  function gabriel(nodes) {
    const edges = [];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, r2 = d2(a, b) / 4;
        if (nodes.every((c, k) => k === i || k === j || d2(c, m) >= r2)) edges.push([a, b]);
      }
    }
    return edges;
  }

  function connected(nodes, edges) {
    const adj = new Map(nodes.map((n) => [n, []]));
    for (const [a, b] of edges) { adj.get(a).push(b); adj.get(b).push(a); }
    const seen = new Set([nodes[0]]), stack = [nodes[0]];
    while (stack.length) for (const w of adj.get(stack.pop())) if (!seen.has(w)) { seen.add(w); stack.push(w); }
    return seen.size === nodes.length;
  }

  function turn(a, b, c) { // angle in degrees between a->b and b->c (0 = straight on)
    const ux = b.x - a.x, uy = b.y - a.y, vx = c.x - b.x, vy = c.y - b.y;
    const cos = (ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1);
    return Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
  }

  // Cover the given edges with paths, each edge used once, extending straight-ish through nodes.
  function coverPaths(edges, maxLen, turnMax, rng) {
    const unused = new Map(edges.map((e) => [ekey(e[0], e[1]), e]));
    const adj = new Map();
    for (const [a, b] of edges) {
      if (!adj.has(a)) adj.set(a, []); if (!adj.has(b)) adj.set(b, []);
      adj.get(a).push(b); adj.get(b).push(a);
    }
    const paths = [];
    while (unused.size) {
      // start from the longest remaining edge: long lines read better than stubs
      const [k0, e0] = [...unused.entries()].sort((p, q) => dist(q[1][0], q[1][1]) - dist(p[1][0], p[1][1]))[Math.floor(rng() * Math.min(3, unused.size))];
      unused.delete(k0);
      const path = rng() < 0.5 ? [e0[0], e0[1]] : [e0[1], e0[0]];
      for (let side = 0; side < 2; side++) {
        while (path.length < maxLen) {
          const v = path[path.length - 1], u = path[path.length - 2];
          let best = null, bt = turnMax;
          for (const w of adj.get(v)) {
            if (path.includes(w) || !unused.has(ekey(v, w))) continue;
            const t = turn(u, v, w);
            if (t < bt) { bt = t; best = w; }
          }
          if (!best) break;
          unused.delete(ekey(v, best)); path.push(best);
        }
        path.reverse();
      }
      paths.push(path);
    }
    return paths;
  }

  function buildHubCity(seed, params) {
    const P = { ...DEFAULTS, ...(params || {}) };
    const TIERS = {};
    for (const t of [1, 2, 3]) TIERS[t] = { ...HUB_TIERS[t], ...((P.tiers || {})[t] || {}) };
    const rng = mulberry32(seed == null ? 7 : seed);

    // 1. hubs
    const hubs = [];
    for (let tries = 0; hubs.length < P.hubs && tries < 20000; tries++) {
      const h = { x: 4 + rng() * (P.width - 8), y: 4 + rng() * (P.height - 8) };
      if (hubs.every((o) => dist(o, h) >= P.hubMinDist)) { h.i = hubs.length; hubs.push(h); }
    }

    // 2. hub graph
    let edges = gabriel(hubs);
    const deg = (n) => edges.filter((e) => e[0] === n || e[1] === n).length;
    for (const e of [...edges].sort((p, q) => dist(q[0], q[1]) - dist(p[0], p[1]))) {
      const long = dist(e[0], e[1]) > P.maxEdge;
      if (!long && !(deg(e[0]) > 3 && deg(e[1]) > 3 && rng() < P.prune)) continue;
      const rest = edges.filter((x) => x !== e);
      if (connected(hubs, rest)) edges = rest;
    }

    // 3. majors: well-connected, central-ish, spread out
    const cx = P.width / 2, cy = P.height / 2;
    const score = (h) => deg(h) + rng() * 1.5 - Math.hypot(h.x - cx, h.y - cy) / 40;
    const majors = [];
    for (const h of [...hubs].sort((a, b) => score(b) - score(a))) {
      if (majors.length < P.majors && majors.every((m) => dist(m, h) >= P.majorMinDist)) { majors.push(h); h.major = true; }
    }
    const xEdges = gabriel(majors).filter((e) => dist(e[0], e[1]) <= P.expressMaxEdge);

    // 4. lines as paths
    const localPaths = coverPaths(edges, P.localMaxLen, P.turnMax, rng);
    const metroEdges = edges.filter(() => rng() < P.metroShare);
    const metroPaths = coverPaths(metroEdges, P.metroMaxLen, P.turnMax, rng);
    const xPaths = coverPaths(xEdges, P.expressMaxLen, P.turnMax, rng);

    // 5. stations
    const stations = [];
    const mk = (x, y, extra) => { const s = { idx: stations.length, key: 's' + stations.length, x, y, lines: [], depth: 0, tiers: [], name: '', ...extra }; stations.push(s); return s; };
    for (const h of hubs) h.st = mk(h.x, h.y, { hub: true, major: !!h.major });

    // corridor geometry: the stations strictly between two hubs, per tier, shared by branch services
    const corridors = new Map();
    function corridor(tier, a, b) {
      const k = tier + ':' + ekey(a, b);
      let c = corridors.get(k);
      if (!c) {
        const L = dist(a, b);
        let n = 0, bulge = 0;
        if (tier === 1) { n = Math.max(1, Math.round(L / P.localSpacing) - 1); bulge = (rng() - 0.5) * P.localBulge * L; }
        else if (tier === 2) { n = L > 22 ? 1 : 0; bulge = (rng() - 0.5) * 0.16 * L; }
        // quadratic bezier from the lower-index hub to the higher one
        const [p, q] = a.i < b.i ? [a, b] : [b, a];
        const nx = -(q.y - p.y) / L, ny = (q.x - p.x) / L;
        const c1 = { x: (p.x + q.x) / 2 + nx * bulge, y: (p.y + q.y) / 2 + ny * bulge };
        const pts = [];
        for (let s = 1; s <= n; s++) {
          const t = s / (n + 1), u = 1 - t;
          pts.push(mk(u * u * p.x + 2 * u * t * c1.x + t * t * q.x, u * u * p.y + 2 * u * t * c1.y + t * t * q.y, {}));
        }
        c = { from: p, stations: pts };
        corridors.set(k, c);
      }
      return c.from === a ? c.stations : [...c.stations].reverse();
    }
    function stopsFor(tier, path) {
      const out = [path[0].st];
      for (let k = 1; k < path.length; k++) out.push(...corridor(tier, path[k - 1], path[k]), path[k].st);
      return out;
    }

    // 6. line objects
    const lines = [];
    const count = { 1: 0, 2: 0, 3: 0 };
    function addLine(tier, path, opts) {
      const T = TIERS[tier];
      const o = opts || {};
      const headway = o.headway || T.headway;
      const line = {
        id: lines.length, tier, stops: stopsFor(tier, path), hubs: path,
        headway, pace: T.pace, accel: T.accel, lane: tier - 2,
        phase: o.phase || [rng() * headway, rng() * headway],
        name: o.name || T.short + (++count[tier]),
        group: o.group,
      };
      finalizeLine(line);
      lines.push(line);
      return line;
    }
    for (const p of localPaths) addLine(1, p);
    for (const p of xPaths) addLine(3, p);

    // metro, with branches: the trunk is shared, each branch gets every other train
    const metroUsed = new Set(metroEdges.map((e) => ekey(e[0], e[1])));
    const adj = new Map(hubs.map((h) => [h, []]));
    for (const [a, b] of edges) { adj.get(a).push(b); adj.get(b).push(a); }
    for (const path of metroPaths) {
      const T = TIERS[2];
      let branch = null;
      if (path.length >= 3 && rng() < P.metroBranch) {
        // try junctions from the middle outward, branching off the far end of the line
        const ks = []; for (let k = 1; k < path.length - 1; k++) ks.push(k);
        ks.sort((a, b) => Math.abs(a - path.length / 2) - Math.abs(b - path.length / 2));
        for (const k of ks) {
          const v = path[k], u = path[k - 1];
          const opts = adj.get(v).filter((w) => !path.includes(w) && !metroUsed.has(ekey(v, w)) && turn(u, v, w) < 100);
          if (!opts.length) continue;
          const w = opts.sort((p, q) => turn(u, v, p) - turn(u, v, q))[0];
          const b = [w];
          metroUsed.add(ekey(v, w));
          // extend the branch one more hub if possible
          const next = adj.get(w).filter((x) => x !== v && !path.includes(x) && !metroUsed.has(ekey(w, x)) && turn(v, w, x) < P.turnMax);
          if (next.length && rng() < 0.7) { const x = next[0]; b.push(x); metroUsed.add(ekey(w, x)); }
          branch = { k, tail: b };
          break;
        }
      }
      if (!branch) { addLine(2, path); continue; }
      const H = T.headway * 2, ph = [rng() * H, rng() * H];
      const name = T.short + (++count[2]);
      const a = addLine(2, path, { headway: H, phase: ph, name, group: name });
      const bpath = [...path.slice(0, branch.k + 1), ...branch.tail];
      const b = addLine(2, bpath, { headway: H, phase: [ph[0] + H / 2, ph[1] + H / 2], name, group: name });
      a.branchOf = b.branchOf = name;
    }

    // 7. station bookkeeping
    for (const line of lines) {
      line.stops.forEach((s, k) => {
        s.lines.push({ line, k });
        s.depth = Math.max(s.depth, line.tier);
        if (!s.tiers.includes(line.tier)) s.tiers.push(line.tier);
      });
    }
    for (const s of stations) s.tiers.sort();

    // 8. names
    const newName = nameMaker(rng);
    const used = new Set();
    for (const s of stations) {
      let n;
      do {
        n = newName() + ' ' + (s.major ? pick(rng, HUB4) : s.hub ? pick(rng, HUB3) : pick(rng, MINOR));
      } while (used.has(n));
      used.add(n); s.name = n;
    }

    const xs = stations.map((s) => s.x), ys = stations.map((s) => s.y);
    return {
      kind: 'hub', seed, params: P, stations, lines,
      tiers: TIERS, tierIds: [1, 2, 3], icDepth: 4,
      bounds: { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) },
      icCandidates: stations.filter((s) => s.major),
      hubGraph: { hubs: hubs.map((h) => h.st), edges: edges.map(([a, b]) => [a.st, b.st]) },
    };
  }

  const api = { buildHubCity, HUB_TIERS, HUB_DEFAULTS: DEFAULTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(global.Subway, api);
})(typeof window !== 'undefined' ? window : globalThis);
