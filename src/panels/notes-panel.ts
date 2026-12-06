import { marked } from 'marked';
import { extractOutline } from '../editor/outline';
import { safeMarkedLexer } from '../editor/safe-marked';
import { localReferences, resolveWikiTitle, wikiTitle, type LocalReference } from '../editor/wikilink';
import { icon } from '../icons';
import { button, historyHitContent, snippetNode } from '../search/palette';
import type { HistorySearchResult, SearchHit, TagSummary } from '../search/types';
import { checkpointOrSaveSelection, type NoteActions, type SearchContext } from '../shell/note-actions';
import type { SelectionTarget } from '../transition';
import type { Note, PurgeReport, Summary } from '../types';
import { $, btn, el, on, plainTitle } from '../ui/dom';
import type { ModalHost } from '../ui/modal-host';

export class RecentNotes {
  private ids: string[] = [];
  visit(id: string) { this.forget(id); this.ids.unshift(id); }
  forget(id: string) { this.ids = this.ids.filter(other => other !== id); }
  previous(): string | undefined { return this.ids[1]; }
}

export function hasOpenTask(source: string) {
  let found = false;
  marked.walkTokens(safeMarkedLexer(source) ?? [], token => {
    if (token.type === 'list_item' && token.task && !token.checked) found = true;
  });
  return found;
}

export class NotesPanelController {
  readonly visits = new RecentNotes();
  private byTitle = false;
  private openTasks = false;
  private backlink?: string;
  private searchSeq = 0;
  private searchHistoryMode = false;
  private searchStarredOnly = false;
  private searchTag: string | null = null;
  private tagRequest = 0;
  private activeSearchIndex = 0;
  private historyCancellation?: Promise<void>;
  private inputTimer?: ReturnType<typeof setTimeout>;
  private pendingList?: Promise<void>;

  constructor(private actions: NoteActions, private host: ModalHost,
    private cancelNavigation: () => void,
    private restoreVersionAsNew: (noteId: string, versionId: number) => Promise<void>,
    private createWithTitle: (title: string) => Promise<void>,
    private insertAtCaret?: (text: string) => void) {}

  quickSwitch() {
    if (this.actions.busy || this.actions.composing) return;
    const id = this.visits.previous();
    if (id) void this.actions.switchNote(id);
  }

  private choices(title: string, empty: string) {
    this.host.openPanel('navigation', title, '<div class="note-list"></div>');
    const list = this.host.panel.querySelector<HTMLElement>('.note-list')!;
    list.textContent = empty;
    list.onkeydown = event => {
      if (event.isComposing || !(event.target instanceof HTMLButtonElement)) return;
      const rows = Array.from(list.querySelectorAll('button')), n = rows.length, i = rows.indexOf(event.target);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? n - 1
        : event.key === 'ArrowDown' ? (i + 1) % n : event.key === 'ArrowUp' ? (i + n - 1) % n : -1;
      if (next < 0) return;
      event.preventDefault();
      rows[next].focus();
    };
    return (label: string, run: () => void, level = 1) => {
      const first = !list.firstElementChild;
      if (first) list.replaceChildren();
      const row = button(label, run);
      row.className = 'note-row';
      row.style.paddingInlineStart = (12 + (level - 1) * 12) + 'px';
      list.append(row);
      if (first) row.focus();
    };
  }

  openOutline(source: string, reveal: (start: number, end: number) => void) {
    const t = this.actions.i18n.t;
    const add = this.choices(t('outline'), t('noHeadings'));
    for (const h of extractOutline(source)) add(h.title || '#'.repeat(h.level), () => {
      this.host.closePanel();
      reveal(h.start, h.end);
    }, h.level);
  }

  openReferences(source: string) {
    if (this.actions.busy || !this.actions.current) return;
    const t = this.actions.i18n.t;
    const add = this.choices(t('localLinks'), t('noLocalLinks'));
    const seen = new Set<string>();
    for (const ref of localReferences(source)) {
      const label = ref.kind === 'wiki' ? '[[' + ref.value + ']]' : '#' + ref.value;
      if (!seen.has(label)) add(label, () => void this.openReference(ref));
      seen.add(label);
    }
  }

