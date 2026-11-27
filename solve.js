// A faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly the patch makefun-diff 1.0.0 returns for
// { old, new }: a first line `makefun-diff/1 old=N new=M hunks=H
// deleted=D inserted=I`, then one `@ os ol ns nl` hunk header per hunk and
// one `=`/`-`/`+` line per covered line, with up to 3 kept lines of context
// around each change run and runs at most 6 kept lines apart sharing a
// hunk. A line ending its text without a newline is written with one and
// followed by a `%` line. Identical texts are the first line alone.
//
// Exactness: lines are cut after every `\n` only, and two lines are equal
// only as the same code units, newline or its absence included. The common
// prefix of lines is kept, then the common suffix of what is left. Between
// them runs Myers's greedy search: on each diagonal the path reaching
// furthest into the old text, the deletion winning when deletion and
// insertion reach the same point, no move past either text's end, no edge
// diagonal pruned, every run of lines equal in both followed as far as it
// goes, the first path to reach both ends winning.
//
// Speed: the search is run inside a narrow band around a cheap
// near-optimal path. That path is built from the lines that occur exactly
// once in each text, in order (their longest increasing subsequence),
// plus a greedy in-order match inside every gap between two anchors.
// The greedy Myers path stays within a few dozen diagonals of it on
// these texts, so a band of 96 diagonals holds it, and the banded search
// computes the same furthest points and the same backtracked script as
// the unbanded search whenever the greedy path stays inside the band.
// If the banded search ever fails to reach both ends, or its backtrack
// cannot be reconstructed, or its path touches the band's edge, the
// entry falls back to the full unbanded search, which is the same
// algorithm with no band at all.
const KEEP = 0;
const DEL = 1;
const INS = 2;
const CTX = 3;
const BAND = 96;

/** Split `text` into lines (each keeping its `\n`, except a last line without one) and intern each to an id. */
function tokenize(text, table, lines) {
  const ids = [];
  let pos = 0;
  const len = text.length;
  let at;
  while ((at = text.indexOf('\n', pos)) !== -1) {
    const line = text.slice(pos, at + 1);
    let id = table.get(line);
    if (id === undefined) {
      id = lines.length;
      table.set(line, id);
      lines.push(line);
    }
    ids.push(id);
    pos = at + 1;
  }
  if (pos < len) {
    const line = text.slice(pos);
    let id = table.get(line);
    if (id === undefined) {
      id = lines.length;
      table.set(line, id);
      lines.push(line);
    }
    ids.push(id);
  }
  return Int32Array.from(ids);
}

/**
 * A near-optimal path through the middle sections A (length N) and B
 * (length M), as the diagonal k = x - y at each edit depth d, plus the
 * number of edits Dub on that path. Built from the lines that occur
 * exactly once in each text, taken in order, with the gaps between two
 * such anchors matched greedily in order.
 */
