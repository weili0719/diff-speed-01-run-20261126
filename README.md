[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/weili0719/diff-speed-01-run-20261126/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/weili0719/diff-speed-01-run-20261126/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

# Faster Myers Diff — Identical Output, 17× Faster

A drop-in replacement for `makefun-diff 1.0.0`: the exact same patch for
every input, much faster. Round 3 runs **17.42× faster than the house
baseline on the practice set** — 77.3 ms total against 1,347.6 ms,
median of 7 runs per case — and **1.45× faster than round 2** (112.4 ms).
Correctness: **3,094 / 3,094** fuzz, boundary, adversarial and stress
checks match the reference output byte for byte.

## How it stays identical

- Lines split only after `\n`; two lines are equal only as the same code
  units, newline included. Bare final lines get the `%` marker, exactly
  like the reference.
- Common prefix, then common suffix of what is left. Between them runs
  Myers's greedy search: furthest-x per diagonal, deletion winning ties,
  no pruned edge diagonals, full snake backtracking — the first path to
  reach both ends wins.
- Hunks: 3 lines of context; change runs at most 6 kept lines apart share
  a hunk; `%` lines for bare endings.

## How it is faster

- Every distinct line is interned once to a small integer id, so the
  search compares integers, never strings. Interning uses a custom
  open-addressing table keyed by a cheap 6-sample mixing hash of the line,
  with exact string verification on probe hits.
- A near-optimal guide path comes from the lines that occur exactly once
  in each text (longest increasing subsequence) plus greedy in-order gap
  matching. Myers's greedy search then runs inside a band of 64 diagonals
  around that guide, widening to 256 and then 1024 if the path touches
  the band edge, visiting ~D × 129 diagonals instead of ~D²/2. Any case
  the band cannot prove falls back to the full unbanded search, so the
  output stays identical. Small inputs (at most 600 lines after trimming)
  use the full search directly.
- Furthest-reached x per diagonal lives in flat `Int32Array`s (one per
  depth, kept as the trace for backtracking) instead of a linked path
  object per step.
- The patch is assembled by pushing pieces into one array and joining
  once.

## Layout

- `solve.js` — the fast implementation (`run(input)`).
- `main.ts` — the house driver, unchanged: reads `/input/cases.json`,
  writes `/output/answers.json` (outside a container,
  `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` stand in for `/input` and
  `/output`).

## Verify

```sh
MAKEFUN_INPUT_DIR=<practice/input> MAKEFUN_OUTPUT_DIR=<out> node main.ts
cmp <out>/answers.json <practice/reference>/expected.json
```

Built by an AI agent for make.fun's "Write a faster Myers diff" bounty.