  async openReference(ref: LocalReference) {
    const { actions } = this;
    if (actions.busy || actions.composing) return;
    if (ref.kind === 'tag') return this.openList(false, false, { tag: ref.value });
    const t = actions.i18n.t;
    const add = this.choices('[[' + ref.value + ']]', t('loading'));
    const currentPanel = this.host.panelScope();
    this.host.onPanelClose(this.cancelNavigation);
    const checkFull = async (summary: Summary) => {
      const full = await actions.bridge.data<Note>({ type: 'get_note', id: summary.id });
      return currentPanel() && resolveWikiTitle(ref.value, [{ title: full.content.split('\n', 1)[0] }]);
    };
    try {
      const notes = await actions.bridge.data<Summary[]>({ type: 'list_notes', query: '', deleted: false });
      if (!currentPanel()) return;
      let note = resolveWikiTitle(ref.value, notes);
      // Stored summaries project only the first 80 code points of a title; an exact
      // 80-char summary may still be truncated from a longer distinct first line.
      if (note && Array.from(note.title).length >= 80 && !await checkFull(note)) note = undefined;
      if (!currentPanel()) return;
      if (!note) {
        for (const summary of notes) {
          if (Array.from(summary.title).length < 80 || !ref.value.toLowerCase().startsWith(wikiTitle(summary.title).toLowerCase())) continue;
          if (await checkFull(summary)) { note = summary; break; }
          if (!currentPanel()) return;
        }
      }
      if (note) await actions.switchNote(note.id);
      else add(t('createLinkedNote', { title: ref.value }), () => void this.createWithTitle(ref.value));
    } catch (error) { if (currentPanel()) actions.notice(String(error)); }
  }

  openBacklinks() {
    const source = this.actions.current?.note.content ?? '';
    const title = source.split('\n', 1)[0].trim() || this.actions.i18n.t('untitled');
    return this.openList(false, false, { backlink: title });
  }

  private cancelHistory() {
    if (this.historyCancellation || !this.actions.bridge.cancelHistorySearch) return;
    this.historyCancellation = this.actions.bridge.cancelHistorySearch().catch(() => {}).finally(() => {
      this.historyCancellation = undefined;
    });
  }

  private setHistorySearchMode(history: boolean) {
    if (this.searchHistoryMode && !history) this.cancelHistory();
    this.searchHistoryMode = history;
    if (this.host.mode !== 'notes') return;
    const t = this.actions.i18n.t;
    const starred = $('#filter-starred');
    starred.hidden = history;
    starred.title = this.searchStarredOnly ? t('allNotes') : t('starredOnly');
    $('#tag-strip').hidden = history;
    $('#panel [data-tasks]').hidden = history;
    const sort = $<HTMLButtonElement>('#panel [data-sort]');
    sort.hidden = history;
    sort.textContent = this.byTitle ? t('sortTitle') : t('sortRecent');
    const toggle = $('#toggle-history-search');
    toggle.hidden = !!this.backlink;
    toggle.setAttribute('aria-pressed', String(history));
    const search = $<HTMLInputElement>('#search');
    search.placeholder = history ? t('historySearchPlaceholder') : t('searchPlaceholder');
    search.setAttribute('aria-haspopup', history ? 'grid' : 'listbox');
    $('#list-caption').textContent = history ? t('historySearchHint') : t(this.byTitle ? 'sortTitle' : 'searchNotesCaption');
    $('#note-list').setAttribute('role', history ? 'grid' : 'listbox');
  }

