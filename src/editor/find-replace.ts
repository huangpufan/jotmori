import { createI18n, type ResolvedLocale } from '../i18n';
import type { EditMode } from './types';

export interface FindMatch { start: number; end: number }
export interface FindOptions { caseSensitive?: boolean; regex?: boolean; wholeWord?: boolean }

export const MAX_FIND_MATCHES = 2000;

function findPattern(query: string, options: FindOptions) {
  // Match the original string. Lowercasing an entire note can change its UTF-16 length.
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const source = options.regex ? query : literal;
  const flags = options.caseSensitive ? 'gu' : 'giu';
  try {
    if (options.regex) new RegExp(source, flags);
    const body = options.wholeWord ? `(?<![\\p{L}\\p{M}\\p{N}_])(?:${source})(?![\\p{L}\\p{M}\\p{N}_])` : source;
    return new RegExp(body, flags);
  } catch { return null; }
}

function canUseIndexOf(query: string, options: FindOptions) {
  return !options.regex && !options.wholeWord && !/[\uD800-\uDFFF]/.test(query)
    && (options.caseSensitive || query.toLowerCase() === query.toUpperCase());
}

function advanceZeroWidth(text: string, pattern: RegExp) {
  const cp = text.codePointAt(pattern.lastIndex);
  if (cp === undefined) return false;
  pattern.lastIndex += cp > 0xffff ? 2 : 1;
  return true;
}

function collectMatches(text: string, query: string, options: FindOptions) {
  const matches: FindMatch[] = [];
  if (query) {
    if (canUseIndexOf(query, options)) {
      for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) {
        if (matches.length === MAX_FIND_MATCHES) return { matches, truncated: true };
        matches.push({ start: at, end: at + query.length });
      }
      return { matches, truncated: false };
    }
    const pattern = findPattern(query, options);
    if (!pattern) return { matches, truncated: false, invalid: true };
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (matches.length === MAX_FIND_MATCHES) return { matches, truncated: true };
      matches.push({ start: match.index, end: match.index + match[0].length });
      if (!match[0].length && !advanceZeroWidth(text, pattern)) break;
    }
  }
  return { matches, truncated: false };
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
  refresh(from = this.matches[this.index]?.start ?? 0) {
    const result = collectMatches(this.editor.text, this.query, this.options);
    this.matches = result.matches;
    this.isTruncated = result.truncated;
    this.invalid = !!result.invalid;
    const next = this.matches.findIndex(m => m.start >= from);
    this.index = next < 0 && this.matches.length ? 0 : next;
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
    this.index = ((this.index + step) % this.matches.length + this.matches.length) % this.matches.length;
    this.update();
    this.reveal();
  }
  replace(replacement: string) {
    const m = this.matches[this.index];
    if (!m || !this.editor.replaceRange(m.start, m.end, replacement)) return false;
    this.refresh(m.start + replacement.length);
    this.reveal();
    return true;
  }
  replaceAllMatches(query: string, replacement: string, options: FindOptions = {}) {
    const text = this.editor.text;
    if (!query) return 0;
    const pattern = findPattern(query, options);
    if (!pattern) return 0;
    let start = -1, end = 0, count = 0;
    const body: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (start < 0) start = match.index;
      else body.push(text.slice(end, match.index));
      body.push(replacement);
      end = match.index + match[0].length;
      count++;
      if (!match[0].length && !advanceZeroWidth(text, pattern)) break;
    }
    if (!count) return 0;
    const previous = this.matches;
    if (!this.editor.replaceRange(start, end, body.join(''))) return 0;
    // The editor may have refreshed synchronously from its input event.
    if (this.matches === previous) this.refresh();
    return count;
  }
  replaceAll(replacement: string) { return this.replaceAllMatches(this.query, replacement, this.options); }
}

export function createFindBar(host: HTMLElement, controller: FindReplaceController, options: { onClose?: () => void; locale?: ResolvedLocale } = {}) {
  const bar = document.createElement('form');
  bar.className = 'jot-find-bar';
  bar.setAttribute('role', 'search');
  bar.hidden = true;
  function button(action: () => void) {
    const el = document.createElement('button');
    el.type = 'button'; el.onclick = action;
    return el;
  }
  const query = document.createElement('input'), replacement = document.createElement('input');
  query.type = replacement.type = 'text';
  const status = document.createElement('output');
  status.setAttribute('aria-live', 'polite');
  const casing = document.createElement('input');
  casing.type = 'checkbox';
  const label = document.createElement('label');
  const caseText = document.createElement('span');
  label.append(casing, caseText);
  const previous = button(() => controller.move(-1));
  const next = button(() => controller.move(1));
  const replace = button(() => controller.replace(replacement.value));
  const all = button(() => controller.replaceAll(replacement.value));
  const replaceRow = document.createElement('div');
  replaceRow.append(replacement, replace, all);
  const dismiss = button(close);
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
  const whole = toggle('\\b'), regex = toggle('.*');
  const modes = document.createElement('span');
  modes.className = 'find-options';
  modes.append(whole, regex);
  bar.append(query, status, dismiss, label, previous, next, replaceRow, modes);
  host.append(bar);
  const i18n = createI18n(options.locale ?? 'zh-CN');
  const noMatches: Record<ResolvedLocale, string> = { 'zh-CN': '没有匹配项', 'en-US': 'No matches' };
  let counterNumber: Intl.NumberFormat;
  function setLocale(locale: ResolvedLocale) {
    counterNumber = new Intl.NumberFormat(locale, { useGrouping: false });
    i18n.setSetting(locale);
    const t = i18n.t;
    bar.setAttribute('aria-label', t('findPlaceholder'));
    query.placeholder = t('find');
    replacement.placeholder = t('replacePlaceholder');
    query.setAttribute('aria-label', query.placeholder);
    replacement.setAttribute('aria-label', replacement.placeholder);
    whole.title = whole.ariaLabel = locale === 'zh-CN' ? '全词匹配' : 'Whole word';
    regex.title = regex.ariaLabel = locale === 'zh-CN' ? '正则表达式' : 'Regular expression';
    caseText.textContent = t('caseSensitive');
    previous.textContent = t('prevMatch');
    next.textContent = t('nextMatch');
    replace.textContent = t('replaceOne');
    all.textContent = t('replaceAll');
    dismiss.textContent = t('closeFind');
    update();
  }
  function update() {
    const total = controller.matches.length;
    const matchCounter = `${counterNumber.format(controller.index + 1)} / ${counterNumber.format(total)}${controller.truncated ? '+' : ''}`;
    query.setAttribute('aria-invalid', String(controller.invalid));
    const locale = i18n.getLocale();
    const empty = controller.invalid ? (locale === 'zh-CN' ? '无效正则' : 'Invalid regex') : noMatches[locale];
    status.value = !controller.query ? '' : total ? matchCounter : empty;
    previous.disabled = next.disabled = replace.disabled = all.disabled = !total;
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
