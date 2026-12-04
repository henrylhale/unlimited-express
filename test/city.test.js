// Run with: node test/city.test.js
const assert = require('assert');
const S = require('../src/city.js');

const city = S.buildCity(1);
const city2 = S.buildCity(1);
assert.strictEqual(city.stations.length, city2.stations.length, 'city is deterministic');
assert.deepStrictEqual(city.stations.map((s) => s.name), city2.stations.map((s) => s.name));

const hubs = city.stations.filter((s) => s.depth >= 3).length;
const grand = city.stations.filter((s) => s.depth === 4).length;
console.log(`city: ${city.stations.length} stations, ${city.lines.length} lines, ${hubs} hubs, ${grand} grand hubs`);
assert.strictEqual(grand, 9);
assert.strictEqual(hubs, 49);

// nextTrain must give the earliest departure at or after t
for (const line of city.lines.slice(0, 30)) {
  for (let dir = 0; dir < 2; dir++) {
    const t = 80000 + Math.random() * 1000;
    const nt = S.nextTrain(line, dir, 2, t);
    assert(nt.dep >= t && nt.dep - line.headway < t, 'nextTrain is the earliest');
    const ts = S.trainState(line, dir, nt.j, nt.arr + 1);
    assert(ts.doorsOpen && ts.i === 2, 'trainState agrees with nextTrain');
  }
}

let rows = [];
const t = Date.now();
for (let seed = 1; seed <= 30; seed++) {
  const run = S.makeRun(city, seed, 'normal');
  const feasible = run.opt.filter((o, b) => o.t <= run.ic.D[b]).length;
  assert(feasible >= 1, 'at least one intercity stop is reachable');
  const bestB = run.opt.reduce((bi, o, b) => (run.ic.D[b] - o.t > run.ic.D[bi] - run.opt[bi].t ? b : bi), 0);
  const legs = S.pathTo(city, run.route, run.opt[bestB].node);
  rows.push({
    seed,
    stops: run.ic.stops.length,
    optMin: ((run.opt[bestB].t - run.t0) / 60).toFixed(1),
    slackS: Math.round(run.ic.D[bestB] - run.opt[bestB].t),
    feasible,
    legs: legs.map((l) => S.TIERS[l.line.tier].short).join('>'),
  });
}
console.table(rows);
console.log(`30 runs generated in ${Date.now() - t} ms`);
console.log('ok');

// ---------------------------------------------------------------------------
// Hub-graph city
// ---------------------------------------------------------------------------
const { buildHubCity } = require('../src/hubcity.js');
const hub = buildHubCity(7), hub2 = buildHubCity(7);
assert.deepStrictEqual(hub.stations.map((s) => s.name), hub2.stations.map((s) => s.name), 'hub city is deterministic');
const transferNonHub = hub.stations.filter((s) => !s.hub && new Set(s.lines.map((e) => e.line.group || e.line.id)).size > 1);
assert.strictEqual(transferNonHub.length, 0, 'transfers only happen at hubs');
for (const line of hub.lines) {
  for (let dir = 0; dir < 2; dir++) {
    const o = line.offs[dir];
    for (let i = 1; i < o.length; i++) assert(o[i] > o[i - 1], 'timetable is increasing');
    const nt = S.nextTrain(line, dir, 1, 83000);
    const ts = S.trainState(line, dir, nt.j, nt.arr + 1);
    assert(ts.doorsOpen && ts.i === 1, 'trainState agrees with nextTrain on uneven lines');
  }
}
let hubOk = 0;
for (let seed = 1; seed <= 20; seed++) {
  const run = S.makeRun(hub, seed, 'normal');
  if (run.opt.some((o, b) => o.t <= run.ic.D[b])) hubOk++;
}
assert.strictEqual(hubOk, 20, 'every hub-city run has a reachable intercity stop');
console.log(`hub city: ${hub.stations.length} stations, ${hub.lines.length} lines, ${hub.stations.filter((s) => s.hub).length} hubs (${hub.stations.filter((s) => s.major).length} major)`);
console.log('hub ok');
