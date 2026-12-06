import type { WindowBridge } from './bridge';
import { editorLabels } from './editor/types';
import { createFindBar } from './editor/find-replace';
import { evaluateMathAt } from './editor/math-eval';
import { bindSlash, isoDate } from './editor/slash-menu';
import { clickedReference } from './editor/wikilink';
import { createI18n } from './i18n';
import { MarkdownEditor } from './markdown';
import { HistoryPanel } from './panels/history-panel';
import { NotesPanelController } from './panels/notes-panel';
import { bindStats } from './panels/stats-popover';
import { restorePaperTint, SettingsPanel } from './panels/settings-panel';
import { CommandPalette, CommandRegistry, plainText } from './search/commands';
import { MaintenanceService } from './services/maintenance';
import type { NoteSession } from './session';
import { SessionCache } from './session-cache';
import { DEFAULT_FONT_SIZE, zoomStep, type ZoomAction } from './settings/font-zoom';
import { isRecordingShortcut } from './settings/shortcut-recorder';
import { ChromeView } from './shell/chrome-view';
import { EditorBridge } from './shell/editor-bridge';
import { checkpointOrSaveSelection, navigateToNote, type NoteActions, type NoticeAction, type SearchContext } from './shell/note-actions';
import { bindShellShortcuts } from './shell/shortcuts';
import { bindWindowDrag } from './shell/window-drag';
import { ActiveNoteTransitionOwner, type SelectionTarget, type TransitionKind } from './transition';
import type { Bootstrap, DesktopInfo, LocaleSetting, Note, Request, Settings, Version } from './types';
import { $, on } from './ui/dom';
import { ModalHost } from './ui/modal-host';
import './style.css';
import './styles/v2-additions.css';

interface RecoveryCopy { copyId: string; copyRevision: number; saved: boolean }

export class App {
  private sessions = new SessionCache();
  private current?: NoteSession;
  private settings?: Settings;
  private info?: DesktopInfo;
  private i18n = createI18n('system');
  private booting = false;
  private pendingTrayAction?: () => Promise<void>;
  private pendingRecovery = new Map<string, Map<string, RecoveryCopy>>();
  private transitions: ActiveNoteTransitionOwner;
  private listeners = new Map<string, () => void>();
  private recallPending = false;
  private zoomWrite = Promise.resolve();
  private lifetime = new AbortController();
  private chrome = new ChromeView(this.i18n);
  private editor: EditorBridge;
  private noteActions: NoteActions;
  private modals: ModalHost;
  private notes: NotesPanelController;
  private history: HistoryPanel;
  private settingsPanel: SettingsPanel;
  private maintenance: MaintenanceService;
  private textarea: HTMLTextAreaElement;
  private markdown: MarkdownEditor;
  private findBar: ReturnType<typeof createFindBar>;
  private commandPalette: CommandPalette;

  private get busy() { return this.lifetime.signal.aborted || this.booting || this.transitions.busy; }

  private colorScheme = window.matchMedia?.('(prefers-color-scheme: dark)');
  private closeStats: () => void;
  private closeSlash: () => void;

