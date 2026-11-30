import { version } from '../package.json';
import { computeLineDiff } from './diff';
import { createFindBar } from './editor/find-replace';
import { icon } from './icons';
import { createI18n, type MessageKey } from './i18n';
import { MarkdownEditor } from './markdown';
import { CommandPalette, CommandRegistry } from './search/commands';
import { disappearanceBadge, renderHighlightedSnippet, resolveSearchSelection } from './search/palette';
import type { HistorySearchResult, SearchHit, TagSummary } from './search/types';
import { NoteSession } from './session';
import { SessionCache } from './session-cache';
import { applyEditorFontSize, clampFontSize, DEFAULT_FONT_SIZE, fontZoomFromKeyEvent, zoomStep, type ZoomAction } from './settings/font-zoom';
import { mountShortcutRecorder } from './settings/shortcut-recorder';
import { selectionCodePoints } from './text-metrics';
import { ActiveNoteTransitionOwner, type SelectionTarget, type TransitionKind } from './transition';
import type { EditorState, Selection } from './history';
import type {
  Bootstrap,
  Bridge,
  DesktopInfo,
  ImportConflictPolicy,
  ImportInput,
  ImportReport,
  IntegrityReport,
  LocaleSetting,
  Note,
  PurgeReport,
  Settings,
  Summary,
  VacuumReport,
  Version,
} from './types';
import './style.css';
import './styles/v2-additions.css';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const plainTitle = (text: string, fallback: string) => Array.from(text.split('\n', 1)[0].trim()).slice(0, 80).join('') || fallback;
const button = (id: string, label: string, glyph: string) =>
  `<button id="${id}" class="icon-button" type="button" aria-label="${label}" title="${label}">${icon(glyph)}</button>`;

const reasonKey = (reason: string): MessageKey => {
  const known: Record<string, MessageKey> = {
    create: 'reason.create',
    idle: 'reason.idle',
    interval: 'reason.interval',
    switch: 'reason.switch',
    hide: 'reason.hide',
    quit: 'reason.quit',
    history: 'reason.history',
    before_restore: 'reason.before_restore',
    restore: 'reason.restore',
    delete: 'reason.delete',
    import: 'reason.import',
    restore_as_new: 'reason.restore_as_new',
  };
  return known[reason] ?? 'reason.unknown';
};

export class App {
  private sessions = new SessionCache();
  private current?: NoteSession;
  private settings?: Settings;
  private info?: DesktopInfo;
  private i18n = createI18n('system');
  private booting = false;
  private composing = false;
  private pendingRecallId: number | null = null;
  private transitions: ActiveNoteTransitionOwner;
  private before?: EditorState;
  private compositionBefore?: EditorState;
  private compositionDone?: () => void;
  private selectionTimer?: ReturnType<typeof setTimeout>;
  private searchSeq = 0;
  private previewSeq = 0;
  private selectedVersion?: Version;
  private historyBaseline?: { content: string; revision: number };
  private historyDiffMode = false;
  private disposed: (() => void)[] = [];
  private panelCleanups: (() => void)[] = [];
  private textarea: HTMLTextAreaElement;
  private markdown: MarkdownEditor;
  private findBar: ReturnType<typeof createFindBar>;
  private commandPalette: CommandPalette;
  private panel: HTMLDialogElement;
  private menu: HTMLDialogElement;
  private panelMode = '';
  private searchHistoryMode = false;
  private searchStarredOnly = false;
  private searchTag: string | null = null;
  private searchTags: TagSummary[] = [];
  private activeSearchIndex = 0;
  private currentTrashIds: string[] = [];

  private get busy() { return this.booting || this.transitions.busy; }

  constructor(private bridge: Bridge) {
    const t = this.i18n.t;
    const brand = this.brandName();
    $('#app').innerHTML = `<main class="note-window" aria-label="${brand}">
      <header class="toolbar">
        <button id="notes" class="note-switch" aria-label="${t('switchNote')}" title="${t('switchNote')} · Ctrl+P" aria-haspopup="dialog">${icon('note')}<span id="note-title">${t('appName')}</span>${icon('down')}</button>
        <div id="drag" class="drag-space" aria-hidden="true"></div>
        ${button('star', t('star'), 'star')}${button('new', t('newNote'), 'plus')}${button('pin', t('pin'), 'pin')}${button('more', t('more'), 'more')}${button('hide', t('hide'), 'close')}
      </header>
      <div id="notice" class="notice" role="alert" hidden><span id="notice-text"></span>${button('dismiss', t('dismissNotice'), 'close')}</div>
      <section class="writing"><textarea id="editor" aria-label="${t('noteBody')}" placeholder="${t('editorPlaceholder')}" spellcheck="false" autocomplete="off" autocapitalize="off" disabled></textarea>
        <div id="loading" class="loading"><span>${t('openingNote')}</span><div class="loading-actions"><button id="boot-retry" hidden>${t('retry')}</button><button id="boot-quit" hidden>${t('quit')}</button></div></div>
      </section>
      <footer class="statusbar">
        <button id="save-status" data-save-state="pending" aria-live="polite" title="${t('saveStatus')}"><span class="status-dot"></span><span id="save-label">${t('opening')}</span></button>
        <div class="statusbar-right">
          <button id="mode-toggle" class="mode-pill" type="button" title="${t('toggleModeTitle')}">${t('modeSource')}</button>
          <span id="zoom-indicator" class="zoom-pill" hidden></span>
          <span id="count">${t('appName')}</span>
        </div>
      </footer>
      <dialog id="menu" class="more-menu" aria-label="${t('more')}">
        <button id="undo">${icon('undo')}<span class="menu-label">${t('undo')}</span><span class="menu-key">Ctrl+Z</span></button>
        <button id="redo">${icon('redo')}<span class="menu-label">${t('redo')}</span><span class="menu-key">Ctrl+Y</span></button>
        <button id="find">${icon('find')}<span class="menu-label">${t('find')}</span><span class="menu-key">Ctrl+F</span></button>
        <button id="commands">${icon('command')}<span class="menu-label">${t('commandPalette')}</span><span class="menu-key">Ctrl+Shift+P</span></button><hr/>
        <button id="history">${icon('history')}<span class="menu-label">${t('history')}</span></button>
        <button id="trash">${icon('trash')}<span class="menu-label">${t('trash')}</span></button>
        <button id="settings">${icon('settings')}<span class="menu-label">${t('settings')}</span></button><hr/>
        <button id="delete" class="danger">${icon('trash')}<span class="menu-label">${t('deleteNote')}</span></button>
        <button id="quit">${icon('exit')}<span class="menu-label">${t('quit')}</span></button>
      </dialog>
      <dialog id="panel" class="panel" aria-labelledby="panel-title"><header class="panel-header"><h1 id="panel-title"></h1>${button('panel-close', t('backToNote'), 'close')}</header><p id="panel-notice" class="notice" role="alert" hidden></p><div id="panel-body"></div></dialog>
      <input id="import-file-input" type="file" accept=".md,.txt,text/markdown,text/plain" multiple hidden/>
    </main>`;
    this.textarea = $('#editor');
    this.markdown = new MarkdownEditor(this.textarea, {
      onOpenExternalUrl: url => {
        if (this.bridge.openExternalUrl) {
          void this.bridge.openExternalUrl(url).catch(e => this.notice(String(e)));
        }
      },
    });
    this.findBar = createFindBar($('.writing'), this.markdown.find, { onClose: () => this.focusEditor() });
    this.panel = $('#panel');
    this.menu = $('#menu');
    this.commandPalette = this.createCommandPalette();
    this.transitions = new ActiveNoteTransitionOwner({
      hasCurrent: () => !!this.current,
      prepareOperation: async () => {
        await this.finishComposition();
        if (this.current) this.current.selection = this.readSelection();
        clearTimeout(this.selectionTimer);
        this.textarea.readOnly = true;
      },
      finishOperation: () => {
        this.textarea.readOnly = false;
        this.renderStatus();
        this.focusEditor();
      },
      onError: e => this.notice(String(e)),
      onPendingLifecycle: action => void this.lifecycle(action),
    });
    this.bind();
    void this.boot();
  }