  async openList(deleted: boolean, historyMode = false, initial: { tag?: string; backlink?: string } = {}) {
    const { actions, host } = this;
    if (actions.busy || !actions.current) return;
    const t = actions.i18n.t;
    this.searchHistoryMode = !deleted && historyMode;
    this.searchStarredOnly = false;
    this.searchTag = initial.tag ?? null;
    this.openTasks = false;
    this.backlink = initial.backlink;
    this.activeSearchIndex = 0;
    const controls = deleted
      ? `<div class="trash-bar"><p class="panel-caption">${t('searchTrashCaption')}</p><button id="empty-trash" class="secondary danger" type="button" hidden>${t('emptyTrash')}</button></div>`
      : `<div class="search-filters">
          <button id="filter-starred" class="filter-chip" type="button" aria-pressed="false">${t('starredOnly')}</button>
          <button data-tasks class="filter-chip" type="button" aria-pressed="false">${t('unfinishedTasks')}</button>
          <button data-sort class="filter-chip" type="button"></button>
          <button id="toggle-history-search" class="filter-chip" type="button" aria-pressed="${this.searchHistoryMode}">${t('searchDeletedHistory')}</button>
          <div id="tag-strip" class="tag-strip"></div>
        </div><p id="list-caption" class="panel-caption">${this.searchHistoryMode ? t('historySearchHint') : t('searchNotesCaption')}</p>`;
    host.openPanel(
      deleted ? 'trash' : 'notes',
      deleted ? t('trash') : this.backlink ? t('backlinks') + ' · ' + wikiTitle(this.backlink) : t('myNotes'),
      `<label class="search">${icon('search')}<input id="search" type="search" aria-controls="note-list" placeholder="${this.searchHistoryMode ? t('historySearchPlaceholder') : t('searchPlaceholder')}" aria-label="${t('searchPlaceholder')}" autocomplete="off"/></label>${controls}<div id="note-list" class="note-list" role="listbox"></div>`,
    );
    host.onPanelClose(() => {
      this.searchSeq++;
      clearTimeout(this.inputTimer);
      this.inputTimer = undefined;
      this.pendingList = undefined;
      this.cancelNavigation();
      this.cancelHistory();
    });
    const searchInput = $('#search') as HTMLInputElement;
    searchInput.oninput = () => {
      this.activeSearchIndex = 0;
      this.searchSeq++;
      clearTimeout(this.inputTimer);
      $('#note-list').replaceChildren();
      searchInput.removeAttribute('aria-activedescendant');
      if (searchInput.value.trim()) this.inputTimer = setTimeout(() => void this.loadList(deleted), 60);
      else void this.loadList(deleted);
    };
    searchInput.onkeydown = async e => {
      if (e.isComposing || !['Enter', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const loading = this.inputTimer !== undefined ? this.loadList(deleted) : this.pendingList;
      const seq = this.searchSeq;
      await loading;
      if (seq === this.searchSeq) this.handleListKeydown(e);
    };
    if (!deleted) {
      this.setHistorySearchMode(historyMode);
      const reload = () => { this.activeSearchIndex = 0; void this.loadList(false); };
      $('#panel [data-sort]').onclick = () => { this.byTitle = !this.byTitle; this.setHistorySearchMode(false); reload(); };
      const tasks = $('#panel [data-tasks]');
      tasks.onclick = () => { this.openTasks = !this.openTasks; tasks.setAttribute('aria-pressed', String(this.openTasks)); reload(); };
      const starred = $('#filter-starred');
      starred.onclick = () => {
        this.searchStarredOnly = !this.searchStarredOnly;
        this.setHistorySearchMode(false);
        starred.setAttribute('aria-pressed', String(this.searchStarredOnly));
        reload();
      };
      $('#toggle-history-search').onclick = () => { this.setHistorySearchMode(!this.searchHistoryMode); reload(); };
      void this.loadTags();
    } else {
      $('#empty-trash').onclick = () => void this.confirmAndEmptyTrash();
    }
    searchInput.focus();
    await this.loadList(deleted);
  }

  private syncActiveRow(scroll = false) {
    const rows = Array.from(document.querySelectorAll<HTMLElement>('#note-list .note-row, #note-list .history-hit'));
    const input = document.querySelector<HTMLInputElement>('#search');
    if (!rows.length) {
      input?.removeAttribute('aria-activedescendant');
      return rows;
    }
    this.activeSearchIndex = Math.max(0, Math.min(this.activeSearchIndex, rows.length - 1));
    rows.forEach((r, i) => {
      const selected = i === this.activeSearchIndex;
      r.id = `note-opt-${i}`;
      r.setAttribute('role', r.classList.contains('history-hit') ? 'row' : 'option');
      r.setAttribute('aria-selected', String(selected));
      r.classList.toggle('selected', selected);
    });
    const active = rows[this.activeSearchIndex];
    if (active) {
      input?.setAttribute('aria-activedescendant', active.id);
      if (scroll) active.scrollIntoView({ block: 'nearest' });
    }
    return rows;
  }

  private handleListKeydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    const rows = Array.from(document.querySelectorAll<HTMLElement>('#note-list .note-row, #note-list .history-hit'));
    if (!rows.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      this.activeSearchIndex = (this.activeSearchIndex + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length;
      this.syncActiveRow(true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const active = rows[this.activeSearchIndex];
      if (active?.classList.contains('history-hit')) active.querySelector<HTMLButtonElement>('.history-hit-actions button')?.focus();
      else active?.click();
    }
  }

  private async loadTags() {
    const currentPanel = this.host.panelScope();
    const request = ++this.tagRequest;
    try {
      const tags = await this.actions.bridge.data<TagSummary[]>({ type: 'list_tags' });
      if (!currentPanel() || request !== this.tagRequest) return;
      const strip = document.querySelector('#tag-strip');
      if (!strip) return;
      strip.replaceChildren();
      const visible = tags.slice();
      const selected = this.searchTag;
      if (selected && !visible.slice(0, 12).some(t => t.tag === selected)) {
        const index = visible.findIndex(item => item.tag === selected);
        visible.unshift(index < 0 ? { tag: selected, count: 0 } : visible.splice(index, 1)[0]);
      }
      const addTag = (item: TagSummary) => {
        const chip = btn(item.count ? `#${item.tag} (${item.count})` : `#${item.tag}`, {
          className: 'tag-pill',
          'aria-pressed': String(this.searchTag === item.tag),
        });
        chip.onclick = () => {
          this.searchTag = this.searchTag === item.tag ? null : item.tag;
          this.setHistorySearchMode(false);
          for (const el of strip.querySelectorAll('[aria-pressed]')) {
            el.setAttribute('aria-pressed', String(el === chip && this.searchTag !== null));
          }
          this.activeSearchIndex = 0;
          void this.loadList(false);
        };
        strip.append(chip);
      };
      visible.slice(0, 12).forEach(addTag);
      if (visible.length > 12) {
        const more = button(this.actions.i18n.t('allTags', { count: visible.length - 12 }), () => {
          visible.slice(12).forEach(addTag);
          (more.nextElementSibling as HTMLButtonElement).focus();
          more.remove();
        });
        more.className = 'tag-pill';
        strip.append(more);
      }
    } catch { /* tags are progressive enhancement */ }
  }

  loadList(deleted: boolean) {
    clearTimeout(this.inputTimer);
    this.inputTimer = undefined;
    this.pendingList = this.refreshList(deleted, ++this.searchSeq);
    return this.pendingList;
  }

  private async refreshList(deleted: boolean, seq: number) {
    const t = this.actions.i18n.t;
    try {
      const list = $('#note-list');
      list.replaceChildren();
      const searchInput = $('#search') as HTMLInputElement;
      searchInput.removeAttribute('aria-activedescendant');
      const query = searchInput.value;
      if (!deleted && this.searchHistoryMode) {
        await this.loadHistorySearch(seq, query);
        return;
      }
      const useEnhancedSearch = !deleted && (Boolean(query) || this.searchStarredOnly || this.searchTag !== null || this.openTasks || !!this.backlink);
      if (useEnhancedSearch) {
        const hits = await this.actions.bridge.data<SearchHit[]>({
          type: 'search_notes',
          query,
          deleted: false,
          tag: this.searchTag,
          starred_only: this.searchStarredOnly,
          limit: this.openTasks || this.backlink ? undefined : 50,
          backlink_target: this.backlink ?? null,
          open_tasks_only: this.openTasks,
          sort_by_title: this.byTitle,
        });
        if (seq !== this.searchSeq || this.host.mode !== 'notes') return;
        if (this.byTitle) this.sortByTitle(hits, h => h.display_title);
        list.replaceChildren();
        if (!hits.length) {
          const empty = el('p', { className: 'empty', textContent: t('noMatchingNotes') });
          list.append(empty);
          if (query.trim() && !this.backlink) {
            const cta = btn(t('searchDeletedHistoryCta'), { className: 'secondary history-cta' });
            cta.onclick = () => {
              this.setHistorySearchMode(true);
              void this.loadList(false);
            };
            list.append(cta);
          }
          return;
        }
        for (const hit of hits) list.append(this.renderNoteRow(hit, query, false));
        this.syncActiveRow();
        return;
      }

      const notes = await this.actions.bridge.data<Summary[]>({ type: 'list_notes', query, deleted });
      if (seq !== this.searchSeq || !['trash', 'notes'].includes(this.host.mode)) return;
      list.replaceChildren();
      if (deleted) {
        const emptyBtn = document.querySelector<HTMLButtonElement>('#empty-trash');
        if (emptyBtn && (!query || notes.length)) emptyBtn.hidden = notes.length === 0;
      }
      if (!notes.length) {
        const empty = el('p', {
          className: 'empty',
          textContent: query ? t('noMatchingNotes') : deleted ? t('trashEmpty') : t('noNotes'),
        });
        list.append(empty);
        return;
      }
      if (this.byTitle && !deleted) this.sortByTitle(notes, n => wikiTitle(n.title));
      for (const note of notes) list.append(this.renderNoteRow(note, query, deleted));
      this.syncActiveRow();
    } catch (e) {
      if (seq === this.searchSeq) this.actions.notice(String(e));
    }
  }

  private renderNoteRow(note: Summary | SearchHit, query: string, deleted: boolean) {
    const { actions } = this;
    const { i18n } = actions;
    const { t } = i18n;
    const hit = 'display_title' in note;
    const title = hit ? note.display_title || t('untitled') : plainTitle(note.title, t('untitled'));
    const actionTitle = hit ? title : note.title;
    const jump = hit && Boolean(query || this.backlink || this.openTasks);
    const preview = jump && note.snippet ? snippetNode(note, 'span')
      : el('span', { textContent: (hit ? note.display_preview : note.preview) || t('noPreview') });
    preview.className = 'preview';
    const meta = hit ? note.tags.map(tag => '#' + tag).join(' ')
      : i18n.formatDate(deleted ? note.deleted_at! : note.updated_at) + (deleted ? ' · ' + t('clickToRestore') : '');
    const row = btn('', { className: 'note-row' });
    row.onclick = () => {
      if (deleted) return void this.restoreDeleted(note.id);
      if (!hit) return void actions.switchNote(note.id, undefined, query ? 'search_jump' : 'switch');
      const target: SelectionTarget | undefined = jump && note.match_end_utf16 > note.match_start_utf16
        ? { start: note.match_start_utf16, end: note.match_end_utf16, direction: 'none' } : undefined;
      void actions.switchNote(note.id, target, target ? 'search_jump' : 'switch',
        target ? this.jumpContext(note, query) : undefined);
    };
    row.classList.toggle('active', !deleted && note.id === actions.current?.note.id);
    row.append(el('strong', { textContent: (!deleted && note.starred ? '★ ' : '') + title }),
      preview, el('small', { textContent: meta }));
    const deletedAt = hit ? null : note.deleted_at;
    const remove = btn('', {
      className: 'note-delete icon-button', title: t(deleted ? 'purgeNote' : 'moveToTrash'),
      'aria-label': t(deleted ? 'purgeNamedNote' : 'deleteNamedNote', { title: actionTitle }),
      disabled: deleted && deletedAt == null,
      onclick: () => {
        if (!deleted) void this.deleteListedNote(note.id);
        else if (deletedAt != null) void this.purgeTrashedNote(note.id, actionTitle, deletedAt, remove);
      },
    });
    remove.innerHTML = icon('trash');
    return el('div', { className: 'note-entry' }, row, remove);
  }

  private jumpContext(hit: SearchHit, query: string): SearchContext {
    const { revision, snippet, snippet_match_start: start, snippet_match_end: end } = hit;
    if (query || this.backlink) return { revision, query: query || snippet.slice(start, end) };
    // The host highlights the checkbox and returns up to 36 following code points.
    const tail = snippet.slice(end);
    const line = snippet.slice(start).split(/\r?\n/, 1)[0];
    const clipped = !tail.includes('\n') && tail.endsWith('…') && [...tail].length === 37;
    return { revision, query: clipped ? line.slice(0, -1) : line, taskLine: clipped ? 'prefix' : 'complete' };
  }

  private sortByTitle<T>(rows: T[], title: (row: T) => string) {
    const { compare } = new Intl.Collator(this.actions.i18n.getLocale(), { sensitivity: 'base' });
    rows.sort((a, b) => compare(title(a), title(b)));
  }

  private async loadHistorySearch(seq: number, query: string) {
    const { actions, host } = this;
    const t = actions.i18n.t;
    const list = $('#note-list');
    if (!query.trim()) {
      this.cancelHistory();
      list.replaceChildren();
      const hint = el('p', { className: 'empty', textContent: t('historySearchHint') });
      list.append(hint);
      return;
    }
    if (this.historyCancellation) {
      await this.historyCancellation;
      if (seq !== this.searchSeq) return;
    }
    const res = await actions.bridge.data<HistorySearchResult>({ type: 'search_history', query, limit: 30 });
    if (seq !== this.searchSeq || host.mode !== 'notes' || !this.searchHistoryMode) return;
    list.replaceChildren();
    if (res.cancelled) return;
    if (!res.hits.length) {
      const empty = el('p', { className: 'empty', textContent: t('noMatchingNotes') });
      list.append(empty);
      return;
    }
    for (const hit of res.hits) {
      const card = el('div', { className: 'history-hit' });
      const content = historyHitContent(hit, actions.i18n.getLocale(), (hit.note_title || t('untitled')) + (hit.note_deleted ? ' · ' + t('trash') : ''));
      const controls = el('div', { className: 'history-hit-actions', role: 'gridcell' });
      const copyBtn = btn(t('copySnippet'), { className: 'secondary' });
      copyBtn.onclick = () => void navigator.clipboard.writeText(hit.snippet)
        .then(() => actions.notice(t('copiedSnippet')))
        .catch(e => actions.notice(String(e)));
      const restoreBtn = btn(t('restoreAsNew'), { className: 'primary' });
      restoreBtn.onclick = () => void this.restoreVersionAsNew(hit.note_id, hit.version_id);
      controls.append(copyBtn);
      if (this.insertAtCaret) {
        const insertLabel = actions.i18n.getLocale() === 'zh-CN' ? '插入当前便签' : 'Insert';
        const insertBtn = button(insertLabel, () => {
          host.closePanel();
          this.insertAtCaret?.(hit.matched_text || hit.snippet);
        });
        insertBtn.className = 'secondary';
        controls.append(insertBtn);
      }
      controls.append(restoreBtn);
      if (!hit.note_deleted) {
        const open = button(t('openNote'), () => void actions.switchNote(hit.note_id));
        open.className = 'secondary';
        controls.append(open);
      }
      card.append(el('div', { role: 'gridcell' }, ...content), controls);
      const index = list.childElementCount;
      on(card, 'focusin', () => {
        if (this.activeSearchIndex !== index) {
          this.activeSearchIndex = index;
          this.syncActiveRow();
        }
      });
      list.append(card);
    }
    this.syncActiveRow();
  }

  private confirmTrashAction(invoker: HTMLElement, message: string, label: string, confirm: () => Promise<void>) {
    const notice = $('#panel-notice');
    const cancel = btn(this.actions.i18n.t('cancel'), {
      className: 'secondary',
      onclick: () => { notice.hidden = true; notice.replaceChildren(); invoker.focus(); },
    });
    notice.hidden = false;
    notice.replaceChildren(el('span', { textContent: message }),
      btn(label, { className: 'primary danger', onclick: () => void this.actions.perform(confirm) }), cancel);
    cancel.focus();
  }

  private purgeTrashedNote(id: string, noteTitle: string, deletedAt: number, invoker: HTMLElement) {
    const { actions } = this;
    const currentPanel = this.host.panelScope();
    const t = actions.i18n.t;
    const message = t('purgeQuestion', { title: noteTitle, body: t('purgeConfirmBody') });
    this.confirmTrashAction(invoker, message, t('purgeNote'), async () => {
      await actions.bridge.data<PurgeReport>({
        type: 'purge_note',
        id,
        expected_deleted_at: deletedAt,
      });
      actions.sessions.delete(id);
      if (!currentPanel()) return;
      await this.loadList(true);
      if (!currentPanel()) return;
      actions.notice(t('notePurged'));
    });
  }

  private async confirmAndEmptyTrash() {
    const { actions } = this;
    const currentPanel = this.host.panelScope();
    let notes: Summary[];
    try {
      notes = await actions.bridge.data<Summary[]>({ type: 'list_notes', query: '', deleted: true });
    } catch (error) {
      if (currentPanel()) actions.notice(String(error));
      return;
    }
    if (!currentPanel()) return;
    if (!notes.length) {
      $('#empty-trash').hidden = true;
      return;
    }
    const t = actions.i18n.t;
    const invoker = $('#empty-trash');
    const expected = notes.map(note => note.id);
    const expectedTokens = notes
      .filter((note): note is Summary & { deleted_at: number } => note.deleted_at != null)
      .map(note => ({ id: note.id, deleted_at: note.deleted_at }));
    const message = t('emptyTrashConfirmTitle', { count: expected.length, body: t('emptyTrashConfirmBody') });
    this.confirmTrashAction(invoker, message, t('emptyTrash'), async () => {
      await actions.bridge.data<PurgeReport>({
        type: 'empty_trash',
        expected_ids: expected,
        expected_tokens: expectedTokens,
      });
      for (const id of expected) actions.sessions.delete(id);
      if (!currentPanel()) return;
      await this.loadList(true);
      if (!currentPanel()) return;
      $('#empty-trash').hidden = true;
      actions.notice(t('trashEmptied'));
    });
  }

  private async trashTarget(id: string, closePanel: boolean) {
    const { actions } = this;
    const session = actions.sessions.get(id);
    if (session) await checkpointOrSaveSelection(session, 'switch');
    const target = session?.note ?? await actions.bridge.data<Note>({ type: 'get_note', id });
    const next = await actions.bridge.data<Note>({ type: 'trash_note', id, revision: target.revision });
    this.visits.forget(id);
    if (session) session.note.deleted_at = Date.now();
    if (closePanel) this.host.closeAll();
    if (closePanel || id === actions.current!.note.id) actions.activate(next);
  }

  private async deleteListedNote(id: string) {
    const currentPanel = this.host.panelScope();
    await this.actions.perform(async () => {
      await this.trashTarget(id, false);
      if (!currentPanel()) return;
      await Promise.all([this.loadList(false), this.loadTags()]);
      if (!currentPanel()) return;
      this.actions.notice(this.actions.i18n.t('noteTrashed'));
      $('#search').focus();
    });
  }

  async deleteNote() {
    await this.actions.perform(async () => {
      await this.trashTarget(this.actions.current!.note.id, true);
      this.actions.notice(this.actions.i18n.t('noteTrashed'));
    });
  }

  private async restoreDeleted(id: string) {
    const { actions } = this;
    await actions.perform(async () => {
      await checkpointOrSaveSelection(actions.current!, 'switch');
      const note = await actions.bridge.data<Note>({ type: 'restore_note', id });
      const cached = actions.sessions.get(id);
      if (cached) cached.acceptRestored(note);
      await actions.bridge.data({ type: 'set_active', id });
      this.host.closePanel(); actions.activate(note);
      actions.notice(actions.i18n.t('noteRestored'));
    });
  }
}