  constructor(private bridge: WindowBridge) {
    this.textarea = $('#editor');
    this.markdown = new MarkdownEditor(this.textarea, {
      onOpenExternalUrl: url => {
        if (this.bridge.openExternalUrl) {
          void this.bridge.openExternalUrl(url).catch(e => this.notice(String(e)));
        }
      },
    });
    this.findBar = createFindBar($('.writing'), this.markdown.find, {
      onClose: () => { if (document.activeElement !== this.textarea) this.focusEditor(); },
    });
    this.commandPalette = this.createCommandPalette();
    this.transitions = new ActiveNoteTransitionOwner({
      hasCurrent: () => !!this.current,
      prepareOperation: () => this.editor.prepareOperation(),
      finishOperation: () => {
        this.textarea.readOnly = false;
        this.renderStatus();
        this.focusEditor();
        this.finishRecall();
      },
      onError: e => this.notice(String(e)),
      onPendingLifecycle: action => void this.lifecycle(action),
    });
    const app = this;
    const localizedData = <T>(request: Request) => {
      const result = bridge.data<T>(request);
      if (request.type !== 'vacuum') return result;
      return result.catch(error => {
        throw new Error(this.i18n.t('vacuumFailed', { error: error instanceof Error ? error.message : String(error) }));
      });
    };
    const actions: NoteActions = {
      bridge: new Proxy(bridge, {
        get(target, key: keyof WindowBridge) {
          return key === 'data' ? localizedData : target[key]?.bind(target);
        },
      }),
      sessions: this.sessions, i18n: this.i18n,
      get current() { return app.current; },
      get composing() { return app.editor.composing; },
      get busy() { return app.busy; },
      perform: action => this.perform(action),
      activate: (note, target) => this.activate(note, target),
      switchNote: (...args) => this.switchNote(...args),
      reconcileScratchpad: session => this.maintenance.reconcileScratchpad(session),
      notice: (message, action) => this.notice(message, action),
    };
    this.noteActions = actions;
    const signal = this.lifetime.signal;
    this.modals = new ModalHost(this.commandPalette, () => { if (!this.busy) this.focusEditor(); }, signal);
    this.editor = this.bind(signal);
    this.history = new HistoryPanel(actions, this.modals, (text, selection) => this.markdown.set(text, selection));
    this.notes = new NotesPanelController(actions, this.modals, () => this.transitions.cancelPendingNavigation(),
      (id, version) => this.history.restoreVersionAsNew(id, version), title => this.newNote('# ' + title),
      text => {
        if (this.busy || this.editor.composing) return;
        const sel = this.markdown.getActiveSelection();
        this.markdown.replaceRange(sel.start, sel.end, text);
      });
    this.maintenance = new MaintenanceService(actions, this.modals, session => {
      this.markdown.set(session.note.content, session.selection);
      this.renderStatus();
    });
    this.settingsPanel = new SettingsPanel(actions, this.modals, {
      get settings() { return app.settings; },
      get info() { return app.info; },
      applyTheme: () => this.applyTheme(),
      setLocale: locale => this.setLocale(locale),
      applyZoom: action => this.applyZoom(action),
      brandName: () => this.chrome.brandName(),
    }, this.maintenance);
    bindWindowDrag(bridge, actions.notice, signal);
    this.maintenance.bindImport(signal);
    restorePaperTint();
    if (this.colorScheme) on(this.colorScheme, 'change', () => {
      if (this.settings?.theme === 'system') this.applyTheme();
    }, { signal });
    this.closeStats = bindStats($('#count button'), this.i18n, () => this.current?.note);
    this.closeSlash = bindSlash(this.textarea, this.markdown, this.i18n,
      () => !this.busy && !this.editor.composing && !this.modals.isOpen(), signal);
    this.bindChrome();
    void this.boot();
  }

  private openShortcuts = () => this.settingsPanel.openShortcuts();

  private menuSnap?: { id: string; sel: { start: number; end: number; direction: 'forward' | 'backward' | 'none' } };
  private snap?: { id: string; sel: { start: number; end: number; direction: 'forward' | 'backward' | 'none' } };

  private captureSelection() {
    return this.current ? { id: this.current.note.id, sel: this.markdown.getActiveSelection(true) } : undefined;
  }

