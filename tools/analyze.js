#!/usr/bin/env node
// Map-quality analyzer. Measures a generated city on two levels:
//   1. structure: how often you get a transfer opportunity, the shape of the hub graph, irregularity
//   2. decisions: do routes between places differ in a way that makes reading the system matter?
//
// Usage: node tools/analyze.js [--origins 16] [--targets 6] [--times 24] [--seed 1] [--json]
//
// Everything is schedule-based: the only uncertainty is *when* you show up (start time is sampled
// uniformly over an hour), so variance below = variance over unknown train phases, which is exactly
// what the countdown boards resolve.

'use strict';
const S = require('../src/city.js');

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
  const transfer = city.stations.filter((s) => s.lines.length >= 2);

  // Along each line: distance (units, ride seconds) between consecutive transfer opportunities.
  const gapUnits = [], gapSecs = [], stopsBetween = [];
  // Hub graph: transfer stations, linked when consecutive transfer stations on some line.
  const nbrs = new Map(transfer.map((s) => [s, new Set()]));
  for (const line of city.lines) {
    let prev = -1;
    line.stops.forEach((s, k) => {
      if (s.lines.length < 2) return;
      if (prev >= 0) {
        const a = line.stops[prev];
        gapUnits.push(dist(a, s));
        gapSecs.push((k - prev) * line.cycle);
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
  const speed = city.lines.map((l) => (l.stops.length - 1) * l.cycle / Math.max(1, dist(l.stops[0], l.stops[l.stops.length - 1])));
  const headway = city.lines.map((l) => l.headway);
  const spacing = city.lines.map((l) => dist(l.stops[0], l.stops[l.stops.length - 1]) / (l.stops.length - 1));

  return {
    stations: N,
    lines: city.lines.length,
    transferShare: transfer.length / N,
    linesPerTransfer: mean(transfer.map((s) => s.lines.length)),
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

// Naive map-reader: at each station take the highest-tier train that gets you closer (straight
// line) to the target, ride it to its stop nearest the target, repeat. Uses the map, never a board.
function greedy(city, origin, target, t0) {
  let s = origin, t = t0, d = 0;
  for (let hop = 0; hop < 40; hop++) {
    if (s === target) return t - t0;
    const here = dist(s, target);
    let best = null;
    for (const { line, k } of s.lines) {
      for (let dir = 0; dir < 2; dir++) {
        const i = S.travelIdx(line, dir, k), n = line.stops.length;
        let bi = -1, bd = here - 1e-9;
        for (let i2 = i + 1; i2 < n; i2++) {
          const dd = dist(S.stopAtTravel(line, dir, i2), target);
          if (dd < bd) { bd = dd; bi = i2; }
        }
        if (bi < 0) continue;
        if (!best || line.tier > best.line.tier || (line.tier === best.line.tier && bd < best.bd)) best = { line, dir, i, bi, bd };
      }
    }
    if (!best) return Infinity;
    const nt = S.nextTrain(best.line, best.dir, best.i, t + S.walkTime(d, best.line.tier));
    t = S.trainArr(best.line, best.dir, nt.j, best.bi);
    d = best.line.tier;
    s = S.stopAtTravel(best.line, best.dir, best.bi);
  }
  return Infinity;
}

function routeKey(legs) { return legs.map((L) => `${L.line.id}:${L.dir}:${L.from.idx}>${L.to.idx}`).join('|'); }
function transferPoints(legs) { return new Set(legs.slice(1).map((L) => L.from)); }

function decisions(city, opts) {
  const rng = S.mulberry32(opts.seed);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const hubs = city.stations.some((s) => s.hub) ? city.stations.filter((s) => s.hub)
    : [...city.stations].sort((a, b) => b.lines.length - a.lines.length).slice(0, Math.max(8, Math.round(city.stations.length * 0.03)));
  const span = Math.max(...city.stations.map((s) => Math.max(s.x, s.y)));
  const minSep = span * 0.25;

  const pairs = [];
  for (let o = 0; o < opts.origins; o++) {
    const origin = opts.hubToHub ? pick(hubs) : pick(city.stations);
    const targets = [];
    for (let tries = 0; targets.length < opts.targets && tries < 200; tries++) {
      const h = pick(hubs);
      if (h !== origin && !targets.includes(h) && dist(origin, h) >= minSep) targets.push(h);
    }
    const times = Array.from({ length: opts.times }, () => opts.t0 + rng() * opts.window);
    const per = targets.map(() => ({ opt: [], greedy: [], routes: new Map() }));
    for (const t of times) {
      const r = S.route(city, origin, 0, t);
      targets.forEach((tg, ti) => {
        let bt = Infinity, bn = -1;
        for (let dd = 0; dd < 6; dd++) { const id = tg.idx * 6 + dd; if (r.best[id] < bt) { bt = r.best[id]; bn = id; } }
        const legs = S.pathTo(city, r, bn);
        per[ti].opt.push(bt - t);
        per[ti].greedy.push(greedy(city, origin, tg, t));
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
      const g = P.greedy.filter(Number.isFinite);
      pairs.push({
        origin: origin.name, target: tg.name,
        adaptive, bestFixedMean: bestFixed.mean, bestFixedSd: bestFixed.sd,
        voi: (bestFixed.mean - adaptive) / adaptive,
        candidates: routes.length, near: near.length, distinct: distinct.length,
        sdRatio: Math.max(...sds) / Math.min(...sds),
        greedyRegret: g.length ? (mean(g) - adaptive) / adaptive : Infinity,
        greedyFail: P.greedy.length - g.length,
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
    greedyRegret: q('greedyRegret'),
    greedyFailures: pairs.reduce((s, p) => s + p.greedyFail, 0),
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
  row('greedy regret', d.greedyRegret, pctStr, 'naive "highest tier that gets closer" vs optimal');
  row('distinct near-optimal routes', d.distinctNearOptimal, (x) => fmt(x, 0), `within ${res.opts.nearTol * 100}% of best mean, no shared transfer point`);
  row('σ ratio among those routes', d.sdRatioAmongDistinct, (x) => fmt(x, 1), 'max σ / min σ (1 = all equally risky)');
  row('transfers on best fixed route', d.transfersOnBestRoute, (x) => fmt(x, 0), '');
  if (d.greedyFailures) L.push(`  greedy got stuck ${d.greedyFailures} times`);
  return L.join('\n');
}

module.exports = { analyze, printReport, structure, greedy, evalRoute };

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (k, dflt) => { const i = args.indexOf('--' + k); return i >= 0 ? Number(args[i + 1]) : dflt; };
  const opts = { origins: get('origins', 16), targets: get('targets', 6), times: get('times', 24), seed: get('seed', 1), hubToHub: args.includes('--hubs') };
  const city = S.buildCity(1);
  const t = Date.now();
  const res = analyze(city, opts);
  if (args.includes('--json')) console.log(JSON.stringify({ ...res, decisions: { ...res.decisions } }, (k, v) => (v instanceof Set ? [...v] : v), 2));
  else console.log(printReport(res, `grid skip-list city (seed 1)${opts.hubToHub ? ', hub→hub' : ''}`) + `\n\n(${((Date.now() - t) / 1000).toFixed(1)}s)`);
}
