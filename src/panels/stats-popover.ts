import { marked } from 'marked';
import { safeMarkedLexer } from '../editor/safe-marked';
import { $, el, on } from '../ui/dom';
import type { I18n } from '../i18n';
import { countCodePoints } from '../text-metrics';
import type { Note } from '../types';

export function computeNoteStats(text: string) {
  const lines = text ? text.split(/\r\n|[\r\n]/) : [];
  let paragraphs = 0, previousBlank = true, tasks = 0, completed = 0;
  for (const line of lines) {
    const blank = !line.trim();
    if (previousBlank && !blank) paragraphs++;
    previousBlank = blank;
  }
  if (/\[[ xX]\]/.test(text)) {
    const tokens = safeMarkedLexer(text);
    if (tokens) marked.walkTokens(tokens, token => {
      if (token.type === 'list_item' && token.task) {
        tasks++;
        if (token.checked) completed++;
      }
    });
  }
  return {
    cjk: text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0,
    words: text.match(/\p{Script=Latin}[\p{Script=Latin}\p{M}]*(?:['’]\p{Script=Latin}[\p{Script=Latin}\p{M}]*)*/gu)?.length ?? 0,
    codePoints: countCodePoints(text), lines: lines.length, paragraphs, completed, tasks,
  };
}

export function bindStats(button: HTMLButtonElement, i18n: I18n, getNote: () => Note | undefined) {
  const list = el('dl');
  const panel = el('dialog', { className: 'jot-stats', popover: 'auto' }, list);
  $('.statusbar').append(panel);
  button.popoverTargetElement = panel;
  on(panel, 'beforetoggle', event => {
    if ((event as ToggleEvent).newState !== 'open') return;
    const note = getNote();
    if (!note) { event.preventDefault(); return; }
    const stats = computeNoteStats(note.content);
    const { t, formatNumber: fmt } = i18n;
    const row = (label: string, value: string) => list.append(el('dt', { textContent: label }), el('dd', { textContent: value }));
    list.replaceChildren();
    panel.setAttribute('aria-label', t('noteStats'));
    row(t('cjk'), fmt(stats.cjk));
    row(t('words'), fmt(stats.words));
    row(t('codePoints'), fmt(stats.codePoints));
    row(t('lines'), fmt(stats.lines));
    row(t('paragraphs'), fmt(stats.paragraphs));
    if (stats.tasks) row(t('tasks'), `${fmt(stats.completed)} / ${fmt(stats.tasks)}`);
    row(t('updated'), i18n.formatDate(note.updated_at));
  });
  return () => panel.hidePopover?.();
}
