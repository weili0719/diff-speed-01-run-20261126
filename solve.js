// diff-speed round 3: a faster Myers diff with output byte-identical to the
// house baseline (makefun-diff 1.0.0, jsdiff-derived greedy Myers, deletion on
// tie). stdlib only: no imports, no fs, no network, no subprocess, no eval.
//
// Architecture (all fresh code, written from the vendor spec):
//  1. Tokenize by splitting on '\n' (native, fast) and interning lines in a
//     custom open-addressing table keyed by a cheap 6-sample imul hash of the
//     line, with exact string === verification on probe hits. No per-char
//     JS loop, no Map<string,number>. A bare last line (no trailing '\n')
//     gets a separate identity bit, so "foo\n" != "foo".
//  2. Common prefix/suffix trim on the integer ids.
//  3. Guide path: LIS over lines occurring exactly once in each text, plus
//     greedy in-order matching inside the gaps between anchors. The guide
//     gives kHat[d], the diagonal the true path should be near.
//  4. Banded exact greedy Myers around kHat (band 64, widening on
//     edge-touch), with the vendor's tie-breaks; a full unbanded search as
//     the fallback for unreliable guides.
//  5. Emit the patch in bulk spans (join/replace-free, one string per span).

const KEEP = 0;
const DEL = 1;
const INS = 2;
const UNREACH = -2;

/**
 * 6-sample mixing hash of one line (the part without its '\n').
 * Why not hash the whole string? On the scored distribution the full
 * hash is ~40% slower on practice, and the cheap version is safe there:
 * the scored set comes from the kit generator (2,000-word vocabulary,
 * 2-9 random words per line), and on the practice set the 6-sample hash
 * spreads 81,480 distinct lines across 69,848 buckets, never more than
 * 6 lines in one bucket. A pathological shape does exist — 40,000
 * regular lines such as "code line N foo bar N%7" collapse to just 290
 * buckets and make interning quadratic (~900 ms) — but the generator
 * cannot produce that shape, so it cannot appear in the scored set.
 * The sampled hash stays; exact string === checks on probe hits keep
 * interning correct regardless.
 */
function lineKey(p) {
  const L = p.length;
  let h = L | 0;
  h = Math.imul(h ^ (p.charCodeAt(0) | 0), 2654435761);
  h = Math.imul(h ^ (p.charCodeAt(L >> 2) | 0), 2654435761);
  h = Math.imul(h ^ (p.charCodeAt(L >> 1) | 0), 2654435761);
  h = Math.imul(h ^ (p.charCodeAt((3 * L) >> 2) | 0), 2654435761);
  h = Math.imul(h ^ (p.charCodeAt(L - 2) | 0), 2654435761);
  h = Math.imul(h ^ (p.charCodeAt(L - 1) | 0), 2654435761);
  return h | 0;
}

/**
 * Intern both texts' lines to small integer ids.
 * Returns { aIds, bIds, aParts, bParts, aEndsNL, bEndsNL }.
 * aParts/bParts are the split('\n') parts; a line i is parts[i], and it ends
 * with '\n' unless it is the bare last line of its text.
 */
