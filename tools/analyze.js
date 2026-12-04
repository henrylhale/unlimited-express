#!/usr/bin/env node
// Map-quality analyzer. Measures a generated city on two levels:
//   1. structure: how often you get a transfer opportunity, the shape of the hub graph, irregularity
//   2. decisions: do routes between places differ in a way that makes reading the system matter?
//
// Usage: node tools/analyze.js [--grid] [--city SEED] [--hubs] [--origins 16] [--targets 6] [--times 24] [--seed 1] [--json]
//
// Everything is schedule-based: the only uncertainty is *when* you show up (start time is sampled
// uniformly over an hour), so variance below = variance over unknown train phases, which is exactly
// what the countdown boards resolve.

'use strict';
const S = require('../src/city.js');
const { buildHubCity } = require('../src/hubcity.js');

// ---------------------------------------------------------------------------
// small stats helpers
// ---------------------------------------------------------------------------
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
const cv = (a) => sd(a) / mean(a);
function pct(a, p) { const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(p * b.length))]; }
const median = (a) => pct(a, 0.5);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function kOf(station, line) {
  for (const e of station.lines) if (e.line === line) return e.k;
  return -1;
}

// ---------------------------------------------------------------------------
// 1. Structure
// ---------------------------------------------------------------------------
function structure(city) {
  const N = city.stations.length;
  const services = (s) => new Set(s.lines.map((e) => e.line.group || e.line.id)).size;
  const transfer = city.stations.filter((s) => services(s) >= 2);

  // Along each line: distance (units, ride seconds) between consecutive transfer opportunities.
  const gapUnits = [], gapSecs = [], stopsBetween = [];
  // Hub graph: transfer stations, linked when consecutive transfer stations on some line.
  const nbrs = new Map(transfer.map((s) => [s, new Set()]));
  for (const line of city.lines) {
    let prev = -1;
    line.stops.forEach((s, k) => {
      if (services(s) < 2) return;
      if (prev >= 0) {
        const a = line.stops[prev];
        gapUnits.push(dist(a, s));
        gapSecs.push(line.offs[0][k] - line.offs[0][prev]);
        stopsBetween.push(k - prev - 1);
        nbrs.get(a).add(s); nbrs.get(s).add(a);
      }
      prev = k;
    });
  }
  const degs = [...nbrs.values()].map((n) => n.size);
  const degHist = {};
  for (const d of degs) degHist[d] = (degHist[d] || 0) + 1;

  // Station degree in the plain station graph (neighbours along any line).
  const sdeg = city.stations.map((s) => {
    const n = new Set();
    for (const { line, k } of s.lines) { if (k > 0) n.add(line.stops[k - 1]); if (k < line.stops.length - 1) n.add(line.stops[k + 1]); }
    return n.size;
  });

  // Irregularity: how much do lines differ from each other, within a tier and overall?
  const speed = city.lines.map((l) => l.offs[0][l.stops.length - 1] / Math.max(1, l.seg.reduce((a, b) => a + b, 0) / l.pace));
  const headway = city.lines.map((l) => l.headway);
  const spacing = city.lines.map((l) => dist(l.stops[0], l.stops[l.stops.length - 1]) / (l.stops.length - 1));

  return {
    stations: N,
    lines: city.lines.length,
    transferShare: transfer.length / N,
    linesPerTransfer: mean(transfer.map(services)),
    stationDegreeMean: mean(sdeg),
    hubGraph: { nodes: transfer.length, degreeMean: mean(degs), degreeMax: Math.max(...degs), degreeHist: degHist },
    transferGap: { unitsMedian: median(gapUnits), secsMedian: median(gapSecs), stopsBetweenMedian: median(stopsBetween) },
    irregularity: { speedCV: cv(speed), headwayCV: cv(headway), spacingCV: cv(spacing) },
  };
}

// ---------------------------------------------------------------------------
// 2. Decisions
// ---------------------------------------------------------------------------

// Ride a fixed plan (sequence of legs) starting at time t0 on the street. Returns travel time.
function evalRoute(legs, t0) {
  let t = t0, d = 0;
  for (const L of legs) {
    const k1 = kOf(L.from, L.line), k2 = kOf(L.to, L.line);
    const i1 = S.travelIdx(L.line, L.dir, k1), i2 = S.travelIdx(L.line, L.dir, k2);
    const nt = S.nextTrain(L.line, L.dir, i1, t + S.walkTime(d, L.line.tier));
    t = S.trainArr(L.line, L.dir, nt.j, i2);
    d = L.line.tier;
  }
  return t - t0;
}

