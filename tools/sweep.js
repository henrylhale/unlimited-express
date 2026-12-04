#!/usr/bin/env node
// Sweep hub-city tier parameters and rank them by decision metrics, averaged over several city seeds.
// Usage: node tools/sweep.js
'use strict';
const { buildHubCity } = require('../src/hubcity.js');
const { analyze } = require('./analyze.js');

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const seeds = [7, 11, 23];
const grid = [];
for (const lp of [6, 7.5, 9]) for (const mp of [4.6, 6]) for (const xp of [2.4, 3.5, 4.5]) for (const xh of [480, 720]) for (const mh of [240, 360])
  grid.push({ 1: { pace: lp }, 2: { pace: mp, headway: mh }, 3: { pace: xp, headway: xh } });

const rows = grid.map((tiers) => {
  const r = seeds.map((s) => analyze(buildHubCity(s, { tiers }), { origins: 12, targets: 5, times: 24 }).decisions);
  const all = (k) => r.flatMap((d) => d.detail.map((p) => p[k]).filter(Number.isFinite));
  const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  return {
    tiers, voi: med(all('voi')), voiMean: mean(all('voi')), planRegret: med(all('planRegret')),
    distinct: mean(all('distinct')), multi: mean(all('distinct').map((x) => (x >= 2 ? 1 : 0))), sdRatio: mean(all('sdRatio')),
    trip: med(all('adaptive')) / 60,
  };
});
rows.sort((a, b) => (b.planRegret + b.multi * 0.2) - (a.planRegret + a.multi * 0.2));
const f = (x, d = 1) => x.toFixed(d);
console.log('local  metro(pace/hw)  express(pace/hw) | VOI med  mean | plan regret | distinct  ≥2 routes  σ ratio | trip');
for (const r of rows.slice(0, 15)) {
  const t = r.tiers;
  console.log(`${f(t[1].pace).padStart(5)}  ${f(t[2].pace)}/${t[2].headway}       ${f(t[3].pace)}/${t[3].headway}      | ${(r.voi * 100).toFixed(1).padStart(5)}% ${(r.voiMean * 100).toFixed(1).padStart(5)}% | ${(r.planRegret * 100).toFixed(1).padStart(6)}%     | ${f(r.distinct, 2).padStart(5)}    ${(r.multi * 100).toFixed(0).padStart(4)}%     ${f(r.sdRatio, 2)} | ${f(r.trip)}m`);
}