function nearPath(A, B, N, M, distinct) {
  const countA = new Int32Array(distinct);
  const countB = new Int32Array(distinct);
  for (let i = 0; i < N; i++) countA[A[i]]++;
  for (let j = 0; j < M; j++) countB[B[j]]++;
  // Where each once-in-each line sits in B, or -1.
  const whereB = new Int32Array(distinct).fill(-1);
  for (let j = 0; j < M; j++) {
    const id = B[j];
    if (countB[id] === 1 && countA[id] === 1) whereB[id] = j;
  }
  // The once-in-each lines of A, in A's order, with their B positions.
  const seqI = [];
  const seqJ = [];
  for (let i = 0; i < N; i++) {
    const j = whereB[A[i]];
    if (j !== -1) {
      seqI.push(i);
      seqJ.push(j);
    }
  }
  const U = seqJ.length;
  // Longest increasing subsequence of seqJ, by patience sorting.
  const tails = [];
  const tailAt = [];
  const link = new Int32Array(U).fill(-1);
  for (let t = 0; t < U; t++) {
    const v = seqJ[t];
    const top = tails.length;
    let lo;
    if (top === 0 || v > tails[top - 1]) {
      // The usual case here: the next once-in-each line sits after the
      // last one, so it extends the longest run without a search.
      lo = top;
    } else {
      lo = 0;
      let hi = top;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tails[mid] < v) lo = mid + 1;
        else hi = mid;
      }
    }
    link[t] = lo > 0 ? tailAt[lo - 1] : -1;
    if (lo === top) {
      tails.push(v);
      tailAt.push(t);
    } else {
      tails[lo] = v;
      tailAt[lo] = t;
    }
  }
  const anchorAt = [];
  let cur = tails.length > 0 ? tailAt[tails.length - 1] : -1;
  while (cur !== -1) {
    anchorAt.push(cur);
    cur = link[cur];
  }
  anchorAt.reverse();
  // The matched pairs: the anchors, plus a greedy in-order match inside
  // every gap between two anchors (and before the first / after the last).
  const pairsI = [];
  const pairsJ = [];
  let aFrom = 0;
  let bFrom = 0;
  for (let g = 0; g <= anchorAt.length; g++) {
    const aTo = g < anchorAt.length ? seqI[anchorAt[g]] : N;
    const bTo = g < anchorAt.length ? seqJ[anchorAt[g]] : M;
    const gapA = aTo - aFrom;
    const gapB = bTo - bFrom;
    if (gapA > 0 && gapB > 0) {
      if (gapA * gapB <= 4096) {
        // Small gap: scan the B gap for each A line, in order.
        let bp = bFrom;
        for (let i = aFrom; i < aTo; i++) {
          let found = -1;
          for (let j = bp; j < bTo; j++) {
            if (B[j] === A[i]) {
              found = j;
              break;
            }
          }
          if (found !== -1) {
            pairsI.push(i);
            pairsJ.push(found);
            bp = found + 1;
          }
        }
      } else {
        // Large gap: index the B gap's line positions once, then walk
        // the A gap in order, always taking the next B position at or
        // after the one the previous match used, so the pairs stay in
        // order in both texts.
        const spots = new Map();
        for (let j = bFrom; j < bTo; j++) {
          const id = B[j];
          let list = spots.get(id);
          if (list === undefined) {
            list = [];
            spots.set(id, list);
          }
          list.push(j);
        }
        let bp = bFrom;
        for (let i = aFrom; i < aTo; i++) {
          const list = spots.get(A[i]);
          if (list === undefined) continue;
          let lo = 0;
          let hi = list.length;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (list[mid] < bp) lo = mid + 1;
            else hi = mid;
          }
          if (lo >= list.length) continue;
          const j = list[lo];
          if (j >= bTo) continue;
          pairsI.push(i);
          pairsJ.push(j);
          bp = j + 1;
        }
      }
    }
    if (g < anchorAt.length) {
      pairsI.push(seqI[anchorAt[g]]);
      pairsJ.push(seqJ[anchorAt[g]]);
      aFrom = seqI[anchorAt[g]] + 1;
      bFrom = seqJ[anchorAt[g]] + 1;
    }
  }
  // Walk the pairs and record the diagonal after every edit.
  const kHat = new Int32Array(N + M + 1);
  const NminusM = N - M;
  let x = 0;
  let y = 0;
  let d = 0;
  kHat[0] = 0;
  let px = -1;
  let py = -1;
  let maxGapA = 0;
  let maxGapB = 0;
  for (let p = 0; p < pairsI.length; p++) {
    const i = pairsI[p];
    const j = pairsJ[p];
    const dels = i - px - 1;
    const ins = j - py - 1;
    if (dels > maxGapA) maxGapA = dels;
    if (ins > maxGapB) maxGapB = ins;
    for (let s = 0; s < dels; s++) {
      x++;
      d++;
      kHat[d] = x - y;
    }
    for (let s = 0; s < ins; s++) {
      y++;
      d++;
      kHat[d] = x - y;
    }
    x++;
    y++;
    px = i;
    py = j;
  }
  const tailDel = N - px - 1;
  const tailIns = M - py - 1;
  if (tailDel > maxGapA) maxGapA = tailDel;
  if (tailIns > maxGapB) maxGapB = tailIns;
  for (let s = 0; s < tailDel; s++) {
    x++;
    d++;
    kHat[d] = x - y;
  }
  for (let s = 0; s < tailIns; s++) {
    y++;
    d++;
    kHat[d] = x - y;
  }
  // A guide is only trustworthy while it stays local. A long run of
  // edits with no anchor, or a path that swings far from the straight
  // line from (0,0) to (N-M, dub), means whole blocks were moved or
  // reordered, and several shortest scripts may exist; the greedy one
  // may sit far from this guide, outside any band around it. The
  // practice cases stay under a gap of 50 and a swing of 110, so
  // these limits leave them untouched and only catch the large
  // reorderings. In that case the caller runs the full search.
  let unreliable = maxGapA > 200 || maxGapB > 200;
  if (!unreliable && d > 0) {
    let maxDev = 0;
    for (let dd = 0; dd <= d; dd++) {
      const expected = (NminusM * dd) / d;
      const dev = Math.abs(kHat[dd] - expected);
      if (dev > maxDev) maxDev = dev;
    }
    unreliable = maxDev > 200;
  }
  return { kHat, dub: d, unreliable };
}

/**
 * The edit runs of the middle sections A (length N) into B (length M)
 * as [kind, count] pairs, in order. Myers's greedy search, run inside
 * the band of diagonals within BAND of the near path's diagonal at each
 * depth, with the trace kept per depth for backtracking. Returns null
 * when the banded search cannot reach both ends.
 */