// Map-only planner: knows the whole map and every headway but never reads a board, so it
// assumes an average wait of headway/2 everywhere. Returns its plan as a list of legs.
function mapPlan(city, origin, target) {
  const D = 6, N = city.stations.length;
  const best = new Float64Array(N * D).fill(Infinity), parent = new Array(N * D);
  const heap = [[0, origin.idx * D]];
  best[origin.idx * D] = 0;
  while (heap.length) {
    heap.sort((a, b) => b[0] - a[0]);
    const [t, id] = heap.pop();
    if (t > best[id]) continue;
    const s = city.stations[(id / D) | 0], d = id % D;
    if (s === target) {
      const legs = []; let x = id;
      while (parent[x]) { const p = parent[x]; legs.push({ line: p.line, dir: p.dir, from: S.stopAtTravel(p.line, p.dir, p.i), to: S.stopAtTravel(p.line, p.dir, p.i2) }); x = p.from; }
      return legs.reverse();
    }
    for (const { line, k } of s.lines) {
      for (let dir = 0; dir < 2; dir++) {
        const i = S.travelIdx(line, dir, k), n = line.stops.length;
        if (i >= n - 1) continue;
        const board = t + S.walkTime(d, line.tier) + line.headway / 2 + S.DWELL;
        for (let i2 = i + 1; i2 < n; i2++) {
          const a = board + line.offs[dir][i2] - line.offs[dir][i] - S.DWELL;
          const id2 = S.stopAtTravel(line, dir, i2).idx * D + line.tier;
          if (a < best[id2]) { best[id2] = a; parent[id2] = { from: id, line, dir, i, i2 }; heap.push([a, id2]); }
        }
      }
    }
  }
  return null;
}

function routeKey(legs) { return legs.map((L) => `${L.line.id}:${L.dir}:${L.from.idx}>${L.to.idx}`).join('|'); }
function transferPoints(legs) { return new Set(legs.slice(1).map((L) => L.from)); }

