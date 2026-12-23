type Op = { kind: "equal" | "delete" | "insert"; a: number; b: number };

/** Myers O((N+M)D) shortest edit script over unit keys. Returns null when more than `maxEdits` edits are needed. */
export function shortestEditScript(a: readonly string[], b: readonly string[], maxEdits: number): Op[] | null {
  const n = a.length, m = b.length, max = n + m, offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, maxEdits); d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!) ? v[k + 1 + offset]! : v[k - 1 + offset]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[k + offset] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
    if (found >= 0) break;
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  if (found < 0) return null;
  const ops: Op[] = [];
  let x = n, y = m;
  for (let d = found; d > 0; d--) {
    const previous = trace[d - 1]!;
    const at = (k: number) => previous[k + (d - 1)]!;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const previousK = down ? k + 1 : k - 1;
    const previousX = at(previousK), previousY = previousX - previousK;
    const startX = down ? previousX : previousX + 1;
    while (x > startX) { x--; y--; ops.push({ kind: "equal", a: x, b: y }); }
    if (down) ops.push({ kind: "insert", a: previousX, b: previousY });
    else ops.push({ kind: "delete", a: previousX, b: previousY });
    x = previousX; y = previousY;
  }
  while (x > 0 && y > 0) { x--; y--; ops.push({ kind: "equal", a: x, b: y }); }
  return ops.reverse();
}
