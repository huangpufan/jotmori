import { btn, el, isBackdropClick, on } from '../ui/dom';
import { createI18n, reasonLabel, type ResolvedLocale } from '../i18n';
import type { HistoryHit, SearchHit, SearchPaletteActions, TagSummary } from './types';

export function renderHighlightedSnippet(snippet: string, matchStart: number, matchEnd: number): DocumentFragment {
  const result = document.createDocumentFragment();
  if (matchStart < 0 || matchEnd <= matchStart || matchEnd > snippet.length) {
    result.append(snippet);
    return result;
  }
  const mark = el('mark', { textContent: snippet.slice(matchStart, matchEnd) });
  result.append(snippet.slice(0, matchStart), mark, snippet.slice(matchEnd));
  return result;
}

type SourceMatch = Pick<SearchHit, 'revision' | 'match_start_utf16' | 'match_end_utf16'> & { query: string };
const fold = (char: string) => char.toLowerCase().replaceAll('ς', 'σ');

export function resolveSearchSelection(noteContent: string, hit: SourceMatch, currentRevision: number) {
  if (hit.revision === currentRevision) return { start: hit.match_start_utf16, end: hit.match_end_utf16 };
  const query = fold(hit.query);
  if (query) {
    const at = fold(noteContent).indexOf(query);
    if (at >= 0) {
      // Lowercase expansion (e.g. İ) can shift both ends of the folded match.
      let source = 0, folded = 0, start = 0;
      for (const char of noteContent) {
        if (folded <= at) start = source;
        folded += fold(char).length;
        source += char.length;
        if (folded >= at + query.length) return { start, end: source };
      }
    }
  }
  return { start: 0, end: 0 };
}

export function button(label: string, click: () => void) {
  const control = btn(label);
  on(control, 'click', click);
  return control;
}

let nextPalette = 0;

/** Shared native modal, keyboard navigation, focus restoration and grid selection. */
export class PaletteDialog {
  readonly dialog: HTMLDialogElement;
  readonly input: HTMLInputElement;
  readonly controls = el('div');
  readonly list: HTMLDivElement;
  readonly status = el('p', { className: 'panel-caption', role: 'status' });
  private rows: HTMLElement[] = [];
  private activate: (() => void)[] = [];
  private active = -1;

  constructor(root: HTMLElement, title: string, onInput: () => void, private onClose: () => void, closeLabel = createI18n('zh-CN').t('closeFind')) {
    const id = 'palette-' + ++nextPalette;
    const heading = el('h1', { id: id + '-title', textContent: title });
    const close = button('×', () => this.close());
    close.setAttribute('aria-label', closeLabel);
    this.input = el('input', {
      type: 'text', placeholder: title, autocomplete: 'off', role: 'combobox',
      'aria-label': title, 'aria-haspopup': 'grid', 'aria-controls': id + '-results',
    });
    on(this.input, 'input', onInput);
    this.list = el('div', { id: id + '-results', className: 'note-list', role: 'grid', 'aria-label': title });
    this.dialog = el('dialog', { className: 'panel', 'aria-labelledby': heading.id },
      el('div', { className: 'panel-header' }, heading, close),
      el('label', { className: 'search' }, this.input), this.controls, this.status, this.list);
    root.append(this.dialog);
    on(this.dialog, 'click', event => {
      if (isBackdropClick(event, this.dialog)) this.close();
    });
    on(this.dialog, 'cancel', e => { e.preventDefault(); this.close(); });
    on(this.dialog, 'keydown', event => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Escape') this.close();
      else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        if (!this.rows.length) return;
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        this.select((this.active + delta + this.rows.length) % this.rows.length);
        this.input.focus();
        this.rows[this.active].scrollIntoView({ block: 'nearest' });
      } else if (event.key === 'Enter' && event.target === this.input) {
        if (!event.repeat) this.activate[this.active]?.();
      } else return;
      event.preventDefault();
      event.stopPropagation();
    });
  }

  open(query: string) {
    if (!this.dialog.open) this.dialog.showModal();
    this.input.value = query;
    this.input.setAttribute('aria-expanded', 'true');
    this.input.focus();
  }

  close() {
    if (!this.dialog.open) return;
    this.dialog.close();
    this.input.setAttribute('aria-expanded', 'false');
    this.clear();
    this.onClose();
  }

  clear() {
    this.rows = [];
    this.activate = [];
    this.active = -1;
    this.input.removeAttribute('aria-activedescendant');
    this.list.replaceChildren();
    this.status.textContent = '';
  }

  addRow(contents: Node[], activate: () => void) {
    const index = this.rows.length;
    const row = el('div', { id: this.list.id + '-' + index, className: 'note-row', role: 'row' },
      el('div', { role: 'gridcell' }, ...contents));
    on(row, 'focusin', () => this.select(index));
    this.rows.push(row);
    this.activate.push(activate);
    this.list.append(row);
    if (index === 0) this.select(0);
    else row.setAttribute('aria-selected', 'false');
  }

  private select(index: number) {
    const old = this.rows[this.active];
    old?.classList.remove('active');
    old?.setAttribute('aria-selected', 'false');
    this.active = index;
    const row = this.rows[index];
    row.classList.add('active');
    row.setAttribute('aria-selected', 'true');
    this.input.setAttribute('aria-activedescendant', row.id);
  }

  destroy() { this.close(); this.dialog.remove(); }
}