  private createCommandPalette() {
    const { markdown } = this;
    const takeSel = () => {
      const snap = this.snap;
      this.menuSnap = this.snap = undefined;
      if (snap) return snap.id === this.current?.note.id && snap.sel.end <= markdown.text.length ? snap.sel : undefined;
      return markdown.getActiveSelection(true);
    };
    const whenEditable = (fn: () => void) => () => { if (!this.busy && !this.editor.composing) fn(); };
    const registry = new CommandRegistry({
      'note.new': () => this.newNote(),
      'note.insertDate': whenEditable(() => {
        const sel = takeSel();
        if (sel) markdown.replaceRange(sel.start, sel.end, isoDate());
      }),
      'note.copyPlainText': () => navigator.clipboard.writeText(plainText(markdown.text)),
      'note.copyMarkdown': () => {
        const sel = takeSel();
        if (!sel) return;
        return navigator.clipboard.writeText(sel.start === sel.end ? markdown.text : markdown.text.slice(sel.start, sel.end));
      },
      'note.alignTable': whenEditable(() => {
        const sel = takeSel();
        if (sel) markdown.cycleTableAlignment(sel);
      }),
      'note.evalMath': whenEditable(() => {
        const sel = takeSel();
        const res = sel && evaluateMathAt(markdown.text, sel.start, sel.end);
        if (res) markdown.replaceRange(res.start, res.end, res.insert);
      }),
      'note.duplicate': () => this.newNote(markdown.text),
      'note.previous': () => this.notes.quickSwitch(),
      'note.search': () => this.notes.openList(false, false),
      'note.searchHistory': () => this.notes.openList(false, true),
      'note.outline': () => this.openOutline(),
      'note.backlinks': () => this.notes.openBacklinks(),
      'note.links': () => this.notes.openReferences(markdown.text),
      'note.toggleStar': () => this.toggleStar(),
      'note.find': () => this.openFind(false),
      'note.replace': () => this.openFind(true),
      'note.toggleMode': () => this.toggleEditorMode(),
      'note.history': () => this.history.openHistory(),
      'note.trash': () => this.notes.openList(true, false),
      'note.exportMarkdown': () => this.maintenance.runExportMarkdown(),
      'note.exportZip': () => this.maintenance.runExportZip(),
      'note.backup': () => this.maintenance.runHotBackup(),
      'note.import': () => { ($('#import-file-input') as HTMLInputElement).click(); },
      'app.shortcuts': this.openShortcuts,
      'app.settings': () => this.settingsPanel.openSettings(),
      'app.togglePin': () => this.togglePin(),
      'app.captureClipboard': () => this.maintenance.runCaptureClipboard(),
      'app.zoomIn': () => this.applyZoom('in'),
      'app.zoomOut': () => this.applyZoom('out'),
      'app.zoomReset': () => this.applyZoom('reset'),
      'app.toggleLocale': () => this.toggleLocaleQuick(),
      'app.hide': () => this.lifecycle('hide'),
      'app.quit': () => this.lifecycle('quit'),
    });
    return new CommandPalette(document.body, registry, this.i18n.getLocale() === 'en-US' ? 'en' : 'zh',
      error => this.notice(String(error)),
      () => !this.busy && !!this.current && !this.editor.composing && !this.textarea.disabled && !this.modals.panel.open && !this.modals.menu.open &&
        !isRecordingShortcut(),
      () => {
        if (this.commandPalette.executing) queueMicrotask(() => { this.snap = undefined; });
        else this.snap = undefined;
        this.focusEditor();
      },
      () => { this.snap = this.captureSelection(); });
  }

  private readState() {
    return { text: this.markdown.text, selection: this.markdown.getSelection() };
  }

  private bind(signal?: AbortSignal) {
    const app = this;
    return new EditorBridge(this.textarea, this.markdown, {
      get current() { return app.current; },
      get busy() { return app.busy; },
      bridge: this.bridge, i18n: this.i18n, notice: message => this.notice(message),
      reconcileScratchpad: () => { if (this.current) this.maintenance?.reconcileScratchpad(this.current); },
      readState: () => this.readState(),
      renderStatus: () => this.renderStatus(),
      renderCount: () => this.chrome.renderCount(this.current),
      focusEditor: () => this.focusEditor(),
    }, signal);
  }