  private createCommandPalette() {
    const registry = new CommandRegistry({
      'note.new': () => this.newNote(),
      'note.search': () => this.openList(false, false),
      'note.searchHistory': () => this.openList(false, true),
      'note.toggleStar': () => this.toggleStar(),
      'note.find': () => { if (!this.busy && this.current) this.findBar.open(false); },
      'note.replace': () => { if (!this.busy && this.current) this.findBar.open(true); },
      'note.toggleMode': () => this.toggleEditorMode(),
      'note.history': () => this.openHistory(),
      'note.trash': () => this.openList(true, false),
      'note.exportMarkdown': () => this.runExportMarkdown(),
      'note.exportZip': () => this.runExportZip(),
      'note.backup': () => this.runHotBackup(),
      'note.import': () => { ($('#import-file-input') as HTMLInputElement).click(); },
      'app.settings': () => this.openSettings(),
      'app.togglePin': () => this.togglePin(),
      'app.captureClipboard': () => this.runCaptureClipboard(),
      'app.zoomIn': () => this.applyZoom('in'),
      'app.zoomOut': () => this.applyZoom('out'),
      'app.zoomReset': () => this.applyZoom('reset'),
      'app.toggleLocale': () => this.toggleLocaleQuick(),
      'app.hide': () => this.lifecycle('hide'),
      'app.quit': () => this.lifecycle('quit'),
    });
    return new CommandPalette(document.body, registry, this.i18n.getLocale() === 'en-US' ? 'en' : 'zh');
  }

  private bind() {
    $('#notes').onclick = () => void this.openList(false, false);
    $('#star').setAttribute('aria-pressed', 'false');
    $('#star').onclick = () => void this.toggleStar();
    $('#new').onclick = () => void this.newNote();
    $('#pin').setAttribute('aria-pressed', 'false');
    $('#pin').onclick = () => void this.togglePin();
    $('#more').onclick = () => { this.updateHistoryButtons(); this.menu.showModal(); };
    $('#hide').onclick = () => void this.lifecycle('hide');
    $('#quit').onclick = () => { this.menu.close(); void this.lifecycle('quit'); };
    $('#find').onclick = () => { this.menu.close(); if (!this.busy && this.current) this.findBar.open(false); };
    $('#commands').onclick = () => { this.menu.close(); if (!this.busy && this.current) this.commandPalette.open(); };
    $('#history').onclick = () => void this.openHistory();
    $('#trash').onclick = () => void this.openList(true, false);
    $('#settings').onclick = () => this.openSettings();
    $('#delete').onclick = () => void this.deleteNote();
    $('#undo').onclick = () => { this.menu.close(); this.undo(false); };
    $('#redo').onclick = () => { this.menu.close(); this.undo(true); };
    $('#dismiss').onclick = () => { $('#notice').hidden = true; };
    $('#boot-retry').onclick = () => void this.boot();
    $('#boot-quit').onclick = () => void this.bridge.window('force_quit').catch(e => this.notice(String(e)));
    $('#mode-toggle').onclick = () => this.toggleEditorMode();
    $('#save-status').onclick = () => {
      if (this.current && (!this.current.saved || this.current.versionError)) {
        void this.perform(async () => {
          await this.current!.checkpoint('history');
          this.notice(this.i18n.t('checkpointSaved'));
        });
      }
    };
    $('#panel-close').onclick = () => this.closePanel();
    const fileInput = $('#import-file-input') as HTMLInputElement;
    fileInput.onchange = () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = '';
      if (files.length) void this.importFileObjects(files, 'create_new');
    };
    const writing = $('.writing');
    writing.addEventListener('dragover', e => {
      if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
    });
    writing.addEventListener('drop', e => {
      const files = Array.from(e.dataTransfer?.files ?? []).filter(f => /\.(md|txt)$/i.test(f.name) || f.type.startsWith('text/'));
      if (!files.length) return;
      e.preventDefault();
      void this.importFileObjects(files, 'create_new');
    });

