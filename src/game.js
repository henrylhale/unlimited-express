// game.js — player state machine, rendering and UI.
(function () {
  'use strict';
  const S = window.Subway;
  const { IC, DWELL, walkTime, nextTrain, travelIdx, stopAtTravel, trainState, fmtClock, fmtDur, dirLabel } = S;

  const KEYS = '1234567890qwertyuiop';
  // The city is fixed; only the run changes. ?city=grid brings back the original skip-list lattice.
  const cityKind = new URLSearchParams(location.search).get('city') === 'grid' ? 'grid' : 'hub';
  const city = cityKind === 'grid' ? S.buildCity(1) : S.buildHubCity(7);
  const TIERS = city.tiers, TIER_IDS = city.tierIds;
  const B = city.bounds, BW = B.maxX - B.minX, BH = B.maxY - B.minY;

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const settings = { timeScale: 1, difficulty: 'normal', muted: false };
  try { Object.assign(settings, JSON.parse(localStorage.getItem('ue-settings') || '{}')); } catch (e) { /* ignore */ }
  function saveSettings() { try { localStorage.setItem('ue-settings', JSON.stringify(settings)); } catch (e) { /* ignore */ } }
  const FF = 8;            // fast-forward multiplier
  let fastForward = false; // held F key
  let ffLatch = false;     // toggled by the on-screen button; cancelled by the next event
  let run = null;      // from S.makeRun
  let now = 0;         // city seconds
  let P = null;        // player state
  let paused = false;
  let ended = null;    // { won, slack, stop } once over
  let trail = [];      // stations visited, for drawing
  let visible = [];    // platforms currently listed on the boards (for keys/clicks)
  const pfCache = new Map();

  // Player modes:
  //  station : standing at `station`, at depth `depth` (0 = street). `platform` set = waiting there.
  //  walking : moving through `station` from depth `fromDepth` to platform `target`, done at `until`.
  //  train   : aboard train {line, dir, j}; `stopI` is the last stop whose doors opened.

  function newRun(seed) {
    run = S.makeRun(city, seed, settings.difficulty);
    now = run.t0;
    P = { mode: 'station', station: run.start, depth: 0, platform: null, msg: 'You are on the street. Pick a platform to head down.' };
    paused = false; ended = null;
    trail = [{ x: run.start.x, y: run.start.y }];
    const u = new URL(location.href); u.searchParams.set('seed', seed); history.replaceState(null, '', u);
    ffLatch = false;
    document.getElementById('b-pause').textContent = '❚❚';
    resetCamera();
    hideOverlay();
    requestWakeLock();
  }

  // Something happened that deserves attention: stop fast-forwarding, buzz, show the boards.
  function notify(kind) {
    ffLatch = false;
    if (kind === 'doors' || kind === 'end') { try { navigator.vibrate && navigator.vibrate(kind === 'end' ? [60, 60, 60] : 35); } catch (e) { /* ignore */ } }
    if (kind === 'doors' && isNarrow()) {
      const panel = document.getElementById('panel');
      if (panel.scrollTop > 0) panel.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  // ---------------------------------------------------------------------------
  // Platforms
  // ---------------------------------------------------------------------------
  function icStopIndex(s) { return run.ic.stops.indexOf(s); }

  function platformsAt(s) {
    let list = pfCache.get(s);
    if (!list) {
      list = [];
      for (const { line, k } of s.lines) {
        for (let dir = 0; dir < 2; dir++) {
          const i = travelIdx(line, dir, k);
          if (i >= line.stops.length - 1) continue; // terminal in this direction
          list.push({ kind: 'line', line, dir, i, depth: line.tier });
        }
      }
      list.sort((a, b) => b.line.tier - a.line.tier || (a.line.orient < b.line.orient ? -1 : a.line.orient > b.line.orient ? 1 : 0) || a.dir - b.dir);
      pfCache.set(s, list);
    }
    const b = icStopIndex(s);
    return b >= 0 ? [{ kind: 'ic', stop: b, depth: city.icDepth }, ...list] : list;
  }

  function samePf(a, b) {
    if (!a || !b || a.kind !== b.kind) return false;
    return a.kind === 'ic' ? a.stop === b.stop : a.line === b.line && a.dir === b.dir;
  }

  function pfName(p) {
    if (p.kind === 'ic') return 'Intercity';
    return TIERS[p.line.tier].name + ' · ' + p.line.name;
  }
  function pfDir(p) {
    if (p.kind === 'ic') return 'out of the city';
    const term = stopAtTravel(p.line, p.dir, p.line.stops.length - 1);
    const d = dirLabel(p.line, p.dir);
    return (d ? d + ' ' : '') + 'to ' + term.name;
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------
  function currentDepth() {
    if (P.mode === 'train') return P.train.line.tier;
    return P.depth;
  }

  function choose(p) {
    if (!run || ended || paused || !p) return;
    if (P.mode === 'walking') return;
    if (P.mode === 'train') {
      const ts = trainState(P.train.line, P.train.dir, P.train.j, now);
      if (!ts.doorsOpen) return;
      if (p.kind === 'line' && p.line === P.train.line && p.dir === P.train.dir) return; // that's this train
      startWalk(P.station, P.train.line.tier, p, 'Stepped off.');
      return;
    }
    if (samePf(p, P.platform)) return;
    startWalk(P.station, P.depth, p);
  }

  function startWalk(station, fromDepth, target, msg) {
    const dur = walkTime(fromDepth, target.depth);
    P = { mode: 'walking', station, fromDepth, target, until: now + dur, started: now, msg: msg || '' };
  }

  // ---------------------------------------------------------------------------
  // Simulation step (called in small city-time increments)
  // ---------------------------------------------------------------------------
  function step() {
    if (P.mode === 'walking' && now >= P.until) {
      P = { mode: 'station', station: P.station, depth: P.target.depth, platform: P.target, arrivedAt: now, msg: '' };
      notify('arrived');
      if (P.platform.kind === 'ic') {
        const D = run.ic.D[P.platform.stop];
        if (now > D) P.msg = 'The Intercity already left this station ' + fmtDur(now - D) + ' ago.';
      }
    }

    if (P.mode === 'station' && P.platform) {
      const pf = P.platform;
      if (pf.kind === 'line') {
        const nt = nextTrain(pf.line, pf.dir, pf.i, now);
        if (nt.arr <= now) {
          P = { mode: 'train', station: P.station, train: { line: pf.line, dir: pf.dir, j: nt.j }, stopI: pf.i, warned: false, msg: '' };
          notify('boarded');
        }
      } else {
        const D = run.ic.D[pf.stop];
        if (now >= D - IC.dwell && now <= D) return finish(true, D - P.arrivedAt, pf.stop);
      }
    }

    if (P.mode === 'train') {
      const { line, dir, j } = P.train;
      const ts = trainState(line, dir, j, now);
      if (ts.ended) {
        const s = stopAtTravel(line, dir, line.stops.length - 1);
        P = { mode: 'station', station: s, depth: line.tier, platform: null, msg: 'End of the line. Everyone off.' };
        chime([520, 390]);
        notify('doors');
      } else if (ts.doorsOpen) {
        if (ts.i !== P.stopI) {
          P.stopI = ts.i; P.warned = false;
          P.station = stopAtTravel(line, dir, ts.i);
          trail.push({ x: P.station.x, y: P.station.y });
          chime([660, 880]);
          notify('doors');
        }
        if (!P.warned && ts.doorsLeft < Math.max(4, effectiveScale() * 1.0)) { P.warned = true; chime([880, 660, 520]); }
      } else {
        P.station = null;
      }
    }

    const last = run.ic.D[run.ic.D.length - 1];
    if (now > last) finish(false);
  }

  function finish(won, slack, stop) {
    if (ended) return;
    ended = { won, slack, stop };
    if (won) {
      const s = run.ic.stops[stop];
      trail.push({ x: s.x, y: s.y });
      chime([523, 659, 784, 1047]);
    } else chime([392, 330, 262]);
    notify('end');
    showEnd();
  }

  // ---------------------------------------------------------------------------
  // Audio
  // ---------------------------------------------------------------------------
  let actx = null;
  function chime(freqs) {
    if (settings.muted) return;
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const t = actx.currentTime, d = 0.11;
      freqs.forEach((f, ix) => {
        const o = actx.createOscillator(), g = actx.createGain();
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t + ix * d);
        g.gain.exponentialRampToValueAtTime(0.12, t + ix * d + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t + ix * d + d + 0.05);
        o.connect(g).connect(actx.destination);
        o.start(t + ix * d); o.stop(t + ix * d + d + 0.08);
      });
    } catch (e) { /* no audio */ }
  }

  // iOS only plays audio from a context created/resumed inside a user gesture.
  function unlockAudio() {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      if (actx.state === 'suspended') actx.resume();
    } catch (e) { /* no audio */ }
  }

  // Keep the phone screen on during a run.
  let wakeLock = null;
  async function requestWakeLock() {
    try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Map: camera, rendering, gestures
  // ---------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const canvas = $('map');
  const ctx = canvas.getContext('2d');
  const tooltip = $('tooltip');
  const staticLayer = document.createElement('canvas');
  let staticKey = '';
  const view = { u: 10, ox: 0, oy: 0, w: 0, h: 0, dpr: 1 };
  const cam = { z: 1, cx: B.minX + BW / 2, cy: B.minY + BH / 2, follow: false };
  let fitU = 10;
  let hover = null;    // station under the mouse
  let pinned = null;   // station tapped on a touch screen
  const ZMAX = 9;

  const isNarrow = () => window.innerWidth < 760;

  function layout() {
    const r = canvas.getBoundingClientRect();
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(r.width * dpr)); canvas.height = Math.max(1, Math.round(r.height * dpr));
    staticLayer.width = canvas.width; staticLayer.height = canvas.height;
    const pad = r.width < 500 ? 12 : 34;
    fitU = Math.max(1, Math.min((r.width - 2 * pad) / BW, (r.height - 2 * pad) / BH));
    view.w = r.width; view.h = r.height; view.dpr = dpr;
    staticKey = '';
    applyCam();
  }

  function applyCam() {
    cam.z = Math.min(ZMAX, Math.max(1, cam.z));
    const u = fitU * cam.z;
    const m = Math.max(BW, BH) * 0.04;
    const clampC = (c, half, lo, len) => (half * 2 >= len + 2 * m ? lo + len / 2 : Math.min(Math.max(c, lo + half - m), lo + len - half + m));
    cam.cx = clampC(cam.cx, view.w / 2 / u, B.minX, BW);
    cam.cy = clampC(cam.cy, view.h / 2 / u, B.minY, BH);
    view.u = u; view.ox = view.w / 2 - cam.cx * u; view.oy = view.h / 2 - cam.cy * u;
    $('b-follow').classList.toggle('on', cam.follow);
  }

  function resetCamera() {
    if (isNarrow()) {
      cam.z = cityKind === 'grid' ? 2.6 : 2.0; cam.follow = true;
      const g = playerGrid(); if (g) { cam.cx = g.x; cam.cy = g.y; }
    } else { cam.z = 1; cam.follow = false; cam.cx = B.minX + BW / 2; cam.cy = B.minY + BH / 2; }
    applyCam();
  }

  // zoom by factor f keeping screen point (sx, sy) fixed
  function zoomAt(f, sx, sy) {
    const gx = (sx - view.ox) / view.u, gy = (sy - view.oy) / view.u;
    cam.z *= f; cam.z = Math.min(ZMAX, Math.max(1, cam.z));
    const u = fitU * cam.z;
    cam.cx = gx - (sx - view.w / 2) / u; cam.cy = gy - (sy - view.h / 2) / u;
    applyCam();
  }

  const X = (x) => view.ox + x * view.u;
  const Y = (y) => view.oy + y * view.u;
  const onScreen = (x, y, m) => x > -m && y > -m && x < view.w + m && y < view.h + m;

  // Lines are polylines through their stops, pushed sideways into their lane so that
  // lines sharing a corridor sit side by side.
  const laneGap = () => Math.min(6, Math.max(1.6, view.u * (cityKind === 'grid' ? 0.2 : 0.42)));
  function stopPt(line, k) {
    const s = line.stops[k], n = line.normals[k], o = line.lane * laneGap();
    return [X(s.x) + n[0] * o, Y(s.y) + n[1] * o];
  }
  // point at fraction f between line stops k and k+1 (line order)
  function linePt(line, k, f) {
    const a = stopPt(line, k);
    if (!f || k >= line.stops.length - 1) return a;
    const b = stopPt(line, k + 1);
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }
  function tracePath(c, line, k1, k2) {
    const lo = Math.min(k1, k2), hi = Math.max(k1, k2);
    for (let k = lo; k <= hi; k++) { const [x, y] = stopPt(line, k); if (k === lo) c.moveTo(x, y); else c.lineTo(x, y); }
  }
  const lineW = (t) => TIERS[t].width * Math.min(2.2, Math.max(1, view.u / 14));

  function drawStatic() {
    const c = staticLayer.getContext('2d');
    c.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    c.fillStyle = '#0b0e14'; c.fillRect(0, 0, view.w, view.h);

    // district grid
    if (cityKind === 'grid') {
      const G = city.GRID;
      c.strokeStyle = '#141a24'; c.lineWidth = 1; c.beginPath();
      for (let i = 0; i <= G; i += 9) { c.moveTo(X(i), Y(0)); c.lineTo(X(i), Y(G)); c.moveTo(X(0), Y(i)); c.lineTo(X(G), Y(i)); }
      c.stroke();
    }

    // lines, lowest tier first, one path per tier
    for (const t of TIER_IDS) {
      c.strokeStyle = TIERS[t].color; c.lineWidth = lineW(t); c.globalAlpha = t === 1 ? 0.75 : 0.9;
      c.beginPath();
      c.lineJoin = 'round';
      for (const line of city.lines) if (line.tier === t) tracePath(c, line, 0, line.stops.length - 1);
      c.stroke();
    }
    c.globalAlpha = 1;

    // stations, batched by kind and culled to the screen
    const u = view.u, grid = cityKind === 'grid';
    const r2 = Math.max(2, Math.min(5, u * (grid ? 0.22 : 0.3)));
    const r3 = Math.max(3.5, Math.min(9, u * (grid ? 0.42 : 0.6)));
    const r4 = Math.max(5, Math.min(13, u * (grid ? 0.62 : 0.85)));
    const services = (s) => new Set(s.lines.map((e) => e.line.group || e.line.id)).size;
    const minor = [], xfer = [], hubs = [], majors = [];
    for (const s of city.stations) {
      const x = X(s.x), y = Y(s.y);
      if (!onScreen(x, y, 20)) continue;
      if (s.major) majors.push(x, y, s.depth);
      else if (s.hub) hubs.push(x, y, s.depth);
      else if (services(s) >= 2) xfer.push(x, y, s.depth);
      else if (!grid || u >= 10) minor.push(x, y, s.depth);
    }
    const q = grid ? (u >= 10 ? 1.4 : 1) : Math.max(1.4, Math.min(3, u * 0.22));
    for (let i = 0; i < minor.length; i += 3) {
      c.fillStyle = grid ? '#6a7484' : TIERS[minor[i + 2]].color;
      c.beginPath(); c.arc(minor[i], minor[i + 1], q, 0, Math.PI * 2); c.fill();
    }
    for (let i = 0; i < xfer.length; i += 3) {
      const r = grid && xfer[i + 2] === 1 ? 1 : r2;
      c.fillStyle = '#0b0e14'; c.fillRect(xfer[i] - r, xfer[i + 1] - r, 2 * r, 2 * r);
      c.strokeStyle = TIERS[xfer[i + 2]].color; c.lineWidth = 1.2; c.strokeRect(xfer[i] - r, xfer[i + 1] - r, 2 * r, 2 * r);
    }
    const ring = (x, y, r, color, w, dot) => {
      c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fillStyle = '#0b0e14'; c.fill();
      c.strokeStyle = color; c.lineWidth = w; c.stroke();
      if (dot) { c.beginPath(); c.arc(x, y, r * 0.45, 0, Math.PI * 2); c.fillStyle = color; c.fill(); }
    };
    for (let i = 0; i < hubs.length; i += 3) ring(hubs[i], hubs[i + 1], r3, TIERS[hubs[i + 2]].color, 1.8, false);
    for (let i = 0; i < majors.length; i += 3) ring(majors[i], majors[i + 1], r4, TIERS[majors[i + 2]].color, 2.5, true);

    // hub names: major hubs always, other hubs when zoomed in
    c.font = '600 10.5px system-ui, sans-serif'; c.textAlign = 'left'; c.textBaseline = 'top';
    for (const s of city.stations) {
      if (!s.hub || (!s.major && u < (grid ? 16 : 9))) continue;
      const x = X(s.x), y = Y(s.y);
      if (!onScreen(x, y, -4)) continue; // never pin an off-screen hub's name to the edge
      label(c, s.name, x + (s.major ? r4 : r3) + 3, y + 4, s.major ? '#ffd2b0' : '#c9d2de');
    }
  }

  // street / avenue names pinned to the edges of the view
  function drawAxisLabels(c) {
    c.font = '10px ui-monospace, Menlo, monospace'; c.textBaseline = 'middle'; c.textAlign = 'left';
    const step = view.u >= 16 ? 3 : 9;
    if (!city.streets) return;
    for (let y = 0; y <= city.GRID; y += step) {
      const sy = Y(y); if (sy < 22 || sy > view.h - 6) continue;
      const txt = city.streets[y], w = c.measureText(txt).width;
      const x = Math.max(4, X(0) - w - 10);
      if (x + w > view.w) continue;
      c.fillStyle = 'rgba(11,14,20,.75)'; c.fillRect(x - 2, sy - 7, w + 4, 14);
      c.fillStyle = '#7d8696'; c.fillText(txt, x, sy);
    }
    c.textAlign = 'center';
    for (let x = 0; x <= city.GRID; x += step) {
      const sx = X(x); if (sx < 30 || sx > view.w - 20) continue;
      const txt = city.avenues[x], w = c.measureText(txt).width;
      const y = Math.max(10, Y(0) - 12);
      c.fillStyle = 'rgba(11,14,20,.75)'; c.fillRect(sx - w / 2 - 2, y - 7, w + 4, 14);
      c.fillStyle = '#7d8696'; c.fillText(txt, sx, y);
    }
  }

  function label(c, text, x, y, color) {
    const w = c.measureText(text).width;
    x = Math.max(2, Math.min(x, view.w - w - 4));
    y = Math.max(2, Math.min(y, view.h - 16));
    c.fillStyle = 'rgba(11,14,20,.8)'; c.fillRect(x - 2, y - 1, w + 4, 14);
    c.fillStyle = color; c.fillText(text, x, y);
  }

  // Player position in grid units (plus the line to offset into, if riding).
  function playerGrid() {
    if (!P) return null;
    if (P.mode === 'train') {
      const { line, dir, j } = P.train;
      const ts = trainState(line, dir, j, now);
      const a = stopAtTravel(line, dir, ts.i);
      const b = ts.i < line.stops.length - 1 ? stopAtTravel(line, dir, ts.i + 1) : a;
      // same position in line order, for drawing in the line's lane
      const n = line.stops.length;
      const k = dir === 0 ? ts.i : (ts.i < n - 1 ? n - 2 - ts.i : 0);
      const f = dir === 0 ? ts.frac : (ts.i < n - 1 ? 1 - ts.frac : 0);
      return { x: a.x + (b.x - a.x) * ts.frac, y: a.y + (b.y - a.y) * ts.frac, line, k, f };
    }
    return { x: P.station.x, y: P.station.y };
  }
  function playerPoint() {
    const g = playerGrid();
    if (!g) return null;
    return g.line ? linePt(g.line, g.k, g.f) : [X(g.x), Y(g.y)];
  }

  function render() {
    if (run && cam.follow) {
      const g = playerGrid();
      if (g) { cam.cx += (g.x - cam.cx) * 0.12; cam.cy += (g.y - cam.cy) * 0.12; applyCam(); }
    }
    const key = view.u.toFixed(3) + ',' + view.ox.toFixed(2) + ',' + view.oy.toFixed(2) + ',' + view.w + ',' + view.h;
    if (key !== staticKey) { drawStatic(); staticKey = key; }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(staticLayer, 0, 0);
    ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    if (!run) return;

    // highlight the line you're riding / waiting for
    const hl = P.mode === 'train' ? P.train.line
      : (P.mode === 'station' && P.platform && P.platform.kind === 'line') ? P.platform.line
        : (P.mode === 'walking' && P.target.kind === 'line') ? P.target.line : null;
    if (hl) {
      const n = hl.stops.length - 1;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#ffffff'; ctx.globalAlpha = 0.35; ctx.lineWidth = lineW(hl.tier) + 4;
      ctx.beginPath(); tracePath(ctx, hl, 0, n); ctx.stroke(); ctx.globalAlpha = 1;
      ctx.strokeStyle = TIERS[hl.tier].color; ctx.lineWidth = lineW(hl.tier) + 1;
      ctx.beginPath(); tracePath(ctx, hl, 0, n); ctx.stroke();
    }

    // optimal route (after the run)
    if (ended) drawOptimal();

    // intercity tunnel
    const { stops, D, entry, exit } = run.ic;
    ctx.setLineDash([7, 5]); ctx.strokeStyle = IC.color; ctx.lineWidth = 2.2; ctx.globalAlpha = 0.85;
    ctx.beginPath(); ctx.moveTo(X(entry.x), Y(entry.y));
    for (const s of stops) ctx.lineTo(X(s.x), Y(s.y));
    ctx.lineTo(X(exit.x), Y(exit.y)); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
    ctx.font = '600 11px ui-monospace, Menlo, monospace'; ctx.textBaseline = 'top'; ctx.textAlign = 'left';
    stops.forEach((s, b) => {
      const gone = now > D[b];
      const x = X(s.x), y = Y(s.y);
      ctx.strokeStyle = gone ? '#5a5232' : IC.color; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(x, y, Math.max(8, Math.min(18, view.u * 0.9)), 0, Math.PI * 2); ctx.stroke();
      if (onScreen(x, y, 40)) label(ctx, (b + 1) + ' · ' + s.name + ' · ' + fmtClock(D[b]), x + 12, y - 22, gone ? '#6b6440' : IC.color);
      else edgeMarker(x, y, String(b + 1), gone ? '#6b6440' : IC.color);
    });
    const icp = S.icPosition(run, now);
    if (icp.state !== 'gone') {
      const x = X(icp.x), y = Y(icp.y);
      ctx.fillStyle = IC.color; ctx.strokeStyle = '#0b0e14'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x, y - 8); ctx.lineTo(x + 8, y); ctx.lineTo(x, y + 8); ctx.lineTo(x - 8, y); ctx.closePath();
      ctx.fill(); ctx.stroke();
    }

    // start marker
    ctx.fillStyle = '#ffffff'; ctx.font = '600 10px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
    ctx.fillText('START', X(run.start.x), Y(run.start.y) - 8);

    // trail
    const pp = playerPoint();
    ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 1.5; ctx.setLineDash([2, 3]);
    ctx.beginPath(); trail.forEach((p, ix) => (ix ? ctx.lineTo(X(p.x), Y(p.y)) : ctx.moveTo(X(p.x), Y(p.y))));
    if (pp && !ended) ctx.lineTo(pp[0], pp[1]);
    ctx.stroke(); ctx.setLineDash([]);

    // player
    if (pp) {
      const pulse = 4 + 2 * Math.sin(performance.now() / 180);
      ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(pp[0], pp[1], 5, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.6)'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(pp[0], pp[1], 5 + pulse, 0, Math.PI * 2); ctx.stroke();
      if (!onScreen(pp[0], pp[1], 0)) edgeMarker(pp[0], pp[1], 'you', '#ffffff');
    }

    // hover / tapped ring
    const ring = pinned || hover;
    if (ring) {
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(X(ring.x), Y(ring.y), Math.max(7, Math.min(16, view.u * 0.7)), 0, Math.PI * 2); ctx.stroke();
    }

    drawAxisLabels(ctx);
  }

  // A small arrow on the edge of the map pointing at something off-screen.
  function edgeMarker(x, y, text, color) {
    // keep clear of the map buttons on the right
    const L = 16, R = view.w - 56, T = 16, B = view.h - 16;
    const cx = (L + R) / 2, cy = (T + B) / 2;
    const dx = x - cx, dy = y - cy;
    const s = Math.min((R - L) / 2 / Math.abs(dx || 1e-6), (B - T) / 2 / Math.abs(dy || 1e-6));
    const ex = cx + dx * s, ey = cy + dy * s;
    const ang = Math.atan2(dy, dx);
    ctx.save(); ctx.translate(ex, ey); ctx.rotate(ang);
    ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(8, 0); ctx.lineTo(-4, -6); ctx.lineTo(-4, 6); ctx.closePath(); ctx.fill();
    ctx.restore();
    ctx.font = '600 10px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const tx = ex - Math.cos(ang) * 14, ty = ey - Math.sin(ang) * 14;
    ctx.fillStyle = 'rgba(11,14,20,.85)'; const w = ctx.measureText(text).width; ctx.fillRect(tx - w / 2 - 3, ty - 7, w + 6, 14);
    ctx.fillStyle = color; ctx.fillText(text, tx, ty);
  }

  function bestStop() {
    let best = -1, bs = -Infinity;
    run.opt.forEach((o, b) => { const sl = run.ic.D[b] - o.t; if (sl > bs) { bs = sl; best = b; } });
    return best;
  }

  function drawOptimal() {
    const legs = S.pathTo(city, run.route, run.opt[bestStop()].node);
    ctx.lineWidth = 5; ctx.globalAlpha = 0.5; ctx.lineCap = 'round';
    for (const L of legs) {
      ctx.strokeStyle = TIERS[L.line.tier].color;
      ctx.beginPath(); tracePath(ctx, L.line, L.line.stops.indexOf(L.from), L.line.stops.indexOf(L.to)); ctx.stroke();
    }
    ctx.globalAlpha = 1; ctx.lineCap = 'butt';
  }

  function stationNear(mx, my, radius) {
    let best = null, bd = radius;
    for (const s of city.stations) {
      const d = Math.hypot(X(s.x) - mx, Y(s.y) - my);
      if (d <= bd) { bd = d; best = s; }
    }
    return best;
  }

  function showTip(s, mx, my) {
    if (!s) { tooltip.hidden = true; return; }
    const ic = run ? icStopIndex(s) : -1;
    const lines = s.lines.map(({ line }) => `<div><span class="chip" style="background:${TIERS[line.tier].color}">${TIERS[line.tier].short}</span> ${TIERS[line.tier].name} · ${line.name}</div>`);
    tooltip.innerHTML = `<div class="nm">${s.name}</div>${lines.join('')}` +
      (ic >= 0 ? `<div style="color:${IC.color};margin-top:3px">Intercity stop ${ic + 1} · departs ${fmtClock(run.ic.D[ic])}</div>` : '');
    tooltip.hidden = false;
    const tw = tooltip.offsetWidth, th = tooltip.offsetHeight;
    let tx = mx + 14, ty = my + 14;
    if (tx + tw > view.w - 6) tx = Math.max(6, mx - tw - 14);
    if (ty + th > view.h - 6) ty = Math.max(6, my - th - 14);
    tooltip.style.left = tx + 'px'; tooltip.style.top = ty + 'px';
  }

  // Gestures: one finger pans, two fingers pinch, a tap inspects a station. Mouse: drag, wheel, hover.
  const ptrs = new Map();
  let gesture = null;
  const rel = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  function startPan(p) { gesture = { type: 'pan', sx: p.x, sy: p.y, cx: cam.cx, cy: cam.cy, moved: false, t: performance.now() }; }
  function startPinch() {
    const [a, b] = [...ptrs.values()];
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    gesture = { type: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y) || 1, z: cam.z, gx: (mid.x - view.ox) / view.u, gy: (mid.y - view.oy) / view.u, moved: true };
  }
  canvas.addEventListener('pointerdown', (e) => {
    unlockAudio();
    canvas.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, rel(e));
    if (ptrs.size === 1) startPan(rel(e));
    else if (ptrs.size === 2) startPinch();
  });
  canvas.addEventListener('pointermove', (e) => {
    const p = rel(e);
    if (!ptrs.has(e.pointerId)) {
      if (e.pointerType === 'mouse' && !pinned) { hover = stationNear(p.x, p.y, Math.max(8, view.u * 0.7)); showTip(hover, p.x, p.y); }
      return;
    }
    ptrs.set(e.pointerId, p);
    if (!gesture) return;
    if (gesture.type === 'pan') {
      const dx = p.x - gesture.sx, dy = p.y - gesture.sy;
      if (!gesture.moved && Math.hypot(dx, dy) < 8) return;
      gesture.moved = true; cam.follow = false;
      cam.cx = gesture.cx - dx / view.u; cam.cy = gesture.cy - dy / view.u; applyCam();
    } else if (gesture.type === 'pinch' && ptrs.size >= 2) {
      const [a, b] = [...ptrs.values()];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      cam.z = Math.min(ZMAX, Math.max(1, gesture.z * Math.hypot(a.x - b.x, a.y - b.y) / gesture.d));
      const u = fitU * cam.z;
      cam.cx = gesture.gx - (mid.x - view.w / 2) / u; cam.cy = gesture.gy - (mid.y - view.h / 2) / u;
      applyCam();
    }
  });
  function endPointer(e, cancelled) {
    if (!ptrs.has(e.pointerId)) return;
    const p = rel(e);
    ptrs.delete(e.pointerId);
    if (!cancelled && gesture && gesture.type === 'pan' && !gesture.moved && ptrs.size === 0) {
      const s = stationNear(p.x, p.y, Math.max(e.pointerType === 'mouse' ? 8 : 18, view.u * 0.7));
      pinned = s && s !== pinned ? s : null; hover = null;
      showTip(pinned, p.x, p.y);
    }
    if (ptrs.size === 1) { startPan([...ptrs.values()][0]); gesture.moved = true; }
    else if (ptrs.size === 0) gesture = null;
  }
  canvas.addEventListener('pointerup', (e) => endPointer(e, false));
  canvas.addEventListener('pointercancel', (e) => endPointer(e, true));
  canvas.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !pinned) { hover = null; tooltip.hidden = true; } });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = rel(e);
    zoomAt(Math.exp(-e.deltaY * 0.0015), p.x, p.y);
  }, { passive: false });

  $('b-follow').onclick = () => { cam.follow = !cam.follow; if (cam.follow && cam.z < 2) cam.z = isNarrow() ? 2.6 : 2.2; applyCam(); };
  $('b-fit').onclick = () => { cam.follow = false; cam.z = 1; applyCam(); };
  $('b-zin').onclick = () => zoomAt(1.5, view.w / 2, view.h / 2);
  $('b-zout').onclick = () => zoomAt(1 / 1.5, view.w / 2, view.h / 2);
  $('b-legend').onclick = () => $('legend').classList.toggle('show');

  // ---------------------------------------------------------------------------
  // Panel
  // ---------------------------------------------------------------------------
  const pips = (s) => `<span class="pips">${s.tiers.map((t) => `<span class="pip" style="background:${TIERS[t].color}" title="${TIERS[t].name}"></span>`).join('')}</span>`;
  const chip = (t) => `<span class="chip" style="background:${TIERS[t].color}">${TIERS[t].short}</span>`;
  function setHTML(el, html) { if (el._html !== html) { el.innerHTML = html; el._html = html; } }

  function renderPanel() {
    if (!run) return;
    $('clock').textContent = fmtClock(now);
    const last = run.ic.D[run.ic.D.length - 1];
    $('deadline').textContent = fmtDur(Math.max(0, last - now));
    $('deadline').classList.toggle('urgent', last - now < 120);
    const ff = fastForward || ffLatch;
    $('b-ff').classList.toggle('on', ff);
    $('b-ff').textContent = ff ? '▸▸ ' + effectiveScale() + '×' : '▸▸';

    renderStatus();
    renderBoards();
    renderStrip();
    renderIC();
  }

  function renderStatus() {
    let big = '', sub = '', bar = '';
    if (P.mode === 'train') {
      const { line, dir, j } = P.train;
      const ts = trainState(line, dir, j, now);
      const dl = dirLabel(line, dir);
      big = `${chip(line.tier)} ${TIERS[line.tier].name} · ${line.name} <span class="dir">${dl ? dl + 'bound' : 'to ' + stopAtTravel(line, dir, line.stops.length - 1).name}</span>`;
      if (ts.doorsOpen) {
        const s = stopAtTravel(line, dir, ts.i);
        sub = `Doors open at <b>${s.name}</b>. Closing in ${fmtDur(ts.doorsLeft)}. Tap a platform to get off, or stay on.`;
        const f = Math.max(0, ts.doorsLeft / DWELL);
        bar = `<div class="doorbar ${f < 0.35 ? 'closing' : ''}"><div style="width:${(f * 100).toFixed(1)}%"></div></div>`;
      } else {
        const nx = stopAtTravel(line, dir, ts.i + 1);
        const eta = S.trainArr(line, dir, j, ts.i + 1) - now;
        sub = `Next: <b>${nx.name}</b> in ${fmtDur(eta)}.`;
      }
    } else if (P.mode === 'walking') {
      const f = (now - P.started) / (P.until - P.started);
      big = `Walking to ${P.target.kind === 'ic' ? '<span style="color:var(--gold)">the Intercity platform</span>' : chip(P.target.line.tier) + ' ' + pfName(P.target)}`;
      sub = `${P.station.name} · ${depthName(P.fromDepth)} → ${depthName(P.target.depth)} · ${fmtDur(P.until - now)} left`;
      bar = `<div class="doorbar"><div style="width:${(f * 100).toFixed(1)}%;background:#8fa3c0"></div></div>`;
    } else {
      big = P.station.name;
      if (P.platform) {
        sub = P.platform.kind === 'ic'
          ? `On the Intercity platform (depth ${city.icDepth}). Departs ${fmtClock(run.ic.D[P.platform.stop])}.`
          : `On the ${pfName(P.platform)} platform, ${pfDir(P.platform)}. You'll board the next train.`;
      } else sub = depthName(P.depth) + '.';
    }
    setHTML($('status'), `<div class="big">${big}</div><div class="sub">${sub}</div>${bar}${P.msg ? `<div class="msg">${P.msg}</div>` : ''}`);
  }

  function depthName(d) { return d === 0 ? 'street level' : d === city.icDepth ? 'Intercity level' : TIERS[d].name + ' level'; }

  function renderStrip() {
    if (P.mode !== 'train') { setHTML($('strip'), ''); return; }
    const { line, dir, j } = P.train;
    const ts = trainState(line, dir, j, now);
    const n = line.stops.length;
    const items = [];
    for (let i = ts.i + 1; i < n && items.length < 9; i++) {
      const s = stopAtTravel(line, dir, i);
      const eta = S.trainArr(line, dir, j, i) - now;
      const ic = icStopIndex(s);
      items.push(`<li class="${s.hub ? 'hub' : ''}"><span class="eta">${fmtDur(eta)}</span><span class="nm">${s.name}${ic >= 0 ? ` <span class="ic">◆ Intercity ${ic + 1}</span>` : ''}</span>${pips(s)}</li>`);
    }
    const term = stopAtTravel(line, dir, n - 1);
    setHTML($('strip'), `<h3>In-car map · to ${term.name} · ${n - 1 - ts.i} stops left</h3><ul class="stops">${items.join('')}</ul>`);
  }

  function renderBoards() {
    visible = [];
    let station = null, fromDepth = 0, exclude = null;
    if (P.mode === 'train') {
      const ts = trainState(P.train.line, P.train.dir, P.train.j, now);
      if (ts.doorsOpen) { station = P.station; fromDepth = P.train.line.tier; exclude = { kind: 'line', line: P.train.line, dir: P.train.dir }; }
    } else {
      station = P.station; fromDepth = P.mode === 'walking' ? P.fromDepth : P.depth;
    }
    if (!station) {
      setHTML($('boards'), "<div class=\"hint\">Between stations. The countdown boards show again when the doors open.</div>");
      return;
    }
    const pfs = platformsAt(station);
    const rows = [];
    pfs.forEach((p) => {
      const self = exclude && samePf(p, exclude);
      const cur = (P.mode === 'station' && samePf(p, P.platform)) || (P.mode === 'walking' && samePf(p, P.target));
      const walk = cur || self ? 0 : walkTime(fromDepth, p.depth);
      const ready = now + walk;
      let times;
      if (p.kind === 'ic') {
        const D = run.ic.D[p.stop];
        const arr = D - IC.dwell;
        times = now > D ? '<span class="miss">departed</span>'
          : now >= arr ? `<span class="now">boarding ${fmtDur(D - now)}</span>`
            : `in ${fmtDur(arr - now)}`;
        if (ready > D && now <= D) times = `<span class="miss">${times.replace(/<[^>]+>/g, '')}</span>`;
      } else {
        const a = nextTrain(p.line, p.dir, p.i, now);
        const b = { arr: a.arr + p.line.headway, dep: a.dep + p.line.headway };
        const fmt = (t) => {
          const txt = t.arr <= now ? `<span class="now">now ${fmtDur(t.dep - now)}</span>` : fmtDur(t.arr - now);
          return ready > t.dep ? `<span class="miss">${txt.replace(/<[^>]+>/g, '')}</span>` : txt;
        };
        times = fmt(a) + '<br>' + fmt(b);
      }
      const ix = self ? -1 : visible.length;
      if (!self) visible.push(p);
      const key = ix >= 0 && ix < KEYS.length ? KEYS[ix].toUpperCase() : '';
      const icon = p.kind === 'ic' ? `<span class="chip" style="background:${IC.color}">IC</span>` : chip(p.line.tier);
      rows.push(`<tr data-ix="${ix}" class="${p.kind === 'ic' ? 'icrow' : ''} ${cur ? 'current' : ''} ${self ? 'disabled' : ''}">
        <td class="key">${key}</td><td class="ico">${icon}</td>
        <td class="nmcell">${pfName(p)}${self ? ' <i>(this train)</i>' : ''}<div class="dir">${pfDir(p)}</div></td>
        <td class="times">${times}</td><td class="walk">${cur ? 'here' : self ? '' : '🚶' + fmtDur(walk)}</td></tr>`);
    });
    setHTML($('boards'), `<h3>Countdown boards · ${station.name}</h3><table class="board">${rows.join('')}</table>`);
  }

  function renderIC() {
    const { stops, D } = run.ic;
    const icp = S.icPosition(run, now);
    const rows = stops.map((s, b) => {
      const gone = now > D[b];
      const here = icp.state === 'at' && icp.at === b;
      return `<tr class="${gone ? 'gone' : ''} ${here ? 'here' : ''}"><td>${b + 1}</td><td>${s.name}${here ? ' ◆' : ''}</td>
        <td class="t">${fmtClock(D[b])}</td><td class="c">${gone ? '' : fmtDur(D[b] - now)}</td></tr>`;
    });
    setHTML($('ictable'), `<h3 style="color:var(--gold)">Intercity · last train out · pocket timetable</h3><table class="ictab">${rows.join('')}</table>`);
  }

  // Board rows act on a tap (press and release without scrolling), so scrolling the panel never picks a platform.
  let boardPress = null;
  $('boards').addEventListener('pointerdown', (e) => {
    unlockAudio();
    const tr = e.target.closest('tr[data-ix]');
    const ix = tr ? +tr.dataset.ix : -1;
    boardPress = ix >= 0 && visible[ix] ? { p: visible[ix], x: e.clientX, y: e.clientY, tr } : null;
    if (boardPress) tr.classList.add('pressed');
  });
  $('boards').addEventListener('pointermove', (e) => {
    if (boardPress && Math.hypot(e.clientX - boardPress.x, e.clientY - boardPress.y) > 12) { boardPress.tr.classList.remove('pressed'); boardPress = null; }
  });
  $('boards').addEventListener('pointercancel', () => { if (boardPress) boardPress.tr.classList.remove('pressed'); boardPress = null; });
  $('boards').addEventListener('pointerup', (e) => {
    if (!boardPress) return;
    const b = boardPress; boardPress = null; b.tr.classList.remove('pressed');
    if (Math.hypot(e.clientX - b.x, e.clientY - b.y) > 12) return;
    const p = visible.find((v) => samePf(v, b.p));
    if (p) choose(p);
  });

  // ---------------------------------------------------------------------------
  // Overlays
  // ---------------------------------------------------------------------------
  const overlay = $('overlay');
  function hideOverlay() { overlay.hidden = true; overlay.innerHTML = ''; }

  function settingsRow(seed) {
    return `<div class="row">
      <label>Slack <select id="o-diff">
        ${['relaxed', 'normal', 'tight'].map((d) => `<option ${settings.difficulty === d ? 'selected' : ''}>${d}</option>`).join('')}
      </select></label>
      <label>Speed <select id="o-speed">
        ${[0.5, 1, 2, 4, 8].map((v) => `<option value="${v}" ${settings.timeScale === v ? 'selected' : ''}>${v}×</option>`).join('')}
      </select></label>
      ${seed != null ? `<label>Seed <input id="o-seed" inputmode="numeric" value="${seed}"></label>` : ''}
    </div>`;
  }
  function readSettings() {
    settings.difficulty = $('o-diff').value;
    settings.timeScale = +$('o-speed').value;
    saveSettings();
    const el = $('o-seed');
    const v = el ? parseInt(el.value, 10) : NaN;
    return Number.isFinite(v) ? v : randomSeed();
  }
  const randomSeed = () => Math.floor(Math.random() * 1e6);

  function showIntro(seed) {
    overlay.innerHTML = `<div class="dialog">
      <h1>Unlimited Express</h1>
      <p>It's late, and you're somewhere in a city whose subway is a <b>skip list</b>. You need to catch the <b style="color:var(--gold)">Intercity</b>
      out. It calls at several stations in the city, and leaves each one on time whether or not you're there.</p>
      <ul>
        <li><b>${TIER_IDS.length} tiers</b>, each with its own character, deeper as they get faster:<br>
          ${TIER_IDS.map((t) => `${chip(t)} <b>${TIERS[t].name}</b>: ${TIERS[t].desc}`).join('<br>')}<br>
          Transfers only happen at hubs (the rings). Lines that cross anywhere else don't connect.</li>
        <li><b>Countdowns are hidden until the doors open.</b> On a moving train you only get the in-car map. At a station you can see every platform's board,
          with how long the walk is. Trains you can't reach in time are struck through.</li>
        <li><b>Tap a board row</b> while the doors are open to step off and walk to that platform. If you do nothing, you stay on.</li>
        <li>Missing a connection only costs time. You lose only if the Intercity leaves its last stop without you.</li>
      </ul>
      <p class="hint">There's usually more than one way across town. Fast lines come rarely and slow ones come often, so read the boards at a hub before you commit. Stay calm. The next door will tell you more.</p>
      <p class="hint touch-only">Map: drag to pan, pinch to zoom, tap a station to inspect it. ▸▸ fast-forwards until something happens.</p>
      ${settingsRow(seed)}
      <button class="btn" id="o-start">Start run</button>
    </div>`;
    overlay.hidden = false;
    $('o-start').onclick = () => { unlockAudio(); newRun(readSettings()); };
  }

  function showPause() {
    if (!run || ended) return;
    paused = true; ffLatch = false;
    overlay.innerHTML = `<div class="dialog">
      <h2>Paused</h2>
      <p class="hint">Seed ${run.seed} · ${fmtClock(now)}. Slack changes apply to the next run.</p>
      ${settingsRow(null)}
      <label class="row"><input type="checkbox" id="o-mute" ${settings.muted ? 'checked' : ''}> Mute chimes</label>
      <div class="btnrow">
        <button class="btn" id="o-resume">Resume</button>
        <button class="btn secondary" id="o-restart">Restart run</button>
        <button class="btn secondary" id="o-new">New run</button>
      </div>
    </div>`;
    overlay.hidden = false;
    const apply = () => { readSettings(); settings.muted = $('o-mute').checked; saveSettings(); };
    $('o-resume').onclick = () => { apply(); unlockAudio(); resume(); };
    $('o-restart').onclick = () => { apply(); unlockAudio(); newRun(run.seed); };
    $('o-new').onclick = () => { apply(); unlockAudio(); newRun(randomSeed()); };
  }
  function resume() { paused = false; hideOverlay(); requestWakeLock(); }

  function showEnd() {
    const rows = run.ic.stops.map((s, b) => {
      const o = run.opt[b].t, D = run.ic.D[b];
      const feas = o <= D;
      const you = ended.won && ended.stop === b ? `<span class="good">caught, ${fmtDur(ended.slack)} to spare</span>` : '';
      return `<tr><td>${b + 1}. ${s.name}${you ? '<br>' + you : ''}</td><td class="m">${fmtClock(D)}</td>
        <td class="m ${feas ? 'good' : 'bad'}">${feas ? fmtClock(o) + '<br>(+' + fmtDur(D - o) + ')' : 'not reachable'}</td></tr>`;
    });
    const legs = S.pathTo(city, run.route, run.opt[bestStop()].node);
    const legTxt = legs.map((L) => `${chip(L.line.tier)} ${L.line.name} → ${L.to.name}`).join('<br>');
    overlay.innerHTML = `<div class="dialog">
      <h2 class="${ended.won ? 'good' : 'bad'}">${ended.won ? 'You caught the last train out.' : 'The last train left without you.'}</h2>
      <p>${ended.won ? `Boarded at <b>${run.ic.stops[ended.stop].name}</b> with <b>${fmtDur(ended.slack)}</b> to spare.` : 'Missed connections cost time, and it ran out.'}
      Run took ${fmtDur(now - run.t0)} of city time.</p>
      <table class="debrief"><tr><th>Intercity stop</th><th>Departs</th><th>Best possible</th></tr>${rows.join('')}</table>
      <p class="hint">One optimal route (close this to see it on the map):</p><p style="font-size:13px">${legTxt}</p>
      ${settingsRow(run.seed)}
      <div class="btnrow">
        <button class="btn" id="o-retry">Retry this run</button>
        <button class="btn secondary" id="o-new">New run</button>
        <button class="btn secondary" id="o-map">See the map</button>
      </div>
    </div>`;
    overlay.hidden = false;
    $('o-retry').onclick = () => { unlockAudio(); readSettings(); newRun(run.seed); };
    $('o-new').onclick = () => { unlockAudio(); readSettings(); newRun(randomSeed()); };
    $('o-map').onclick = () => { hideOverlay(); cam.follow = false; cam.z = 1; applyCam(); $('b-pause').textContent = '☰'; };
  }

  // ---------------------------------------------------------------------------
  // Controls and keyboard
  // ---------------------------------------------------------------------------
  function effectiveScale() { return settings.timeScale * (fastForward || ffLatch ? FF : 1); }
  $('b-ff').onclick = () => { unlockAudio(); if (run && !ended) ffLatch = !ffLatch; };
  $('b-pause').onclick = () => {
    unlockAudio();
    if (ended) { showEnd(); return; }
    if (paused) resume(); else showPause();
  };
  window.addEventListener('keyup', (e) => { if (e.key.toLowerCase() === 'f') fastForward = false; });
  window.addEventListener('blur', () => { fastForward = false; });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (run && !ended && overlay.hidden) showPause(); }
    else if (run && !paused && !ended) requestWakeLock();
  });
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    const k = e.key.toLowerCase();
    if (!run) return;
    if ((k === 'p' || k === 'escape') && !ended) { if (paused) resume(); else if (overlay.hidden) showPause(); return; }
    if (!overlay.hidden) return;
    if (k === 'm') { settings.muted = !settings.muted; saveSettings(); return; }
    if (k === 'f') { fastForward = true; return; }
    if (k === 'r') { newRun(run.seed); return; }
    if (k === 'n') { newRun(randomSeed()); return; }
    const ix = KEYS.indexOf(k);
    if (ix >= 0) choose(visible[ix]);
  });

  // ---------------------------------------------------------------------------
  // Legend + loop
  // ---------------------------------------------------------------------------
  $('legend').innerHTML = TIER_IDS.map((t) =>
    `<div class="row"><span class="sw" style="background:${TIERS[t].color}"></span>${TIERS[t].name} · ${TIERS[t].desc} · depth ${t}</div>`
  ).join('') + `<div class="row"><span class="sw" style="background:${IC.color}"></span>Intercity · depth ${city.icDepth}</div>`;

  let lastFrame = performance.now(), lastPanel = 0;
  function frame(ts) {
    const dt = Math.min(0.1, (ts - lastFrame) / 1000); lastFrame = ts;
    if (run && !paused && !ended && overlay.hidden) {
      let rem = dt * effectiveScale();
      while (rem > 0 && !ended) { const h = Math.min(rem, 0.5); now += h; rem -= h; step(); }
    }
    render();
    if (run && ts - lastPanel > 80) { renderPanel(); lastPanel = ts; }
    requestAnimationFrame(frame);
  }

  window.addEventListener('resize', () => { const n = isNarrow(); layout(); if (n !== wasNarrow) { wasNarrow = n; resetCamera(); } });
  let wasNarrow = isNarrow();
  const qs = new URLSearchParams(location.search);
  const seed0 = parseInt(qs.get('seed'), 10);
  const seed = Number.isFinite(seed0) ? seed0 : randomSeed();
  // Show the city behind the intro.
  run = S.makeRun(city, seed, settings.difficulty); now = run.t0;
  P = { mode: 'station', station: run.start, depth: 0, platform: null, msg: '' };
  layout();
  resetCamera();
  renderPanel();
  showIntro(seed);
  requestAnimationFrame(frame);

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline support is optional */ });
  }

  // Debug hook for automated tests.
  window.__game = {
    get state() { return { P, now, ended, run, visible, cam, view }; },
    choose: (ix) => choose(visible[ix]), city,
    setFF: (v) => { ffLatch = v; },
  };
})();
