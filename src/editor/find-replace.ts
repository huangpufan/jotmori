import type { EditMode } from './types';

export interface FindMatch { start: number; end: number }
export interface FindOptions { caseSensitive?: boolean }

export function findAllMatches(text: string, query: string, options: FindOptions = {}): FindMatch[] {
  if (!query) return [];
  // Match the original string. Lowercasing an entire note can change its UTF-16 length.
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(literal, options.caseSensitive ? 'gu' : 'giu');
  return Array.from(text.matchAll(pattern), m => ({ start: m.index, end: m.index + m[0].length }));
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
  index = -1;
  constructor(private editor: FindEditor, private paint: (matches: FindMatch[], active: number) => void) { super(); }

  search(query: string, options: FindOptions = {}) {
    this.query = query;
    this.options = { ...options };
    this.refresh(this.editor.getSelection().start);
    return this.matches;
  }
  refresh(from = this.matches[this.index]?.start ?? 0) {
    this.matches = findAllMatches(this.editor.text, this.query, this.options);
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
    const matches = findAllMatches(text, query, options);
    if (!matches.length) return 0;
    const from = matches[0].start, to = matches[matches.length - 1].end;
    let cursor = from;
    const parts = matches.map(m => {
      const before = text.slice(cursor, m.start);
      cursor = m.end;
      return before + replacement;
    });
    return this.editor.replaceRange(from, to, parts.join('')) ? matches.length : 0;
  }
  replaceAll(replacement: string) { return this.replaceAllMatches(this.query, replacement, this.options); }
}

export function createFindBar(host: HTMLElement, controller: FindReplaceController, options: { onClose?: () => void } = {}) {
  const bar = document.createElement('form');
  bar.className = 'jot-find-bar';
  bar.setAttribute('role', 'search');
  bar.setAttribute('aria-label', '便签内查找');
  bar.hidden = true;
  function field(label: string) {
    const input = document.createElement('input');
    input.type = 'text'; input.placeholder = label; input.setAttribute('aria-label', label);
    return input;
  }
  function button(label: string, action: () => void) {
    const el = document.createElement('button');
    el.type = 'button'; el.textContent = label; el.onclick = action;
    return el;
  }
  const query = field('查找'), replacement = field('替换为');
  const status = document.createElement('output');
  status.setAttribute('aria-live', 'polite');
  const casing = document.createElement('input');
  casing.type = 'checkbox';
  const label = document.createElement('label');
  label.append(casing, '区分大小写');
  const previous = button('上一个', () => controller.move(-1));
  const next = button('下一个', () => controller.move(1));
  const replace = button('替换', () => controller.replace(replacement.value));
  const all = button('全部替换', () => controller.replaceAll(replacement.value));
  const replaceRow = document.createElement('div');
  replaceRow.append(replacement, replace, all);
  bar.append(query, status, button('关闭', close), label, previous, next, replaceRow);
  host.append(bar);
  const update = () => {
    const total = controller.matches.length;
    status.value = total ? (controller.index + 1) + ' / ' + total : '0 / 0';
    previous.disabled = next.disabled = replace.disabled = all.disabled = !total;
  };
  const search = () => { controller.search(query.value, { caseSensitive: casing.checked }); controller.reveal(); };
  query.oninput = search; casing.onchange = search;
  bar.onsubmit = event => { event.preventDefault(); controller.move(1); };
  bar.onkeydown = event => {
    if (event.isComposing) return;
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
    element: bar, close,
    open(withReplace = false) {
      bar.hidden = false; replaceRow.hidden = !withReplace;
      query.focus(); query.select(); search();
    },
    destroy() { controller.removeEventListener('change', update); controller.search(''); bar.remove(); },
  };
}
