import { editorButton, element, setLabel } from './dom';
import { createI18n, type ResolvedLocale } from '../i18n';
import type { EditMode } from './types';

export interface FindMatch { start: number; end: number }
export interface FindOptions { caseSensitive?: boolean; regex?: boolean; wholeWord?: boolean }

export const MAX_FIND_MATCHES = 2000;

// Tuple opcodes: [0, charTest] | [1, branchA, branchB] | [2, jumpTo] | [3, assertTest] | [4] (match).
type Budget = [deadline: number, steps: number, timedOut: boolean];
type Inst = [0, (ch: string) => boolean] | [1, number, number] | [2, number] | [3, (t: string, p: number, b: Budget) => boolean] | [4];
type Frag = [Inst[], boolean];

const MAX_INST = 512;
const unicodeWord = /[\p{L}\p{M}\p{N}_]/u;
const stepBack = (t: string, p: number) =>
  p <= 0 ? -1 : p >= 2 && (t.charCodeAt(p - 1) & 0xfc00) === 0xdc00 && (t.charCodeAt(p - 2) & 0xfc00) === 0xd800 ? p - 2 : p - 1;
const charStep = (t: string, p: number) => t.codePointAt(p)! > 0xffff ? 2 : 1;

function addThread(prog: Inst[], seen: Int32Array, gen: number, list: number[],
  pc: number, start: number, text: string, pos: number, b: Budget) {
  if (b[2] || seen[pc] === gen) return;
  seen[pc] = gen;
  const inst = prog[pc];
  if (inst[0] === 2) addThread(prog, seen, gen, list, inst[1], start, text, pos, b);
  else if (inst[0] === 1) {
    addThread(prog, seen, gen, list, inst[1], start, text, pos, b);
    addThread(prog, seen, gen, list, inst[2], start, text, pos, b);
  } else if (inst[0] === 3) {
    if (inst[1](text, pos, b) && !b[2]) addThread(prog, seen, gen, list, pc + 1, start, text, pos, b);
  } else list.push(pc, start);
}

// Unified O(|P| * |T|) PikeVM for unanchored leftmost-first search and constant-width lookarounds.
function runNfa(prog: Inst[], text: string, from: number, b: Budget, anchored = false, exactEnd = -1): FindMatch | null | 'timeout' {
  const seen = new Int32Array(prog.length);
  let gen = 0, curr: number[] = [], next: number[] = [], best: FindMatch | null = null;
  const limit = exactEnd >= 0 ? exactEnd : text.length;
  if (anchored) { gen = 1; addThread(prog, seen, gen, curr, 0, from, text, from, b); }
  for (let pos = from; ; ) {
    if (b[2] || ((++b[1] & 255) === 0 && performance.now() > b[0])) { b[2] = true; return 'timeout'; }
    if (!anchored && !best) {
      gen++;
      for (let i = 0; i < curr.length; i += 2) seen[curr[i]] = gen;
      addThread(prog, seen, gen, curr, 0, pos, text, pos, b);
      if (b[2]) return 'timeout';
    }
    const has = pos < limit, step = has ? charStep(text, pos) : 1, ch = has ? text.slice(pos, pos + step) : '';
    next.length = 0;
    gen++;
    for (let i = 0; i < curr.length; i += 2) {
      const pc = curr[i], start = curr[i + 1], inst = prog[pc];
      if (inst[0] === 4) {
        if (exactEnd < 0 || pos === exactEnd) { best = { start, end: pos }; if (anchored) return best; break; }
      } else if (has && inst[0] === 0 && inst[1](ch)) {
        addThread(prog, seen, gen, next, pc + 1, start, text, pos + step, b);
        if (b[2]) return 'timeout';
      }
    }
    const swap = curr; curr = next; next = swap;
    if (!has || (anchored && !curr.length) || (best && !curr.length)) return best;
    pos += step;
  }
}

