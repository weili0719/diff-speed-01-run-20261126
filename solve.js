// Faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly the patch makefun-diff 1.0.0 returns for
// { old, new }: a first line `makefun-diff/1 old=N new=M hunks=H deleted=D
// inserted=I`, then one `@ os ol ns nl` hunk header per hunk and one
// `=`/`-`/`+` line per covered line, with up to 3 kept lines of context
// around each change run and runs at most 6 kept lines apart sharing a
// hunk. A line ending its text without a newline is written with one and
// followed by a `%` line. Identical texts are the first line alone.
//
// How it stays identical: lines are cut after every `\n` only, and two
// lines are equal only as the same code units, newline or its absence
// included. The common prefix of lines is kept, then the common suffix of
// what is left. Between them runs Myers's greedy search: on each diagonal
// the path reaching furthest into the old text, the deletion winning when
// deletion and insertion reach the same point, no move past either text's
// end, no edge diagonal pruned, every run of lines equal in both followed
// as far as it goes, the first path to reach both ends winning.
//
// How it is faster: every distinct line is interned once to a small
// integer id, so the search compares integers, never strings; the search
// keeps its furthest-reached x per diagonal in flat Int32Arrays (one per
// depth, kept as the trace for backtracking) instead of allocating a
// linked path object per step; and the patch is assembled by pushing
// pieces into one array and joining once.
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const CONTEXT = 3;

/** Split `text` into its lines (each keeping its `\n`, except a last line without one) and intern each to an id. */
function tokenize(text, intern, strings) {
  const ids = [];
  let pos = 0;
  const len = text.length;
  let idx;
  while ((idx = text.indexOf('\n', pos)) !== -1) {
    const line = text.slice(pos, idx + 1);
    let id = intern.get(line);
    if (id === undefined) {
      id = strings.length;
      intern.set(line, id);
      strings.push(line);
    }
    ids.push(id);
    pos = idx + 1;
  }
  if (pos < len) {
    const line = text.slice(pos);
    let id = intern.get(line);
    if (id === undefined) {
      id = strings.length;
      intern.set(line, id);
      strings.push(line);
    }
    ids.push(id);
  }
  return Int32Array.from(ids);
}

/**
 * The edit runs of the middle sections A (length N) into B (length M),
 * as [kind, count] pairs with kind KEEP/DELETE/INSERT, in order.
 * Myers's greedy search with the deletion tie-break, run forward over
 * furthest-x-per-diagonal arrays, then backtracked over the trace.
 */
function myersRuns(A, B, N, M) {
  if (N === 0) return M === 0 ? [] : [[INSERT, M]];
  if (M === 0) return [[DELETE, N]];
  const trace = [];
  // Depth 0: the snake from (0, 0).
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
    // Compact diagonal index: diagonal k at depth d lives at (k + d) / 2.
    // jDel is the prev index of diagonal k - 1, jIns of diagonal k + 1.
    for (let k = -d, idx = 0, jDel = -1, jIns = 0; k <= d; k += 2, idx++, jDel++, jIns++) {
      // Deletion candidate: one old line past the (d-1)-point on k-1.
      let delX = -1;
      if (k > -d) {
        const pv = prev[jDel];
        if (pv !== -1 && pv < N) delX = pv + 1;
      }
      // Insertion candidate: one new line past the (d-1)-point on k+1,
      // the old position unchanged.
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
      // Follow every run of lines equal in both as far as it goes.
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
  // Backtrack: from (D, K) at (N, M) down to depth 0, re-deciding each
  // step from the trace with the same rules, collecting runs backwards.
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
    rev.push([isDel ? DELETE : INSERT, 1]);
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
  const intern = new Map();
  const strings = [];
  const a = tokenize(oldText, intern, strings);
  const b = tokenize(newText, intern, strings);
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
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  const middle = myersRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix), N, M);
  for (let i = 0; i < middle.length; i++) runs.push(middle[i]);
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
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const oldBare = n > 0 && oldText.charCodeAt(oldText.length - 1) !== 10;
  const newBare = m > 0 && newText.charCodeAt(newText.length - 1) !== 10;
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) {
        out.push('=', strings[a[at]]);
        if (at === n - 1 && oldBare) out.push('\n%\n');
      }
      for (let j = 0; j < c.dels; j++) {
        const idx = c.o + j;
        out.push('-', strings[a[idx]]);
        if (idx === n - 1 && oldBare) out.push('\n%\n');
      }
      for (let j = 0; j < c.ins; j++) {
        const idx = c.p + j;
        out.push('+', strings[b[idx]]);
        if (idx === m - 1 && newBare) out.push('\n%\n');
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      out.push('=', strings[a[at]]);
      if (at === n - 1 && oldBare) out.push('\n%\n');
    }
  }
  return out.join('');
}