  private bindChrome() {
    $('#star').setAttribute('aria-pressed', 'false');
    $('#pin').setAttribute('aria-pressed', 'false');
    const clicks: [string, () => void][] = [
      ['#notes', () => void this.notes.openList(false, false)],
      ['#star', () => void this.toggleStar()],
      ['#new', () => void this.newNote()],
      ['#pin', () => void this.togglePin()],
      ['#more', () => {
        this.menuSnap ??= this.captureSelection();
        this.chrome.updateHistoryButtons(this.current);
        this.modals.openMenu();
      }],
      ['#hide', () => void this.lifecycle('hide')],
      ['#quit', () => { this.modals.menu.close(); void this.lifecycle('quit'); }],
      ['#find', () => this.openFind(false)],
      ['#commands', () => {
        const snap = this.menuSnap;
        this.menuSnap = undefined;
        this.modals.menu.close();
        if (!this.busy && this.current) {
          this.commandPalette.open();
          if (this.commandPalette.isOpen() && snap) this.snap = snap;
        }
      }],
      ['#history', () => void this.history.openHistory()],
      ['#trash', () => void this.notes.openList(true, false)],
      ['#shortcuts', this.openShortcuts],
      ['#settings', () => this.settingsPanel.openSettings()],
      ['#delete', () => void this.notes.deleteNote()],
      ['#undo', () => { this.modals.menu.close(); this.editor.undo(false); }],
      ['#redo', () => { this.modals.menu.close(); this.editor.undo(true); }],
      ['#dismiss', () => { $('#notice').hidden = true; $('#notice-text').replaceChildren(); }],
      ['#boot-retry', () => void this.boot()],
      ['#boot-quit', () => void this.bridge.window('force_quit').catch(e => this.notice(String(e)))],
      ['#mode-toggle', () => this.toggleEditorMode()],
    ];
    for (const [selector, handler] of clicks) $(selector).onclick = handler;
    on($('#more'), 'pointerdown', () => { this.menuSnap = this.captureSelection(); }, { signal: this.lifetime.signal });
    on(this.modals.menu, 'close', () => { this.menuSnap = undefined; }, { signal: this.lifetime.signal });
    $('#save-status').onclick = () => {
      if (this.current && (!this.current.saved || this.current.versionError)) {
        void this.perform(async () => {
          if (this.current!.isConflict) {
            await this.recoverConflict(this.current!);
            return;
          }
          await this.current!.checkpoint('history');
          this.notice(this.i18n.t('checkpointSaved'));
        });
      }
    };
    on($('.writing'), 'click', event => {
      if (this.busy || this.modals.isOpen() || this.editor.composing) return;
      const ref = clickedReference(event);
      if (!ref) return;
      event.preventDefault();
      event.stopPropagation();
      void this.notes.openReference(ref);
    }, { capture: true, signal: this.lifetime.signal });
    bindShellShortcuts({
      textarea: this.textarea, editor: this.editor, modals: this.modals, findBar: this.findBar,
      canFind: () => !this.busy && !!this.current && !this.textarea.disabled,
      zoom: action => this.applyZoom(action),
      newNote: () => this.newNote(),
      search: () => this.openList(false),
      shortcuts: this.openShortcuts,
      outline: () => this.openOutline(),
      quickSwitch: () => this.notes.quickSwitch(),
    }, this.lifetime.signal);
  }

  private async recoverConflict(session: NoteSession) {
    const { bridge } = this;
    const { id, content } = session.note;
    const drafts = this.pendingRecovery.get(id) ?? new Map<string, RecoveryCopy>();
    let pending = drafts.get(content);
    if (!pending) {
      const copy = await bridge.data<Note>({ type: 'create_note' });
      pending = { copyId: copy.id, copyRevision: 0, saved: false };
      drafts.set(content, pending);
      this.pendingRecovery.set(id, drafts);
    }
    const { copyId } = pending;
    if (!pending.saved) {
      const ack = await bridge.data<{ committed: boolean; revision: number }>({
        type: 'save_note', id: copyId, content, revision: 1, base_revision: 0, writer_id: session.writerId,
        selection_start: 0, selection_end: 0,
      });
      if (!ack.committed || ack.revision !== 1) throw new Error(this.i18n.t('saveConflict'));
      pending.copyRevision = ack.revision;
      pending.saved = true;
    }
    await bridge.data({ type: 'snapshot', id: copyId, revision: pending.copyRevision, reason: 'switch' });
    await bridge.data({ type: 'set_active', id });
    const latest = await bridge.data<Note>({ type: 'get_note', id });
    session.acceptRestored(latest, true);
    this.maintenance.reconcileScratchpad(session);
    this.markdown.set(session.note.content, session.selection);
    this.renderStatus();
    this.pendingRecovery.delete(id);
    this.notice(this.i18n.t('conflictRecovered'), { label: this.i18n.t('openRecoveredCopy'), run: () => this.switchNote(copyId) });
  }