const dateOptions = {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  second: '2-digit', fractionalSecondDigits: 3, hour12: false,
} as const;
const makeBadgeFormat = (locale: ResolvedLocale) =>
  ({ i18n: createI18n(locale), date: new Intl.DateTimeFormat(locale, dateOptions) });
const badgeFormats = { 'zh-CN': makeBadgeFormat('zh-CN'), 'en-US': makeBadgeFormat('en-US') };

export function disappearanceBadge(hit: HistoryHit, locale: ResolvedLocale = 'zh-CN') {
  const { date, i18n: { t } } = badgeFormats[locale];
  if (hit.disappeared_at === null && hit.still_in_current) return t('stillInCurrent');
  const from = t('datedReason', { date: date.format(hit.version_created_at), reason: reasonLabel(t, hit.version_reason) });
  if (hit.disappeared_at === null) return t('disappearedAfter', { from });
  const betweenVersions = hit.disappeared_before_version_id !== null;
  const endReason = !betweenVersions && hit.note_deleted && hit.disappeared_reason === 'delete'
    ? t('movedToTrash') : reasonLabel(t, hit.disappeared_reason);
  const to = t('datedReason', { date: date.format(hit.disappeared_at), reason: endReason });
  const interval = t(betweenVersions ? 'disappearedBetween' : 'disappearedBy', { from, to });
  return hit.still_in_current ? t('reappeared', { interval }) : interval;
}

export function snippetNode(hit: HistoryHit | SearchHit, tag: 'p' | 'span' = 'p') {
  return el(tag, undefined, renderHighlightedSnippet(hit.snippet, hit.snippet_match_start, hit.snippet_match_end));
}

export function historyHitContent(hit: HistoryHit, locale: ResolvedLocale, titleText: string) {
  const title = el('strong', { textContent: titleText });
  const snippet = snippetNode(hit);
  snippet.className = 'history-hit-snippet';
  const badge = el('small', { className: 'history-hit-badge', textContent: disappearanceBadge(hit, locale) });
  return [title, snippet, badge];
}

export interface SearchOpenOptions { query?: string; mode?: 'notes' | 'history'; deleted?: boolean }

export class SearchPaletteController {
  private view: PaletteDialog;
  private tags: TagSummary[] = [];
  private session?: AbortController;
  private request?: AbortController;
  private history = false;
  private deleted = false;
  private starred = false;
  private tag: string | null = null;

  constructor(root: HTMLElement, private actions: SearchPaletteActions, private limit = 20,
    private i18n = createI18n('zh-CN')) {
    this.view = new PaletteDialog(root, i18n.t('searchNotes'), () => void this.refresh(), () => this.cancel(), i18n.t('closeFind'));
    Object.assign(this.view.controls.style, { display: 'flex', overflowX: 'auto', flexShrink: '0' });
  }

  open({ query = '', mode = 'notes', deleted = false }: SearchOpenOptions = {}) {
    this.cancel();
    this.session = new AbortController();
    this.history = mode === 'history';
    this.deleted = deleted;
    this.tag = null;
    this.starred = false;
    this.tags = [];
    this.view.open(query);
    this.filters();
    void this.refresh();
    if (!deleted) void this.loadTags(this.session.signal);
  }

  close() { this.view.close(); }
  destroy() { this.view.destroy(); }

  private cancel() { this.session?.abort(); this.request?.abort(); }

