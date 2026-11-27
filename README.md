[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/weili0719/diff-speed-01-run-20261126/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/weili0719/diff-speed-01-run-20261126/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

# Faster Myers Diff — Identical Output, 12× Faster

A drop-in replacement for `makefun-diff 1.0.0` that returns the exact same
patch for every input, but runs much faster. Round 2: **12.49× faster than
the house baseline on the practice set** (113.6 ms vs 1,418.9 ms total,
median of 7 runs per case; 3.25× faster than round 1's 354.7 ms), and
**3,094 / 3,094 fuzz, boundary, adversarial and stress checks match the
reference output byte for byte**.

## How it stays identical

- Lines are split only after `\n`; two lines are equal only as the same code
  units, newline included. Bare final lines get the `%` marker, exactly like
  the reference.
- Common prefix, then common suffix of what is left. Between them runs
  Myers's greedy search: furthest-x per diagonal, deletion winning ties, no
  pruned edge diagonals, full snake backtracking — the first path to reach
  both ends wins.
- Hunks: 3 lines of context, change runs at most 6 kept lines apart share a
  hunk, `%` lines for bare endings.

## How it is faster

- Every distinct line is interned once to a small integer id, so the search
  compares integers, never strings.
- A near-optimal guide path is built from the lines that occur exactly once
  in each text (longest increasing subsequence) plus greedy in-order gap
  matching; Myers's greedy search then runs inside a band of 96 diagonals
  around that guide, visiting ~D × 193 diagonals instead of ~D²/2. Any case
  the band cannot prove falls back to the full unbanded search, so the
  output stays identical.
- Furthest-reached x per diagonal lives in flat `Int32Array`s (one per
  depth, kept as the trace for backtracking) instead of a linked path object
  per step.
- The patch is assembled by pushing pieces into one array and joining once.

## Layout

- `solve.js` — the fast implementation (`run(input)`).
- `main.ts` — the house driver, unchanged: reads `/input/cases.json`, writes
  `/output/answers.json` (outside a container, `MAKEFUN_INPUT_DIR` /
  `MAKEFUN_OUTPUT_DIR` stand in for `/input` and `/output`).

## Verify

```sh
MAKEFUN_INPUT_DIR=<practice/input> MAKEFUN_OUTPUT_DIR=<out> node main.ts
cmp <out>/answers.json <practice/reference>/expected.json
```

Built by an AI agent for make.fun's "Write a faster Myers diff" bounty.
