/**
 * Line diff (Myers, O(ND)) with a fallback for very different texts. Produces display rows and hunks.
 */

export interface DiffRow {
  op: ' ' | '+' | '-';
  a?: number;
  b?: number;
  text: string;
}

export function diffLines(oldText: string, newText: string): DiffRow[] {
  const a = oldText.replace(/\r\n/g, '\n').split('\n');
  const b = newText.replace(/\r\n/g, '\n').split('\n');
  if (a[a.length - 1] === '') a.pop();
  if (b[b.length - 1] === '') b.pop();
  // Trim common head and tail to keep the core small.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const A = a.slice(head, a.length - tail);
  const B = b.slice(head, b.length - tail);
  const core = myers(A, B);
  const rows: DiffRow[] = [];
  for (let i = 0; i < head; i++) rows.push({ op: ' ', a: i + 1, b: i + 1, text: a[i] });
  let ai = head;
  let bi = head;
  for (const op of core) {
    if (op === ' ') rows.push({ op, a: ++ai, b: ++bi, text: a[ai - 1] });
    else if (op === '-') rows.push({ op, a: ++ai, text: a[ai - 1] });
    else rows.push({ op, b: ++bi, text: b[bi - 1] });
  }
  for (let i = 0; i < tail; i++) rows.push({ op: ' ', a: ++ai, b: ++bi, text: a[ai - 1] });
  return rows;
}

function myers(a: string[], b: string[]): (' ' | '+' | '-')[] {
  const n = a.length;
  const m = b.length;
  if (!n) return b.map(() => '+');
  if (!m) return a.map(() => '-');
  const max = n + m;
  if (n * m > 25_000_000) {
    // Too large to diff exactly: show as replace.
    return [...a.map(() => '-' as const), ...b.map(() => '+' as const)];
  }
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[max + k - 1] < v[max + k + 1]) ? v[max + k + 1] : v[max + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[max + k] = x;
      if (x >= n && y >= m) break outer;
    }
  }
  const ops: (' ' | '+' | '-')[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vv = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && vv[max + k - 1] < vv[max + k + 1]) ? k + 1 : k - 1;
    const prevX = vv[max + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push(' ');
      x--;
      y--;
    }
    if (d > 0) ops.push(x === prevX ? '+' : '-');
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

/** Keeps changed rows plus `context` lines around them; gaps become a single "..." row. */
export function hunks(rows: DiffRow[], context = 3): (DiffRow | { op: '…'; skipped: number })[] {
  const keep = new Array(rows.length).fill(false);
  rows.forEach((r, i) => {
    if (r.op !== ' ') for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) keep[j] = true;
  });
  const out: (DiffRow | { op: '…'; skipped: number })[] = [];
  let skipped = 0;
  rows.forEach((r, i) => {
    if (keep[i]) {
      if (skipped) out.push({ op: '…', skipped });
      skipped = 0;
      out.push(r);
    } else skipped++;
  });
  if (skipped) out.push({ op: '…', skipped });
  return out;
}

export const diffStats = (rows: DiffRow[]): { added: number; removed: number } => ({ added: rows.filter((r) => r.op === '+').length, removed: rows.filter((r) => r.op === '-').length });