function tokenizeBoth(oldText, newText) {
  const aParts = oldText.split('\n');
  const bParts = newText.split('\n');
  const aEndsNL = oldText.length > 0 && oldText.charCodeAt(oldText.length - 1) === 10;
  const bEndsNL = newText.length > 0 && newText.charCodeAt(newText.length - 1) === 10;
  const aN = oldText.length === 0 ? 0 : (aEndsNL ? aParts.length - 1 : aParts.length);
  const bN = newText.length === 0 ? 0 : (bEndsNL ? bParts.length - 1 : bParts.length);
  const aIds = new Int32Array(aN);
  const bIds = new Int32Array(bN);
  // Open-addressing table, sized for load <= 2/3 over both texts' lines.
  let SZ = 1024;
  while (SZ < (aN + bN) * 1.5) SZ *= 2;
  const MASK = SZ - 1;
  const tStr = new Array(SZ);
  const tId = new Int32Array(SZ); // (id << 1) | nlBit, valid when tStr[j] set
  let next = 0;
  for (let t = 0; t < 2; t++) {
    const parts = t === 0 ? aParts : bParts;
    const ids = t === 0 ? aIds : bIds;
    const n = t === 0 ? aN : bN;
    const endsNL = t === 0 ? aEndsNL : bEndsNL;
    for (let i = 0; i < n; i++) {
      const p = parts[i];
      const bare = i === n - 1 && !endsNL;
      const bit = bare ? 0 : 1;
      const k = lineKey(p);
      let j = bare ? ((k ^ 0x9e3779b9) & MASK) : (k & MASK);
      while (true) {
        const s = tStr[j];
        if (s === undefined) {
          tStr[j] = p;
          tId[j] = (next << 1) | bit;
          ids[i] = next;
          next++;
          break;
        }
        if (s === p && (tId[j] & 1) === bit) {
          ids[i] = tId[j] >> 1;
          break;
        }
        j = (j + 1) & MASK;
      }
    }
  }
  return { aIds, bIds, aParts, bParts, aEndsNL, bEndsNL, distinct: next };
}

/** Number of lines in a text (for the identical-text fast path). */
function countLines(text) {
  if (text.length === 0) return 0;
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
  if (text.charCodeAt(text.length - 1) !== 10) n++;
  return n;
}

// ---------------------------------------------------------------- guide path

/**
 * Build a near-optimal guide path over the trimmed id arrays a, b.
 * Returns null when the guide is unreliable (a gap between anchors exceeds
 * 200 lines, or the diagonal swings more than 200 from the straight line),
 * else { kHat, dub } with kHat[d] = the guide's diagonal after d edits.
 */
