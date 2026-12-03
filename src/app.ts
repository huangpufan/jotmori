import type { WindowBridge } from './bridge';
import { createFindBar } from './editor/find-replace';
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
import { checkpointOrSaveSelection, navigateToNote, type NoteActions } from './shell/note-actions';
import { bindShellShortcuts } from './shell/shortcuts';
import { bindWindowDrag } from './shell/window-drag';
import { ActiveNoteTransitionOwner, type SelectionTarget, type TransitionKind } from './transition';
import type { Bootstrap, DesktopInfo, LocaleSetting, Note, Request, Settings, Version } from './types';
import { $ } from './ui/dom';
import { ModalHost } from './ui/modal-host';
import './style.css';
import './styles/v2-additions.css';

export class App {
  private sessions = new SessionCache();
  private current?: NoteSession;
  private settings?: Settings;
  private info?: DesktopInfo;
  private i18n = createI18n('system');
  private booting = false;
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
      notice: message => this.notice(message),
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
    this.colorScheme?.addEventListener('change', () => {
      if (this.settings?.theme === 'system') this.applyTheme();
    }, { signal });
    this.closeStats = bindStats($('#count button'), this.i18n, () => this.current?.note);
    this.closeSlash = bindSlash(this.textarea, this.markdown, this.i18n,
      () => !this.busy && !this.editor.composing && !this.modals.isOpen(), signal);
    this.bindChrome();
    void this.boot();
  }

  private createCommandPalette() {
    const registry = new CommandRegistry({
      'note.new': () => this.newNote(),
      'note.insertDate': () => {
        if (this.busy || this.editor.composing) return;
        const sel = this.markdown.getActiveSelection();
        this.markdown.replaceRange(sel.start, sel.end, isoDate());
      },
      'note.copyPlainText': () => navigator.clipboard.writeText(plainText(this.markdown.text)),
      'note.duplicate': () => this.newNote(this.markdown.text),
      'note.search': () => this.notes.openList(false, false),
      'note.searchHistory': () => this.notes.openList(false, true),
      'note.outline': () => this.openOutline(),
      'note.backlinks': () => this.notes.openBacklinks(),
      'note.links': () => this.notes.openReferences(this.markdown.text),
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
      () => this.focusEditor());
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
      readState: () => this.readState(),
      renderStatus: () => this.renderStatus(),
      renderCount: () => this.chrome.renderCount(this.current),
      focusEditor: () => this.focusEditor(),
    }, signal);
  }

  private bindChrome() {
    $('#notes').onclick = () => void this.notes.openList(false, false);
    $('#star').setAttribute('aria-pressed', 'false');
    $('#star').onclick = () => void this.toggleStar();
    $('#new').onclick = () => void this.newNote();
    $('#pin').setAttribute('aria-pressed', 'false');
    $('#pin').onclick = () => void this.togglePin();
    $('#more').onclick = () => { this.chrome.updateHistoryButtons(this.current); this.modals.openMenu(); };
    $('#hide').onclick = () => void this.lifecycle('hide');
    $('#quit').onclick = () => { this.modals.menu.close(); void this.lifecycle('quit'); };
    $('#find').onclick = () => this.openFind(false);
    $('#commands').onclick = () => { this.modals.menu.close(); if (!this.busy && this.current) this.commandPalette.open(); };
    $('#history').onclick = () => void this.history.openHistory();
    $('#trash').onclick = () => void this.notes.openList(true, false);
    $('#settings').onclick = () => this.settingsPanel.openSettings();
    $('#delete').onclick = () => void this.notes.deleteNote();
    $('#undo').onclick = () => { this.modals.menu.close(); this.editor.undo(false); };
    $('#redo').onclick = () => { this.modals.menu.close(); this.editor.undo(true); };
    $('#dismiss').onclick = () => { $('#notice').hidden = true; };
    $('#boot-retry').onclick = () => void this.boot();
    $('#boot-quit').onclick = () => void this.bridge.window('force_quit').catch(e => this.notice(String(e)));
    $('#mode-toggle').onclick = () => this.toggleEditorMode();
    $('#save-status').onclick = () => {
      if (this.current && (!this.current.saved || this.current.versionError)) {
        void this.perform(async () => {
          if (this.current!.isConflict) {
            const draft = this.current!.note.content;
            const id = this.current!.note.id;
            const copy = await this.bridge.data<Note>({ type: 'create_note' });
            await this.bridge.data({
              type: 'save_note', id: copy.id, content: draft, revision: 1,
              selection_start: 0, selection_end: 0,
            });
            await this.bridge.data({ type: 'snapshot', id: copy.id, revision: 1, reason: 'switch' });
            const latest = await this.bridge.data<Note>({ type: 'get_note', id });
            await this.bridge.data({ type: 'set_active', id });
            this.current!.acceptRestored(latest, true);
            this.markdown.set(latest.content, this.current!.selection);
            this.renderStatus();
            this.notice(this.i18n.t('checkpointSaved'));
            return;
          }
          await this.current!.checkpoint('history');
          this.notice(this.i18n.t('checkpointSaved'));
        });
      }
    };
    $('.writing').addEventListener('click', event => {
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
      outline: () => this.openOutline(),
      quickSwitch: () => this.notes.quickSwitch(),
    }, this.lifetime.signal);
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
    if (this.booting || this.lifetime.signal.aborted) return;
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
      await this.listen('tray-new-note', () => void this.newNote());
      await this.listen('tray-open-note', id => { if (typeof id === 'string' && id) void this.switchNote(id); });
      await this.listen('scratchpad-appended', payload => {
        const data = payload as { note?: Note } | null;
        const updated = data?.note;
        if (updated) this.maintenance.receiveScratchpad(updated);
      });
      if (this.lifetime.signal.aborted) return;
      const boot = await this.bridge.data<Bootstrap>({ type: 'bootstrap', include_notes: false });
      if (this.lifetime.signal.aborted) return;
      this.settings = boot.settings;
      this.applyLocale(boot.settings.locale ?? 'system');
      this.applyTheme();
      this.chrome.applyFontSize(boot.settings.font_size ?? DEFAULT_FONT_SIZE);
      this.updatePin(boot.settings.pinned);
      this.activate(boot.active);
      this.info = await this.bridge.info();
      if (this.lifetime.signal.aborted) return;
      this.updatePin(this.info.pinned);
      if (this.info.shortcut_error) this.notice(this.info.shortcut_error);
      if (this.info.capture_shortcut_error) this.notice(this.info.capture_shortcut_error);
      if (this.info.autostart_error) this.notice(this.info.autostart_error);
      $('#loading').hidden = true; this.textarea.disabled = false;
    } catch (e) {
      if (this.lifetime.signal.aborted) return;
      $('#loading span').textContent = this.i18n.t('bootFailed');
      $('#boot-retry').hidden = false; $('#boot-quit').hidden = false;
      this.notice(String(e));
    } finally {
      if (this.lifetime.signal.aborted) return;
      this.booting = false; this.textarea.readOnly = false; this.renderStatus(); this.focusEditor(); this.finishRecall(); this.transitions.drainPendingLifecycle();
    }
  }

  private applyLocale(setting: LocaleSetting) {
    this.chrome.applyLocale(setting, Boolean(this.settings?.pinned), Boolean(this.current?.note.starred));
    const locale = this.i18n.getLocale();
    const t = this.i18n.t;
    this.markdown.setLabels?.({
      externalLinkTooltip: t('externalLinkTooltip'), markdownBody: t('markdownBody'),
      copyCode: t('copyCode'), copiedCode: t('copiedCode'), copyFailed: t('copyFailed'),
      editParagraph: t('editParagraph'), appendText: t('appendText'),
    });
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
    this.closeStats();
    this.closeSlash();
    this.current = this.sessions.getOrCreate(note, this.bridge.data, () => this.renderStatus(), note.id);
    this.current.t = this.i18n.t;
    this.current.note.starred = note.starred;
    this.sessions.setActive(note.id);
    this.notes.visits.visit(note.id);
    if (target) {
      const len = this.current.note.content.length;
      const start = Math.max(0, Math.min(target.start, len));
      const end = Math.max(start, Math.min(target.end, len));
      this.current.selection = { start, end, direction: target.direction ?? 'none' };
    }
    this.markdown.set(this.current.note.content, this.current.selection);
    if (!this.findBar.element.hidden) this.findBar.close();
    if (target && target.start !== target.end) {
      this.markdown.revealRange(this.current.selection.start, this.current.selection.end);
    }
    this.editor.resetInput();
    this.current.history.breakGroup();
    this.chrome.updateStar(Boolean(this.current.note.starred));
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
  runExportZip() { return this.maintenance.runExportZip(); }
  runVacuum() { return this.maintenance.runVacuum(); }
  runIntegrityCheck() { return this.maintenance.runIntegrityCheck(); }

  private renderStatus() {
    if (!this.lifetime.signal.aborted) {
      this.chrome.renderStatus(this.current, this.editor.composing, this.markdown.currentMode === 'reading');
    }
  }

  private notice(message: string) {
    if (!this.lifetime.signal.aborted) this.chrome.notice(message);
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
    this.commandPalette.close();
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
    const composingSession = this.editor.composing ? this.current : undefined;
    await this.perform(async () => {
      try {
        this.modals.closeAll(); this.findBar.close();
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
    searchContext?: { revision: number; query: string },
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