function decisions(city, opts) {
  const rng = S.mulberry32(opts.seed);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const hubs = city.stations.some((s) => s.hub) ? city.stations.filter((s) => s.hub)
    : [...city.stations].sort((a, b) => b.lines.length - a.lines.length).slice(0, Math.max(8, Math.round(city.stations.length * 0.03)));
  const B = city.bounds, span = Math.max(B.maxX - B.minX, B.maxY - B.minY);
  const minSep = span * 0.25;

  const pairs = [];
  for (let o = 0; o < opts.origins; o++) {
    const ends = opts.majors ? city.icCandidates : hubs;
    const origin = opts.majors ? pick(ends) : opts.hubToHub ? pick(hubs) : pick(city.stations);
    const targets = [];
    for (let tries = 0; targets.length < opts.targets && tries < 200; tries++) {
      const h = pick(opts.majors ? ends : hubs);
      if (h !== origin && !targets.includes(h) && dist(origin, h) >= minSep) targets.push(h);
    }
    const times = Array.from({ length: opts.times }, () => opts.t0 + rng() * opts.window);
    const per = targets.map((tg) => ({ opt: [], routes: new Map(), plan: mapPlan(city, origin, tg) }));
    for (const t of times) {
      const r = S.route(city, origin, 0, t);
      targets.forEach((tg, ti) => {
        let bt = Infinity, bn = -1;
        for (let dd = 0; dd < 6; dd++) { const id = tg.idx * 6 + dd; if (r.best[id] < bt) { bt = r.best[id]; bn = id; } }
        const legs = S.pathTo(city, r, bn);
        per[ti].opt.push(bt - t);
        const key = routeKey(legs);
        if (!per[ti].routes.has(key)) per[ti].routes.set(key, legs);
      });
    }
    targets.forEach((tg, ti) => {
      const P = per[ti];
      // Every route that was optimal for some start time, evaluated as a fixed plan at every start time.
      const routes = [...P.routes.values()].map((legs) => {
        const ts = times.map((t) => evalRoute(legs, t));
        return { legs, mean: mean(ts), sd: sd(ts), transfers: legs.length - 1 };
      }).sort((a, b) => a.mean - b.mean);
      const adaptive = mean(P.opt);
      const bestFixed = routes[0];
      // Near-optimal routes that share no transfer point with each other.
      const near = routes.filter((r) => r.mean <= bestFixed.mean * (1 + opts.nearTol));
      const distinct = [];
      for (const r of near) {
        const tp = transferPoints(r.legs);
        if (distinct.every((q) => ![...transferPoints(q.legs)].some((x) => tp.has(x)))) distinct.push(r);
      }
      const sds = distinct.map((r) => Math.max(r.sd, 1));
      const g = P.plan ? times.map((t) => evalRoute(P.plan, t)) : [];
      pairs.push({
        origin: origin.name, target: tg.name,
        adaptive, bestFixedMean: bestFixed.mean, bestFixedSd: bestFixed.sd,
        voi: (bestFixed.mean - adaptive) / adaptive,
        candidates: routes.length, near: near.length, distinct: distinct.length,
        sdRatio: Math.max(...sds) / Math.min(...sds),
        planRegret: g.length ? (mean(g) - adaptive) / adaptive : Infinity,
        planSd: g.length ? sd(g) : NaN,
        routes: routes.slice(0, 4).map((r) => ({ mean: r.mean, sd: r.sd, via: r.legs.map((L) => L.line.name).join('>') })),
        transfersBest: bestFixed.transfers,
      });
    });
  }

  const col = (k) => pairs.map((p) => p[k]).filter(Number.isFinite);
  const q = (k) => ({ p10: pct(col(k), 0.1), median: median(col(k)), p90: pct(col(k), 0.9) });
  return {
    pairs: pairs.length,
    voi: q('voi'),
    distinctNearOptimal: q('distinct'),
    sdRatioAmongDistinct: q('sdRatio'),
    planRegret: q('planRegret'),
    transfersOnBestRoute: q('transfersBest'),
    tripMinutes: { median: median(col('adaptive')) / 60 },
    detail: pairs,
  };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
function analyze(city, o = {}) {
  const opts = { origins: 16, targets: 6, times: 24, seed: 1, t0: 23 * 3600, window: 3600, nearTol: 0.15, hubToHub: false, ...o };
  return { structure: structure(city), decisions: decisions(city, opts), opts };
}

function fmt(x, d = 2) { return Number.isFinite(x) ? x.toFixed(d) : String(x); }
function pctStr(x) { return Number.isFinite(x) ? (x * 100).toFixed(1) + '%' : String(x); }

function printReport(res, label) {
  const s = res.structure, d = res.decisions;
  const L = [];
  L.push(`== ${label} ==`);
  L.push('');
  L.push('STRUCTURE');
  L.push(`  stations ${s.stations}, lines ${s.lines}, mean station degree ${fmt(s.stationDegreeMean)}`);
  L.push(`  transfer stations         ${pctStr(s.transferShare)} of stations, ${fmt(s.linesPerTransfer, 1)} lines each`);
  L.push(`  hub graph                 ${s.hubGraph.nodes} nodes, mean degree ${fmt(s.hubGraph.degreeMean)}, max ${s.hubGraph.degreeMax}`);
  L.push(`                            degree histogram ${JSON.stringify(s.hubGraph.degreeHist)}`);
  L.push(`  transfer opportunity gap  median ${fmt(s.transferGap.unitsMedian, 1)} units / ${fmt(s.transferGap.secsMedian, 0)}s ride / ${s.transferGap.stopsBetweenMedian} plain stops between`);
  L.push(`  irregularity (CV)         speed ${fmt(s.irregularity.speedCV)}, headway ${fmt(s.irregularity.headwayCV)}, stop spacing ${fmt(s.irregularity.spacingCV)}`);
  L.push('');
  L.push(`DECISIONS  (${d.pairs} origin→hub pairs × ${res.opts.times} start times over ${res.opts.window / 60} min; median trip ${fmt(d.tripMinutes.median, 1)} min)`);
  const row = (name, q, f, note) => L.push(`  ${name.padEnd(30)} p10 ${f(q.p10).padStart(7)}  median ${f(q.median).padStart(7)}  p90 ${f(q.p90).padStart(7)}   ${note}`);
  row('value of information', d.voi, pctStr, 'adaptive (sees every board) vs best fixed plan');
  row('map-only plan regret', d.planRegret, pctStr, 'plan from map + average waits, never reads a board, vs adaptive');
  row('distinct near-optimal routes', d.distinctNearOptimal, (x) => fmt(x, 0), `within ${res.opts.nearTol * 100}% of best mean, no shared transfer point`);
  row('σ ratio among those routes', d.sdRatioAmongDistinct, (x) => fmt(x, 1), 'max σ / min σ (1 = all equally risky)');
  row('transfers on best fixed route', d.transfersOnBestRoute, (x) => fmt(x, 0), '');
  return L.join('\n');
}

module.exports = { analyze, printReport, structure, mapPlan, evalRoute };

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (k, dflt) => { const i = args.indexOf('--' + k); return i >= 0 ? Number(args[i + 1]) : dflt; };
  const opts = { origins: get('origins', 16), targets: get('targets', 6), times: get('times', 24), seed: get('seed', 1), hubToHub: args.includes('--hubs'), majors: args.includes('--majors') };
  const kind = args.includes('--grid') ? 'grid' : 'hub';
  const cseed = get('city', kind === 'grid' ? 1 : 7);
  const city = kind === 'grid' ? S.buildCity(cseed) : buildHubCity(cseed);
  const t = Date.now();
  const res = analyze(city, opts);
  if (args.includes('--json')) console.log(JSON.stringify({ ...res, decisions: { ...res.decisions } }, (k, v) => (v instanceof Set ? [...v] : v), 2));
  else console.log(printReport(res, `${kind} city (seed ${cseed})${opts.hubToHub ? ', hub→hub' : ''}`) + `\n\n(${((Date.now() - t) / 1000).toFixed(1)}s)`);
}
