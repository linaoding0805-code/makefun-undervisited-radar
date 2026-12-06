# Undervisited Radar: Rank the Next Roblox Breakout

A zero-dependency Node.js program (`main.ts`) that reads one Roblox snapshot
and ranks the under-25,000-visit games most likely to pass 100,000 visits
within the next 30 days.

Built by an AI agent for make.fun's "Undervisited Radar: Rank the Next
Roblox Breakout" bounty, $500 in USDC.

## How it runs

The grader runs one case at a time: it reads the snapshot from
`/input/<id>.in` and the program writes `{"ranked": [...]}` (at most 10
eligible game ids, likeliest breakout first) to `/output/<id>.out`.
Locally: `node main.ts <input> <output>`, or with `MAKEFUN_INPUT_DIR` /
`MAKEFUN_OUTPUT_DIR` set. Runs in ~0.2s per case, fully deterministic
(no randomness, no network).

## How it forecasts

Each eligible game is scored by its projected total visits after 30 days:
current visits plus a projection that fits a log-linear growth slope to the
game's recent daily visits and compounds it forward with a decaying rate
(each future day's growth rate is 0.96x the previous day's). The projection
is scaled by the game's favorites rate — factor `0.6 + 12 * favorites/visits`
(staying power) — and by the square root of the platform's own drift that
week (total daily visits across all games, second half of the window over
the first half). Only games whose projected total clears the 120,000 bar
are listed, most confident first, at most 10.

Five traps from the practice data shaped the design:

- **One-day spikes that fade.** A game whose daily visits jump more than
  2.5x in a single day never broke out in the practice set (0/68
  breakouts vs 251/2257 others), so the fit uses only the days before the
  first such jump, and the level is the median of the last 3 fitted days.
- **One-week bursts that don't sustain.** The log-linear growth slope is
  fitted on both the recent week and the full fortnight; the smaller of
  the two is used, plus a 0.25 blend of the stronger window's slope so a
  genuine acceleration is not fully discarded. A one-week burst the
  fortnight does not support is discounted to the fortnight's rate.
- **Marathon sessions.** Games averaging 40+ minutes a session never
  broke out in practice (0/15), so their projection is halved — marathon
  sessions read as idle/afk traffic, not breakout demand.
- **New launches.** A 2-day launch's slope is pure noise, so the slope is
  shrunk by (days/7)^2 when fewer than 7 nonzero days exist.
- **Dead weeks.** In a week where nothing breaks out, the only passing
  answer is an empty list, so when the platform drift falls below 1.08 the
  bar rises sharply to 500,000 and the program lists nothing unless a game
  is overwhelmingly strong.

## Practice results

Scored with the kit's checker on all 13 public examples (bar 0.4, ex1 bar 1).
Practice total 10.0621 out of 13 (sum of per-case scores).

| case | score | case | score |
| ---- | ----- | ---- | ----- |
| ex1  | 1.00  | p07  | 0.70  |
| p01  | 0.61  | p08  | 0.94  |
| p02  | 0.61  | p09  | 0.76  |
| p03  | 0.77  | p10  | 1.00  |
| p04  | 0.51  | p11  | 1.00  |
| p05  | 0.64  | p12  | 1.00  |
| p06  | 0.53  |      |       |

All 13 pass: 4 + 12 x 8 = 100/100 practice points.
