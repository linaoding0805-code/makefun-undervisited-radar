// Undervisited Radar: rank the Roblox games most likely to break out.
//
// Reads one snapshot ({"snapshot_date": ..., "games": [...]}) and writes
// {"ranked": [...]} with at most ten eligible game ids (visits under 25,000),
// likeliest breakout first. A breakout is passing 100,000 total visits
// within the 30 days after the snapshot.
//
// Forecasting idea: for each eligible game, fit how fast its daily visits
// have been growing, compound that growth forward over 30 days with a
// decaying rate, and add the result to its current visits. The projection
// is scaled by how sticky the game looks (its favorites rate) and by how
// the whole platform moved that week. Only games whose projected total
// clears a bar well above 100,000 are listed, strongest first.
//
// Zero dependencies, fully deterministic: no randomness, no clock, no
// network. Node 22 runs this file directly (type stripping).
//
// Usage: node main.ts <input.json> <output.json>
//   or with MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR set (each either a file
//   or a directory holding the single case file), or with the grader's
//   default /input / /output directories.

import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";

type Game = {
  id: string;
  name: string;
  creator: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
};

type Snapshot = {
  snapshot_date: string;
  games: Game[];
};

// ---- Tuned constants (calibrated on the kit's 12 practice snapshots) ----

// A game counts as eligible below this many total visits.
const ELIGIBLE_BELOW = 25_000;
// A projected total must clear this to be listed: comfortably above the
// 100,000 breakout line, so borderline growers stay out.
const LIST_BAR = 120_000;
// When the platform itself barely moves, the bar jumps: in such a dead
// week nothing broke out in practice, so only an overwhelming projection
// may list at all.
const DEAD_DRIFT = 1.08;
const DEAD_BAR = 500_000;
// A one-day jump bigger than this is a spike, not growth: fit only the
// days before it.
const SPIKE_MULT = 2.5;
// How fast the fitted daily growth rate fades as it is compounded forward.
const DECAY = 0.96;
// Forecast horizon in days.
const HORIZON_DAYS = 30;
// Favorites scaling: projection *= FAV_BASE + FAV_PER_RATE * favorites rate.
// A typical game sits near a 0.05 favorites rate (factor ~1.2); a sticky
// game near 0.09 gets ~1.7, a forgettable one near 0.02 gets ~0.84.
const FAV_BASE = 0.6;
const FAV_PER_RATE = 12;
// Marathon sessions read as idle/afk traffic, not breakout demand.
const MARATHON_MIN = 40;
const MARATHON_FACTOR = 0.5;
// Keep a wild fitted slope from exploding or collapsing the projection.
const SLOPE_MAX = 0.6;
const SLOPE_MIN = -0.2;
// At most this many ids in the answer.
const MAX_PICKS = 10;

// ---- Input / output plumbing ----

// Pick the single case file inside a directory: the one *.in file, or the
// first file if there is no *.in. Sorted order keeps this deterministic.
function singleCaseFile(dir: string): string {
  const names = readdirSync(dir).sort();
  const inFiles = names.filter((n) => n.endsWith(".in"));
  const pick = inFiles.length > 0 ? inFiles[0] : names[0];
  return join(dir, pick);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// Resolve [inputPath, outputPath] from argv, then env, then /input / /output.
function resolvePaths(): [string, string] {
  const argIn = process.argv[2];
  const argOut = process.argv[3];
  if (argIn && argOut) return [argIn, argOut];

  const envIn = process.env.MAKEFUN_INPUT_DIR;
  const envOut = process.env.MAKEFUN_OUTPUT_DIR;
  if (envIn && envOut) {
    const inputPath = isDirectory(envIn) ? singleCaseFile(envIn) : envIn;
    let outputPath = envOut;
    if (isDirectory(envOut)) {
      const outName = basename(inputPath).replace(/\.in$/, "") + ".out";
      outputPath = join(envOut, outName);
    }
    return [inputPath, outputPath];
  }

  const inputPath = singleCaseFile("/input");
  const outName = basename(inputPath).replace(/\.in$/, "") + ".out";
  return [inputPath, join("/output", outName)];
}

function readSnapshot(path: string): Snapshot {
  return JSON.parse(readFileSync(path, "utf8")) as Snapshot;
}

function writeAnswer(path: string, ranked: string[]): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify({ ranked }) + "\n", "utf8");
}

// ---- Small numeric helpers ----

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Log-linear slope of a daily-visits series: least-squares fit of
// log(visits) against day index, using only days with visits > 0.
// Positions restart at 0 inside whatever window is passed in, so the
// slope of a 7-day window is measured on its own 0..6 scale.
function logLinearSlope(series: number[]): number {
  let n = 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < series.length; i++) {
    if (series[i] > 0) {
      n++;
      sumX += i;
      sumY += Math.log(series[i]);
    }
  }
  if (n < 2) return 0;
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < series.length; i++) {
    if (series[i] > 0) {
      num += (i - meanX) * (Math.log(series[i]) - meanY);
      den += (i - meanX) * (i - meanX);
    }
  }
  return den === 0 ? 0 : num / den;
}