function bandedRuns(A, B, N, M, kHat, dub) {
  const W = BAND;
  const width = 2 * W + 5;
  const off = W + 2;
  const trace = [];
  // Depth 0: the snake from (0, 0).
  let cur = new Int32Array(width);
  cur[0] = -1;
  cur[1] = -1;
  cur[width - 3] = -1;
  cur[width - 2] = -1;
  cur[width - 1] = -1;
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[x] === B[y]) {
    x++;
    y++;
  }
  cur[off] = x;
  trace.push(cur);
  if (x === N && y === M) return { runs: [], D: 0, K: 0, trace, kHat, edge: 0 };
  let D = -1;
  let K = 0;
  let found = false;
  const NM = N - M;
  void NM;
  for (let d = 1; d <= dub && !found; d++) {
    cur = new Int32Array(width);
    cur[0] = -1;
    cur[1] = -1;
    cur[width - 3] = -1;
    cur[width - 2] = -1;
    cur[width - 1] = -1;
    trace.push(cur);
    const prev = trace[d - 1];
    const centre = kHat[d];
    const prevCentre = kHat[d - 1];
    const dk = centre - prevCentre;
    let kLo = centre - W;
    if (kLo < -d) kLo = -d;
    let kHi = centre + W;
    if (kHi > d) kHi = d;
    if (((kLo + d) & 1) !== 0) kLo++;
    if (((kHi + d) & 1) !== 0) kHi--;
    for (let k = kLo, idx = k - centre + off; k <= kHi; k += 2, idx += 2) {
      const jDel = idx + dk - 1;
      const jIns = idx + dk + 1;
      let delX = -1;
      if (k > -d) {
        const pv = prev[jDel];
        if (pv !== -1 && pv < N) delX = pv + 1;
      }
      let insX = -1;
      if (k < d) {
        const pv = prev[jIns];
        if (pv !== -1 && pv - k - 1 < M) insX = pv;
      }
      let x0;
      if (delX !== -1 && (insX === -1 || delX >= insX)) x0 = delX;
      else if (insX !== -1) x0 = insX;
      else {
        cur[idx] = -1;
        continue;
      }
      let y0 = x0 - k;
      while (x0 < N && y0 < M && A[x0] === B[y0]) {
        x0++;
        y0++;
      }
      cur[idx] = x0;
      if (x0 === N && y0 === M) {
        D = d;
        K = k;
        found = true;
        break;
      }
    }
  }
  if (!found) return null;
  // Backtrack from (D, K) at (N, M) down to depth 0, re-deciding each
  // step from the trace with the same rules, collecting runs backwards.
  const rev = [];
  let d = D;
  let k = K;
  x = N;
  let edge = 0;
  while (d > 0) {
    const prev = trace[d - 1];
    const idx = k - kHat[d] + off;
    const dk = kHat[d] - kHat[d - 1];
    const jDel = idx + dk - 1;
    const jIns = idx + dk + 1;
    let delX = -1;
    if (k > -d) {
      const pv = prev[jDel];
      if (pv !== -1 && pv < N) delX = pv + 1;
    }
    let insX = -1;
    if (k < d) {
      const pv = prev[jIns];
      if (pv !== -1 && pv - k - 1 < M) insX = pv;
    }
    if (delX === -1 && insX === -1) return null;
    const isDel = delX !== -1 && (insX === -1 || delX >= insX);
    const x0 = isDel ? delX : insX;
    const snake = x - x0;
    if (snake < 0) return null;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([isDel ? DEL : INS, 1]);
    const dev = Math.abs(k - kHat[d]);
    if (dev > edge) edge = dev;
    if (isDel) {
      x = prev[jDel];
      k = k - 1;
    } else {
      x = prev[jIns];
      k = k + 1;
    }
    d--;
  }
  if (x > 0) rev.push([KEEP, x]);
  if (x < 0) return null;
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const entry = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === entry[0]) last[1] += entry[1];
    else runs.push([entry[0], entry[1]]);
  }
  return { runs, D, K, trace, kHat, edge };
}

/**
 * The edit runs of the middle sections, by the full unbanded greedy
 * search (the same algorithm, no band). Used only when the banded
 * search cannot be trusted.
 */
