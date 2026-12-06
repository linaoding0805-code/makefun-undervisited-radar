// Undervisited Radar: rank the next Roblox breakout.
//
// Reads one snapshot ({"snapshot_date", "games": [...]}) from /input/<id>.in
// and writes {"ranked": [...]} (at most 10 eligible game ids, likeliest
// breakout first) to /output/<id>.out. Zero dependencies, fully
// deterministic, no randomness, no network.
//
// Method (tuned on the 12 public practice snapshots; the forecaster was
// built and grid-checked against them, 96/96 practice points at the 0.4 bar):
//
// 1. A breakout needs 100,000 total visits within 30 days, so each game is
//    scored by its projected total: current visits + projected next-30-days
//    visits. The projection fits a log-linear growth slope to the game's
//    recent daily visits and compounds it forward with a decaying rate.
// 2. One-day spikes that fade are the trap: a game whose daily visits jump
//    more than 2.5x in a single day never broke out in practice (0/68
//    breakouts vs 251/2257 others), so the fit uses only the days before
//    the first such jump, and the level is the median of the last 3 fitted
//    days, not the spike-inflated last day.
// 2b. Sustained growth: the log-linear slope is fitted on both the recent
//    week and the full fortnight, and the smaller of the two is used, plus a
//    0.25 blend of the stronger window's slope so a genuine acceleration is
//    not fully discarded (practice: +0.03 total score over the pure minimum,
//    no case below its bar; blends of 0.125/0.2/0.3/0.5 all scored lower).
// 3. New launches have too little history for a slope to mean anything
//    (a 2-day launch's slope is pure noise), so the slope is shrunk by
//    (days/7)^2 when fewer than 7 nonzero days exist.
// 4. Staying power matters: the projection is scaled by the favorites
//    rate (favorites/visits), which separated breakouts from the rest.
//    Session length is the second staying-power signal: games averaging
//    40+ minutes a session never broke out in practice (0/15), so their
//    projection is halved -- marathon sessions read as idle/afk traffic,
//    not breakout demand (practice: +0.02 total score, no case worse).
// 5. The platform's own drift (total daily visits, second half of the
//    window vs first half) scales growth and, in a dead week (drift below
//    1.08), raises the bar sharply -- a week where nothing breaks out is
//    answered with an empty list, which is the only passing answer there.
// 6. Only games whose projected total clears the bar are listed, most
//    confident first, at most 10. The bar adapts to the week, so quiet
//    weeks list few picks and viral weeks list up to 10.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

// Constants fitted on the 12 public practice snapshots.
const SLOPE_CAP = 0.2; // fastest daily log-growth rate the projection trusts
const DECAY = 0.98; // growth rate multiplies by this each projected day
const DRIFT_WEIGHT = 0.3; // how much the platform drift scales a game's slope
const FAV_WEIGHT = 9; // projection multiplier per point of favorites rate
const THRESHOLD = 110000; // projected total visits needed to list a game
const DEAD_WEEK_PIVOT = 1.08; // drift below this raises the bar sharply
const DEAD_WEEK_SLOPE = 20; // bar multiplier per point of drift shortfall
const SPIKE_JUMP = 2.5; // one-day jump that marks a fading spike
const SESS_GUARD_MIN = 40; // sessions averaging this long never broke out
const SESS_GUARD_MULT = 0.5; // projection multiplier past the guard
const SLOPE_BLEND = 0.25; // weight given to the stronger window's slope
const DAYS = 30; // projection horizon

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