function compileSafeRegex(source: string, cs: boolean, wholeWord: boolean): Inst[] | null {
  if (source.length > 200) return null;
  const uFlags = cs ? 'u' : 'iu';
  try { new RegExp(source, cs ? 'gu' : 'giu'); } catch { return null; }
  const wordRe = new RegExp('^\\w$', uFlags);
  const atBoundary = (t: string, p: number) => (p > 0 && wordRe.test(t[p - 1])) !== (p < t.length && wordRe.test(t[p]));
  let pos = 0, bail = false;
  const empty: Frag = [[], true];
  const shift = (c: Inst[], d: number): Inst[] =>
    c.map(x => x[0] === 1 ? [1, x[1] + d, x[2] + d] : x[0] === 2 ? [2, x[1] + d] : x);
  const split = (lazy: boolean, a: number, b: number): Inst => lazy ? [1, b, a] : [1, a, b];
  const unit = (raw: string): Frag => { const re = new RegExp(`^(?:${raw})$`, uFlags); return [[[0, (ch: string) => re.test(ch)]], false]; };
  const cat = (a: Inst[], b: Inst[]) => a.length + b.length > MAX_INST ? (bail = true, []) : [...a, ...shift(b, a.length)];

  function parseAtom(inLook: boolean): Frag {
    const ch = source[pos];
    if (ch === '(') {
      const m = /^\((?:\?(<=|<!|[:=!]|<[^>]+>))?/.exec(source.slice(pos))!;
      if (source[pos + 1] === '?' && !m[1]) { bail = true; return empty; }
      pos += m[0].length;
      const look = m[1] && m[1] !== ':' && (m[1][0] !== '<' || m[1].length === 2) ? m[1] : '';
      if (look && inLook) { bail = true; return empty; }
      const sub = parseExpr(inLook || !!look);
      if (bail || source[pos++] !== ')') { bail = true; return empty; }
      if (!look) return sub;
      const prog: Inst[] = [...sub[0], [4]], positive = look === '=' || look === '<=';
      if (look.length === 1) return [[[3, (t, p, b) => { const h = runNfa(prog, t, p, b, true); return !b[2] && (h !== null) === positive; }]], true];
      const maxChars = sub[0].reduce((n, x) => n + (x[0] === 0 ? 1 : 0), 0);
      return [[[3, (t, p, b) => {
        for (let s = p, k = 0; s >= 0 && k <= maxChars; k++, s = stepBack(t, s)) {
          const hit = runNfa(prog, t, s, b, true, p);
          if (b[2]) return false;
          if (hit) return positive;
        }
        return !positive;
      }]], true];
    }
    if (ch === '^') { pos++; return [[[3, (_t, p) => p === 0]], true]; }
    if (ch === '$') { pos++; return [[[3, (t, p) => p === t.length]], true]; }
    if (ch === '.') { pos++; return [[[0, (c: string) => !/[\n\r\u2028\u2029]/.test(c)]], false]; }
    if (ch === '[') {
      let end = pos + 1;
      while (end < source.length && source[end] !== ']') end += source[end] === '\\' ? 2 : 1;
      const raw = source.slice(pos, end + 1);
      pos = end + 1;
      return unit(raw);
    }
    if (ch === '\\') {
      const n = source[pos + 1];
      if (n === 'b' || n === 'B') { pos += 2; return [[[3, (t, p) => atBoundary(t, p) === (n === 'b')]], true]; }
      if ((n >= '1' && n <= '9') || source.startsWith('\\k<', pos)) { bail = true; return empty; }
      const raw = /^\\(?:[pPu]\{[^}]+\}|u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|c[A-Za-z]|[\s\S])/u.exec(source.slice(pos))![0];
      pos += raw.length;
      return unit(raw);
    }
    const lit = source.slice(pos, pos + charStep(source, pos));
    pos += lit.length;
    return cs || lit.toLowerCase() === lit.toUpperCase() ? [[[0, (c: string) => c === lit]], false]
      : unit(lit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }

  function parseBranch(inLook: boolean): Frag {
    let code: Inst[] = [], nullable = true;
    while (!bail && pos < source.length && source[pos] !== '|' && source[pos] !== ')') {
      let atom = parseAtom(inLook);
      if (bail) return empty;
      const qm = /^(?:([*+?])|\{(\d+)(,?)(\d*)\})(\??)/.exec(source.slice(pos));
      if (qm) {
        if (inLook || atom[1]) { bail = true; return empty; }
        pos += qm[0].length;
        const sym = qm[1], lazy = !!qm[5];
        const min = sym ? (sym === '+' ? 1 : 0) : +qm[2];
        const max = sym ? (sym === '?' ? 1 : Infinity) : qm[3] ? (qm[4] ? +qm[4] : Infinity) : min;
        if (min > MAX_INST || (Number.isFinite(max) && max > MAX_INST)) { bail = true; return empty; }
        let rep: Inst[] = [];
        for (let i = 0; i < min && !bail; i++) rep = cat(rep, atom[0]);
        const wrap = (loop: boolean): Inst[] => atom[0].length + 1 + Number(loop) > MAX_INST
          ? (bail = true, []) : [split(lazy, 1, atom[0].length + 1 + Number(loop)), ...shift(atom[0], 1), ...(loop ? [[2, 0] as Inst] : [])];
        if (!bail && max === Infinity) rep = cat(rep, wrap(true));
        else for (let i = min, optInst = wrap(false); i < max && !bail; i++) rep = cat(rep, optInst);
        atom = [rep, min === 0];
      }
      code = cat(code, atom[0]);
      nullable &&= atom[1];
    }
    return [code, nullable];
  }

  function parseExpr(inLook: boolean): Frag {
    let left = parseBranch(inLook);
    while (!bail && source[pos] === '|') {
      pos++;
      const right = parseBranch(inLook);
      if (bail || left[0].length + right[0].length + 2 > MAX_INST) { bail = true; return empty; }
      left = [
        [[1, 1, left[0].length + 2], ...shift(left[0], 1), [2, left[0].length + right[0].length + 2], ...shift(right[0], left[0].length + 2)],
        left[1] || right[1],
      ];
    }
    return left;
  }

  let body = parseExpr(false)[0];
  if (bail || pos !== source.length) return null;
  if (wholeWord) {
    body = cat([[3, (t, p) => { const s = stepBack(t, p); return s < 0 || !unicodeWord.test(t.slice(s, p)); }]],
      cat(body, [[3, (t, p) => p >= t.length || !unicodeWord.test(t.slice(p, p + charStep(t, p)))]]));
  }
  return bail || body.length + 1 > MAX_INST ? null : [...body, [4]];
}

function findLiteralPattern(query: string, options: FindOptions) {
  // Match the original string. Lowercasing an entire note can change its UTF-16 length.
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const flags = options.caseSensitive ? 'gu' : 'giu';
  const body = options.wholeWord ? `(?<![\\p{L}\\p{M}\\p{N}_])(?:${literal})(?![\\p{L}\\p{M}\\p{N}_])` : literal;
  return new RegExp(body, flags);
}

function canUseIndexOf(query: string, options: FindOptions) {
  return !options.regex && !options.wholeWord && !/[\uD800-\uDFFF]/.test(query)
    && (options.caseSensitive || query.toLowerCase() === query.toUpperCase());
}

function nextCodePoint(text: string, index: number) {
  const cp = text.codePointAt(index);
  return cp === undefined ? -1 : index + (cp > 0xffff ? 2 : 1);
}

function scanMatches(text: string, query: string, options: FindOptions, onMatch: (m: FindMatch) => boolean) {
  if (!query) return { truncated: false, invalid: false };
  if (canUseIndexOf(query, options)) {
    for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) {
      if (!onMatch({ start: at, end: at + query.length })) return { truncated: true, invalid: false };
    }
    return { truncated: false, invalid: false };
  }
  if (options.regex) {
    const budget: Budget = [performance.now() + 50, 0, false];
    const prog = compileSafeRegex(query, !!options.caseSensitive, !!options.wholeWord);
    if (!prog) return { truncated: false, invalid: true };
    for (let from = 0; from >= 0; ) {
      const match = runNfa(prog, text, from, budget);
      if (match === 'timeout' || budget[2] || performance.now() > budget[0]) return { truncated: true, invalid: false };
      if (!match) break;
      if (!onMatch(match)) return { truncated: true, invalid: false };
      from = match.end > match.start ? match.end : nextCodePoint(text, match.end);
    }
    return { truncated: false, invalid: false };
  }
  const pattern = findLiteralPattern(query, options);
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (!onMatch({ start: match.index, end: match.index + match[0].length })) return { truncated: true, invalid: false };
  }
  return { truncated: false, invalid: false };
}

