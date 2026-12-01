export interface DiffLimits {
  /** Maximum number of lines per side after removing common ends. */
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
  // Cap total output independently of the smaller Myers work budget.
  if (oldText.length + newText.length > 4 * 1024 * 1024) return fallback('too_large');
  const split = (text: string) => text === '' ? [] : text.split(text.includes('\r') ? /\r\n|[\r\n]/ : '\n', 100_001);
  if (performance.now() >= deadline) return fallback('timeout');
  return diffTokens(split(oldText), split(newText), limits, deadline);
}

function diffTokens(a: string[], b: string[], limits: DiffLimits, deadline: number): DiffResult {
  const expired = () => performance.now() >= deadline;
  if (Math.max(a.length, b.length) > 100_000) return fallback('too_large');
  let prefix = 0;
  let aEnd = a.length, bEnd = b.length;
  while (prefix < aEnd && prefix < bEnd && a[prefix] === b[prefix]) prefix++;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) { aEnd--; bEnd--; }
  const width = aEnd - prefix, height = bEnd - prefix;
  if (Math.max(width, height) > limit(limits.maxLines, 4000)) return fallback('too_large');
  const maxD = Math.min(limit(limits.maxEditDistance, 1500), width + height, 3000);
  if (Math.abs(width - height) > maxD) return fallback('too_large');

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
      while (x < width && y < height && a[prefix + x] === b[prefix + y]) {
        x++; y++;
        if ((x & 63) === 0 && expired()) return fallback('timeout');
      }
      row[i] = x;
      if (x === width && y === height) {
        // With edit distance d, (height - width + d) / 2 edits are insertions.
        const lines = new Array<DiffLine>(a.length + (height - width + d) / 2);
        let at = lines.length - (a.length - aEnd);
        let added = 0, removed = 0;
        for (let depth = d; depth >= 0; depth--) {
          if (expired()) return fallback('timeout');
          const index = (x - y + depth) / 2;
          const prior = trace[depth - 1];
          const insert = depth > 0 && (index === 0 || (index < depth && prior[index - 1] < prior[index]));
          const endX = depth === 0 ? 0 : insert ? prior[index] : prior[index - 1] + 1;
          while (x > endX) {
            lines[--at] = { kind: 'equal', text: a[prefix + x - 1], oldLine: prefix + x--, newLine: prefix + y-- };
            if ((x & 63) === 0 && expired()) return fallback('timeout');
          }
          if (depth === 0) break;
          if (insert) {
            lines[--at] = { kind: 'insert', text: b[prefix + y - 1], newLine: prefix + y-- };
            added++;
          } else {
            lines[--at] = { kind: 'delete', text: a[prefix + x - 1], oldLine: prefix + x-- };
            removed++;
          }
        }
        for (let i = prefix; i > 0; i--) {
          lines[--at] = { kind: 'equal', text: a[i - 1], oldLine: i, newLine: i };
        }
        at = lines.length - (a.length - aEnd);
        for (let i = aEnd, j = bEnd; i < a.length; i++, j++) {
          lines[at++] = { kind: 'equal', text: a[i], oldLine: i + 1, newLine: j + 1 };
        }
        if (expired()) return fallback('timeout');
        return { lines, added, removed, unchanged: a.length - removed, truncated: false };
      }
    }
  }
  return fallback(expired() ? 'timeout' : 'too_large');
}

type DiffHunk = DiffLine | { kind: 'fold'; lines: DiffLine[] };

export function collapseDiffHunks(lines: DiffLine[], context = 3): DiffHunk[] {
  const visible = limit(context, 3);
  const hunks: DiffHunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== 'equal') { hunks.push(lines[i++]); continue; }
    const start = i;
    while (i < lines.length && lines[i].kind === 'equal') i++;
    const from = start === 0 ? start : Math.min(i, start + visible);
    const to = i === lines.length ? i : Math.max(from, i - visible);
    for (let j = start; j < from; j++) hunks.push(lines[j]);
    if (to > from) hunks.push({ kind: 'fold', lines: lines.slice(from, to) });
    for (let j = to; j < i; j++) hunks.push(lines[j]);
  }
  return hunks;
}

type InlinePart = Pick<DiffLine, 'kind' | 'text'>;

/** Diff Unicode code points and coalesce neighboring edits. Large pairs keep plain line styling. */
export function computeInlineWordDiff(oldLine: string, newLine: string): InlinePart[] {
  if (oldLine.length + newLine.length > 2048) return [];
  const diff = diffTokens(Array.from(oldLine), Array.from(newLine), { maxEditDistance: 64 }, performance.now() + 4);
  const parts: InlinePart[] = [];
  for (const { kind, text } of diff.lines) {
    const previous = parts.at(-1);
    if (previous?.kind === kind) previous.text += text;
    else parts.push({ kind, text });
  }
  return parts;
}
