export interface DiffLimits {
  /** Maximum number of lines on either side. */
  maxLines?: number;
  maxEditDistance?: number;
  maxMs?: number;
}

export interface DiffLine {
  kind: 'equal' | 'insert' | 'delete';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
  unchanged: number;
  truncated: boolean;
  fallbackReason?: 'too_large' | 'timeout';
}

function fallback(reason: NonNullable<DiffResult['fallbackReason']>): DiffResult {
  return { lines: [], added: 0, removed: 0, unchanged: 0, truncated: true, fallbackReason: reason };
}

function limit(value: number | undefined, defaultValue: number) {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : defaultValue;
}

/** Myers shortest edit script. Snapshot d stores just the d + 1 reachable diagonals. */
export function computeLineDiff(oldText: string, newText: string, limits: DiffLimits = {}): DiffResult {
  const deadline = performance.now() + limit(limits.maxMs, 50);
  const expired = () => performance.now() >= deadline;
  const maxLines = Math.min(limit(limits.maxLines, 4000), 100_000);
  // Bound synchronous splitting/comparison even for one huge line or a caller-supplied budget.
  if (oldText.length + newText.length > 4 * 1024 * 1024) return fallback('too_large');
  if (expired()) return fallback('timeout');
  const split = (text: string) => text === '' ? [] : text.split(/\r?\n/, maxLines + 1);
  const a = split(oldText), b = split(newText);
  if (Math.max(a.length, b.length) > maxLines) return fallback('too_large');
  const maxD = Math.min(limit(limits.maxEditDistance, 1500), a.length + b.length, 3000);
  if (Math.abs(a.length - b.length) > maxD) return fallback('too_large');

  const trace: Int32Array[] = [];
  for (let d = 0; d <= maxD; d++) {
    if (expired()) return fallback('timeout');
    const prev = trace[d - 1];
    const row = new Int32Array(d + 1);
    trace.push(row);
    for (let i = 0; i <= d; i++) {
      if ((i & 63) === 0 && expired()) return fallback('timeout');
      const diagonal = 2 * i - d;
      let x = 0;
      if (d > 0) {
        x = i === 0 || (i < d && prev[i - 1] < prev[i]) ? prev[i] : prev[i - 1] + 1;
      }
      let y = x - diagonal;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x++; y++;
        if ((x & 63) === 0 && expired()) return fallback('timeout');
      }
      row[i] = x;
      if (x === a.length && y === b.length) {
        const lines: DiffLine[] = [];
        let added = 0, removed = 0;
        for (let depth = d; depth >= 0; depth--) {
          if (expired()) return fallback('timeout');
          const index = (x - y + depth) / 2;
          const prior = trace[depth - 1];
          const insert = depth > 0 && (index === 0 || (index < depth && prior[index - 1] < prior[index]));
          const endX = depth === 0 ? 0 : insert ? prior[index] : prior[index - 1] + 1;
          while (x > endX) {
            lines.push({ kind: 'equal', text: a[x - 1], oldLine: x--, newLine: y-- });
            if ((x & 63) === 0 && expired()) return fallback('timeout');
          }
          if (depth === 0) break;
          if (insert) {
            lines.push({ kind: 'insert', text: b[y - 1], newLine: y-- });
            added++;
          } else {
            lines.push({ kind: 'delete', text: a[x - 1], oldLine: x-- });
            removed++;
          }
        }
        lines.reverse();
        if (expired()) return fallback('timeout');
        return { lines, added, removed, unchanged: a.length - removed, truncated: false };
      }
    }
  }
  return fallback(expired() ? 'timeout' : 'too_large');
}