  private trayAction(action: () => Promise<void>) {
    if (this.booting) this.pendingTrayAction = action;
    else void action();
  }

  private async listen(event: string, handle: (payload: unknown) => void) {
    if (this.listeners.has(event) || this.lifetime.signal.aborted) return;
    const remove = await this.bridge.listen(event, handle);
    if (this.lifetime.signal.aborted) remove();
    else this.listeners.set(event, remove);
  }

  private finishRecall() {
    if (!this.recallPending || this.busy || this.textarea.disabled || !this.current) return;
    this.recallPending = false;
    this.closeStats();
    this.closeSlash();
    this.modals.closeAll();
    if (!this.findBar.element.hidden) this.findBar.close();
    this.focusEditor();
    const id = this.editor.pendingRecallId;
    if (id !== null) void this.bridge.recallTraceMark?.(id, 'editor_ready').catch(() => {});
  }

  private async boot() {
    const { lifetime } = this;
    if (this.booting || lifetime.signal.aborted) return;
    this.booting = true; this.textarea.disabled = true; $('#loading').hidden = false; $('#boot-retry').hidden = true; $('#boot-quit').hidden = true;
    try {
      await this.listen('lifecycle-request', action => { if (action === 'quit' || action === 'hide') void this.lifecycle(action); });
      await this.listen('focus-editor', payload => {
        this.editor.pendingRecallId = typeof payload === 'number' ? payload : null;
        this.recallPending = true;
        this.commandPalette.close();
        this.finishRecall();
      });
      await this.listen('pinned-changed', pinned => this.updatePin(Boolean(pinned)));
      await this.listen('desktop-error', message => this.notice(String(message)));
      await this.listen('tray-new-note', () => this.trayAction(() => this.newNote()));
      await this.listen('tray-open-note', id => { if (typeof id === 'string' && id) this.trayAction(() => this.switchNote(id)); });
      await this.listen('scratchpad-appended', payload => {
        const data = payload as { note?: Note } | null;
        const updated = data?.note;
        if (updated) this.maintenance.receiveScratchpad(updated);
      });
      if (lifetime.signal.aborted) return;
      const boot = await this.bridge.data<Bootstrap>({ type: 'bootstrap', include_notes: false });
      if (lifetime.signal.aborted) return;
      this.settings = boot.settings;
      this.applyLocale(boot.settings.locale ?? 'system');
      this.applyTheme();
      this.chrome.applyFontSize(boot.settings.font_size ?? DEFAULT_FONT_SIZE);
      this.updatePin(boot.settings.pinned);
      this.activate(boot.active);
      this.info = await this.bridge.info();
      if (lifetime.signal.aborted) return;
      this.updatePin(this.info.pinned);
      if (this.info.shortcut_error) this.notice(this.info.shortcut_error);
      if (this.info.capture_shortcut_error) this.notice(this.info.capture_shortcut_error);
      if (this.info.autostart_error) this.notice(this.info.autostart_error);
      $('#loading').hidden = true; this.textarea.disabled = false;
    } catch (e) {
      if (lifetime.signal.aborted) return;
      $('#loading span').textContent = this.i18n.t('bootFailed');
      $('#boot-retry').hidden = false; $('#boot-quit').hidden = false;
      this.notice(String(e));
    } finally {
      if (lifetime.signal.aborted) return;
      this.booting = false; this.textarea.readOnly = false; this.renderStatus(); this.focusEditor(); this.finishRecall();
      if (!this.textarea.disabled && this.current) {
        const action = this.pendingTrayAction;
        this.pendingTrayAction = undefined;
        if (action) await action();
      }
      this.transitions.drainPendingLifecycle();
    }
  }