function collectMatches(text: string, query: string, options: FindOptions) {
  const matches: FindMatch[] = [];
  const res = scanMatches(text, query, options, m => matches.length < MAX_FIND_MATCHES && (matches.push(m), true));
  return { matches, truncated: res.truncated, invalid: res.invalid || (res.truncated && !matches.length) };
}

export function findAllMatches(text: string, query: string, options: FindOptions = {}) {
  return collectMatches(text, query, options).matches;
}

interface FindEditor {
  readonly text: string;
  getSelection(): FindMatch;
  revealRange(start: number, end: number, mode?: EditMode): void;
  replaceRange(start: number, end: number, replacement: string, inputType?: string): boolean;
}

export class FindReplaceController extends EventTarget {
  query = '';
  private options: FindOptions = {};
  matches: FindMatch[] = [];
  private isTruncated = false;
  get truncated() { return this.isTruncated; }
  invalid = false;
  index = -1;
  constructor(private editor: FindEditor, private paint: (matches: FindMatch[], active: number) => void) { super(); }

  search(query: string, options: FindOptions = {}) {
    this.query = query;
    this.options = { ...options };
    this.refresh(this.editor.getSelection().start);
    return this.matches;
  }
  refresh(from = this.matches[this.index]?.start ?? 0, wrapBefore = Infinity) {
    const result = collectMatches(this.editor.text, this.query, this.options);
    this.matches = result.matches;
    this.isTruncated = result.truncated;
    this.invalid = !!result.invalid;
    const next = this.matches.findIndex(m => m.start >= from);
    this.index = next < 0 ? this.matches.findIndex(m => m.start < wrapBefore) : next;
    this.update();
  }
  private update() {
    this.paint(this.matches, this.index);
    this.dispatchEvent(new Event('change'));
  }
  reveal() {
    const m = this.matches[this.index];
    if (m) this.editor.revealRange(m.start, m.end);
  }
  move(step: number) {
    if (!this.matches.length) return;
    const current = this.index < 0 && step < 0 ? 0 : this.index;
    this.index = ((current + step) % this.matches.length + this.matches.length) % this.matches.length;
    this.update();
    this.reveal();
  }
  replace(replacement: string) {
    const m = this.matches[this.index];
    const length = this.editor.text.length;
    if (!m || !this.editor.replaceRange(m.start, m.end, replacement)) return false;
    const after = m.end + (this.editor.text.length - length);
    if (m.start === m.end) this.refresh(after + 1, m.start);
    else this.refresh(after);
    this.reveal();
    return true;
  }
  replaceAllMatches(query: string, replacement: string, options: FindOptions = {}) {
    const text = this.editor.text;
    let start = -1, end = 0, count = 0;
    const body: string[] = [];
    const res = scanMatches(text, query, options, m => {
      if (start < 0) start = m.start;
      else body.push(text.slice(end, m.start));
      body.push(replacement);
      end = m.end;
      count++;
      return true;
    });
    if (res.truncated) { this.isTruncated = true; this.update(); return 0; }
    if (res.invalid || !count || this.editor.text !== text) return 0;
    const previous = this.matches;
    if (!this.editor.replaceRange(start, end, body.join(''))) return 0;
    // The editor may have refreshed synchronously from its input event.
    if (this.matches === previous) this.refresh();
    return count;
  }
  replaceAll(replacement: string) { return this.replaceAllMatches(this.query, replacement, this.options); }
}

