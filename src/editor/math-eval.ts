export function evaluateMathAt(source: string, start: number, end: number) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > source.length) return null;
  const line = start === end;
  let from = start, to = end;
  if (line) {
    if (source[to] === '\n' && source[to - 1] === '\r') from = --to;
    while (from > 0 && to - from <= 256 && !/[\r\n]/.test(source[from - 1])) from--;
    while (to < source.length && to - from <= 256 && !/[\r\n]/.test(source[to])) to++;
  }
  if (to - from > 256) return null;
  const raw = source.slice(from, to);
  if (/[\r\n]/.test(raw)) return null;
  let expr = raw.trimEnd();
  const equals = expr.endsWith('=');
  if (equals) expr = expr.slice(0, -1);
  if (line) {
    expr = expr.replace(/^\s*(?:>\s*|(?:#{1,6}|[-+*]|\d{1,9}[.)]|\[[ xX]\])\s+)*/, '');
    const colon = Math.max(expr.indexOf(':'), expr.indexOf('：'));
    if (colon >= 0) expr = expr.slice(colon + 1);
    expr = expr.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(expr)) return null;
  }
  const tokens = expr.match(/(?:\d{1,3}(?:,\d{3})+|\d(?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*|[^\s]/g) ?? [];
  let pos = 0, operated = false;
  function parse(minimum: number, depth: number): number {
    if (depth > 32) return NaN;
    const token = tokens[pos++];
    let value: number;
    if (token === '(') {
      value = parse(0, depth + 1);
      if (tokens[pos++] !== ')') return NaN;
    } else if (token === '+' || token === '-') {
      operated = true;
      value = (token === '-' ? -1 : 1) * parse(3, depth + 1);
    } else {
      value = token && /^[\d.]/.test(token) ? Number(token.replace(/[,_]/g, '')) : NaN;
    }
    while (Number.isFinite(value)) {
      const op = tokens[pos];
      // A percent followed by an operand is modulo. At an expression
      // boundary it is a postfix percentage, as in "200 * 15%".
      const percent = op === '%' && !/^[\d.(]/.test(tokens[pos + 1] ?? '');
      const level = percent ? 4 : op === '^' ? 3 : ['*', '/', '%'].includes(op) ? 2 : ['+', '-'].includes(op) ? 1 : 0;
      if (!level || level < minimum) break;
      pos++;
      operated = true;
      if (percent) { value /= 100; continue; }
      const rhs = parse(op === '^' ? level : level + 1, depth + Number(op === '^'));
      if (!Number.isFinite(rhs)) return NaN;
      value = op === '+' ? value + rhs : op === '-' ? value - rhs : op === '*' ? value * rhs
        : op === '/' ? value / rhs : op === '%' ? value % rhs : Math.abs(rhs) <= 1024 ? value ** rhs : NaN;
    }
    return value;
  }
  const value = parse(0, 0);
  if (!operated || pos !== tokens.length || !Number.isFinite(value)) return null;
  const result = String(Number.isInteger(value) ? value : Number(value.toPrecision(15)));
  const suffix = (equals ? ' ' : ' = ') + result;
  const content = raw.trimEnd(), at = from + content.length;
  return line ? { start: at, end: at, insert: suffix, result }
    : { start, end, insert: content + suffix + raw.slice(content.length), result };
}
