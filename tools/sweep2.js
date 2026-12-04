#!/usr/bin/env node
// Sweep hub-city *topology* parameters at fixed tier speeds. Usage: node tools/sweep2.js [--majors]
'use strict';
const { buildHubCity } = require('../src/hubcity.js');
const { analyze } = require('./analyze.js');
const majors = process.argv.includes('--majors');
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const seeds = [7, 11, 23, 31];
const tiers = { 1: { pace: 7.5 }, 2: { pace: 4.6, headway: 300 }, 3: { pace: 3.5, headway: 600 } };
const grid = [];
for (const metroShare of [0.6, 0.95]) for (const nMaj of [8, 11]) for (const metroBranch of [0.5, 1]) for (const hubs of [22, 28]) for (const expressMaxLen of [4, 6])
  grid.push({ tiers, metroShare, majors: nMaj, metroBranch, hubs, hubMinDist: hubs > 22 ? 13 : 15, majorMinDist: nMaj > 8 ? 18 : 22, expressMaxLen });
const rows = grid.map((P) => {
  const ds = seeds.map((s) => { const c = buildHubCity(s, P); return { d: analyze(c, { origins: 12, targets: 5, times: 24, majors }).decisions, n: c.stations.length, l: c.lines.length }; });
  const all = (k) => ds.flatMap(({ d }) => d.detail.map((p) => p[k]).filter(Number.isFinite));
  return { P, voi: med(all('voi')), plan: med(all('planRegret')), distinct: mean(all('distinct')), multi: mean(all('distinct').map((x) => (x >= 2 ? 1 : 0))), sdr: mean(all('sdRatio')), trip: med(all('adaptive')) / 60, st: mean(ds.map((x) => x.n)), ln: mean(ds.map((x) => x.l)) };
});
rows.sort((a, b) => (b.multi + b.plan * 3) - (a.multi + a.plan * 3));
console.log(`endpoints: ${majors ? 'major→major' : 'any→hub'}`);
console.log('metro% majors branch hubs xLen | VOI   plan  | distinct ≥2   σratio | trip  stations lines');
for (const r of rows.slice(0, 12)) {
  const P = r.P;
  console.log(`${String(P.metroShare).padStart(5)} ${String(P.majors).padStart(6)} ${String(P.metroBranch).padStart(6)} ${String(P.hubs).padStart(4)} ${String(P.expressMaxLen).padStart(4)} | ${(r.voi * 100).toFixed(1).padStart(4)}% ${(r.plan * 100).toFixed(1).padStart(4)}% | ${r.distinct.toFixed(2).padStart(6)} ${(r.multi * 100).toFixed(0).padStart(4)}% ${r.sdr.toFixed(2).padStart(6)} | ${r.trip.toFixed(1)}m ${r.st.toFixed(0).padStart(6)} ${r.ln.toFixed(0).padStart(5)}`);
}
