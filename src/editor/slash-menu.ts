import { editorButton, element, listeners, setLabel } from './dom';
import { $ } from '../ui/dom';
import type { I18n } from '../i18n';
import type { MarkdownEditor } from '../markdown';
import { exceedsPreviewBudget } from './safe-marked';
import { touchesFence } from './ergonomics';
import { lineStart, lineEnd, nearbyEnding } from './line-ops';

export function canOpenSlash(text: string, caret: number) {
  return text[caret - 1] === '/' && lineStart(text, caret) === caret - 1 &&
    lineEnd(text, caret) === caret && !exceedsPreviewBudget(text) && !touchesFence(text, caret - 1, caret);
}

export function isoDate(date = new Date()) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
}

export function bindSlash(input: HTMLTextAreaElement, editor: MarkdownEditor, i18n: I18n,
  enabled: () => boolean, signal: AbortSignal) {
  const on = listeners(signal);
  const menu = element('div', 'jot-slash');
  menu.id = menu.className;
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;
  $('.writing').append(menu);
  let caret = 0, active = 0;
  const close = () => {
    if (menu.hidden) return;
    menu.hidden = true;
    input.removeAttribute('aria-activedescendant');
    input.removeAttribute('aria-controls');
  };
  const highlight = (index: number) => {
    menu.children[active]?.setAttribute('aria-selected', 'false');
    active = index;
    const item = menu.children[index] as HTMLElement;
    item.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', item.id);
    item.scrollIntoView?.({ block: 'nearest' });
  };
  let replacingSelection = false;
  on(input, 'beforeinput', event => {
    const e = event as InputEvent;
    if (e.inputType === 'insertText' && e.data === '/') {
      const { start, end } = editor.getSelection();
      replacingSelection = start !== end;
    }
  });
  on(input, 'input', event => {
    close();
    const e = event as InputEvent;
    if (e.inputType !== 'insertText' || e.data !== '/' || e.isComposing || replacingSelection || !enabled()) return;
    const { start, end } = editor.getSelection();
    if (start !== end || !canOpenSlash(editor.text, end)) return;
    caret = end;
    menu.replaceChildren();
    setLabel(menu, i18n.t('insertBlock'));
    const t = i18n.t;
    const nl = nearbyEnding(editor.text, caret - 1, caret);
    const templates: [string, string, number?][] = [
      [t('heading'), '## '], [t('task'), '- [ ] '],
      [t('codeBlock'), '```' + nl + nl + '```', 3 + nl.length],
      [t('table'), ['|  |  |', '| --- | --- |', '|  |  |'].join(nl), 2],
      [t('quote'), '> '], [t('divider'), '---'], [t('insertDate'), isoDate()],
    ];
    for (const [label, value, cursor] of templates) {
      const item = editorButton(undefined, label);
      item.tabIndex = -1;
      item.id = 'jot-slash-' + menu.children.length;
      item.setAttribute('role', 'option');
      item.onmousedown = event => event.preventDefault();
      item.onclick = () => {
        const selection = editor.getSelection();
        if (menu.hidden) return;
        close();
        if (!enabled() || selection.start !== caret || selection.end !== caret || !canOpenSlash(editor.text, caret)) return;
        if (editor.replaceRange(caret - 1, caret, value) && cursor !== undefined) {
          const pos = caret - 1 + cursor;
          editor.focus({ start: pos, end: pos, direction: 'none' });
        }
      };
      menu.append(item);
    }
    input.setAttribute('aria-controls', menu.id);
    menu.hidden = false;
    highlight(0);
  });
  on(input, 'keydown', event => {
    if (menu.hidden) return;
    if (!enabled() || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) { close(); return; }
    const n = menu.children.length;
    switch (event.key) {
      case 'ArrowUp': highlight((active + n - 1) % n); break;
      case 'ArrowDown': highlight((active + 1) % n); break;
      case 'Enter': (menu.children[active] as HTMLElement).click(); break;
      case 'Escape': close(); break;
      default: close(); return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  for (const type of ['compositionstart', 'blur', 'pointerdown'] as const) on(input, type, close);
  return close;
}