// ---- Platform drift ----

// How the whole platform moved this week: total daily visits across every
// game in the snapshot, second half of the window over the first half.
// Viral weeks drift well above 1, flat weeks sit near 1, quiet and dead
// weeks below it. The brief's example carries 7 daily counts per game,
// the practice and hidden snapshots 14; halving the window handles both.
function platformDrift(games: Game[]): number {
  if (games.length === 0) return 1;
  const days = games[0].daily_visits.length;
  const totals = new Array<number>(days).fill(0);
  for (const g of games) {
    for (let i = 0; i < g.daily_visits.length && i < days; i++) {
      totals[i] += g.daily_visits[i];
    }
  }
  const half = Math.floor(days / 2);
  let first = 0;
  let second = 0;
  for (let i = 0; i < half; i++) first += totals[i];
  for (let i = half; i < days; i++) second += totals[i];
  return first > 0 ? second / first : 1;
}

// ---- Per-game forecast ----

// Project a game's total visits 30 days out: current visits plus the
// visits its recent daily counts imply over the next month.
function projectedTotal(game: Game, drift: number): number {
  const daily = game.daily_visits;

  // Spike rule: a single-day jump over 2.5x is a spike that fades, not
  // growth. Fit only the days before the first such jump, and take the
  // level from those days. (In practice no spiking game ever broke out.)
  let cut = daily.length;
  for (let i = 1; i < daily.length; i++) {
    if (daily[i - 1] > 0 && daily[i] > SPIKE_MULT * daily[i - 1]) {
      cut = i;
      break;
    }
  }
  const window = daily.slice(0, cut);

  // Level: median of the last three fitted days, robust to one noisy day.
  const level = median(window.slice(-3));

  // Sustained-growth slope: fit the recent week and the full fortnight,
  // take the smaller, and blend back a quarter of the stronger window's
  // slope so a genuine acceleration is not thrown away entirely.
  const slopeWeek = logLinearSlope(window.slice(-7));
  const slopeFortnight = logLinearSlope(window);
  const low = Math.min(slopeWeek, slopeFortnight);
  const high = Math.max(slopeWeek, slopeFortnight);
  let slope = low + 0.25 * (high - low);

  // New-launch shrinkage: with fewer than 7 nonzero days the slope is
  // mostly noise, so shrink it by (days / 7)^2.
  let nonzeroDays = 0;
  for (const v of window) if (v > 0) nonzeroDays++;
  if (nonzeroDays < 7) {
    const f = nonzeroDays / 7;
    slope *= f * f;
  }

  slope = Math.min(Math.max(slope, SLOPE_MIN), SLOPE_MAX);

  // Compound forward with a decaying rate: each future day's growth rate
  // is DECAY times the previous day's, so the daily level rises fast at
  // first and then flattens instead of exploding exponentially.
  let projection = 0;
  let cumLog = 0;
  for (let t = 0; t < HORIZON_DAYS; t++) {
    cumLog += slope * Math.pow(DECAY, t);
    projection += level * Math.exp(cumLog);
  }

  // Favorites scaling: a game whose visitors favorite it keeps them.
  const favRate = game.favorites / Math.max(game.visits, 1);
  projection *= FAV_BASE + FAV_PER_RATE * favRate;

  // Platform drift: in a rising week every grower grows faster.
  projection *= Math.sqrt(drift);

  // Marathon-session guard: 40+ minute average sessions never broke out
  // in practice, so halve the projection.
  if (game.avg_session_min >= MARATHON_MIN) {
    projection *= MARATHON_FACTOR;
  }

  return game.visits + projection;
}

// ---- Ranking ----

// Rank the eligible games whose projected total clears the bar, most
// confident first. In a dead week the bar is far higher, so the answer is
// normally empty there — the only passing answer when nothing broke out.
function rankGames(snapshot: Snapshot): string[] {
  const drift = platformDrift(snapshot.games);
  const bar = drift < DEAD_DRIFT ? DEAD_BAR : LIST_BAR;
  const scored: { id: string; total: number }[] = [];
  for (const game of snapshot.games) {
    if (game.visits >= ELIGIBLE_BELOW) continue;
    const total = projectedTotal(game, drift);
    if (total >= bar) scored.push({ id: game.id, total });
  }
  // Highest projected total first. Array sort is stable, so equal totals
  // keep snapshot order and the output is deterministic.
  scored.sort((a, b) => b.total - a.total);
  return scored.slice(0, MAX_PICKS).map((s) => s.id);
}

// ---- Entry point ----

function main(): void {
  const [inputPath, outputPath] = resolvePaths();
  const snapshot = readSnapshot(inputPath);
  writeAnswer(outputPath, rankGames(snapshot));
}

main();