  private applyLocale(setting: LocaleSetting) {
    this.chrome.applyLocale(setting, Boolean(this.settings?.pinned), Boolean(this.current?.note.starred));
    const locale = this.i18n.getLocale();
    const t = this.i18n.t;
    this.markdown.setLabels?.(editorLabels(t));
    for (const line of document.querySelectorAll('.markdown-blank-line')) {
      line.setAttribute('aria-label', t('editBlankLine'));
    }
    this.findBar.setLocale(locale);
    this.commandPalette.setLocale(locale === 'en-US' ? 'en' : 'zh');
    this.renderStatus();
  }

  private applyZoom(action: ZoomAction) {
    this.zoomWrite = this.zoomWrite.then(() => this.persistZoom(action));
    return this.zoomWrite;
  }

  private async persistZoom(action: ZoomAction) {
    if (!this.settings || this.lifetime.signal.aborted) return;
    const current = this.settings.font_size ?? DEFAULT_FONT_SIZE;
    const next = zoomStep(current, action);
    if (next === current) return;
    this.chrome.applyFontSize(next);
    this.settings.font_size = next;
    try {
      await this.bridge.data({ type: 'set_font_size', font_size: next });
    } catch (e) {
      this.settings.font_size = current;
      if (!this.lifetime.signal.aborted) this.chrome.applyFontSize(current);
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

  private openOutline() {
    if (this.busy || !this.current) return;
    this.notes.openOutline(this.markdown.text, (start, end) => {
      if (!this.current) return;
      this.current.selection = { start, end, direction: 'forward' };
      this.focusEditor();
      this.markdown.revealRange(start, end);
    });
  }

  private openFind(replace: boolean) {
    if (this.busy || !this.current) return;
    this.modals.closeAll();
    this.findBar.open(replace);
  }

  private toggleEditorMode() {
    if (!this.current || this.busy || this.editor.composing) return;
    this.modals.closeAll();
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
      this.chrome.updateStar(Boolean(updated.starred));
    });
  }

  private focusEditor() {
    if (this.busy || !this.current || this.modals.isOpen() || this.textarea.disabled ||
        (!this.findBar.element.hidden && this.findBar.element.contains(document.activeElement))) return;
    this.markdown.focus(this.current.selection);
  }

  private activate(note: Note, target?: SelectionTarget) {
    if (this.lifetime.signal.aborted) return;
    this.menuSnap = this.snap = undefined;
    this.commandPalette.close();
    this.closeStats();
    this.closeSlash();
    this.current = this.sessions.getOrCreate(note, this.bridge.data, () => {
      if (this.current?.saved && !this.editor.composing) this.maintenance.reconcileScratchpad(this.current);
      this.renderStatus();
    }, note.id);
    const session = this.current;
    this.maintenance.reconcileScratchpad(session);
    session.t = this.i18n.t;
    session.note.starred = note.starred;
    this.sessions.setActive(note.id);
    this.notes.visits.visit(note.id);
    if (target) {
      const len = session.note.content.length;
      const start = Math.max(0, Math.min(target.start, len));
      const end = Math.max(start, Math.min(target.end, len));
      session.selection = { start, end, direction: target.direction ?? 'none' };
    }
    this.markdown.set(session.note.content, session.selection);
    if (!this.findBar.element.hidden) this.findBar.close();
    if (target && target.start !== target.end) {
      this.markdown.revealRange(session.selection.start, session.selection.end);
    }
    this.editor.resetInput();
    session.history.breakGroup();
    this.chrome.updateStar(Boolean(session.note.starred));
    this.renderStatus();
    void this.bridge.refreshTray?.().catch(() => {});
  }