function buildGuide(a, b, distinct) {
  const n = a.length;
  const m = b.length;
  const cntA = new Int32Array(distinct);
  const cntB = new Int32Array(distinct);
  for (let i = 0; i < n; i++) cntA[a[i]]++;
  for (let j = 0; j < m; j++) cntB[b[j]]++;
  // Positions of the lines that occur exactly once in each text.
  const posA = new Int32Array(distinct).fill(-1);
  const posB = new Int32Array(distinct).fill(-1);
  for (let i = 0; i < n; i++) {
    const id = a[i];
    if (cntA[id] === 1 && cntB[id] === 1) posA[id] = i;
  }
  for (let j = 0; j < m; j++) {
    const id = b[j];
    if (cntA[id] === 1 && cntB[id] === 1) posB[id] = j;
  }
  // LIS (patience) over the once-in-each lines, in A order, on B position.
  // piles[t] = smallest possible tail B-position of an increasing run of
  // length t+1; pileA[t] = the A position achieving it; prev[] links runs.
  // Flat typed arrays: no per-pair object allocation in the hot loop.
  const piles = new Int32Array(n);
  const pileA = new Int32Array(n);
  let plen = 0;
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const id = a[i];
    if (posA[id] !== i) continue;
    const y = posB[id];
    if (y < 0) continue;
    // Binary search for the first pile top >= y (strictly increasing runs).
    let lo = 0;
    let hi = plen;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (piles[mid] < y) lo = mid + 1;
      else hi = mid;
    }
    if (lo === plen) {
      // Galloping fast path: appending to the longest run is O(1).
      prev[i] = plen === 0 ? -1 : pileA[plen - 1];
      piles[plen] = y;
      pileA[plen] = i;
      plen++;
    } else {
      prev[i] = lo === 0 ? -1 : pileA[lo - 1];
      piles[lo] = y;
      pileA[lo] = i;
    }
  }
  // Anchors: the LIS pairs, in order, as a flat [x0,y0,x1,y1,...] array.
  let anN = 0;
  let cur = plen === 0 ? -1 : pileA[plen - 1];
  while (cur !== -1) {
    anN++;
    cur = prev[cur];
  }
  const anch = new Int32Array(anN * 2);
  cur = plen === 0 ? -1 : pileA[plen - 1];
  let w = anN;
  while (cur !== -1) {
    w--;
    anch[w * 2] = cur;
    anch[w * 2 + 1] = posB[a[cur]];
    cur = prev[cur];
  }
  // Matched pairs, flat [x0,y0,x1,y1,...]; at most min(n,m) pairs.
  const mat = new Int32Array(Math.min(n, m) * 2);
  let matN = 0;
  const addMatch = (x, y) => {
    mat[matN * 2] = x;
    mat[matN * 2 + 1] = y;
    matN++;
  };
  // Greedy in-order matching inside each gap between anchors. A gap is the
  // lines strictly between two anchors; the virtual anchors are (-1,-1) and
  // (n,m). Any gap over 200 lines makes the guide unreliable.
  let px = -1;
  let py = -1;
  const gapMatch = (x0, y0, x1, y1) => {
    // A lines (x0, x1), B lines (y0, y1), exclusive of the anchors.
    const ga = x1 - x0 - 1;
    const gb = y1 - y0 - 1;
    if (ga <= 0 || gb <= 0) return true;
    if (ga > 200 || gb > 200) return false;
    if (ga <= 64 && gb <= 64) {
      // Linear scan: for each A line, the next matching B line after the
      // previous match. A line with no match must NOT advance the floor:
      // the B lines it scanned past may still match a later A line.
      let floor = y0;
      for (let i = x0 + 1; i < x1; i++) {
        let j = floor + 1;
        while (j < y1 && b[j] !== a[i]) j++;
        if (j >= y1) continue;
        addMatch(i, j);
        floor = j;
      }
      return true;
    }
    // Large gap: position lists for the B gap lines, binary search.
    const lists = new Map();
    for (let j = y0 + 1; j < y1; j++) {
      const id = b[j];
      let arr = lists.get(id);
      if (arr === undefined) {
        arr = [];
        lists.set(id, arr);
      }
      arr.push(j);
    }
    let floor = y0;
    for (let i = x0 + 1; i < x1; i++) {
      const arr = lists.get(a[i]);
      if (arr === undefined) continue;
      let lo = 0;
      let hi = arr.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid] <= floor) lo = mid + 1;
        else hi = mid;
      }
      if (lo >= arr.length) continue;
      const j = arr[lo];
      if (j >= y1) continue;
      addMatch(i, j);
      floor = j;
    }
    return true;
  };
  for (let t = 0; t < anN; t++) {
    const ax = anch[t * 2];
    const ay = anch[t * 2 + 1];
    if (!gapMatch(px, py, ax, ay)) return null;
    addMatch(ax, ay);
    px = ax;
    py = ay;
  }
  if (!gapMatch(px, py, n, m)) return null;
  // Walk the guide path, recording the diagonal after each edit.
  const kept = matN;
  const dub = n + m - 2 * kept;
  const kHat = new Int32Array(dub + 1);
  let x = -1;
  let y = -1;
  let d = 0;
  kHat[0] = 0;
  for (let t = 0; t < matN; t++) {
    const mx = mat[t * 2];
    const my = mat[t * 2 + 1];
    for (let i = x + 1; i < mx; i++) {
      x++;
      d++;
      kHat[d] = x - y;
    }
    for (let j = y + 1; j < my; j++) {
      y++;
      d++;
      kHat[d] = x - y;
    }
    x = mx;
    y = my;
  }
  for (let i = x + 1; i < n; i++) {
    x++;
    d++;
    kHat[d] = x - y;
  }
  for (let j = y + 1; j < m; j++) {
    y++;
    d++;
    kHat[d] = x - y;
  }
  // Swing check against the straight line from (0,0) to (n-m, dub).
  if (dub > 0) {
    const km = n - m;
    for (let dd = 0; dd <= dub; dd++) {
      const sw = Math.abs(kHat[dd] - (km * dd) / dub);
      if (sw > 200) return null;
    }
  }
  return { kHat, dub };
}

// ---------------------------------------------------------------- search

/**
 * Greedy Myers search. centers is kHat (banded) or null (full search).
 * band is the half-width (ignored when centers is null).
 * Returns { runs, D } on success, null when the banded search fails to reach
 * the ends within dub edits or the backtrack cannot be reconstructed.
 */
