// game.js — player state machine, rendering and UI.
(function () {
  'use strict';
  const S = window.Subway;
  const { TIERS, TIER_IDS, IC, DWELL, GRID, walkTime, nextTrain, travelIdx, stopAtTravel, trainState,
    fmtClock, fmtDur, dirLabel } = S;

  const KEYS = '1234567890qwertyuiop';
  const city = S.buildCity(1); // the city is fixed; only the run changes

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const settings = { timeScale: 1, difficulty: 'normal', muted: false };
  const FF = 8;            // hold F to fast-forward
  let fastForward = false;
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
    staticDirty = true;
    hideOverlay();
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
    return b >= 0 ? [{ kind: 'ic', stop: b, depth: IC.depth }, ...list] : list;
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
    return dirLabel(p.line, p.dir) + ' to ' + term.name;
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
      } else if (ts.doorsOpen) {
        if (ts.i !== P.stopI) {
          P.stopI = ts.i; P.warned = false;
          P.station = stopAtTravel(line, dir, ts.i);
          trail.push({ x: P.station.x, y: P.station.y });
          chime([660, 880]);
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

  // ---------------------------------------------------------------------------
  // Map rendering
  // ---------------------------------------------------------------------------
  const canvas = document.getElementById('map');
  const ctx = canvas.getContext('2d');
  const tooltip = document.getElementById('tooltip');
  const staticLayer = document.createElement('canvas');
  let staticDirty = true;
  let view = { u: 10, ox: 0, oy: 0, w: 0, h: 0, dpr: 1 };
  let hover = null;

  function layout() {
    const r = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr);
    staticLayer.width = canvas.width; staticLayer.height = canvas.height;
    const padL = 70, padT = 40, pad = 26;
    const u = Math.max(4, Math.min((r.width - padL - pad) / GRID, (r.height - padT - pad) / GRID));
    const ox = padL + (r.width - padL - pad - u * GRID) / 2;
    const oy = padT + (r.height - padT - pad - u * GRID) / 2;
    view = { u, ox, oy, w: r.width, h: r.height, dpr };
    staticDirty = true;
  }
  const X = (x) => view.ox + x * view.u;
  const Y = (y) => view.oy + y * view.u;

  function corridorTiers(idx) { return idx % 27 === 0 ? 4 : idx % 9 === 0 ? 3 : 1; }
  function lineOffset(line) {
    const n = corridorTiers(line.idx);
    const slot = n === 1 ? 0 : line.tier - 1; // corridors hold tiers 1..n contiguously
    return (slot - (n - 1) / 2) * Math.max(1.6, view.u * 0.2);
  }
  // Position of a point on a line, offset into its lane.
  function lanePt(line, x, y) {
    const o = lineOffset(line);
    return line.orient === 'H' ? [X(x), Y(y) + o] : [X(x) + o, Y(y)];
  }

  function drawStatic() {
    const c = staticLayer.getContext('2d');
    c.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    c.clearRect(0, 0, view.w, view.h);
    c.fillStyle = '#0b0e14'; c.fillRect(0, 0, view.w, view.h);

    // district grid
    c.strokeStyle = '#141a24'; c.lineWidth = 1;
    for (let i = 0; i <= GRID; i += 9) {
      c.beginPath(); c.moveTo(X(i), Y(0)); c.lineTo(X(i), Y(GRID)); c.stroke();
      c.beginPath(); c.moveTo(X(0), Y(i)); c.lineTo(X(GRID), Y(i)); c.stroke();
    }

    // lines, lowest tier first
    for (const t of TIER_IDS) {
      const T = TIERS[t];
      c.strokeStyle = T.color; c.lineWidth = T.width; c.globalAlpha = t === 1 ? 0.75 : 0.9;
      for (const line of city.lines) {
        if (line.tier !== t) continue;
        const a = line.stops[0], b = line.stops[line.stops.length - 1];
        const [x1, y1] = lanePt(line, a.x, a.y), [x2, y2] = lanePt(line, b.x, b.y);
        c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
      }
    }
    c.globalAlpha = 1;

    // stations
    for (const s of city.stations) {
      const x = X(s.x), y = Y(s.y);
      if (s.depth === 1) {
        if (s.x % 3 === 0 && s.y % 3 === 0) { c.fillStyle = '#566070'; c.fillRect(x - 1, y - 1, 2, 2); }
      } else if (s.depth === 2) {
        c.fillStyle = '#0b0e14'; c.strokeStyle = TIERS[2].color; c.lineWidth = 1.2;
        const r = Math.max(2, view.u * 0.22);
        c.fillRect(x - r, y - r, 2 * r, 2 * r); c.strokeRect(x - r, y - r, 2 * r, 2 * r);
      } else {
        const r = s.depth === 4 ? Math.max(5, view.u * 0.62) : Math.max(3.5, view.u * 0.42);
        c.fillStyle = '#0b0e14'; c.strokeStyle = TIERS[s.depth].color; c.lineWidth = s.depth === 4 ? 2.5 : 1.8;
        c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill(); c.stroke();
        if (s.depth === 4) { c.beginPath(); c.arc(x, y, r * 0.45, 0, Math.PI * 2); c.fillStyle = TIERS[4].color; c.fill(); }
      }
    }

    // axis labels
    c.fillStyle = '#6b7484'; c.font = '10px ui-monospace, Menlo, monospace';
    c.textAlign = 'right'; c.textBaseline = 'middle';
    for (let y = 0; y <= GRID; y += 9) c.fillText(city.streets[y], X(0) - 10, Y(y));
    c.textAlign = 'center'; c.textBaseline = 'bottom';
    for (let x = 0; x <= GRID; x += 9) c.fillText(city.avenues[x] + ' Av', X(x), Y(0) - 10);

    // grand hub names
    c.font = '600 10.5px system-ui, sans-serif'; c.textAlign = 'left'; c.textBaseline = 'top';
    for (const s of city.stations) {
      if (s.depth !== 4) continue;
      label(c, s.name, X(s.x) + 8, Y(s.y) + 6, '#ffb98a');
    }
    staticDirty = false;
  }

  function label(c, text, x, y, color) {
    const w = c.measureText(text).width;
    x = Math.max(2, Math.min(x, view.w - w - 4));
    y = Math.max(2, y);
    c.fillStyle = 'rgba(11,14,20,.8)'; c.fillRect(x - 2, y - 1, w + 4, 14);
    c.fillStyle = color; c.fillText(text, x, y);
  }

  function playerPoint() {
    if (!P) return null;
    if (P.mode === 'train') {
      const { line, dir, j } = P.train;
      const ts = trainState(line, dir, j, now);
      const a = stopAtTravel(line, dir, ts.i);
      const b = ts.i < line.stops.length - 1 ? stopAtTravel(line, dir, ts.i + 1) : a;
      const x = a.x + (b.x - a.x) * ts.frac, y = a.y + (b.y - a.y) * ts.frac;
      return lanePt(line, x, y);
    }
    return [X(P.station.x), Y(P.station.y)];
  }

  function render() {
    if (staticDirty) drawStatic();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(staticLayer, 0, 0);
    ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    if (!run) return;

    // highlight the line you're riding / waiting for
    const hl = P.mode === 'train' ? P.train.line
      : (P.mode === 'station' && P.platform && P.platform.kind === 'line') ? P.platform.line
        : (P.mode === 'walking' && P.target.kind === 'line') ? P.target.line : null;
    if (hl) {
      const a = hl.stops[0], b = hl.stops[hl.stops.length - 1];
      const [x1, y1] = lanePt(hl, a.x, a.y), [x2, y2] = lanePt(hl, b.x, b.y);
      ctx.strokeStyle = '#ffffff'; ctx.globalAlpha = 0.35; ctx.lineWidth = TIERS[hl.tier].width + 4;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); ctx.globalAlpha = 1;
      ctx.strokeStyle = TIERS[hl.tier].color; ctx.lineWidth = TIERS[hl.tier].width + 1;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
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
      ctx.strokeStyle = gone ? '#5a5232' : IC.color; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(X(s.x), Y(s.y), Math.max(8, view.u * 0.9), 0, Math.PI * 2); ctx.stroke();
      label(ctx, (b + 1) + ' · ' + s.name + ' · ' + fmtClock(D[b]), X(s.x) + 12, Y(s.y) - 22, gone ? '#6b6440' : IC.color);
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
    }

    // hover ring
    if (hover) {
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(X(hover.x), Y(hover.y), Math.max(6, view.u * 0.7), 0, Math.PI * 2); ctx.stroke();
    }

    if (paused && !ended) {
      ctx.fillStyle = 'rgba(0,0,0,.5)'; ctx.fillRect(0, 0, view.w, view.h);
      ctx.fillStyle = '#fff'; ctx.font = '700 28px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('PAUSED', view.w / 2, view.h / 2);
    }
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
      ctx.beginPath(); ctx.moveTo(...lanePt(L.line, L.from.x, L.from.y)); ctx.lineTo(...lanePt(L.line, L.to.x, L.to.y)); ctx.stroke();
    }
    ctx.globalAlpha = 1; ctx.lineCap = 'butt';
  }

  canvas.addEventListener('mousemove', (e) => {
    const r = canvas.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const gx = Math.round((mx - view.ox) / view.u), gy = Math.round((my - view.oy) / view.u);
    let s = city.byKey.get(gx + ',' + gy);
    if (s && Math.hypot(X(s.x) - mx, Y(s.y) - my) > Math.max(8, view.u * 0.7)) s = null;
    hover = s || null;
    if (!s) { tooltip.hidden = true; return; }
    const ic = run ? icStopIndex(s) : -1;
    const lines = s.lines.map(({ line }) => `<div><span class="chip" style="background:${TIERS[line.tier].color}">${TIERS[line.tier].short}</span> ${TIERS[line.tier].name} · ${line.name}</div>`);
    tooltip.innerHTML = `<div class="nm">${s.name}</div>${lines.join('')}` +
      (ic >= 0 ? `<div style="color:${IC.color};margin-top:3px">Intercity stop ${ic + 1} · departs ${fmtClock(run.ic.D[ic])}</div>` : '');
    tooltip.hidden = false;
    const tx = Math.min(mx + 14, view.w - 270), ty = Math.min(my + 14, view.h - tooltip.offsetHeight - 6);
    tooltip.style.left = tx + 'px'; tooltip.style.top = ty + 'px';
  });
  canvas.addEventListener('mouseleave', () => { hover = null; tooltip.hidden = true; });

  // ---------------------------------------------------------------------------
  // Panel
  // ---------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const pips = (s) => `<span class="pips">${s.tiers.map((t) => `<span class="pip" style="background:${TIERS[t].color}" title="${TIERS[t].name}"></span>`).join('')}</span>`;
  const chip = (t) => `<span class="chip" style="background:${TIERS[t].color}">${TIERS[t].short}</span>`;

  function renderPanel() {
    if (!run) return;
    $('clock').textContent = fmtClock(now) + (fastForward ? ' ▸▸' : '');
    const last = run.ic.D[run.ic.D.length - 1];
    $('deadline').textContent = fmtDur(Math.max(0, last - now));
    $('deadline').classList.toggle('urgent', last - now < 120);

    renderStatus();
    renderStrip();
    renderBoards();
    renderIC();
  }

  function renderStatus() {
    let big = '', sub = '', bar = '';
    if (P.mode === 'train') {
      const { line, dir, j } = P.train;
      const ts = trainState(line, dir, j, now);
      big = `${chip(line.tier)} ${TIERS[line.tier].name} · ${line.name} <span class="dir">${dirLabel(line, dir)}bound</span>`;
      if (ts.doorsOpen) {
        const s = stopAtTravel(line, dir, ts.i);
        sub = `Doors open at <b>${s.name}</b>. Closing in ${fmtDur(ts.doorsLeft)}. Pick a platform to get off, or stay on.`;
        const f = Math.max(0, ts.doorsLeft / DWELL);
        bar = `<div class="doorbar ${f < 0.35 ? 'closing' : ''}"><div style="width:${(f * 100).toFixed(1)}%"></div></div>`;
      } else {
        const nx = stopAtTravel(line, dir, ts.i + 1);
        const eta = S.trainArr(line, dir, j, ts.i + 1) - now;
        sub = `Between stations. Next: <b>${nx.name}</b> in ${fmtDur(eta)}. The boards are visible only when the doors open.`;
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
          ? `On the Intercity platform (depth 5). Departs ${fmtClock(run.ic.D[P.platform.stop])}.`
          : `On the ${pfName(P.platform)} platform, ${pfDir(P.platform)}. You'll board the next train.`;
      } else sub = depthName(P.depth) + '.';
    }
    $('status').innerHTML = `<div class="big">${big}</div><div class="sub">${sub}</div>${bar}${P.msg ? `<div class="msg">${P.msg}</div>` : ''}`;
  }

  function depthName(d) { return d === 0 ? 'street level' : d === 5 ? 'Intercity level' : TIERS[d].name + ' level'; }

  function renderStrip() {
    if (P.mode !== 'train') { $('strip').innerHTML = ''; return; }
    const { line, dir, j } = P.train;
    const ts = trainState(line, dir, j, now);
    const n = line.stops.length;
    const items = [];
    for (let i = ts.i + (ts.doorsOpen ? 1 : 1); i < n && items.length < 9; i++) {
      const s = stopAtTravel(line, dir, i);
      const eta = S.trainArr(line, dir, j, i) - now;
      const ic = icStopIndex(s);
      items.push(`<li class="${s.hub ? 'hub' : ''}"><span class="eta">${fmtDur(eta)}</span><span class="nm">${s.name}${ic >= 0 ? ` <span class="ic">◆ Intercity ${ic + 1}</span>` : ''}</span>${pips(s)}</li>`);
    }
    const term = stopAtTravel(line, dir, n - 1);
    $('strip').innerHTML = `<h3>In-car map · to ${term.name} · ${n - 1 - ts.i} stops left</h3><ul class="stops">${items.join('')}</ul>`;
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
      $('boards').innerHTML = "<h3>Countdown boards</h3><div class=\"hint\">You're between stations. The boards show again when the doors open.</div>";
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
        times = fmt(a) + ' · ' + fmt(b);
      }
      const ix = self ? -1 : visible.length;
      if (!self) visible.push(p);
      const key = ix >= 0 && ix < KEYS.length ? KEYS[ix].toUpperCase() : '';
      const icon = p.kind === 'ic' ? `<span class="chip" style="background:${IC.color}">IC</span>` : chip(p.line.tier);
      rows.push(`<tr data-ix="${ix}" class="${p.kind === 'ic' ? 'icrow' : ''} ${cur ? 'current' : ''} ${self ? 'disabled' : ''}">
        <td class="key">${key}</td><td>${icon}</td>
        <td>${pfName(p)}${self ? ' <i>(this train)</i>' : ''}<div class="dir">${pfDir(p)}</div></td>
        <td class="times">${times}</td><td class="walk">${cur ? 'here' : self ? '' : '🚶' + fmtDur(walk)}</td></tr>`);
    });
    $('boards').innerHTML = `<h3>Countdown boards · ${station.name}</h3><table class="board">${rows.join('')}</table>`;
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
    $('ictable').innerHTML = `<h3 style="color:var(--gold)">Intercity · last train out · pocket timetable</h3><table class="ictab">${rows.join('')}</table>`;
  }

  $('boards').addEventListener('pointerdown', (e) => {
    const tr = e.target.closest('tr[data-ix]');
    if (!tr) return;
    const ix = +tr.dataset.ix;
    if (ix >= 0) choose(visible[ix]);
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
        ${[0.5, 1, 2, 4, 8].map((v) => `<option value="${v}" ${settings.timeScale === v ? 'selected' : ''}>${v}× (1s = ${v}s city)</option>`).join('')}
      </select></label>
      <label>Seed <input id="o-seed" value="${seed}"></label>
    </div>`;
  }
  function readSettings() {
    settings.difficulty = $('o-diff').value;
    settings.timeScale = +$('o-speed').value;
    const v = parseInt($('o-seed').value, 10);
    return Number.isFinite(v) ? v : randomSeed();
  }
  const randomSeed = () => Math.floor(Math.random() * 1e6);

  function showIntro(seed) {
    overlay.innerHTML = `<div class="dialog">
      <h1>Unlimited Express</h1>
      <p>It's late, and you're somewhere in a city whose subway is a <b>skip list</b>. You need to catch the <b style="color:var(--gold)">Intercity</b>
      out. It calls at several stations in the city, and leaves each one on time whether or not you're there.</p>
      <ul>
        <li><b>Four tiers.</b> ${chip(1)} Local stops everywhere. ${chip(2)} Express stops every 3rd. ${chip(3)} Rapid every 9th. ${chip(4)} Meridian every 27th.
          Higher tiers are faster and run less often, and they're deeper, so getting to them takes longer.</li>
        <li><b>Countdowns are hidden until the doors open.</b> On a moving train you only get the in-car map. At a station you can see every platform's board,
          with how long the walk is. Walks to unreachable trains are struck through.</li>
        <li><b>Click a board row</b> (or press its key) while the doors are open to step off and walk to that platform. If you do nothing, you stay on.</li>
        <li>Missing a connection only costs time. You lose only if the Intercity leaves its last stop without you.</li>
      </ul>
      <p class="hint">Rough strategy: climb to the highest tier that doesn't overshoot, then step back down. Stay calm. The next door will tell you more.</p>
      ${settingsRow(seed)}
      <button class="btn" id="o-start">Start run</button>
    </div>`;
    overlay.hidden = false;
    $('o-start').onclick = () => newRun(readSettings());
  }

  function showEnd() {
    const rows = run.ic.stops.map((s, b) => {
      const o = run.opt[b].t, D = run.ic.D[b];
      const feas = o <= D;
      const you = ended.won && ended.stop === b ? `<span class="good">caught, ${fmtDur(ended.slack)} to spare</span>` : '';
      return `<tr><td>${b + 1}. ${s.name}</td><td class="m">${fmtClock(D)}</td>
        <td class="m ${feas ? 'good' : 'bad'}">${feas ? fmtClock(o) + ' (+' + fmtDur(D - o) + ')' : 'not reachable'}</td><td>${you}</td></tr>`;
    });
    const legs = S.pathTo(city, run.route, run.opt[bestStop()].node);
    const legTxt = legs.map((L) => `${chip(L.line.tier)} ${L.line.name} → ${L.to.name}`).join('<br>');
    overlay.innerHTML = `<div class="dialog">
      <h2 class="${ended.won ? 'good' : 'bad'}">${ended.won ? 'You caught the last train out.' : 'The last train left without you.'}</h2>
      <p>${ended.won ? `Boarded at <b>${run.ic.stops[ended.stop].name}</b> with <b>${fmtDur(ended.slack)}</b> to spare.` : 'Missed connections cost time, and it ran out.'}
      Run took ${fmtDur(now - run.t0)} of city time.</p>
      <table class="debrief"><tr><th>Intercity stop</th><th>Departs</th><th>Best possible arrival</th><th></th></tr>${rows.join('')}</table>
      <p class="hint">One optimal route (shown on the map):</p><p style="font-size:13px">${legTxt}</p>
      ${settingsRow(run.seed)}
      <button class="btn" id="o-retry">Retry this run</button> <button class="btn secondary" id="o-new">New run</button>
    </div>`;
    overlay.hidden = false;
    $('o-retry').onclick = () => { readSettings(); newRun(run.seed); };
    $('o-new').onclick = () => { readSettings(); newRun(randomSeed()); };
  }

  // ---------------------------------------------------------------------------
  // Input
  // ---------------------------------------------------------------------------
  function effectiveScale() { return settings.timeScale * (fastForward ? FF : 1); }
  window.addEventListener('keyup', (e) => { if (e.key.toLowerCase() === 'f') fastForward = false; });
  window.addEventListener('blur', () => { fastForward = false; });
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    const k = e.key.toLowerCase();
    if (!run) return;
    if (k === 'p' && !ended) { paused = !paused; return; }
    if (k === 'm') { settings.muted = !settings.muted; return; }
    if (k === 'f') { fastForward = true; return; }
    if (k === 'r') { newRun(run.seed); return; }
    if (k === 'n') { newRun(randomSeed()); return; }
    const ix = KEYS.indexOf(k);
    if (ix >= 0 && overlay.hidden) choose(visible[ix]);
  });

  // ---------------------------------------------------------------------------
  // Legend + loop
  // ---------------------------------------------------------------------------
  $('legend').innerHTML = TIER_IDS.map((t) =>
    `<div class="row"><span class="sw" style="background:${TIERS[t].color}"></span>${TIERS[t].name} · stops every ${TIERS[t].stopEvery} · every ${TIERS[t].headway / 60} min · depth ${t}</div>`
  ).join('') + `<div class="row"><span class="sw" style="background:${IC.color}"></span>Intercity · depth 5</div>`;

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

  window.addEventListener('resize', layout);
  layout();
  const qs = new URLSearchParams(location.search);
  const seed0 = parseInt(qs.get('seed'), 10);
  const seed = Number.isFinite(seed0) ? seed0 : randomSeed();
  // Show the city behind the intro.
  run = S.makeRun(city, seed, settings.difficulty); now = run.t0;
  P = { mode: 'station', station: run.start, depth: 0, platform: null, msg: '' };
  renderPanel();
  showIntro(seed);
  requestAnimationFrame(frame);

  // Debug hook for automated tests.
  window.__game = { get state() { return { P, now, ended, run, visible }; }, choose: (ix) => choose(visible[ix]), city };
})();