  private async loadTags(signal: AbortSignal) {
    try {
      const tags = await this.actions.listTags(signal);
      if (signal.aborted) return;
      this.tags = tags;
      this.filters();
    } catch (e) {
      if (!signal.aborted) {
        const error = el('span', { textContent: this.i18n.t('tagsFailed', { error: String(e) }) });
        this.view.controls.append(error);
      }
    }
  }

  private toggleHistory() {
    this.history = !this.history;
    this.filters();
    this.view.input.focus();
    void this.refresh();
  }

  private filters() {
    const controls = this.view.controls;
    controls.replaceChildren();
    const pill = (label: string, active: boolean, click: () => void) => {
      const el = button(label, click);
      el.className = active ? 'primary' : 'secondary';
      el.setAttribute('aria-pressed', String(active));
      controls.append(el);
    };
    pill(this.i18n.t('searchVersions'), this.history, () => this.toggleHistory());
    if (this.history) return;
    pill(this.i18n.t('starredOnly'), this.starred, () => { this.starred = !this.starred; this.filterChanged(); });
    for (const { tag, count } of this.tags) {
      pill('#' + tag + ' (' + count + ')', tag === this.tag, () => {
        this.tag = this.tag === tag ? null : tag;
        this.filterChanged();
      });
    }
  }

  private filterChanged() {
    this.filters();
    this.view.input.focus();
    void this.refresh();
  }

  private async refresh() {
    const { view, i18n } = this;
    this.request?.abort();
    const { signal } = this.request = new AbortController();
    const query = view.input.value;
    view.clear();
    if (this.history && !query) {
      view.status.textContent = i18n.t('historySearchPlaceholder');
      return;
    }
    view.status.textContent = i18n.t('searching');
    try {
      if (this.history) {
        const result = await this.actions.searchHistory(query, this.limit, signal);
        if (signal.aborted) return;
        view.status.textContent = result.cancelled ? i18n.t('searchCancelled') : result.hits.length ? '' : i18n.t('noMatchingVersions');
        for (const hit of result.hits) this.historyRow(hit, signal);
      } else {
        const hits = await this.actions.searchNotes({
          query, deleted: this.deleted, tag: this.tag, starred_only: this.starred, limit: this.limit,
        }, signal);
        if (signal.aborted) return;
        view.status.textContent = hits.length ? '' : i18n.t('noMatchingNotes');
        for (const hit of hits) this.noteRow(hit, query, signal);
        if (query && !hits.length) {
          const cta = button(i18n.t('historyRecoveryCta'), () => this.toggleHistory());
          view.addRow([cta], () => cta.click());
        }
      }
    } catch (e) {
      if (!signal.aborted) view.status.textContent = i18n.t('searchFailed', { error: String(e) });
    }
  }

  private action(label: string, run: () => Promise<void> | void, signal: AbortSignal, close: boolean) {
    const el = button(label, async () => {
      if (el.disabled || signal.aborted) return;
      el.disabled = true;
      try {
        await run();
        if (signal.aborted) return;
        if (close) this.close();
        else this.view.status.textContent = this.i18n.t('copiedSnippet');
      } catch (e) {
        if (!signal.aborted) this.view.status.textContent = String(e);
      } finally { el.disabled = false; }
    });
    return el;
  }

  private noteRow(hit: SearchHit, query: string, signal: AbortSignal) {
    const open = this.action(hit.display_title, () => this.actions.onJumpToNote({
      noteId: hit.id, expectedRevision: hit.revision,
      selection: { start: hit.match_start_utf16, end: hit.match_end_utf16 }, query,
    }), signal, true);
    const preview = query ? snippetNode(hit) : el('p', { textContent: hit.display_preview });
    open.append(preview);
    this.view.addRow([open], () => open.click());
  }

  private historyRow(hit: HistoryHit, signal: AbortSignal) {
    const content = historyHitContent(hit, this.i18n.getLocale(), hit.note_title + (hit.note_deleted ? ' · ' + this.i18n.t('trash') : ''));
    const copy = this.action(this.i18n.t('copySnippetOnly'), () => this.actions.onCopySnippet(hit.snippet), signal, false);
    const restore = this.action(this.i18n.t('restoreAsNew'), () => this.actions.onRestoreAsNew(hit), signal, true);
    copy.className = 'secondary';
    restore.className = 'primary';
    this.view.addRow([...content, copy, restore], () => copy.click());
  }
}
