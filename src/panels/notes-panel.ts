import { marked } from 'marked';
import { extractOutline } from '../editor/outline';
import { safeMarkedLexer } from '../editor/safe-marked';
import { localReferences, resolveWikiTitle, wikiTitle, type LocalReference } from '../editor/wikilink';
import { icon } from '../icons';
import { button, historyHitContent, snippetNode } from '../search/palette';
import type { HistorySearchResult, SearchHit, TagSummary } from '../search/types';
import { checkpointOrSaveSelection, type NoteActions } from '../shell/note-actions';
import type { SelectionTarget } from '../transition';
import type { Note, PurgeReport, Summary } from '../types';
import { $ } from '../ui/dom';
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
    if (this.actions.busy || this.actions.composing) return;
    if (ref.kind === 'tag') return this.openList(false, false, { tag: ref.value });
    const t = this.actions.i18n.t;
    const add = this.choices('[[' + ref.value + ']]', t('loading'));
    const currentPanel = this.host.panelScope();
    this.host.onPanelClose(this.cancelNavigation);
    try {
      const notes = await this.actions.bridge.data<Summary[]>({ type: 'list_notes', query: '', deleted: false });
      if (!currentPanel()) return;
      let note = resolveWikiTitle(ref.value, notes);
      // Stored summaries project only the first 80 code points of a title; an exact
      // 80-char summary may still be truncated from a longer distinct first line.
      if (note && Array.from(note.title).length >= 80) {
        const full = await this.actions.bridge.data<Note>({ type: 'get_note', id: note.id });
        if (!currentPanel()) return;
        if (!resolveWikiTitle(ref.value, [{ title: full.content.split('\n', 1)[0] }])) note = undefined;
      }
      if (!note) {
        for (const summary of notes) {
          if (Array.from(summary.title).length < 80 || !ref.value.toLowerCase().startsWith(wikiTitle(summary.title).toLowerCase())) continue;
          const full = await this.actions.bridge.data<Note>({ type: 'get_note', id: summary.id });
          if (!currentPanel()) return;
          if (resolveWikiTitle(ref.value, [{ title: full.content.split('\n', 1)[0] }])) { note = summary; break; }
        }
      }
      if (note) await this.actions.switchNote(note.id);
      else add(t('createLinkedNote', { title: ref.value }), () => void this.createWithTitle(ref.value));
    } catch (error) { if (currentPanel()) this.actions.notice(String(error)); }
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
    $('#filter-starred').hidden = history;
    $('#filter-starred').title = this.searchStarredOnly ? t('allNotes') : t('starredOnly');
    $('#tag-strip').hidden = history;
    $<HTMLElement>('#panel [data-tasks]').hidden = history;
    const sort = $<HTMLButtonElement>('#panel [data-sort]');
    sort.hidden = history;
    sort.textContent = this.byTitle ? t('sortTitle') : t('sortRecent');
    $('#toggle-history-search').hidden = !!this.backlink;
    $('#toggle-history-search').setAttribute('aria-pressed', String(history));
    $<HTMLInputElement>('#search').placeholder = history ? t('historySearchPlaceholder') : t('searchPlaceholder');
    $('#list-caption').textContent = history ? t('historySearchHint') : t('searchNotesCaption');
  }

  async openList(deleted: boolean, historyMode = false, initial: { tag?: string; backlink?: string } = {}) {
    if (this.actions.busy || !this.actions.current) return;
    const t = this.actions.i18n.t;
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
    this.host.openPanel(
      deleted ? 'trash' : 'notes',
      deleted ? t('trash') : this.backlink ? t('backlinks') + ' · ' + wikiTitle(this.backlink) : t('myNotes'),
      `<label class="search">${icon('search')}<input id="search" type="search" aria-controls="note-list" placeholder="${this.searchHistoryMode ? t('historySearchPlaceholder') : t('searchPlaceholder')}" aria-label="${t('searchPlaceholder')}" autocomplete="off"/></label>${controls}<div id="note-list" class="note-list" role="listbox"></div>`,
    );
    this.host.onPanelClose(() => {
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
      const sort = $<HTMLButtonElement>('#panel [data-sort]');
      sort.onclick = () => {
        this.byTitle = !this.byTitle;
        this.setHistorySearchMode(false);
        this.activeSearchIndex = 0;
        void this.loadList(false);
      };
      const tasks = $<HTMLButtonElement>('#panel [data-tasks]');
      tasks.onclick = () => {
        this.openTasks = !this.openTasks;
        tasks.setAttribute('aria-pressed', String(this.openTasks));
        this.activeSearchIndex = 0;
        void this.loadList(false);
      };
      $('#filter-starred').onclick = () => {
        this.searchStarredOnly = !this.searchStarredOnly;
        this.setHistorySearchMode(false);
        $('#filter-starred').setAttribute('aria-pressed', String(this.searchStarredOnly));
        this.activeSearchIndex = 0;
        void this.loadList(false);
      };
      $('#toggle-history-search').onclick = () => {
        this.setHistorySearchMode(!this.searchHistoryMode);
        this.activeSearchIndex = 0;
        void this.loadList(false);
      };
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
      r.setAttribute('role', 'option');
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
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.activeSearchIndex = (this.activeSearchIndex + 1) % rows.length;
      this.syncActiveRow(true);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.activeSearchIndex = (this.activeSearchIndex - 1 + rows.length) % rows.length;
      this.syncActiveRow(true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const active = rows[this.activeSearchIndex];
      if (!active) return;
      if (active.classList.contains('history-hit')) {
        active.querySelector<HTMLButtonElement>('.history-hit-actions button')?.focus();
      } else {
        active.click();
      }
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
      const visible = tags.slice(0, 12);
      const selected = this.searchTag;
      if (selected && !visible.some(t => t.tag === selected)) visible.unshift({ tag: selected, count: 0 });
      for (const item of visible) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'tag-pill';
        chip.setAttribute('aria-pressed', String(this.searchTag === item.tag));
        chip.textContent = item.count ? `#${item.tag} (${item.count})` : `#${item.tag}`;
        chip.onclick = () => {
          this.searchTag = this.searchTag === item.tag ? null : item.tag;
          this.setHistorySearchMode(false);
          for (const el of strip.querySelectorAll('.tag-pill')) {
            el.setAttribute('aria-pressed', String(el === chip && this.searchTag !== null));
          }
          this.activeSearchIndex = 0;
          void this.loadList(false);
        };
        strip.append(chip);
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
          const empty = document.createElement('p');
          empty.className = 'empty';
          empty.textContent = t('noMatchingNotes');
          list.append(empty);
          if (query.trim() && !this.backlink) {
            const cta = document.createElement('button');
            cta.type = 'button';
            cta.className = 'secondary history-cta';
            cta.textContent = t('searchDeletedHistoryCta');
            cta.onclick = () => {
              this.setHistorySearchMode(true);
              void this.loadList(false);
            };
            list.append(cta);
          }
          return;
        }
        const hasJump = Boolean(query || this.backlink || this.openTasks);
        hits.forEach((h, index) => {
          const row = document.createElement('button');
          row.className = 'note-row';
          row.type = 'button';
          row.classList.toggle('active', h.id === this.actions.current?.note.id);
          row.classList.toggle('selected', index === this.activeSearchIndex);
          const name = document.createElement('strong');
          name.textContent = `${h.starred ? '★ ' : ''}${h.display_title || t('untitled')}`;
          const preview = hasJump && h.snippet ? snippetNode(h, 'span') : document.createElement('span');
          preview.className = 'preview';
          if (!hasJump || !h.snippet) preview.textContent = h.display_preview || t('noPreview');
          const meta = document.createElement('small');
          meta.textContent = h.tags.length ? h.tags.map(tag => `#${tag}`).join(' ') : '';
          row.append(name, preview, meta);
          row.onclick = () => {
            const target: SelectionTarget | undefined = hasJump && h.match_end_utf16 > h.match_start_utf16
              ? { start: h.match_start_utf16, end: h.match_end_utf16, direction: 'none' }
              : undefined;
            void this.actions.switchNote(
              h.id,
              target,
              target ? 'search_jump' : 'switch',
              target ? { revision: h.revision, query: query || (this.backlink ? '[[' : '[ ]') } : undefined,
            );
          };
          const entry = document.createElement('div');
          entry.className = 'note-entry';
          const remove = document.createElement('button');
          remove.className = 'note-delete icon-button';
          remove.type = 'button';
          remove.innerHTML = icon('trash');
          remove.title = t('moveToTrash');
          remove.setAttribute('aria-label', t('deleteNamedNote', { title: h.display_title || t('untitled') }));
          remove.onclick = () => void this.deleteListedNote(h.id);
          entry.append(row, remove);
          list.append(entry);
        });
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
        const empty = document.createElement('p');
        empty.className = 'empty';
        empty.textContent = query ? t('noMatchingNotes') : deleted ? t('trashEmpty') : t('noNotes');
        list.append(empty);
        return;
      }
      if (this.byTitle && !deleted) this.sortByTitle(notes, n => wikiTitle(n.title));
      notes.forEach((n, index) => {
        const row = document.createElement('button');
        row.className = 'note-row';
        row.type = 'button';
        row.classList.toggle('active', !deleted && n.id === this.actions.current?.note.id);
        row.classList.toggle('selected', index === this.activeSearchIndex);
        const name = document.createElement('strong');
        name.textContent = `${!deleted && n.starred ? '★ ' : ''}${n.title}`;
        const preview = document.createElement('span');
        preview.className = 'preview';
        preview.textContent = n.preview || t('noPreview');
        const meta = document.createElement('small');
        meta.textContent = `${this.actions.i18n.formatDate(deleted ? n.deleted_at! : n.updated_at)}${deleted ? ` · ${t('clickToRestore')}` : ''}`;
        row.append(name, preview, meta);
        row.onclick = () => deleted ? void this.restoreDeleted(n.id) : void this.actions.switchNote(n.id, undefined, query ? 'search_jump' : 'switch');
        const entry = document.createElement('div');
        entry.className = 'note-entry';
        const remove = document.createElement('button');
        remove.className = 'note-delete icon-button';
        remove.type = 'button';
        remove.innerHTML = icon('trash');
        if (deleted) {
          remove.title = t('purgeNote');
          remove.setAttribute('aria-label', t('purgeNamedNote', { title: n.title }));
          remove.onclick = () => void this.purgeTrashedNote(n.id, n.title, n.deleted_at ?? undefined);
        } else {
          remove.title = t('moveToTrash');
          remove.setAttribute('aria-label', t('deleteNamedNote', { title: n.title }));
          remove.onclick = () => void this.deleteListedNote(n.id);
        }
        entry.append(row, remove);
        list.append(entry);
      });
      this.syncActiveRow();
    } catch (e) {
      if (seq === this.searchSeq) this.actions.notice(String(e));
    }
  }

  private sortByTitle<T>(rows: T[], title: (row: T) => string) {
    const { compare } = new Intl.Collator(this.actions.i18n.getLocale(), { sensitivity: 'base' });
    rows.sort((a, b) => compare(title(a), title(b)));
  }

  private async loadHistorySearch(seq: number, query: string) {
    const t = this.actions.i18n.t;
    const list = $('#note-list');
    if (!query.trim()) {
      this.cancelHistory();
      list.replaceChildren();
      const hint = document.createElement('p');
      hint.className = 'empty';
      hint.textContent = t('historySearchHint');
      list.append(hint);
      return;
    }
    if (this.historyCancellation) {
      await this.historyCancellation;
      if (seq !== this.searchSeq) return;
    }
    const res = await this.actions.bridge.data<HistorySearchResult>({ type: 'search_history', query, limit: 30 });
    if (seq !== this.searchSeq || this.host.mode !== 'notes' || !this.searchHistoryMode) return;
    list.replaceChildren();
    if (res.cancelled) return;
    if (!res.hits.length) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = t('noMatchingNotes');
      list.append(empty);
      return;
    }
    for (const hit of res.hits) {
      const card = document.createElement('div');
      card.className = 'history-hit';
      const content = historyHitContent(hit, this.actions.i18n.getLocale(), (hit.note_title || t('untitled')) + (hit.note_deleted ? ' · ' + t('trash') : ''));
      const actions = document.createElement('div');
      actions.className = 'history-hit-actions';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'secondary';
      copyBtn.textContent = t('copySnippet');
      copyBtn.onclick = () => void navigator.clipboard.writeText(hit.snippet)
        .then(() => this.actions.notice(t('copiedSnippet')))
        .catch(e => this.actions.notice(String(e)));
      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'primary';
      restoreBtn.textContent = t('restoreAsNew');
      restoreBtn.onclick = () => void this.restoreVersionAsNew(hit.note_id, hit.version_id);
      actions.append(copyBtn, restoreBtn);
      if (this.insertAtCaret) {
        const insertLabel = this.actions.i18n.getLocale() === 'zh-CN' ? '插入当前便签' : 'Insert';
        const insertBtn = button(insertLabel, () => {
          this.host.closePanel();
          this.insertAtCaret?.(hit.matched_text || hit.snippet);
        });
        insertBtn.className = 'secondary';
        actions.append(insertBtn);
      }
      if (!hit.note_deleted) {
        const open = button(t('openNote'), () => void this.actions.switchNote(hit.note_id));
        open.className = 'secondary';
        actions.append(open);
      }
      card.append(...content, actions);
      list.append(card);
    }
    this.syncActiveRow();
  }

  private async purgeTrashedNote(id: string, noteTitle: string, deletedAt?: number) {
    const currentPanel = this.host.panelScope();
    const t = this.actions.i18n.t;
    const host = $('#panel-notice');
    host.hidden = false;
    host.replaceChildren();
    const msg = document.createElement('span');
    msg.textContent = t('purgeQuestion', { title: noteTitle, body: t('purgeConfirmBody') });
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'primary danger';
    confirmBtn.textContent = t('purgeNote');
    confirmBtn.onclick = () => void this.actions.perform(async () => {
      await this.actions.bridge.data<PurgeReport>({
        type: 'purge_note',
        id,
        ...(deletedAt != null ? { expected_deleted_at: deletedAt } : {}),
      });
      this.actions.sessions.delete(id);
      if (!currentPanel()) return;
      await this.loadList(true);
      if (!currentPanel()) return;
      this.actions.notice(t('notePurged'));
    });
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'secondary';
    cancelBtn.textContent = t('cancel');
    cancelBtn.onclick = () => { host.hidden = true; };
    host.append(msg, confirmBtn, cancelBtn);
  }

  private async confirmAndEmptyTrash() {
    const currentPanel = this.host.panelScope();
    let notes: Summary[];
    try {
      notes = await this.actions.bridge.data<Summary[]>({ type: 'list_notes', query: '', deleted: true });
    } catch (error) {
      if (currentPanel()) this.actions.notice(String(error));
      return;
    }
    if (!currentPanel()) return;
    if (!notes.length) {
      $('#empty-trash').hidden = true;
      return;
    }
    const t = this.actions.i18n.t;
    const expected = notes.map(note => note.id);
    const expectedTokens = notes
      .filter((note): note is Summary & { deleted_at: number } => note.deleted_at != null)
      .map(note => ({ id: note.id, deleted_at: note.deleted_at }));
    const host = $('#panel-notice');
    host.hidden = false;
    host.replaceChildren();
    const msg = document.createElement('span');
    msg.textContent = t('emptyTrashConfirmTitle', { count: expected.length, body: t('emptyTrashConfirmBody') });
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'primary danger';
    confirmBtn.textContent = t('emptyTrash');
    confirmBtn.onclick = () => void this.actions.perform(async () => {
      await this.actions.bridge.data<PurgeReport>({
        type: 'empty_trash',
        expected_ids: expected,
        expected_tokens: expectedTokens,
      });
      for (const id of expected) this.actions.sessions.delete(id);
      if (!currentPanel()) return;
      await this.loadList(true);
      if (!currentPanel()) return;
      $('#empty-trash').hidden = true;
      this.actions.notice(t('trashEmptied'));
    });
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'secondary';
    cancelBtn.textContent = t('cancel');
    cancelBtn.onclick = () => { host.hidden = true; };
    host.append(msg, confirmBtn, cancelBtn);
  }

  private async deleteListedNote(id: string) {
    const currentPanel = this.host.panelScope();
    await this.actions.perform(async () => {
      const session = this.actions.sessions.get(id);
      if (session) await checkpointOrSaveSelection(session, 'switch');
      const target = session?.note ?? await this.actions.bridge.data<Note>({ type: 'get_note', id });
      const next = await this.actions.bridge.data<Note>({ type: 'trash_note', id, revision: target.revision });
      this.visits.forget(id);
      if (session) session.note.deleted_at = Date.now();
      if (id === this.actions.current!.note.id) this.actions.activate(next);
      if (!currentPanel()) return;
      await Promise.all([this.loadList(false), this.loadTags()]);
      if (!currentPanel()) return;
      this.actions.notice(this.actions.i18n.t('noteTrashed'));
      $('#search').focus();
    });
  }

  async deleteNote() {
    await this.actions.perform(async () => {
      const session = this.actions.current!;
      await checkpointOrSaveSelection(session, 'switch');
      const next = await this.actions.bridge.data<Note>({ type: 'trash_note', id: session.note.id, revision: session.note.revision });
      this.visits.forget(session.note.id);
      session.note.deleted_at = Date.now();
      this.host.closeAll(); this.actions.activate(next);
      this.actions.notice(this.actions.i18n.t('noteTrashed'));
    });
  }

  private async restoreDeleted(id: string) {
    await this.actions.perform(async () => {
      await checkpointOrSaveSelection(this.actions.current!, 'switch');
      const note = await this.actions.bridge.data<Note>({ type: 'restore_note', id });
      const cached = this.actions.sessions.get(id);
      if (cached) cached.acceptRestored(note);
      await this.actions.bridge.data({ type: 'set_active', id });
      this.host.closePanel(); this.actions.activate(note);
      this.actions.notice(this.actions.i18n.t('noteRestored'));
    });
  }
}
