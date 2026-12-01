import { isBackdropClick } from '../ui/dom';
import { enUS } from '../i18n/en-US';
import type { ResolvedLocale } from '../i18n';
import type { HistoryHit, SearchHit, SearchPaletteActions, TagSummary } from './types';

export function renderHighlightedSnippet(snippet: string, matchStart: number, matchEnd: number): DocumentFragment {
  const result = document.createDocumentFragment();
  if (matchStart < 0 || matchEnd <= matchStart || matchEnd > snippet.length) {
    result.append(snippet);
    return result;
  }
  const mark = document.createElement('mark');
  mark.textContent = snippet.slice(matchStart, matchEnd);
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
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = label;
  el.addEventListener('click', click);
  return el;
}

let nextPalette = 0;

/** Shared native modal, keyboard navigation, focus restoration and grid selection. */
export class PaletteDialog {
  readonly dialog = document.createElement('dialog');
  readonly input = document.createElement('input');
  readonly controls = document.createElement('div');
  readonly list = document.createElement('div');
  readonly status = document.createElement('p');
  private rows: HTMLElement[] = [];
  private activate: (() => void)[] = [];
  private active = -1;

  constructor(root: HTMLElement, title: string, onInput: () => void, private onClose: () => void) {
    const id = 'palette-' + ++nextPalette;
    const header = document.createElement('div');
    header.className = 'panel-header';
    const heading = document.createElement('h1');
    heading.id = id + '-title';
    heading.textContent = title;
    const close = button('×', () => this.close());
    close.setAttribute('aria-label', '关闭 / Close');
    header.append(heading, close);
    const label = document.createElement('label');
    label.className = 'search';
    this.input.type = 'text';
    this.input.placeholder = title;
    this.input.autocomplete = 'off';
    this.input.setAttribute('aria-label', title);
    this.input.setAttribute('role', 'combobox');
    this.input.setAttribute('aria-haspopup', 'grid');
    this.input.setAttribute('aria-controls', id + '-results');
    this.input.addEventListener('input', onInput);
    label.append(this.input);
    this.status.className = 'panel-caption';
    this.status.setAttribute('role', 'status');
    this.list.id = id + '-results';
    this.list.className = 'note-list';
    this.list.setAttribute('role', 'grid');
    this.list.setAttribute('aria-label', title);
    this.dialog.className = 'panel';
    this.dialog.setAttribute('aria-labelledby', heading.id);
    this.dialog.append(header, label, this.controls, this.status, this.list);
    root.append(this.dialog);
    this.dialog.addEventListener('click', event => {
      if (isBackdropClick(event, this.dialog)) this.close();
    });
    this.dialog.addEventListener('cancel', e => { e.preventDefault(); this.close(); });
    this.dialog.addEventListener('keydown', event => {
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
    const row = document.createElement('div');
    const index = this.rows.length;
    row.id = this.list.id + '-' + index;
    row.className = 'note-row';
    row.setAttribute('role', 'row');
    const cell = document.createElement('div');
    cell.setAttribute('role', 'gridcell');
    cell.append(...contents);
    row.append(cell);
    row.addEventListener('focusin', () => this.select(index));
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

const reasons: Record<string, string> = {
  create: '新建', idle: '停笔保存', interval: '编辑中保存', switch: '切换便签', hide: '隐藏前',
  quit: '退出前', history: '查看历史前', before_restore: '恢复前的正文', restore: '恢复版本', delete: '删除前', current: '当前正文',
};

const dateOptions = {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  second: '2-digit', fractionalSecondDigits: 3, hour12: false,
} as const;
const timestamp = new Intl.DateTimeFormat('zh-CN', dateOptions);
const englishTimestamp = new Intl.DateTimeFormat('en-US', dateOptions);

export function disappearanceBadge(hit: HistoryHit, locale: ResolvedLocale = 'zh-CN') {
  if (locale === 'en-US') {
    if (hit.disappeared_at === null && hit.still_in_current) return 'Still present in current note';
    const reason = (key: string | null) => {
      if (key === 'current') return 'Current note';
      return enUS[`reason.${key}` as keyof typeof enUS] ?? enUS['reason.unknown'];
    };
    const from = `${englishTimestamp.format(hit.version_created_at)} (${reason(hit.version_reason)})`;
    if (hit.disappeared_at === null) return `Disappeared after ${from}`;
    const endReason = hit.note_deleted && hit.disappeared_reason === 'delete' && hit.disappeared_before_version_id === null
      ? 'Moved to Trash' : reason(hit.disappeared_reason);
    const to = `${englishTimestamp.format(hit.disappeared_at)} (${endReason})`;
    const interval = hit.disappeared_before_version_id === null
      ? `Disappeared after ${from}, by ${to}` : `Disappeared between ${from} and ${to}`;
    return hit.still_in_current ? interval + ', now present again' : interval;
  }
  if (hit.disappeared_at === null) return '当前正文仍有这段文字';
  const reasonLabel = (reason: string | null) => reasons[reason ?? ''] ?? reason ?? '保存版本';
  const endReason = hit.note_deleted && hit.disappeared_before_version_id === null && hit.disappeared_reason === 'delete'
    ? '移入回收站' : reasonLabel(hit.disappeared_reason);
  const interval = '在 ' + timestamp.format(hit.version_created_at) + '（' + reasonLabel(hit.version_reason) +
    '） 与 ' + timestamp.format(hit.disappeared_at) + '（' + endReason + '） 之间消失';
  return hit.still_in_current ? interval + '，当前正文已重新出现' : interval;
}

export function snippetNode(hit: HistoryHit | SearchHit, tag: 'p' | 'span' = 'p') {
  const el = document.createElement(tag);
  el.append(renderHighlightedSnippet(hit.snippet, hit.snippet_match_start, hit.snippet_match_end));
  return el;
}

export function historyHitContent(hit: HistoryHit, locale: ResolvedLocale, titleText: string) {
  const title = document.createElement('strong');
  title.textContent = titleText;
  const snippet = snippetNode(hit);
  snippet.className = 'history-hit-snippet';
  const badge = document.createElement('small');
  badge.className = 'history-hit-badge';
  badge.textContent = disappearanceBadge(hit, locale);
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

  constructor(root: HTMLElement, private actions: SearchPaletteActions, private limit = 20) {
    this.view = new PaletteDialog(root, '搜索便签', () => void this.refresh(), () => this.cancel());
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
        const error = document.createElement('span');
        error.textContent = '标签加载失败 · ' + String(e);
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
    pill('搜索历史版本', this.history, () => this.toggleHistory());
    if (this.history) return;
    pill('仅星标', this.starred, () => { this.starred = !this.starred; this.filterChanged(); });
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
    this.request?.abort();
    const { signal } = this.request = new AbortController();
    const query = this.view.input.value;
    this.view.clear();
    if (this.history && !query) {
      this.view.status.textContent = '输入要找回的文字';
      return;
    }
    this.view.status.textContent = '搜索中…';
    try {
      if (this.history) {
        const result = await this.actions.searchHistory(query, this.limit, signal);
        if (signal.aborted) return;
        this.view.status.textContent = result.cancelled ? '搜索已取消' : result.hits.length ? '' : '历史版本中没有匹配的文字';
        for (const hit of result.hits) this.historyRow(hit, signal);
      } else {
        const hits = await this.actions.searchNotes({
          query, deleted: this.deleted, tag: this.tag, starred_only: this.starred, limit: this.limit,
        }, signal);
        if (signal.aborted) return;
        this.view.status.textContent = hits.length ? '' : '没有匹配的便签';
        for (const hit of hits) this.noteRow(hit, query, signal);
        if (query && !hits.length) {
          const cta = button('没找到？搜索历史版本（找回删掉的句子）', () => this.toggleHistory());
          this.view.addRow([cta], () => cta.click());
        }
      }
    } catch (e) {
      if (!signal.aborted) this.view.status.textContent = '搜索失败 · ' + String(e);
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
        else this.view.status.textContent = '已复制片段';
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
    const preview = query ? snippetNode(hit) : document.createElement('p');
    if (!query) preview.textContent = hit.display_preview;
    open.append(preview);
    this.view.addRow([open], () => open.click());
  }

  private historyRow(hit: HistoryHit, signal: AbortSignal) {
    const content = historyHitContent(hit, 'zh-CN', hit.note_title + (hit.note_deleted ? '（回收站）' : ''));
    const copy = this.action('仅复制片段', () => this.actions.onCopySnippet(hit.snippet), signal, false);
    const restore = this.action('恢复为新便签', () => this.actions.onRestoreAsNew(hit), signal, true);
    copy.className = 'secondary';
    restore.className = 'primary';
    this.view.addRow([...content, copy, restore], () => copy.click());
  }
}