export function createFindBar(host: HTMLElement, controller: FindReplaceController, options: { onClose?: () => void; locale?: ResolvedLocale } = {}) {
  const bar = element('form', 'jot-find-bar');
  bar.setAttribute('role', 'search');
  bar.hidden = true;
  const button = (action: () => void) => { const b = editorButton(); b.onclick = action; return b; };
  const query = element('input'), replacement = element('input'), casing = element('input');
  query.type = replacement.type = 'text';
  casing.type = 'checkbox';
  const status = element('output'), caseText = element('span'), label = element('label');
  status.setAttribute('aria-live', 'polite');
  label.append(casing, caseText);
  const previous = button(() => controller.move(-1)), next = button(() => controller.move(1));
  const replace = button(() => controller.replace(replacement.value)), all = button(() => controller.replaceAll(replacement.value));
  const replaceRow = element('div'), dismiss = button(close);
  replaceRow.append(replacement, replace, all);
  const toggle = (symbol: string) => {
    const control = button(() => {
      if (composing) return;
      control.ariaPressed = String(control.ariaPressed !== 'true');
      search();
    });
    control.textContent = symbol;
    control.ariaPressed = 'false';
    return control;
  };
  const whole = toggle('\\b'), regex = toggle('.*'), modes = element('span', 'find-options');
  modes.append(whole, regex);
  bar.append(query, status, dismiss, label, previous, next, replaceRow, modes);
  host.append(bar);
  const i18n = createI18n(options.locale ?? 'zh-CN');
  let counterNumber: Intl.NumberFormat;
  function setLocale(locale: ResolvedLocale) {
    counterNumber = new Intl.NumberFormat(locale, { useGrouping: false });
    i18n.setSetting(locale);
    const t = i18n.t, zh = locale === 'zh-CN';
    setLabel(bar, t('findPlaceholder'));
    setLabel(query, query.placeholder = t('find'));
    setLabel(replacement, replacement.placeholder = t('replacePlaceholder'));
    whole.title = whole.ariaLabel = zh ? '全词匹配' : 'Whole word';
    regex.title = regex.ariaLabel = zh ? '正则表达式' : 'Regular expression';
    for (const [node, text] of [
      [caseText, t('caseSensitive')], [previous, t('prevMatch')], [next, t('nextMatch')],
      [replace, t('replaceOne')], [all, t('replaceAll')], [dismiss, t('closeFind')],
    ] as const) node.textContent = text;
    update();
  }
  function update() {
    const total = controller.matches.length;
    const matchCounter = `${counterNumber.format(controller.index + 1)} / ${counterNumber.format(total)}${controller.truncated ? '+' : ''}`;
    query.setAttribute('aria-invalid', String(controller.invalid));
    const zh = i18n.getLocale() === 'zh-CN';
    const empty = controller.invalid ? (zh ? '无效正则' : 'Invalid regex') : (zh ? '没有匹配项' : 'No matches');
    status.value = !controller.query ? '' : total ? matchCounter : empty;
    previous.disabled = next.disabled = all.disabled = !total;
    replace.disabled = controller.index < 0;
  }
  setLocale(i18n.getLocale());
  const search = () => {
    controller.search(query.value, {
      caseSensitive: casing.checked, wholeWord: whole.ariaPressed === 'true', regex: regex.ariaPressed === 'true',
    });
    controller.reveal();
  };
  let composing = false;
  query.addEventListener('compositionstart', () => { composing = true; });
  query.addEventListener('compositionend', () => { composing = false; if (!bar.hidden) search(); });
  query.oninput = event => {
    if (!composing && !(event as InputEvent).isComposing && query.value !== controller.query) search();
  };
  casing.onchange = search;
  bar.onsubmit = event => { event.preventDefault(); controller.move(1); };
  bar.onkeydown = event => {
    if (composing || event.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.type === 'text') {
      event.preventDefault();
      if (event.target === replacement) controller.replace(replacement.value);
      else controller.move(event.shiftKey ? -1 : 1);
    }
  };
  controller.addEventListener('change', update);
  function close() {
    bar.hidden = true; controller.search(''); options.onClose?.();
  }
  return {
    element: bar, close, setLocale,
    open(withReplace = false) {
      bar.hidden = false; replaceRow.hidden = !withReplace;
      query.focus(); query.select(); search();
    },
    destroy() { controller.removeEventListener('change', update); controller.search(''); bar.remove(); },
  };
}