    for (const dialog of [this.menu, this.panel]) {
      dialog.addEventListener('click', event => {
        if (event.target === dialog) {
          const r = dialog.getBoundingClientRect();
          if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) {
            if (dialog === this.panel) this.closePanel();
            else dialog.close();
          }
        }
      });
      dialog.addEventListener('cancel', event => {
        if (dialog === this.panel) { event.preventDefault(); this.closePanel(); }
      });
      dialog.addEventListener('close', () => {
        if (dialog === this.panel && !dialog.open && this.panelMode) this.closePanel();
        if (!this.busy && !this.panel.open && !this.menu.open) this.focusEditor();
      });
    }
    this.bindWindowDrag();
    const markFirstInput = () => {
      const id = this.pendingRecallId;
      if (typeof id !== 'number') return;
      this.pendingRecallId = null;
      void this.bridge.recallTraceMark?.(id, 'first_input').catch(() => {});
    };
    this.textarea.addEventListener('beforeinput', markFirstInput);
    this.textarea.addEventListener('input', markFirstInput);
    this.textarea.addEventListener('beforeinput', event => {
      const e = event as InputEvent;
      if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') { event.preventDefault(); this.undo(e.inputType === 'historyRedo'); return; }
      if (!this.composing && this.current) this.before = this.readState();
    });
    this.textarea.addEventListener('input', event => {
      if (!this.current || this.composing || (event as InputEvent).isComposing) return;
      const after = this.readState();
      const delta = this.current.history.record(this.before || this.current.state, after, (event as InputEvent).inputType);
      this.current.edit(after.text, after.selection, delta);
      this.before = undefined;
      this.renderStatus();
    });
    this.textarea.addEventListener('compositionstart', () => {
      this.composing = true; this.compositionBefore = this.readState(); this.current?.history.breakGroup(); this.renderStatus();
    });
    this.textarea.addEventListener('compositionend', () => {
      this.composing = false;
      if (this.current) {
        const after = this.readState();
        const delta = this.current.history.record(this.compositionBefore || this.current.state, after, 'composition');
        this.current.history.breakGroup();
        this.current.edit(after.text, after.selection, delta);
      }
      this.before = undefined; this.compositionBefore = undefined; this.renderStatus();
      this.compositionDone?.(); this.compositionDone = undefined;
    });
    this.textarea.addEventListener('select', () => this.selectionChanged());
    this.textarea.addEventListener('keyup', () => this.selectionChanged());
    this.textarea.addEventListener('pointerup', () => { this.current?.history.breakGroup(); this.selectionChanged(); });
    this.textarea.addEventListener('keydown', e => {
      if (e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === 'z' || key === 'y') {
          e.preventDefault(); this.undo(key === 'y' || e.shiftKey);
        }
      }
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
        this.current?.history.breakGroup();
      }
    });
    document.addEventListener('keydown', e => {
      if (e.isComposing || this.composing) return;
      const key = e.key.toLowerCase();
      if (e.target !== this.textarea && (e.target as HTMLElement).closest('.markdown-document') && (e.ctrlKey || e.metaKey) && !e.altKey && ['z', 'y'].includes(key)) {
        e.preventDefault(); this.undo(key === 'y' || e.shiftKey);
        return;
      }
      if (e.key === 'Escape' && !this.panel.open && !this.menu.open && !this.findBar.element.hidden) {
        e.preventDefault();
        this.findBar.close();
        return;
      }
      if (!this.panel.open && !this.menu.open) {
        const zoomAction = fontZoomFromKeyEvent(e);
        if (zoomAction) {
          e.preventDefault();
          void this.applyZoom(zoomAction);
          return;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && key === 'f') {
          e.preventDefault();
          if (!this.busy && this.current) this.findBar.open(false);
          return;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && key === 'h') {
          e.preventDefault();
          if (!this.busy && this.current) this.findBar.open(true);
          return;
        }
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && key === 'n') { e.preventDefault(); void this.newNote(); }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && key === 'p') { e.preventDefault(); void this.openList(false, false); }
    });
    window.addEventListener('beforeunload', e => {
      if (this.current && (!this.current.saved || this.composing)) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  private async boot() {
    this.booting = true; this.textarea.disabled = true; $('#loading').hidden = false; $('#boot-retry').hidden = true; $('#boot-quit').hidden = true;
    try {
      if (!this.disposed.length) {
        this.disposed.push(await this.bridge.listen('lifecycle-request', action => { if (action === 'quit' || action === 'hide') void this.lifecycle(action); }));
        this.disposed.push(await this.bridge.listen('focus-editor', payload => {
          this.pendingRecallId = typeof payload === 'number' ? payload : null;
          if (!this.busy) {
            this.closePanel(); this.menu.close(); this.focusEditor();
            if (typeof payload === 'number' && this.bridge.recallTraceMark) {
              void this.bridge.recallTraceMark(payload, 'editor_ready').catch(() => {});
            }
          }
        }));
        this.disposed.push(await this.bridge.listen('pinned-changed', pinned => this.updatePin(Boolean(pinned))));
        this.disposed.push(await this.bridge.listen('desktop-error', message => this.notice(String(message))));
        this.disposed.push(await this.bridge.listen('tray-new-note', () => void this.newNote()));
        this.disposed.push(await this.bridge.listen('tray-open-note', id => { if (typeof id === 'string' && id) void this.switchNote(id); }));
        this.disposed.push(await this.bridge.listen('scratchpad-appended', payload => {
          const data = payload as { note?: Note } | null;
          const updated = data?.note;
          if (updated) this.receiveScratchpad(updated);
        }));
      }
      const boot = await this.bridge.data<Bootstrap>({ type: 'bootstrap' });
      this.settings = boot.settings;
      this.applyLocale(boot.settings.locale ?? 'system');
      this.applyTheme();
      this.applyFontSize(boot.settings.font_size ?? DEFAULT_FONT_SIZE);
      this.updatePin(boot.settings.pinned);
      this.activate(boot.active);
      this.info = await this.bridge.info();
      this.updatePin(this.info.pinned);
      if (this.info.shortcut_error) this.notice(this.info.shortcut_error);
      if (this.info.capture_shortcut_error) this.notice(this.info.capture_shortcut_error);
      if (this.info.autostart_error) this.notice(this.info.autostart_error);
      $('#loading').hidden = true; this.textarea.disabled = false;
    } catch (e) {
      $('#loading span').textContent = this.i18n.t('bootFailed');
      $('#boot-retry').hidden = false; $('#boot-quit').hidden = false;
      this.notice(String(e));
    } finally {
      this.booting = false; this.textarea.readOnly = false; this.renderStatus(); this.focusEditor(); this.transitions.drainPendingLifecycle();
    }
  }

  private brandName() {
    return this.i18n.getLocale() === 'en-US' ? 'Jotmori' : 'Jotmori · 随手记';
  }

  private applyLocale(setting: LocaleSetting) {
    this.i18n.setSetting(setting);
    const locale = this.i18n.getLocale();
    document.documentElement.lang = locale;
    document.querySelector<HTMLElement>('.note-window')?.setAttribute('aria-label', this.brandName());
    this.findBar.setLocale(locale);
    this.commandPalette.setLocale(locale === 'en-US' ? 'en' : 'zh');
    const t = this.i18n.t;
    $('#notes').setAttribute('aria-label', t('switchNote'));
    $('#notes').title = `${t('switchNote')} · Ctrl+P`;
    $('#new').setAttribute('aria-label', t('newNote')); $('#new').title = t('newNote');
    $('#more').setAttribute('aria-label', t('more')); $('#more').title = t('more');
    $('#hide').setAttribute('aria-label', t('hide')); $('#hide').title = t('hide');
    $('#dismiss').setAttribute('aria-label', t('dismissNotice')); $('#dismiss').title = t('dismissNotice');
    $('#panel-close').setAttribute('aria-label', t('backToNote')); $('#panel-close').title = t('backToNote');
    this.textarea.setAttribute('aria-label', t('noteBody'));
    this.textarea.placeholder = t('editorPlaceholder');
    $('#boot-retry').textContent = t('retry');
    $('#boot-quit').textContent = t('quit');
    const menuLabels: [string, MessageKey][] = [
      ['#undo .menu-label', 'undo'],
      ['#redo .menu-label', 'redo'],
      ['#find .menu-label', 'find'],
      ['#commands .menu-label', 'commandPalette'],
      ['#history .menu-label', 'history'],
      ['#trash .menu-label', 'trash'],
      ['#settings .menu-label', 'settings'],
      ['#delete .menu-label', 'deleteNote'],
      ['#quit .menu-label', 'quit'],
    ];
    for (const [sel, key] of menuLabels) {
      const el = document.querySelector(sel);
      if (el) el.textContent = t(key);
    }
    this.updatePin(this.settings?.pinned ?? false);
    this.updateStar(Boolean(this.current?.note.starred));
    this.renderStatus();
  }

  private applyFontSize(size: number) {
    const clamped = clampFontSize(size);
    applyEditorFontSize(document.documentElement, clamped);
    const indicator = $('#zoom-indicator');
    indicator.hidden = clamped === DEFAULT_FONT_SIZE;
    indicator.textContent = this.i18n.t('zoomLabel', { size: clamped });
  }

  private async applyZoom(action: ZoomAction) {
    const current = this.settings?.font_size ?? DEFAULT_FONT_SIZE;
    const next = zoomStep(current, action);
    if (next === current) return;
    this.applyFontSize(next);
    if (this.settings) this.settings.font_size = next;
    try {
      await this.bridge.data({ type: 'set_font_size', font_size: next });
    } catch (e) {
      this.notice(String(e));
    }
  }

  private async toggleLocaleQuick() {
    const next: LocaleSetting = this.i18n.getLocale() === 'zh-CN' ? 'en-US' : 'zh-CN';
    await this.setLocale(next);
  }

  private async setLocale(next: LocaleSetting) {
    if (!this.settings) return;
    const old = this.settings.locale ?? 'system';
    try {
      await this.bridge.data({ type: 'set_locale', locale: next });
      this.settings.locale = next;
      this.applyLocale(next);
      void this.bridge.refreshTray?.(this.i18n.getLocale()).catch(() => {});
    } catch (e) {
      this.settings.locale = old;
      throw e;
    }
  }

  private toggleEditorMode() {
    if (!this.current || this.busy || this.composing) return;
    this.markdown.toggleSourceMode();
    this.renderStatus();
  }

  private async togglePin() {
    await this.perform(async () => {
      const pinned = await this.bridge.pin(!this.settings!.pinned);
      this.updatePin(pinned);
    });
  }

  private async toggleStar() {
    if (!this.current) return;
    await this.perform(async () => {
      const nextStar = !this.current!.note.starred;
      const updated = await this.bridge.data<Note>({ type: 'set_starred', id: this.current!.note.id, starred: nextStar });
      this.current!.note.starred = updated.starred;
      this.updateStar(Boolean(updated.starred));
    });
  }

  private readSelection(): Selection { return this.markdown.getSelection(); }
  private readState(): EditorState { return { text: this.markdown.text, selection: this.readSelection() }; }

  private selectionChanged() {
    if (!this.current || this.composing || this.busy) return;
    this.current.selection = this.readSelection();
    this.renderCount();
    clearTimeout(this.selectionTimer);
    const session = this.current;
    this.selectionTimer = setTimeout(() => {
      if (!session.saved) return;
      void session.saveSelection().catch(e => this.notice(this.i18n.t('cursorSaveFailed', { error: String(e) })));
    }, 250);
  }

  private focusEditor() {
    if (!this.current || this.panel.open || this.menu.open || this.textarea.disabled) return;
    this.markdown.focus(this.current.selection);
  }

  private activate(note: Note, target?: SelectionTarget) {
    this.findBar.close();
    this.current = this.sessions.getOrCreate(note, this.bridge.data, () => this.renderStatus(), note.id);
    this.current.note.starred = note.starred;
    this.sessions.setActive(note.id);
    if (target) {
      const len = this.current.note.content.length;
      const start = Math.max(0, Math.min(target.start, len));
      const end = Math.max(start, Math.min(target.end, len));
      this.current.selection = { start, end, direction: target.direction ?? 'none' };
    }
    this.markdown.set(this.current.note.content, this.current.selection);
    if (target && target.start !== target.end) {
      this.markdown.revealRange(this.current.selection.start, this.current.selection.end);
    }
    this.before = undefined;
    this.current.history.breakGroup();
    this.updateStar(Boolean(this.current.note.starred));
    this.renderStatus();
    void this.bridge.refreshTray?.().catch(() => {});
  }

  private renderCount() {
    const s = this.current; if (!s) return;
    const selected = s.selection.start !== s.selection.end
      ? selectionCodePoints(s.note.content, s.selection.start, s.selection.end)
      : 0;
    $('#count').textContent = this.i18n.formatCharCount(s.codePointCount, selected);
  }

  private renderStatus() {
    const s = this.current; if (!s) return;
    const t = this.i18n.t;
    const heading = plainTitle(s.note.content, t('untitled'));
    $('#note-title').textContent = heading;
    document.title = `${heading} · Jotmori`;
    this.renderCount();
    const state = this.composing ? 'composing' : (s.error || s.versionError) ? 'failed' : !s.saved ? 'pending' : 'saved';
    const label = this.composing ? t('typing') : s.error ? t('unsavedRetry') : !s.saved ? t('saving') : s.versionError ? t('versionUnsavedRetry') : t('saved');
    $('#save-label').textContent = label;
    const status = $('#save-status');
    status.dataset.saveState = state;
    status.classList.toggle('failed', !!s.error || !!s.versionError);
    status.classList.toggle('pending', !s.saved || this.composing);
    status.title = s.error || s.versionError || t('autoSaveTooltip');
    const modeBtn = $('#mode-toggle');
    const isReading = this.markdown.currentMode === 'reading';
    modeBtn.textContent = isReading ? t('modeReading') : t('modeSource');
    modeBtn.title = t('toggleModeTitle');
  }

  private updateHistoryButtons() {
    ($('#undo') as HTMLButtonElement).disabled = !this.current?.history.canUndo;
    ($('#redo') as HTMLButtonElement).disabled = !this.current?.history.canRedo;
  }

  private undo(redo: boolean) {
    if (!this.current || this.busy || this.composing) return;
    const next = redo ? this.current.history.redo(this.current.state) : this.current.history.undo(this.current.state);
    if (!next) return;
    this.markdown.restoreHistory(next.text, next.selection);
    this.current.edit(next.text, next.selection);
    this.focusEditor();
    this.renderStatus();
  }

  private notice(message: string, closeMenu = false) {
    if (closeMenu) this.menu.close();
    const text = message.replace(/^(Error: )+/, '');
    if (this.panel.open) { $('#panel-notice').textContent = text; $('#panel-notice').hidden = false; }
    else { $('#notice-text').textContent = text; $('#notice').hidden = false; }
  }

  private async finishComposition() {
    if (!this.composing) return;
    const done = new Promise<void>(resolve => { this.compositionDone = resolve; });
    this.textarea.blur();
    await done;
  }

  private async perform(action: () => Promise<void>) {
    if (this.booting) return false;
    return this.transitions.runExclusive(action);
  }

  private async lifecycle(action: 'hide' | 'quit') {
    if (this.busy) { this.transitions.queueLifecycle(action); return; }
    if (!this.current) {
      if (action === 'quit') {
        await this.bridge.window('force_quit').catch(e => this.notice(String(e)));
        return;
      }
      await this.bridge.window('cancel').catch(() => {});
      this.notice(this.i18n.t('retryOpening'));
      return;
    }
    const composingSession = this.composing ? this.current : undefined;
    await this.perform(async () => {
      try {
        this.menu.close(); this.closePanel(); this.findBar.close();
        const active = this.current;
        const checkpointActive = active && (active.needsCheckpoint || active === composingSession);
        await this.sessions.checkpointDirty(action, checkpointActive ? active : undefined);
        if (!checkpointActive && active && !active.note.deleted_at) await active.saveSelection();
        await this.bridge.window(action);
      } catch (e) {
        await this.bridge.window('cancel');
        await this.bridge.window('show');
        throw new Error(this.i18n.t(action === 'hide' ? 'hideFailed' : 'quitFailed', { error: String(e) }));
      }
    });
  }

  private async checkpointOrSaveSelection(session: NoteSession, reason: string) {
    if (session.needsCheckpoint) await session.checkpoint(reason);
    else if (!session.note.deleted_at) await session.saveSelection();
  }

  private async newNote() {
    await this.perform(async () => {
      await this.checkpointOrSaveSelection(this.current!, 'switch');
      const note = await this.bridge.data<Note>({ type: 'create_note' });
      this.menu.close(); this.closePanel(); this.activate(note);
    });
  }

  private async switchNote(
    id: string,
    target?: SelectionTarget,
    kind: TransitionKind = 'switch',
    searchContext?: { revision: number; query: string },
  ) {
    if (this.booting) return;
    await this.transitions.transition(
      { kind, noteId: id, selection: target, expectedRevision: searchContext?.revision },
      {
        beforeRead: async () => {
          if (this.current) await this.checkpointOrSaveSelection(this.current, 'switch');
        },
        resolve: async () => {
          return this.sessions.get(id)?.note ?? await this.bridge.data<Note>({ type: 'get_note', id });
        },
        commit: async (note, ctx) => {
          if (this.current && this.current.note.id !== note.id) {
            await this.checkpointOrSaveSelection(this.current, 'switch');
          }
          if (!ctx.isCurrent()) return;
          await this.bridge.data({ type: 'set_active', id: note.id });
          if (!ctx.isCurrent()) {
            // Dismissal can also arrive after the host has started committing.
            if (this.current && this.current.note.id !== note.id) {
              await this.bridge.data({ type: 'set_active', id: this.current.note.id });
            }
            return;
          }
          let resolvedTarget = target;
          if (target && searchContext && searchContext.query) {
            const sel = resolveSearchSelection(
              note.content,
              {
                revision: searchContext.revision,
                match_start_utf16: target.start,
                match_end_utf16: target.end,
                query: searchContext.query,
              },
              note.revision,
            );
            resolvedTarget = { start: sel.start, end: sel.end, direction: 'none' };
          }
          this.closePanel();
          this.activate(note, resolvedTarget);
        },
      },
    );
  }

  private cleanupPanel() {
    for (const fn of this.panelCleanups) {
      try { fn(); } catch { /* ignore */ }
    }
    this.panelCleanups = [];
    if (this.panelMode === 'notes' || this.panelMode === 'trash') {
      this.transitions.cancelPendingNavigation();
      void this.bridge.cancelHistorySearch?.().catch(() => {});
    }
  }

  private openPanel(mode: string, heading: string, html: string) {
    this.cleanupPanel();
    this.menu.close();
    $('#panel-notice').hidden = true;
    this.panelMode = mode;
    $('#panel-title').textContent = heading;
    $('#panel-body').innerHTML = html;
    if (!this.panel.open) this.panel.showModal();
  }

  private closePanel() {
    this.searchSeq++;
    this.previewSeq++;
    this.cleanupPanel();
    if (this.panel.open) this.panel.close();
    this.panelMode = '';
  }

  private setHistorySearchMode(history: boolean) {
    if (this.searchHistoryMode && !history) void this.bridge.cancelHistorySearch?.().catch(() => {});
    this.searchHistoryMode = history;
    if (this.panelMode !== 'notes') return;
    const t = this.i18n.t;
    $('#toggle-history-search').setAttribute('aria-pressed', String(history));
    $<HTMLInputElement>('#search').placeholder = history ? t('historySearchPlaceholder') : t('searchPlaceholder');
    $('#list-caption').textContent = history ? t('historySearchHint') : t('searchNotesCaption');
  }

  private async openList(deleted: boolean, historyMode = false) {
    if (this.busy || !this.current) return;
    const t = this.i18n.t;
    this.setHistorySearchMode(!deleted && historyMode);
    this.searchStarredOnly = false;
    this.searchTag = null;
    this.activeSearchIndex = 0;
    this.currentTrashIds = [];
    const controls = deleted
      ? `<div class="trash-bar"><p class="panel-caption">${t('searchTrashCaption')}</p><button id="empty-trash" class="secondary danger" type="button" hidden>${t('emptyTrash')}</button></div>`
      : `<div class="search-filters"><button id="filter-starred" class="filter-chip" type="button" aria-pressed="false">${t('starredOnly')}</button><button id="toggle-history-search" class="filter-chip" type="button" aria-pressed="${this.searchHistoryMode}">${t('searchDeletedHistory')}</button><div id="tag-strip" class="tag-strip"></div></div><p id="list-caption" class="panel-caption">${this.searchHistoryMode ? t('historySearchHint') : t('searchNotesCaption')}</p>`;
    this.openPanel(
      deleted ? 'trash' : 'notes',
      deleted ? t('trash') : t('myNotes'),
      `<label class="search">${icon('search')}<input id="search" type="search" placeholder="${this.searchHistoryMode ? t('historySearchPlaceholder') : t('searchPlaceholder')}" aria-label="${t('searchPlaceholder')}" autocomplete="off"/></label>${controls}<div id="note-list" class="note-list"></div>`,
    );
    const searchInput = $('#search') as HTMLInputElement;
    searchInput.oninput = () => { this.activeSearchIndex = 0; void this.loadList(deleted); };
    searchInput.onkeydown = e => this.handleListKeydown(e);
    if (!deleted) {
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

  private handleListKeydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    const rows = Array.from(document.querySelectorAll<HTMLButtonElement>('#note-list .note-row'));
    if (!rows.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.activeSearchIndex = (this.activeSearchIndex + 1) % rows.length;
      rows.forEach((r, i) => r.classList.toggle('selected', i === this.activeSearchIndex));
      rows[this.activeSearchIndex]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.activeSearchIndex = (this.activeSearchIndex - 1 + rows.length) % rows.length;
      rows.forEach((r, i) => r.classList.toggle('selected', i === this.activeSearchIndex));
      rows[this.activeSearchIndex]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      rows[this.activeSearchIndex]?.click();
    }
  }

  private async loadTags() {
    try {
      const tags = await this.bridge.data<TagSummary[]>({ type: 'list_tags' });
      if (this.panelMode !== 'notes') return;
      this.searchTags = tags;
      const strip = document.querySelector('#tag-strip');
      if (!strip) return;
      strip.replaceChildren();
      for (const item of this.searchTags.slice(0, 12)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'tag-pill';
        chip.setAttribute('aria-pressed', String(this.searchTag === item.tag));
        chip.textContent = `#${item.tag} (${item.count})`;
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

  private async loadList(deleted: boolean) {
    const seq = ++this.searchSeq;
    const t = this.i18n.t;
    try {
      const query = ($('#search') as HTMLInputElement).value;
      if (!deleted && this.searchHistoryMode) {
        await this.loadHistorySearch(seq, query);
        return;
      }
      const useEnhancedSearch = !deleted && (Boolean(query) || this.searchStarredOnly || this.searchTag !== null);
      const list = $('#note-list');
      if (useEnhancedSearch) {
        const hits = await this.bridge.data<SearchHit[]>({
          type: 'search_notes',
          query,
          deleted: false,
          tag: this.searchTag,
          starred_only: this.searchStarredOnly,
          limit: 50,
        });
        if (seq !== this.searchSeq || this.panelMode !== 'notes') return;
        list.replaceChildren();
        if (!hits.length) {
          const empty = document.createElement('p');
          empty.className = 'empty';
          empty.textContent = t('noMatchingNotes');
          list.append(empty);
          if (query.trim()) {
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
        hits.forEach((h, index) => {
          const row = document.createElement('button');
          row.className = 'note-row';
          row.type = 'button';
          row.classList.toggle('active', h.id === this.current?.note.id);
          row.classList.toggle('selected', index === this.activeSearchIndex);
          const name = document.createElement('strong');
          name.textContent = `${h.starred ? '★ ' : ''}${h.display_title || t('untitled')}`;
          const preview = document.createElement('span');
          preview.className = 'preview';
          if (query && h.snippet) {
            preview.append(renderHighlightedSnippet(h.snippet, h.snippet_match_start, h.snippet_match_end));
          } else {
            preview.textContent = h.display_preview || t('noPreview');
          }
          const meta = document.createElement('small');
          meta.textContent = h.tags.length ? h.tags.map(tag => `#${tag}`).join(' ') : '';
          row.append(name, preview, meta);
          row.onclick = () => {
            const target: SelectionTarget | undefined = query
              ? { start: h.match_start_utf16, end: h.match_end_utf16, direction: 'none' }
              : undefined;
            void this.switchNote(h.id, target, query ? 'search_jump' : 'switch', query ? { revision: h.revision, query } : undefined);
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
        return;
      }

      const notes = await this.bridge.data<Summary[]>({ type: 'list_notes', query, deleted });
      if (seq !== this.searchSeq || !['trash', 'notes'].includes(this.panelMode)) return;
      list.replaceChildren();
      if (deleted) {
        this.currentTrashIds = notes.map(n => n.id);
        const emptyBtn = document.querySelector<HTMLButtonElement>('#empty-trash');
        if (emptyBtn) emptyBtn.hidden = notes.length === 0;
      }
      if (!notes.length) {
        const empty = document.createElement('p');
        empty.className = 'empty';
        empty.textContent = query ? t('noMatchingNotes') : deleted ? t('trashEmpty') : t('noNotes');
        list.append(empty);
        return;
      }
      notes.forEach((n, index) => {
        const row = document.createElement('button');
        row.className = 'note-row';
        row.type = 'button';
        row.classList.toggle('active', !deleted && n.id === this.current?.note.id);
        row.classList.toggle('selected', index === this.activeSearchIndex);
        const name = document.createElement('strong');
        name.textContent = `${!deleted && n.starred ? '★ ' : ''}${n.title}`;
        const preview = document.createElement('span');
        preview.className = 'preview';
        preview.textContent = n.preview || t('noPreview');
        const meta = document.createElement('small');
        meta.textContent = `${this.i18n.formatDate(deleted ? n.deleted_at! : n.updated_at)}${deleted ? ` · ${t('clickToRestore')}` : ''}`;
        row.append(name, preview, meta);
        row.onclick = () => deleted ? void this.restoreDeleted(n.id) : void this.switchNote(n.id, undefined, query ? 'search_jump' : 'switch');
        const entry = document.createElement('div');
        entry.className = 'note-entry';
        const remove = document.createElement('button');
        remove.className = 'note-delete icon-button';
        remove.type = 'button';
        remove.innerHTML = icon('trash');
        if (deleted) {
          remove.title = t('purgeNote');
          remove.setAttribute('aria-label', `${t('purgeNote')}：${n.title}`);
          remove.onclick = () => void this.purgeTrashedNote(n.id, n.title);
        } else {
          remove.title = t('moveToTrash');
          remove.setAttribute('aria-label', t('deleteNamedNote', { title: n.title }));
          remove.onclick = () => void this.deleteListedNote(n.id);
        }
        entry.append(row, remove);
        list.append(entry);
      });
    } catch (e) {
      if (seq === this.searchSeq) this.notice(String(e));
    }
  }

  private async loadHistorySearch(seq: number, query: string) {
    const t = this.i18n.t;
    const list = $('#note-list');
    void this.bridge.cancelHistorySearch?.().catch(() => {});
    if (!query.trim()) {
      list.replaceChildren();
      const hint = document.createElement('p');
      hint.className = 'empty';
      hint.textContent = t('historySearchHint');
      list.append(hint);
      return;
    }
    const res = await this.bridge.data<HistorySearchResult>({ type: 'search_history', query, limit: 30 });
    if (seq !== this.searchSeq || this.panelMode !== 'notes' || !this.searchHistoryMode) return;
    list.replaceChildren();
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
      const titleEl = document.createElement('strong');
      titleEl.textContent = hit.note_title || t('untitled');
      const snippetEl = document.createElement('p');
      snippetEl.className = 'history-hit-snippet';
      snippetEl.append(renderHighlightedSnippet(hit.snippet, hit.snippet_match_start, hit.snippet_match_end));
      const badge = document.createElement('small');
      badge.className = 'history-hit-badge';
      badge.textContent = disappearanceBadge(hit, this.i18n.getLocale());
      const actions = document.createElement('div');
      actions.className = 'history-hit-actions';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'secondary';
      copyBtn.textContent = t('copySnippet');
      copyBtn.onclick = () => void navigator.clipboard.writeText(hit.snippet)
        .then(() => this.notice(t('copiedSnippet')))
        .catch(e => this.notice(String(e)));
      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'primary';
      restoreBtn.textContent = t('restoreAsNew');
      restoreBtn.onclick = () => void this.restoreVersionAsNew(hit.note_id, hit.version_id);
      actions.append(copyBtn, restoreBtn);
      card.append(titleEl, snippetEl, badge, actions);
      list.append(card);
    }
  }

  private async purgeTrashedNote(id: string, noteTitle: string) {
    const t = this.i18n.t;
    const host = $('#panel-notice');
    host.hidden = false;
    host.replaceChildren();
    const msg = document.createElement('span');
    msg.textContent = `${t('purgeNote')}「${noteTitle}」？${t('purgeConfirmBody')}`;
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'primary danger';
    confirmBtn.textContent = t('purgeNote');
    confirmBtn.onclick = () => void this.perform(async () => {
      await this.bridge.data<PurgeReport>({ type: 'purge_note', id });
      this.sessions.delete(id);
      await this.loadList(true);
      this.notice(t('notePurged'));
    });
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'secondary';
    cancelBtn.textContent = t('cancel');
    cancelBtn.onclick = () => { host.hidden = true; };
    host.append(msg, confirmBtn, cancelBtn);
  }

  private async confirmAndEmptyTrash() {
    if (!this.currentTrashIds.length) return;
    const t = this.i18n.t;
    const expected = [...this.currentTrashIds];
    const host = $('#panel-notice');
    host.hidden = false;
    host.replaceChildren();
    const msg = document.createElement('span');
    msg.textContent = `${t('emptyTrashConfirmTitle')}（${expected.length}）${t('emptyTrashConfirmBody')}`;
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'primary danger';
    confirmBtn.textContent = t('emptyTrash');
    confirmBtn.onclick = () => void this.perform(async () => {
      await this.bridge.data<PurgeReport>({ type: 'empty_trash', expected_ids: expected });
      for (const id of expected) this.sessions.delete(id);
      await this.loadList(true);
      this.notice(t('trashEmptied'));
    });
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'secondary';
    cancelBtn.textContent = t('cancel');
    cancelBtn.onclick = () => { host.hidden = true; };
    host.append(msg, confirmBtn, cancelBtn);
  }

  private async deleteListedNote(id: string) {
    await this.perform(async () => {
      const session = this.sessions.get(id);
      if (session) await this.checkpointOrSaveSelection(session, 'switch');
      const target = session?.note ?? await this.bridge.data<Note>({ type: 'get_note', id });
      const next = await this.bridge.data<Note>({ type: 'trash_note', id, revision: target.revision });
      if (session) session.note.deleted_at = Date.now();
      if (id === this.current!.note.id) this.activate(next);
      await this.loadList(false);
      this.notice(this.i18n.t('noteTrashed'));
      $('#search').focus();
    });
  }

  private async deleteNote() {
    await this.perform(async () => {
      const session = this.current!;
      await this.checkpointOrSaveSelection(session, 'switch');
      const next = await this.bridge.data<Note>({ type: 'trash_note', id: session.note.id, revision: session.note.revision });
      session.note.deleted_at = Date.now();
      this.menu.close(); this.closePanel(); this.activate(next);
      this.notice(this.i18n.t('noteTrashed'));
    });
  }

  private async restoreDeleted(id: string) {
    await this.perform(async () => {
      await this.checkpointOrSaveSelection(this.current!, 'switch');
      const note = await this.bridge.data<Note>({ type: 'restore_note', id });
      const cached = this.sessions.get(id);
      if (cached) cached.note.deleted_at = null;
      await this.bridge.data({ type: 'set_active', id });
      this.closePanel(); this.activate(note);
      this.notice(this.i18n.t('noteRestored'));
    });
  }

  private async openHistory() {
    const t = this.i18n.t;
    await this.perform(async () => {
      await this.current!.checkpoint('history');
      const versions = await this.bridge.data<Version[]>({ type: 'list_versions', id: this.current!.note.id });
      this.selectedVersion = undefined;
      this.historyBaseline = { content: this.current!.note.content, revision: this.current!.note.revision };
      this.historyDiffMode = false;
      this.openPanel(
        'history',
        t('historyTitle'),
        `<p class="panel-caption">${t('historyCaption')}</p>
        <div id="version-list" class="version-list" aria-label="${t('historicalVersions')}"></div>
        <div class="history-preview-bar"><label class="preview-label" for="version-preview">${t('versionPreview')}</label><div class="history-tabs"><button id="history-raw-tab" class="filter-chip" type="button" aria-pressed="true">${t('rawView')}</button><button id="history-diff-tab" class="filter-chip" type="button" aria-pressed="false">${t('diffView')}</button></div></div>
        <textarea id="version-preview" class="version-preview" readonly aria-label="${t('versionPreview')}" placeholder="${t('selectVersion')}"></textarea>
        <div id="version-diff" class="diff-view" hidden></div>
        <div class="panel-actions"><span id="version-date"></span><div class="history-action-group"><button id="copy-version" class="secondary" type="button" disabled>${t('copyVersion')}</button><button id="restore-version-new" class="secondary" type="button" disabled>${t('restoreAsNew')}</button><button id="restore-version" class="primary" type="button" disabled>${t('restoreVersion')}</button></div></div>`,
      );
      const list = $('#version-list');
      for (const ver of versions) {
        const row = document.createElement('button');
        row.className = 'version-row';
        row.setAttribute('aria-pressed', 'false');
        const heading = document.createElement('strong');
        heading.textContent = this.i18n.formatDate(ver.created_at);
        const caption = document.createElement('span');
        caption.textContent = `${t(reasonKey(ver.reason))} · ${plainTitle(ver.content, t('untitled'))}`;
        row.append(heading, caption);
        row.onclick = () => void this.previewVersion(ver.id, row);
        list.append(row);
      }
      $('#history-raw-tab').onclick = () => { this.historyDiffMode = false; this.renderSelectedVersion(); };
      $('#history-diff-tab').onclick = () => { this.historyDiffMode = true; this.renderSelectedVersion(); };
      $('#copy-version').onclick = () => {
        if (!this.selectedVersion) return;
        void navigator.clipboard.writeText(this.selectedVersion.content)
          .then(() => this.notice(t('copiedVersion')))
          .catch(e => this.notice(String(e)));
      };
      $('#restore-version-new').onclick = () => {
        if (!this.selectedVersion) return;
        void this.restoreVersionAsNew(this.selectedVersion.note_id, this.selectedVersion.id);
      };
      $('#restore-version').onclick = () => void this.restoreVersion();
      if (!versions.length) list.textContent = t('noVersions');
    });
  }

  private renderSelectedVersion() {
    const rawTab = document.querySelector<HTMLButtonElement>('#history-raw-tab');
    const diffTab = document.querySelector<HTMLButtonElement>('#history-diff-tab');
    const preview = document.querySelector<HTMLTextAreaElement>('#version-preview');
    const diffEl = document.querySelector<HTMLElement>('#version-diff');
    if (!rawTab || !diffTab || !preview || !diffEl) return;
    rawTab.setAttribute('aria-pressed', String(!this.historyDiffMode));
    diffTab.setAttribute('aria-pressed', String(this.historyDiffMode));
    if (!this.selectedVersion) return;
    preview.value = this.selectedVersion.content;
    preview.hidden = this.historyDiffMode;
    diffEl.hidden = !this.historyDiffMode;
    if (this.historyDiffMode && this.historyBaseline) {
      const diff = computeLineDiff(this.selectedVersion.content, this.historyBaseline.content);
      diffEl.replaceChildren();
      if (diff.truncated) {
        const note = document.createElement('p');
        note.className = 'diff-fallback-note';
        note.textContent = this.i18n.t('diffTruncatedFallback');
        diffEl.append(note);
      }
      for (const line of diff.lines) {
        const row = document.createElement('div');
        row.className = `diff-line ${line.kind}`;
        const mark = document.createElement('span');
        mark.className = 'diff-sign';
        mark.textContent = line.kind === 'insert' ? '+' : line.kind === 'delete' ? '-' : ' ';
        const code = document.createElement('span');
        code.className = 'diff-text';
        code.textContent = line.text;
        row.append(mark, code);
        diffEl.append(row);
      }
    }
  }

  private async previewVersion(version_id: number, row: HTMLElement) {
    const seq = ++this.previewSeq;
    for (const id of ['#restore-version', '#restore-version-new', '#copy-version']) {
      const btn = document.querySelector<HTMLButtonElement>(id);
      if (btn) btn.disabled = true;
    }
    try {
      const ver = await this.bridge.data<Version>({ type: 'get_version', id: this.current!.note.id, version_id });
      if (seq !== this.previewSeq || this.panelMode !== 'history') return;
      this.selectedVersion = ver;
      for (const el of document.querySelectorAll('.version-row')) el.setAttribute('aria-pressed', String(el === row));
      $('#version-date').textContent = this.i18n.formatDate(ver.created_at);
      this.renderSelectedVersion();
      for (const id of ['#restore-version', '#restore-version-new', '#copy-version']) {
        const btn = document.querySelector<HTMLButtonElement>(id);
        if (btn) btn.disabled = false;
      }
    } catch (e) {
      if (seq === this.previewSeq) this.notice(String(e));
    }
  }

  private async restoreVersion() {
    if (!this.selectedVersion) return;
    const ver = this.selectedVersion;
    await this.perform(async () => {
      const session = this.current!;
      const expectedId = session.note.id;
      if (ver.note_id !== expectedId) return;
      await session.flush();
      const note = await this.bridge.data<Note>({
        type: 'restore_version',
        id: expectedId,
        version_id: ver.id,
        expected_revision: session.note.revision,
      });
      if (this.current?.note.id !== expectedId) {
        this.sessions.get(expectedId)?.acceptRestored(note);
        return;
      }
      this.current.acceptRestored(note);
      this.markdown.set(note.content, this.current.selection);
      this.closePanel();
      this.notice(this.i18n.t('versionRestored'));
    });
  }

  private async restoreVersionAsNew(noteId: string, versionId: number) {
    await this.perform(async () => {
      await this.checkpointOrSaveSelection(this.current!, 'switch');
      const note = await this.bridge.data<Note>({ type: 'restore_version_as_new_note', id: noteId, version_id: versionId });
      this.closePanel();
      this.activate(note);
      this.notice(this.i18n.t('restoredAsNew'));
    });
  }

  private async flushCurrentEdits() {
    try {
      await this.current?.flush();
    } catch (error) {
      throw new Error(this.i18n.t('maintenanceSaveFailed', { error: String(error) }));
    }
  }

  private async runHotBackup() {
    const t = this.i18n.t;
    await this.perform(async () => {
      if (!this.bridge.hotBackup) throw new Error(t('backupFailed', { error: 'unavailable' }));
      await this.flushCurrentEdits();
      try {
        const rep = await this.bridge.hotBackup();
        this.notice(`${t('backupSuccess', { path: rep.path })} (${(rep.bytes / 1024).toFixed(1)} KB, SHA-256 ${rep.sha256.slice(0, 12)}…)`);
      } catch (error) { throw new Error(t('backupFailed', { error: String(error) })); }
    });
  }

  private async runExportMarkdown() {
    const t = this.i18n.t;
    await this.perform(async () => {
      if (!this.current || !this.bridge.exportNoteMarkdown) return;
      await this.flushCurrentEdits();
      try {
        const rep = await this.bridge.exportNoteMarkdown(this.current.note.id);
        this.notice(t('exportSuccess', { path: rep.path }));
      } catch (error) { throw new Error(t('exportFailed', { error: String(error) })); }
    });
  }

  private async runExportZip() {
    const t = this.i18n.t;
    await this.perform(async () => {
      if (!this.bridge.exportAllZip) return;
      await this.flushCurrentEdits();
      try {
        await this.sessions.checkpointDirty('history');
        const rep = await this.bridge.exportAllZip(true);
        this.notice(`${t('exportSuccess', { path: rep.path })} (${rep.notes_count})`);
      } catch (error) { throw new Error(t('exportFailed', { error: String(error) })); }
    });
  }

  private receiveScratchpad(updated: Note) {
    if (this.current?.note.id !== updated.id) {
      if (!this.sessions.get(updated.id)?.needsCheckpoint) this.sessions.delete(updated.id);
      return;
    }
    if (!this.current.saved || this.composing) {
      this.notice(this.i18n.t('scratchpadUpdatedWhileEditing'));
      return;
    }
    if (updated.revision <= this.current.note.revision) return;
    this.current.acceptRestored(updated);
    this.markdown.set(updated.content, this.current.selection);
    this.renderStatus();
  }

  private async runCaptureClipboard() {
    if (!this.bridge.captureClipboard) return;
    try {
      const res = await this.bridge.captureClipboard();
      this.receiveScratchpad(res.note);
      if (this.current?.note.id !== res.note.id || (this.current.saved && !this.composing)) {
        this.notice(this.i18n.t('checkpointSaved'));
      }
    } catch (e) {
      this.notice(String(e));
    }
  }

  private async importFileObjects(files: File[], policy: ImportConflictPolicy) {
    const t = this.i18n.t;
    try {
      const inputs: ImportInput[] = await Promise.all(
        files.map(async file => ({ filename: file.name, content: await file.text() })),
      );
      const report = await this.bridge.data<ImportReport>({ type: 'import_files', files: inputs, policy });
      this.notice(t('importSuccess', { count: report.imported_ids.length + report.overwritten }));
      if (report.imported_ids[0]) await this.switchNote(report.imported_ids[0]);
    } catch (e) {
      this.notice(t('importFailed', { error: String(e) }));
    }
  }

  private openSettings() {
    if (!this.settings || this.busy) return;
    const t = this.i18n.t;
    this.openPanel('settings', t('settings'), `<div class="settings-content">
      <fieldset><legend data-label="appearance"></legend><div class="theme-options"><label><input type="radio" name="theme" value="system"/><span data-label="themeSystem"></span></label><label><input type="radio" name="theme" value="light"/><span data-label="themeLight"></span></label><label><input type="radio" name="theme" value="dark"/><span data-label="themeDark"></span></label></div></fieldset>
      <fieldset><legend data-label="language"></legend><div class="theme-options"><label><input type="radio" name="locale" value="system"/><span data-label="langSystem"></span></label><label><input type="radio" name="locale" value="zh-CN"/><span data-label="langZh"></span></label><label><input type="radio" name="locale" value="en-US"/><span data-label="langEn"></span></label></div></fieldset>
      <fieldset><legend data-label="fontSizeLabel"></legend><div class="zoom-controls"><button id="font-dec" class="secondary" type="button">A-</button><span id="font-size-val"></span><button id="font-inc" class="secondary" type="button">A+</button><button id="font-reset" class="secondary" type="button" data-label="zoomReset"></button></div></fieldset>
      <fieldset><legend data-label="startup"></legend><label class="check-option"><input id="autostart" type="checkbox"/><span data-label="autostartLabel"></span></label><p class="help" data-label="autostartHelp"></p></fieldset>
      <form id="shortcut-form"><label class="setting-label" for="shortcut-input" data-label="shortcutLabel"></label><div class="shortcut-field"><input id="shortcut-input" aria-describedby="shortcut-help" autocomplete="off" spellcheck="false"/><button id="shortcut-record" class="secondary" type="button" data-label="shortcutRecord"></button><button class="secondary" type="submit" data-label="shortcutApply"></button></div><p id="shortcut-help" class="help" data-label="shortcutRecordHint"></p><p id="shortcut-result" class="help" role="status"></p></form>
      <div class="setting-info"><label class="setting-label" data-label="captureShortcutLabel"></label><div class="shortcut-field"><button id="capture-shortcut-record" class="secondary shortcut-recorder" type="button"></button><button id="capture-shortcut-clear" class="secondary" type="button" data-label="shortcutClear"></button></div><p id="capture-shortcut-result" class="help" role="status"></p></div>
      <div class="setting-info"><h2 data-label="dataMaintenance"></h2><div class="maintenance-actions"><button id="btn-backup" class="secondary" type="button" data-label="hotBackupBtn"></button><button id="btn-export-zip" class="secondary" type="button" data-label="exportZipBtn"></button><button id="btn-import" class="secondary" type="button" data-label="importFilesBtn"></button><button id="btn-integrity" class="secondary" type="button" data-label="integrityCheckBtn"></button><button id="btn-vacuum" class="secondary" type="button" data-label="vacuumBtn"></button></div><p id="maintenance-result" class="help" role="status"></p></div>
      <div class="setting-info"><h2 data-label="localOnlyHeading"></h2><p data-label="localOnlyBody"></p><span class="setting-label" data-label="dataLocation"></span><code id="data-path"></code></div>
      <div class="setting-info"><h2 data-label="tipsHeading"></h2><p data-label="tipsBody"></p><p data-label="tipsShortcuts"></p></div>
      <p class="app-version"></p>
    </div>`);
    for (const el of document.querySelectorAll<HTMLElement>('.settings-content [data-label]')) {
      el.textContent = t(el.dataset.label as MessageKey);
    }
    $('.app-version').textContent = `${this.brandName()} ${version}` +
      (this.info?.sqlite_version ? ` · SQLite ${this.info.sqlite_version}` : '');

    for (const input of document.querySelectorAll<HTMLInputElement>('input[name="theme"]')) {
      input.checked = input.value === this.settings.theme;
      input.onchange = () => void this.perform(async () => {
        const old = this.settings!.theme;
        try {
          await this.bridge.data({ type: 'set_theme', theme: input.value as Settings['theme'] });
          this.settings!.theme = input.value as Settings['theme'];
          this.applyTheme();
        } catch (e) {
          ($(`input[name="theme"][value="${old}"]`) as HTMLInputElement).checked = true;
          throw e;
        }
      });
    }

    const currentLocale = this.settings.locale ?? 'system';
    for (const input of document.querySelectorAll<HTMLInputElement>('input[name="locale"]')) {
      input.checked = input.value === currentLocale;
      input.onchange = async () => {
        const changed = await this.perform(() => this.setLocale(input.value as LocaleSetting));
        if (this.panelMode !== 'settings') return;
        if (changed) this.openSettings();
        else for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="locale"]')) {
          radio.checked = radio.value === (this.settings?.locale ?? 'system');
        }
      };
    }

    const syncFontLabel = () => {
      const el = document.querySelector('#font-size-val');
      if (el) el.textContent = `${this.settings?.font_size ?? DEFAULT_FONT_SIZE} px`;
    };
    syncFontLabel();
    $('#font-dec').onclick = () => void this.applyZoom('out').then(syncFontLabel);
    $('#font-inc').onclick = () => void this.applyZoom('in').then(syncFontLabel);
    $('#font-reset').onclick = () => void this.applyZoom('reset').then(syncFontLabel);

    const autostart = $('#autostart') as HTMLInputElement;
    autostart.checked = this.settings.autostart;
    autostart.onchange = () => {
      const value = autostart.checked;
      void this.perform(async () => {
        try {
          await this.bridge.autostart(value);
          this.settings!.autostart = value;
          if (this.info) this.info.autostart_error = null;
        } catch (e) {
          autostart.checked = !value;
          throw e;
        }
      });
    };

    const shortcutInput = $('#shortcut-input') as HTMLInputElement;
    shortcutInput.value = this.info?.shortcut || this.settings.shortcut;
    $('#data-path').textContent = this.info?.data_path || t('defaultDataPath');

    const applyMainShortcut = async (value: string) => {
      const shortcut = await this.bridge.shortcut(value);
      this.settings!.shortcut = shortcut;
      if (this.info) { this.info.shortcut = shortcut; this.info.shortcut_error = null; }
      shortcutInput.value = shortcut;
      return shortcut;
    };

    $('#shortcut-form').onsubmit = e => {
      e.preventDefault();
      const value = shortcutInput.value.trim();
      void this.perform(async () => {
        try {
          const shortcut = await applyMainShortcut(value);
          $('#shortcut-result').textContent = t('shortcut.enabled', { shortcut });
        } catch (error) {
          $('#shortcut-result').textContent = String(error).replace(/^Error: /, '');
        }
      });
    };

    // The same field supports typing and chord capture. Only mount the
    // read-only recorder while the user has explicitly selected Record.
    const recordButton = $('#shortcut-record');
    let stopRecording: (() => void) | undefined;
    recordButton.onclick = () => {
      if (stopRecording) return;
      const recorder = mountShortcutRecorder({
        control: shortcutInput, initialShortcut: shortcutInput.value,
        status: $('#shortcut-result'), t, apply: applyMainShortcut,
      });
      const observer = new MutationObserver(() => {
        if (!shortcutInput.classList.contains('recording') && !shortcutInput.hasAttribute('aria-busy')) {
          stopRecording?.();
        }
      });
      stopRecording = () => {
        observer.disconnect();
        recorder.destroy();
        shortcutInput.classList.remove('shortcut-recorder');
        recordButton.textContent = t('shortcutRecord');
        stopRecording = undefined;
      };
      observer.observe(shortcutInput, { attributes: true, attributeFilter: ['class', 'aria-busy'] });
      recordButton.textContent = t('shortcutRecording');
      shortcutInput.click();
    };
    this.panelCleanups.push(() => stopRecording?.());

    const capBtn = $('#capture-shortcut-record') as HTMLButtonElement;
    const capStatus = $('#capture-shortcut-result');
    const capInitial = this.info?.capture_shortcut || this.settings.capture_shortcut || '—';
    const captureRecorder = mountShortcutRecorder({
      control: capBtn,
      initialShortcut: capInitial,
      status: capStatus,
      t,
      apply: async value => {
        if (!this.bridge.captureShortcut) throw new Error('unavailable');
        const saved = await this.bridge.captureShortcut(value);
        this.settings!.capture_shortcut = saved;
        if (this.info) { this.info.capture_shortcut = saved; this.info.capture_shortcut_error = null; }
        return saved || '—';
      },
    });
    this.panelCleanups.push(() => captureRecorder.destroy());
    $('#capture-shortcut-clear').onclick = () => void this.perform(async () => {
      if (!this.bridge.captureShortcut) return;
      await this.bridge.captureShortcut('');
      this.settings!.capture_shortcut = '';
      if (this.info) this.info.capture_shortcut = '';
      capBtn.textContent = '—';
      capStatus.textContent = '';
    });

    $('#btn-backup').onclick = () => void this.runHotBackup();
    $('#btn-export-zip').onclick = () => void this.runExportZip();
    $('#btn-import').onclick = () => { ($('#import-file-input') as HTMLInputElement).click(); };
    $('#btn-integrity').onclick = () => void this.runIntegrityCheck();
    $('#btn-vacuum').onclick = () => void this.runVacuum();
  }

  private async runIntegrityCheck() {
    await this.perform(async () => {
      const result = $('#maintenance-result');
      const report = await this.bridge.data<IntegrityReport & { ok?: boolean; quick_check_ok?: boolean }>({ type: 'integrity_check' });
      // Older hosts return the raw PRAGMA text and FK flag only.
      const quick = report.quick_check === 'ok';
      const ok = Boolean((report.ok ?? quick) && (report.quick_check_ok ?? quick) && quick && report.foreign_key_ok);
      result.textContent = `${this.i18n.t(ok ? 'integritySuccess' : 'integrityFailed')} (SQLite ${report.sqlite_version}, quick_check=${report.quick_check}, FK=${report.foreign_key_ok ? 'ok' : 'err'}, notes=${report.notes_count}, versions=${report.versions_count}, DB=${(report.db_bytes / 1024).toFixed(1)} KB, WAL=${(report.wal_bytes / 1024).toFixed(1)} KB)`;
    });
  }

  private async runVacuum() {
    await this.perform(async () => {
      const result = $('#maintenance-result');
      await this.flushCurrentEdits();
      const rep = await this.bridge.data<VacuumReport>({ type: 'vacuum' });
      result.textContent = `${this.i18n.t('vacuumSuccess')} (${(rep.before_bytes / 1024).toFixed(1)} KB -> ${(rep.after_bytes / 1024).toFixed(1)} KB)`;
    });
  }

  private bindWindowDrag() {
    const threshold = 5;
    let gesture: AbortController | undefined;
    document.addEventListener('pointerdown', event => {
      gesture?.abort();
      if (event.button !== 0 || this.isEditingSurface(event.target)) return;
      const current = new AbortController();
      gesture = current;
      const capture = { capture: true, signal: current.signal };
      const originX = event.clientX;
      const originY = event.clientY;
      const needsMove = this.isControl(event.target);
      let dragged = false;
      let moved = false;
      const beginDrag = () => {
        if (dragged) return;
        dragged = true;
        void this.bridge.window('drag').catch(e => this.notice(String(e)));
      };
      if (!needsMove) beginDrag();
      const onMove = (next: PointerEvent) => {
        if (!(next.buttons & 1)) return;
        if (Math.hypot(next.clientX - originX, next.clientY - originY) < threshold) return;
        moved = true;
        if (needsMove) beginDrag();
      };
      const onClick = (click: MouseEvent) => {
        if (moved && click.detail) { click.preventDefault(); click.stopPropagation(); }
      };
      const finish = () => { window.setTimeout(() => current.abort(), 0); };
      window.addEventListener('pointermove', onMove, capture);
      window.addEventListener('pointerup', finish, capture);
      window.addEventListener('pointercancel', finish, capture);
      window.addEventListener('click', onClick, capture);
    }, true);
  }

  private isEditingSurface(target: EventTarget | null) {
    const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    if (!el || el.closest('#data-path, .markdown-document, .jot-find-bar')) return !!el;
    const field = el.closest('textarea, input, select, [contenteditable="true"]');
    if (!(field instanceof HTMLInputElement)) return !!field;
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'file', 'range', 'color'].includes(field.type);
  }

  private isControl(target: EventTarget | null) {
    const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    return !!el?.closest('button, a, label, summary, [role="button"], input, select, textarea');
  }

  private updatePin(pinned: boolean) {
    if (this.settings) this.settings.pinned = pinned;
    const label = this.i18n.t(pinned ? 'unpin' : 'pin');
    $('#pin').setAttribute('aria-pressed', String(pinned));
    $('#pin').title = label;
    $('#pin').setAttribute('aria-label', label);
  }

  private updateStar(starred: boolean) {
    const label = this.i18n.t(starred ? 'unstar' : 'star');
    $('#star').setAttribute('aria-pressed', String(starred));
    $('#star').title = label;
    $('#star').setAttribute('aria-label', label);
  }

  private applyTheme() { document.documentElement.dataset.theme = this.settings?.theme || 'system'; }
}