  // Keep the existing programmatic entry points on the shell as thin delegates.
  openList(deleted: boolean, history = false) { return this.notes.openList(deleted, history); }
  loadList(deleted: boolean) { return this.notes.loadList(deleted); }
  set selectedVersion(version: Version | undefined) { this.history.selectedVersion = version; }
  get selectedVersion() { return this.history.selectedVersion; }
  restoreVersion() { return this.history.restoreVersion(); }
  runHotBackup() { return this.maintenance.runHotBackup(); }
  runExportMarkdown() { return this.maintenance.runExportMarkdown(); }
  runExportZip(includeDeleted = false) { return this.maintenance.runExportZip(includeDeleted); }
  runVacuum() { return this.maintenance.runVacuum(); }
  runIntegrityCheck() { return this.maintenance.runIntegrityCheck(); }

  private renderStatus() {
    if (!this.lifetime.signal.aborted) {
      this.chrome.renderStatus(this.current, this.editor.composing, this.markdown.currentMode === 'reading');
    }
  }

  private notice(message: string, action?: NoticeAction) {
    if (!this.lifetime.signal.aborted) this.chrome.notice(message, action);
  }

  private updatePin(pinned: boolean) {
    if (this.settings) this.settings.pinned = pinned;
    this.chrome.updatePin(pinned);
  }

  private async perform(action: () => Promise<void>) {
    if (this.booting || this.lifetime.signal.aborted) return false;
    return this.transitions.runExclusive(async () => {
      if (!this.lifetime.signal.aborted) await action();
    });
  }

  private async lifecycle(action: 'hide' | 'quit') {
    const { bridge } = this;
    this.commandPalette.close();
    if (this.busy) { this.transitions.queueLifecycle(action); return; }
    if (!this.current) {
      if (action === 'quit') {
        await bridge.window('force_quit').catch(e => this.notice(String(e)));
        return;
      }
      await bridge.window('cancel').catch(() => {});
      this.notice(this.i18n.t('retryOpening'));
      return;
    }
    const composingSession = this.editor.composing ? this.current : undefined;
    await this.perform(async () => {
      try {
        this.modals.closeAll(); this.findBar.close();
        const active = this.current;
        const checkpointActive = active && (active.needsCheckpoint || active === composingSession);
        await this.sessions.checkpointDirty(action, checkpointActive ? active : undefined);
        if (!checkpointActive && active && !active.note.deleted_at) await active.saveSelection();
        await bridge.window(action);
      } catch (e) {
        await bridge.window('cancel');
        await bridge.window('show');
        throw new Error(this.i18n.t(action === 'hide' ? 'hideFailed' : 'quitFailed', { error: String(e) }));
      }
    });
  }

  private async newNote(content?: string) {
    await this.perform(async () => {
      await checkpointOrSaveSelection(this.current!, 'switch');
      const note = await this.bridge.data<Note>({ type: 'create_note' });
      this.modals.closeAll(); this.activate(note);
      if (content) {
        const selection = { start: content.length, end: content.length, direction: 'none' as const };
        this.current!.edit(content, selection);
        this.markdown.set(content, selection);
        await this.current!.flush();
      }
    });
  }

  private async switchNote(
    id: string,
    target?: SelectionTarget,
    kind: TransitionKind = 'switch',
    searchContext?: SearchContext,
  ) {
    if (this.booting || this.lifetime.signal.aborted) return;
    await navigateToNote(this.transitions, this.noteActions, this.modals, id, target, kind, searchContext);
  }

  private applyTheme() {
    const theme = this.settings?.theme ?? 'system';
    document.documentElement.dataset.theme = theme;
    const dark = theme === 'dark' || (theme === 'system' && !!this.colorScheme?.matches);
    void this.bridge.setWindowTheme?.(dark).catch(error => this.notice(String(error)));
  }

  destroy() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.transitions.cancelPendingNavigation();
    this.modals.closeAll();
    this.commandPalette.destroy();
    this.editor.destroy();
    this.findBar.destroy();
    for (const remove of this.listeners.values()) remove();
    this.listeners.clear();
    for (const session of this.sessions.values()) session.cancelTimers();
    this.textarea.closest('.note-window')?.remove();
  }
}
