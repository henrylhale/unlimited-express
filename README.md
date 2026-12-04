# Unlimited Express

A prototype of a game about quickly reading an unfamiliar subway system of absurd complexity and navigating it under time pressure.

You start somewhere in a big fractal city. The **Intercity**, the last train out, stops at several hub stations, and it leaves each one on time whether or not you're there. You have to get onto one of its platforms before it departs.

![Screenshot](screenshot.png)

This is the first prototype from the design discussion. It covers only the core loop: **a skip-list city, the Intercity target, and doors that reveal countdowns. There are no rule cards yet.** The question it's meant to answer is whether climbing tiers while waiting on information is fun on its own.

## Play

No build step. Open `index.html` in a browser, or serve the folder:

```bash
python3 -m http.server 8000
```

Click a board row, or press its key (`1`–`9`, `0`, `Q`…), to walk to that platform. Hold `F` to fast-forward 8×. `P` pauses and opens the menu, `M` mutes, `R` restarts this run and `N` starts a new one. Add `?seed=123` to the URL to replay a specific run.

**On a phone:** the map stays pinned at the top and the panel scrolls underneath it.
- Tap a board row to change platforms.
- ▸▸ fast-forwards until the next event, such as doors opening or a train arriving.
- ❚❚ opens the menu.
- Drag to pan the map, pinch to zoom, and tap a station to inspect it. ⌖ follows you, and ⤢ shows the whole city.
- **Add to Home Screen** to play full-screen. It also works offline once it has loaded.

## What's in the prototype

- **The city is a 2D skip list.** It's 55×55 units and the same every run, built by a generator with a fixed seed:

  | Tier | Name | Corridors every | Stops every | Headway | Depth |
  |---|---|---|---|---|---|
  | 1 | Local | 3 | 1 | 2 min | 1 |
  | 2 | Express | 9 | 3 | 2.5 min | 2 |
  | 3 | Rapid | 9 | 9 | 3 min | 3 |
  | 4 | Meridian | 27 | 27 | 4 min | 4 |
  | — | Intercity | its own tunnel | 3–4 hubs | once | 5 |

  Corridors are shared, so a Rapid corridor also carries an Express and a Local. That gives you cross-platform express/local pairs.
- **Depth equals tier.** Walking between platforms takes `12s + 14s × |depth difference|`, so dropping from the Meridian to a Local costs real time.
- **Information appears only at stations.** Countdown boards for every platform show only when you're physically at a station: on the street, on a platform, walking, or on a train with its doors open. While the train is moving you only get the in-car map (upcoming stops, ETAs and the tiers at each) and the city map. Train positions are never shown on the map.
- **The doors are your commitment points.** They stay open for 20 city seconds at each stop, a chime sounds as they open, and a warning chime sounds just before they close. If you do nothing, you stay on.
- **Mistakes cost time, not the run.** You lose only if the Intercity leaves its last stop without you. Your score is the slack you had when you boarded.
- **Each run randomizes** your start point, the Intercity's route and its timetable. The timetable is calibrated with an earliest-arrival search (time-dependent Dijkstra over station × depth), so at least one Intercity stop is reachable, with a margin set by the **Slack** setting. The debrief shows the best possible arrival at each stop and draws one optimal route.
- The **Speed** setting controls how many city seconds pass per real second. The default is 1× (real time), so a run takes about 10–15 minutes and each door window lasts 20 real seconds. Faster speeds shorten the door windows, which makes it a second difficulty dial. Hold `F` to fast-forward through waits.

## Layout

- `src/city.js` contains the pure logic: city generation, schedules, routing and run generation. It works in the browser and in Node.
- `src/game.js` contains the player state machine, canvas map, panel UI, audio and overlays.
- `test/city.test.js` has sanity checks and stats for 30 generated runs. Run it with `node test/city.test.js`.

## Map metrics

`node tools/analyze.js` measures a city. Add `--hubs` to sample only hub-to-hub trips, or `--json` for raw output.

- **Structure:**
  - transfer share
  - hub-graph degree
  - how often you pass a transfer opportunity
  - how much lines differ from each other
- **Decisions:**
  - *value of information*: how much faster a player who sees every board does than the best fixed plan from the map alone
  - the number of distinct near-optimal routes between two places
  - the spread of their variances (σ ratio)
  - the regret of a naive greedy strategy

The aim is a city where several routes between hubs have similar mean times but very different variance, so that reading the boards pays off.

## Next experiments

- **Rule deck.** Draw rules per run from categories that each touch a different part of the system, so they combine instead of contradicting:
  - Topology: tier 3 is a loop.
  - Timing: odd tiers reverse direction on the hour.
  - Information: tier 3's clocks run fast.
  - Doors and platforms: doors open only on the side facing a deeper tier.
  - Movement: hub escalators run one way.
- **Fragmentary maps.** Show only your own line in the car, and the full map only in hubs.
- **Intercity announces its stops one at a time.**
- **Holding the doors** at a cost.
- **More tiers and a bigger city**, for example branching factor 4 with five tiers.
- **Station kits and verticality** once a 3D layer is on the table.