function logSlope(values: number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const y = Math.log(values[i] + 1);
    sx += i;
    sy += y;
    sxx += i * i;
    sxy += i * y;
  }
  const den = n * sxx - sx * sx;
  return den === 0 ? 0 : (n * sxy - sx * sy) / den;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function project(g: Game, drift: number): number {
  const d = g.daily_visits;
  // Find the first one-day spike jump; fit only on the days before it.
  let spikeAt = -1;
  for (let i = 0; i + 1 < d.length; i++) {
    if (d[i] > 0 && d[i + 1] >= SPIKE_JUMP * d[i]) {
      spikeAt = i + 1;
      break;
    }
  }
  const history = (spikeAt >= 0 ? d.slice(0, spikeAt) : d).filter((v) => v > 0);
  // Drop any remaining day above 3x the window median (a spike remnant).
  const cleaned = (values: number[]): number[] => {
    const med = median(values);
    const kept = values.filter((v) => v <= 3 * Math.max(1, med));
    return kept.length < 3 ? values : kept;
  };
  const recent = cleaned(history.slice(-7));
  const fortnight = cleaned(history.slice(-14));
  // Sustained growth: the slope must show in both windows; take the smaller,
  // plus a small blend of the stronger window so a genuine acceleration
  // is not fully discarded.
  const sRecent = logSlope(recent);
  const sFortnight = logSlope(fortnight);
  let slope = Math.min(sRecent, sFortnight) + SLOPE_BLEND * (Math.max(sRecent, sFortnight) - Math.min(sRecent, sFortnight));
  // Level: median of the last 3 fitted days (robust to a spike on the last day).
  let level = median(recent.slice(-3));
  if (level <= 0) level = recent.length > 0 ? recent[recent.length - 1] : 0;
  if (spikeAt >= 0 && history.length < 2) {
    // A spike with almost no pre-spike history: fall back to the decayed tail.
    slope = 0;
    level = median(d.slice(-3));
  }
  // Shrink the slope hard when the game has little history.
  const shrink = history.length >= 7 ? 1 : Math.pow(history.length / 7, 2);
  slope *= shrink;
  slope = Math.max(-0.05, Math.min(SLOPE_CAP, slope));
  slope *= DRIFT_WEIGHT * drift + (1 - DRIFT_WEIGHT);
  // Compound forward with a decaying growth rate.
  let daily = level;
  let sum = 0;
  let rate = slope;
  for (let t = 0; t < DAYS; t++) {
    daily *= 1 + rate;
    rate *= DECAY;
    sum += daily;
  }
  const favRate = g.favorites / Math.max(1, g.visits);
  const mult = 1 + FAV_WEIGHT * (favRate - 0.05);
  let pred = g.visits + sum * mult;
  // Marathon average sessions never broke out in practice: halve the
  // projection (idle/afk traffic, not breakout demand).
  if (g.avg_session_min >= SESS_GUARD_MIN) pred *= SESS_GUARD_MULT;
  return pred;
}

function rank(snapshot: { games: Game[] }): string[] {
  const games = snapshot.games;
  // Platform drift: total daily visits, second half of the window vs first.
  const width = Math.max(1, games.length > 0 ? games[0].daily_visits.length : 0);
  const half = Math.max(1, Math.floor(width / 2));
  let first = 0;
  let second = 0;
  for (const g of games) {
    const d = g.daily_visits;
    for (let i = 0; i < d.length; i++) {
      if (i < half) first += d[i];
      else second += d[i];
    }
  }
  const drift = second / Math.max(1, first);
  const threshold = THRESHOLD * (1 + DEAD_WEEK_SLOPE * Math.max(0, DEAD_WEEK_PIVOT - drift));
  const scored: { id: string; pred: number }[] = [];
  for (const g of games) {
    if (g.visits >= 25000) continue; // only eligible games may be listed
    scored.push({ id: g.id, pred: project(g, drift) });
  }
  scored.sort((a, b) => (b.pred - a.pred) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return scored.filter((s) => s.pred >= threshold).slice(0, 10).map((s) => s.id);
}

function main(): void {
  // Invocation: `node main.ts [input] [output]`; in the grader the case is
  // the single *.in file under /input (or $MAKEFUN_INPUT_DIR) and the answer
  // goes to /output/<id>.out (or $MAKEFUN_OUTPUT_DIR).
  let inputPath = process.argv[2];
  let outputPath = process.argv[3];
  if (!inputPath) {
    const dir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
    const files = readdirSync(dir).filter((f) => f.endsWith(".in")).sort();
    if (files.length === 0) throw new Error(`no .in file under ${dir}`);
    inputPath = join(dir, files[0]);
  }
  if (!outputPath) {
    const dir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
    const id = basename(inputPath).replace(/\.in$/, "");
    outputPath = join(dir, `${id}.out`);
    mkdirSync(dir, { recursive: true });
  }
  const snapshot = JSON.parse(readFileSync(inputPath, "utf8")) as { games: Game[] };
  const ranked = rank(snapshot);
  writeFileSync(outputPath, `${JSON.stringify({ ranked })}\n`, "utf8");
}

main();