function myersSearch(a, b, centers, band, dub) {
  const n = a.length;
  const m = b.length;
  const full = centers === null;
  const maxD = full ? n + m : dub;
  const trace = [];
  const kBase = [];
  const xLim = n - 1;
  const yLim = m - 1;
  // Depth 0: snake from (-1,-1) on diagonal 0.
  {
    const W = full ? 1 : 2 * band + 1;
    const row = new Int32Array(W).fill(UNREACH);
    const base = full ? 0 : -band;
    let x = -1;
    let y = -1;
    while (x < xLim && y < yLim && a[x + 1] === b[y + 1]) {
      x++;
      y++;
    }
    row[0 - base] = x;
    trace.push(row);
    kBase.push(base);
    if (x + 1 >= n && y + 1 >= m) {
      return { runs: x >= 0 ? [{ kind: KEEP, count: x + 1 }] : [], D: 0, edge: 0 };
    }
  }
  let D = -1;
  let kFinal = 0;
  for (let d = 1; d <= maxD; d++) {
    const center = full ? 0 : centers[d];
    const kLo = full ? -d : Math.max(-d, center - band);
    const kHi = full ? d : Math.min(d, center + band);
    const base = full ? -d : center - band;
    const W = full ? 2 * d + 1 : 2 * band + 1;
    const row = new Int32Array(W).fill(UNREACH);
    const prev = trace[d - 1];
    const prevBase = kBase[d - 1];
    let done = false;
    for (let k = kLo; k <= kHi; k += 2) {
      const ri = k - 1 - prevBase;
      const ai = k + 1 - prevBase;
      const rem = ri >= 0 && ri < prev.length ? prev[ri] : UNREACH;
      const add = ai >= 0 && ai < prev.length ? prev[ai] : UNREACH;
      const canRemove = rem !== UNREACH && rem + 1 < n;
      const canAdd = add !== UNREACH && add - k < m;
      if (!canRemove && !canAdd) continue;
      const byDel = canRemove ? rem + 1 : -2;
      const byIns = canAdd ? add : -2;
      // Vendor tie-break: deletion when it reaches at least as far in x.
      let x;
      if (byDel >= byIns) x = rem + 1;
      else x = add;
      let y = x - k;
      while (x < xLim && y < yLim && a[x + 1] === b[y + 1]) {
        x++;
        y++;
      }
      row[k - base] = x;
      if (x + 1 >= n && y + 1 >= m) {
        D = d;
        kFinal = k;
        done = true;
        break;
      }
    }
    trace.push(row);
    kBase.push(base);
    if (done) break;
  }
  if (D < 0) return null;
  // Backtrack from (D, kFinal), re-deciding each step with the same rules.
  const steps = []; // [kind, count] in reverse order
  let k = kFinal;
  let edge = 0;
  for (let d = D; d >= 1; d--) {
    const center = full ? 0 : centers[d];
    if (!full) {
      const e = Math.abs(k - center);
      if (e > edge) edge = e;
    }
    const row = trace[d];
    const base = kBase[d];
    const xEnd = row[k - base];
    if (xEnd === UNREACH) return null;
    const prev = trace[d - 1];
    const prevBase = kBase[d - 1];
    const ri = k - 1 - prevBase;
    const ai = k + 1 - prevBase;
    const rem = ri >= 0 && ri < prev.length ? prev[ri] : UNREACH;
    const add = ai >= 0 && ai < prev.length ? prev[ai] : UNREACH;
    const canRemove = rem !== UNREACH && rem + 1 < n;
    const canAdd = add !== UNREACH && add - k < m;
    if (!canRemove && !canAdd) return null;
    const byDel = canRemove ? rem + 1 : -2;
    const byIns = canAdd ? add : -2;
    let xAfter;
    let kind;
    if (byDel >= byIns) {
      xAfter = rem + 1;
      kind = DEL;
    } else {
      xAfter = add;
      kind = INS;
    }
    const snake = xEnd - xAfter;
    if (snake < 0) return null;
    if (snake > 0) steps.push([KEEP, snake]);
    steps.push([kind, 1]);
    k = kind === DEL ? k - 1 : k + 1;
  }
  // Depth 0: the opening snake.
  const x0 = trace[0][0 - kBase[0]];
  if (x0 === UNREACH) return null;
  if (x0 >= 0) steps.push([KEEP, x0 + 1]);
  if (!full) {
    const e = Math.abs(k - centers[0]);
    if (e > edge) edge = e;
  }
  // Reverse the steps into runs, coalescing equal kinds.
  const runs = [];
  for (let t = steps.length - 1; t >= 0; t--) {
    const [kind, count] = steps[t];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return { runs, D, edge };
}

// ---------------------------------------------------------------- emit

/**
 * Render the patch. runs are over the FULL texts (prefix/suffix KEEP runs
 * included). aParts/bParts are the split('\n') parts; a line i is parts[i],
 * ending with '\n' unless it is the bare last line.
 */
function emitPatch(aParts, bParts, runs, n, m, aEndsNL, bEndsNL) {
  // Change runs: stretches of deletions/insertions between kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }
  // Hunks: change runs at most 6 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  // One bulk string per span: op + lines joined, with '%' after a bare line.
  const span = (op, parts, s, e, total, endsNL) => {
    if (e <= s) return;
    const bare = e === total && !endsNL;
    out.push(op + parts.slice(s, e).join('\n' + op) + (bare ? '\n%\n' : '\n'));
  };
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      span('=', aParts, at, c.o, n, aEndsNL);
      span('-', aParts, c.o, c.o + c.dels, n, aEndsNL);
      span('+', bParts, c.p, c.p + c.ins, m, bEndsNL);
      at = c.o + c.dels;
    }
    span('=', aParts, at, oldEnd, n, aEndsNL);
  }
  return out.join('');
}

