import { marked } from 'marked';
import { safeMarkedLexer } from '../editor/safe-marked';
import { $ } from '../ui/dom';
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
  const panel = document.createElement('dialog');
  const list = document.createElement('dl');
  panel.append(list);
  panel.className = 'jot-stats';
  panel.popover = 'auto';
  $('.statusbar').append(panel);
  button.popoverTargetElement = panel;
  panel.addEventListener('beforetoggle', event => {
    if ((event as ToggleEvent).newState !== 'open') return;
    const note = getNote();
    if (!note) { event.preventDefault(); return; }
    const stats = computeNoteStats(note.content);
    const row = (label: string, value: string) => {
      const term = document.createElement('dt'), detail = document.createElement('dd');
      term.textContent = label;
      detail.textContent = value;
      list.append(term, detail);
    };
    list.replaceChildren();
    panel.setAttribute('aria-label', i18n.t('noteStats'));
    row(i18n.t('cjk'), i18n.formatNumber(stats.cjk));
    row(i18n.t('words'), i18n.formatNumber(stats.words));
    row(i18n.t('codePoints'), i18n.formatNumber(stats.codePoints));
    row(i18n.t('lines'), i18n.formatNumber(stats.lines));
    row(i18n.t('paragraphs'), i18n.formatNumber(stats.paragraphs));
    if (stats.tasks) row(i18n.t('tasks'), i18n.formatNumber(stats.completed) + ' / ' + i18n.formatNumber(stats.tasks));
    row(i18n.t('updated'), i18n.formatDate(note.updated_at));
  });
  return () => panel.hidePopover?.();
}