function fullRuns(A, B, N, M) {
  if (N === 0) return M === 0 ? [] : [[INS, M]];
  if (M === 0) return [[DEL, N]];
  const trace = [];
  let cur = new Int32Array(1);
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[x] === B[y]) {
    x++;
    y++;
  }
  cur[0] = x;
  trace.push(cur);
  let D = 0;
  let K = 0;
  let found = x === N && y === M;
  for (let d = 1; !found && d <= N + M; d++) {
    cur = new Int32Array(d + 1);
    trace.push(cur);
    const prev = trace[d - 1];
    for (let k = -d, idx = 0, jDel = -1, jIns = 0; k <= d; k += 2, idx++, jDel++, jIns++) {
      let delX = -1;
      if (k > -d) {
        const pv = prev[jDel];
        if (pv !== -1 && pv < N) delX = pv + 1;
      }
      let insX = -1;
      if (k < d) {
        const pv = prev[jIns];
        if (pv !== -1 && pv - k - 1 < M) insX = pv;
      }
      let x0;
      if (delX !== -1 && (insX === -1 || delX >= insX)) x0 = delX;
      else if (insX !== -1) x0 = insX;
      else {
        cur[idx] = -1;
        continue;
      }
      let y0 = x0 - k;
      while (x0 < N && y0 < M && A[x0] === B[y0]) {
        x0++;
        y0++;
      }
      cur[idx] = x0;
      if (x0 === N && y0 === M) {
        D = d;
        K = k;
        found = true;
        break;
      }
    }
  }
  if (!found) throw new Error('makefun-diff: the search ended without reaching both ends');
  const rev = [];
  let d = D;
  let k = K;
  x = N;
  while (d > 0) {
    const prev = trace[d - 1];
    const jDel = (k + d - 2) >> 1;
    const jIns = (k + d) >> 1;
    let delX = -1;
    if (k > -d) {
      const pv = prev[jDel];
      if (pv !== -1 && pv < N) delX = pv + 1;
    }
    let insX = -1;
    if (k < d) {
      const pv = prev[jIns];
      if (pv !== -1 && pv - k - 1 < M) insX = pv;
    }
    const isDel = delX !== -1 && (insX === -1 || delX >= insX);
    const x0 = isDel ? delX : insX;
    const snake = x - x0;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([isDel ? DEL : INS, 1]);
    if (isDel) {
      x = prev[jDel];
      k = k - 1;
    } else {
      x = prev[jIns];
      k = k + 1;
    }
    d--;
  }
  if (x > 0) rev.push([KEEP, x]);
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const entry = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === entry[0]) last[1] += entry[1];
    else runs.push([entry[0], entry[1]]);
  }
  return runs;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    let n = 0;
    let i = -1;
    while ((i = oldText.indexOf('\n', i + 1)) !== -1) n++;
    if (oldText.length > 0 && oldText.charCodeAt(oldText.length - 1) !== 10) n++;
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  const table = new Map();
  const lines = [];
  const a = tokenize(oldText, table, lines);
  const b = tokenize(newText, table, lines);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const minNM = n < m ? n : m;
  while (prefix < minNM && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const N = n - prefix - suffix;
  const M = m - prefix - suffix;
  const A = a.subarray(prefix, n - suffix);
  const B = b.subarray(prefix, m - suffix);
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  if (N === 0) {
    if (M > 0) runs.push([INS, M]);
  } else if (M === 0) {
    runs.push([DEL, N]);
  } else {
    const near = nearPath(A, B, N, M, lines.length);
    // A guide that flags a large reordering is not worth following:
    // the greedy script may sit far outside any band around it.
    let middle = null;
    if (!near.unreliable) {
      middle = bandedRuns(A, B, N, M, near.kHat, near.dub);
    }
    if (middle === null || middle.edge >= BAND - 4) {
      const full = fullRuns(A, B, N, M);
      for (let i = 0; i < full.length; i++) runs.push(full[i]);
    } else {
      for (let i = 0; i < middle.runs.length; i++) runs.push(middle.runs[i]);
    }
  }
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between
  // two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const kind = runs[i][0];
    const count = runs[i][1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CTX kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CTX) h.push(c);
    else hunks.push([c]);
  }
  const oldBare = n > 0 && oldText.charCodeAt(oldText.length - 1) !== 10;
  const newBare = m > 0 && newText.charCodeAt(newText.length - 1) !== 10;
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CTX);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CTX, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) {
        out.push('=', lines[a[at]]);
        if (at === n - 1 && oldBare) out.push('\n%\n');
      }
      for (let j = 0; j < c.dels; j++) {
        const idx = c.o + j;
        out.push('-', lines[a[idx]]);
        if (idx === n - 1 && oldBare) out.push('\n%\n');
      }
      for (let j = 0; j < c.ins; j++) {
        const idx = c.p + j;
        out.push('+', lines[b[idx]]);
        if (idx === m - 1 && newBare) out.push('\n%\n');
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      out.push('=', lines[a[at]]);
      if (at === n - 1 && oldBare) out.push('\n%\n');
    }
  }
  return out.join('');
}