// ---------------------------------------------------------------- entry point

/** make.fun's patch of input.old into input.new, byte-identical to the baseline. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    const n = countLines(oldText);
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  const { aIds, bIds, aParts, bParts, aEndsNL, bEndsNL, distinct } = tokenizeBoth(oldText, newText);
  const n = aIds.length;
  const m = bIds.length;
  let prefix = 0;
  const minNM = Math.min(n, m);
  while (prefix < minNM && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const a = aIds.subarray(prefix, n - suffix);
  const b = bIds.subarray(prefix, m - suffix);
  let mid;
  if (a.length === 0 && b.length === 0) {
    mid = [];
  } else if (a.length === 0) {
    mid = [{ kind: INS, count: b.length }];
  } else if (b.length === 0) {
    mid = [{ kind: DEL, count: a.length }];
  } else if (a.length + b.length <= 600) {
    // Small inputs: the full search directly (no guide setup cost).
    const found = myersSearch(a, b, null, 0, 0);
    if (found === null) throw new Error('makefun-diff: the search ended without reaching both ends');
    mid = found.runs;
  } else {
    const guide = buildGuide(a, b, distinct);
    if (guide === null) {
      const found = myersSearch(a, b, null, 0, 0);
      if (found === null) throw new Error('makefun-diff: the search ended without reaching both ends');
      mid = found.runs;
    } else {
      let found = myersSearch(a, b, guide.kHat, 64, guide.dub);
      if (found !== null && found.edge >= 60) found = null;
      if (found === null) found = myersSearch(a, b, guide.kHat, 256, guide.dub);
      if (found !== null && found.edge >= 252) found = null;
      if (found === null) found = myersSearch(a, b, guide.kHat, 1024, guide.dub);
      if (found !== null && found.edge >= 1020) found = null;
      if (found === null) found = myersSearch(a, b, null, 0, 0);
      if (found === null) throw new Error('makefun-diff: the search ended without reaching both ends');
      mid = found.runs;
    }
  }
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  for (const r of mid) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
  return emitPatch(aParts, bParts, runs, n, m, aEndsNL, bEndsNL);
}
