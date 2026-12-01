import { createFindBar } from './editor/find-replace';
import { createI18n } from './i18n';
import { MarkdownEditor } from './markdown';
import { HistoryPanel } from './panels/history-panel';
import { NotesPanelController } from './panels/notes-panel';
import { SettingsPanel } from './panels/settings-panel';
import { CommandPalette, CommandRegistry } from './search/commands';
import { MaintenanceService } from './services/maintenance';
import type { NoteSession } from './session';
import { SessionCache } from './session-cache';
import { DEFAULT_FONT_SIZE, zoomStep, type ZoomAction } from './settings/font-zoom';
import { ChromeView } from './shell/chrome-view';
import { EditorBridge } from './shell/editor-bridge';
import { checkpointOrSaveSelection, navigateToNote, type NoteActions } from './shell/note-actions';
import { bindShellShortcuts } from './shell/shortcuts';
import { bindWindowDrag } from './shell/window-drag';
import { ActiveNoteTransitionOwner, type SelectionTarget, type TransitionKind } from './transition';
import type { Bootstrap, Bridge, DesktopInfo, LocaleSetting, Note, Settings, Version } from './types';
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
  private disposed: (() => void)[] = [];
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

  constructor(private bridge: Bridge) {
    this.textarea = $('#editor');
    this.markdown = new MarkdownEditor(this.textarea, {
      onOpenExternalUrl: url => {
        if (this.bridge.openExternalUrl) {
          void this.bridge.openExternalUrl(url).catch(e => this.notice(String(e)));
        }
      },
    });
    this.findBar = createFindBar($('.writing'), this.markdown.find, { onClose: () => this.focusEditor() });
    this.commandPalette = this.createCommandPalette();
    this.transitions = new ActiveNoteTransitionOwner({
      hasCurrent: () => !!this.current,
      prepareOperation: () => this.editor.prepareOperation(),
      finishOperation: () => {
        this.textarea.readOnly = false;
        this.renderStatus();
        this.focusEditor();
      },
      onError: e => this.notice(String(e)),
      onPendingLifecycle: action => void this.lifecycle(action),
    });
    const app = this;
    const actions: NoteActions = {
      bridge, sessions: this.sessions, i18n: this.i18n,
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
      (id, version) => this.history.restoreVersionAsNew(id, version));
    this.maintenance = new MaintenanceService(actions, session => {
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
    this.bindChrome();
    void this.boot();
  }

  private createCommandPalette() {
    const registry = new CommandRegistry({
      'note.new': () => this.newNote(),
      'note.search': () => this.notes.openList(false, false),
      'note.searchHistory': () => this.notes.openList(false, true),
      'note.toggleStar': () => this.toggleStar(),
      'note.find': () => { if (!this.busy && this.current) this.findBar.open(false); },
      'note.replace': () => { if (!this.busy && this.current) this.findBar.open(true); },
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
    return new CommandPalette(document.body, registry, this.i18n.getLocale() === 'en-US' ? 'en' : 'zh');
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
    $('#more').onclick = () => { this.chrome.updateHistoryButtons(this.current); this.modals.menu.showModal(); };
    $('#hide').onclick = () => void this.lifecycle('hide');
    $('#quit').onclick = () => { this.modals.menu.close(); void this.lifecycle('quit'); };
    $('#find').onclick = () => { this.modals.menu.close(); if (!this.busy && this.current) this.findBar.open(false); };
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
          await this.current!.checkpoint('history');
          this.notice(this.i18n.t('checkpointSaved'));
        });
      }
    };
    bindShellShortcuts({
      textarea: this.textarea, editor: this.editor, modals: this.modals, findBar: this.findBar,
      canFind: () => !this.busy && !!this.current,
      zoom: action => this.applyZoom(action),
      newNote: () => this.newNote(),
      search: () => this.openList(false),
    }, this.lifetime.signal);
  }

  private async listen(event: string, handle: (payload: unknown) => void) {
    if (this.lifetime.signal.aborted) return;
    try {
      const remove = await this.bridge.listen(event, handle);
      if (this.lifetime.signal.aborted) remove();
      else this.disposed.push(remove);
    } catch (error) {
      for (const remove of this.disposed.splice(0)) remove();
      throw error;
    }
  }

  private async boot() {
    if (this.booting || this.lifetime.signal.aborted) return;
    this.booting = true; this.textarea.disabled = true; $('#loading').hidden = false; $('#boot-retry').hidden = true; $('#boot-quit').hidden = true;
    try {
      if (!this.disposed.length) {
        await this.listen('lifecycle-request', action => { if (action === 'quit' || action === 'hide') void this.lifecycle(action); });
        await this.listen('focus-editor', payload => {
          this.editor.pendingRecallId = typeof payload === 'number' ? payload : null;
          if (!this.busy) {
            this.modals.closeAll(); this.focusEditor();
            if (typeof payload === 'number' && this.bridge.recallTraceMark) {
              void this.bridge.recallTraceMark(payload, 'editor_ready').catch(() => {});
            }
          }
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
      }
      if (this.lifetime.signal.aborted) return;
      const boot = await this.bridge.data<Bootstrap>({ type: 'bootstrap' });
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
      this.booting = false; this.textarea.readOnly = false; this.renderStatus(); this.focusEditor(); this.transitions.drainPendingLifecycle();
    }
  }

  private applyLocale(setting: LocaleSetting) {
    this.chrome.applyLocale(setting, Boolean(this.settings?.pinned), Boolean(this.current?.note.starred));
    const locale = this.i18n.getLocale();
    this.findBar.setLocale(locale);
    this.commandPalette.setLocale(locale === 'en-US' ? 'en' : 'zh');
    this.renderStatus();
  }

  private async applyZoom(action: ZoomAction) {
    const current = this.settings?.font_size ?? DEFAULT_FONT_SIZE;
    const next = zoomStep(current, action);
    if (next === current) return;
    this.chrome.applyFontSize(next);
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
    if (!this.current || this.busy || this.editor.composing) return;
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
    if (this.lifetime.signal.aborted || !this.current || this.modals.isOpen() || this.textarea.disabled) return;
    this.markdown.focus(this.current.selection);
  }

  private activate(note: Note, target?: SelectionTarget) {
    if (this.lifetime.signal.aborted) return;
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

  private async newNote() {
    await this.perform(async () => {
      await checkpointOrSaveSelection(this.current!, 'switch');
      const note = await this.bridge.data<Note>({ type: 'create_note' });
      this.modals.closeAll(); this.activate(note);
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

  private applyTheme() { document.documentElement.dataset.theme = this.settings?.theme || 'system'; }

  destroy() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.transitions.cancelPendingNavigation();
    this.modals.closeAll();
    this.commandPalette.destroy();
    this.editor.destroy();
    this.findBar.destroy();
    for (const remove of this.disposed.splice(0)) remove();
    for (const session of this.sessions.values()) session.cancelTimers();
    this.textarea.closest('.note-window')?.remove();
  }
}
