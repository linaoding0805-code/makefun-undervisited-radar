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
game's recent daily visits and compounds it forward with a decaying rate.
The projection is scaled by the game's favorites rate (staying power) and
by the platform's own drift that week. Only games whose projected total
clears the bar are listed, most confident first, at most 10.

Three traps from the practice data shaped the design:

- **One-day spikes that fade.** A game whose daily visits jump more than
  2.5x in a single day never broke out in the practice set (0/68
  breakouts vs 251/2257 others), so the fit uses only the days before the
  first such jump, and the level is the median of the last 3 fitted days.
- **New launches.** A 2-day launch's slope is pure noise, so the slope is
  shrunk by (days/7)^2 when fewer than 7 nonzero days exist.
- **Dead weeks.** In a week where nothing breaks out, the only passing
  answer is an empty list, so when the platform drift falls below 1.08 the
  bar rises sharply and the program lists nothing unless a game is
  overwhelmingly strong.

## Practice results

Scored with the kit's checker on all 13 public examples (bar 0.4, ex1 bar 1):

| case | score | case | score |
| ---- | ----- | ---- | ----- |
| ex1  | 1.00  | p07  | 0.62  |
| p01  | 0.61  | p08  | 0.93  |
| p02  | 0.61  | p09  | 0.74  |
| p03  | 0.70  | p10  | 1.00  |
| p04  | 0.49  | p11  | 1.00  |
| p05  | 0.64  | p12  | 1.00  |
| p06  | 0.46  |      |       |

All 13 pass: 4 + 12 x 8 = 100/100 practice points.
