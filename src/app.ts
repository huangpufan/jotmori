import { version } from '../package.json';
import { MarkdownEditor } from './markdown';
import { icon } from './icons';
import { NoteSession } from './session';
import { SessionCache } from './session-cache';
import { ActiveNoteTransitionOwner, type SelectionTarget, type TransitionKind } from './transition';
import type { EditorState, Selection } from './history';
import type { Bootstrap, Bridge, DesktopInfo, Note, Settings, Summary, Version } from './types';
import './style.css';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const title = (text: string) => Array.from(text.split('\n', 1)[0].trim()).slice(0, 80).join('') || '未命名';
const date = (time: number) => new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(time);
const button = (id: string, label: string, glyph: string) => `<button id="${id}" class="icon-button" type="button" aria-label="${label}" title="${label}">${icon(glyph)}</button>`;
const reasons: Record<string, string> = { create: '新建', idle: '停笔保存', interval: '编辑中保存', switch: '切换便签', hide: '隐藏前', quit: '退出前', history: '查看历史前', before_restore: '恢复前的正文', restore: '恢复版本', delete: '删除前' };

export class App {
  private sessions = new SessionCache();
  private current?: NoteSession;
  private settings?: Settings;
  private info?: DesktopInfo;
  private booting = false;
  private composing = false;
  private transitions: ActiveNoteTransitionOwner;
  private before?: EditorState;
  private compositionBefore?: EditorState;
  private compositionDone?: () => void;
  private selectionTimer?: ReturnType<typeof setTimeout>;
  private searchSeq = 0;
  private previewSeq = 0;
  private selectedVersion?: Version;
  private disposed: (() => void)[] = [];
  private textarea: HTMLTextAreaElement;
  private markdown: MarkdownEditor;
  private panel: HTMLDialogElement;
  private menu: HTMLDialogElement;
  private panelMode = '';

  private get busy() { return this.booting || this.transitions.busy; }

  constructor(private bridge: Bridge) {
    $('#app').innerHTML = `<main class="note-window" aria-label="Jotmori · 随手记">
      <header class="toolbar">
        <button id="notes" class="note-switch" aria-label="切换便签" title="切换便签 · Ctrl+P" aria-haspopup="dialog">${icon('note')}<span id="note-title">随手记</span>${icon('down')}</button>
        <div id="drag" class="drag-space" aria-hidden="true"></div>
        ${button('new', '新建便签', 'plus')}${button('pin', '置顶', 'pin')}${button('more', '更多', 'more')}${button('hide', '隐藏到托盘', 'close')}
      </header>
      <div id="notice" class="notice" role="alert" hidden><span id="notice-text"></span>${button('dismiss', '收起提示', 'close')}</div>
      <section class="writing"><textarea id="editor" aria-label="便签正文" placeholder="记点什么…" spellcheck="false" autocomplete="off" autocapitalize="off" disabled></textarea>
        <div id="loading" class="loading"><span>正在打开便签…</span><div class="loading-actions"><button id="boot-retry" hidden>重试</button><button id="boot-quit" hidden>退出</button></div></div>
      </section>
      <footer class="statusbar"><button id="save-status" data-save-state="pending" aria-live="polite" title="保存状态"><span class="status-dot"></span><span id="save-label">正在打开</span></button><span id="count">随手记</span></footer>
      <dialog id="menu" class="more-menu" aria-label="更多操作">
        <button id="undo">${icon('undo')}撤销<span>Ctrl+Z</span></button><button id="redo">${icon('redo')}重做<span>Ctrl+Y</span></button><hr/>
        <button id="history">${icon('history')}版本历史</button><button id="trash">${icon('trash')}回收站</button><button id="settings">${icon('settings')}设置</button><hr/>
        <button id="delete" class="danger">${icon('trash')}删除这篇便签</button><button id="quit">${icon('exit')}退出 Jotmori</button>
      </dialog>
      <dialog id="panel" class="panel" aria-labelledby="panel-title"><header class="panel-header"><h1 id="panel-title"></h1>${button('panel-close', '返回便签', 'close')}</header><p id="panel-notice" class="notice" role="alert" hidden></p><div id="panel-body"></div></dialog>
    </main>`;
    this.textarea = $('#editor'); this.markdown = new MarkdownEditor(this.textarea); this.panel = $('#panel'); this.menu = $('#menu');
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
    this.bind(); void this.boot();
  }
  private bind() {
    $('#notes').onclick = () => void this.openList(false);
    $('#new').onclick = () => void this.newNote();
    $('#pin').setAttribute('aria-pressed', 'false');
    $('#pin').onclick = () => void this.perform(async () => { const pinned = await this.bridge.pin(!this.settings!.pinned); this.updatePin(pinned); });
    $('#more').onclick = () => { this.updateHistoryButtons(); this.menu.showModal(); };
    $('#hide').onclick = () => void this.lifecycle('hide');
    $('#quit').onclick = () => { this.menu.close(); void this.lifecycle('quit'); };
    $('#history').onclick = () => void this.openHistory();
    $('#trash').onclick = () => void this.openList(true);
    $('#settings').onclick = () => this.openSettings();
    $('#delete').onclick = () => void this.deleteNote();
    $('#undo').onclick = () => { this.menu.close(); this.undo(false); };
    $('#redo').onclick = () => { this.menu.close(); this.undo(true); };
    $('#dismiss').onclick = () => { $('#notice').hidden = true; };
    $('#boot-retry').onclick = () => void this.boot();
    $('#boot-quit').onclick = () => void this.bridge.window('force_quit').catch(e => this.notice(String(e)));
    $('#save-status').onclick = () => {
      if (this.current && (!this.current.saved || this.current.versionError)) void this.perform(async () => { await this.current!.checkpoint('history'); this.notice('文字和版本已保存。'); });
    };
    $('#panel-close').onclick = () => this.closePanel();
    for (const dialog of [this.menu, this.panel]) {
      dialog.addEventListener('click', event => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close(); } });
      dialog.addEventListener('close', () => { if (!this.busy && !this.panel.open && !this.menu.open) this.focusEditor(); });
    }
    this.bindWindowDrag();
    this.textarea.addEventListener('beforeinput', event => {
      const e = event as InputEvent;
      if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') { event.preventDefault(); this.undo(e.inputType === 'historyRedo'); return; }
      if (!this.composing && this.current) this.before = this.readState();
    });
    this.textarea.addEventListener('input', event => {
      if (!this.current || this.composing || (event as InputEvent).isComposing) return;
      const after = this.readState();
      const delta = this.current.history.record(this.before || this.current.state, after, (event as InputEvent).inputType);
      this.current.edit(after.text, after.selection, delta); this.before = undefined; this.renderStatus();
    });
    this.textarea.addEventListener('compositionstart', () => {
      this.composing = true; this.compositionBefore = this.readState(); this.current?.history.breakGroup(); this.renderStatus();
    });
    this.textarea.addEventListener('compositionend', () => {
      this.composing = false;
      if (this.current) {
        const after = this.readState();
        const delta = this.current.history.record(this.compositionBefore || this.current.state, after, 'composition');
        this.current.history.breakGroup(); this.current.edit(after.text, after.selection, delta);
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
        if (e.key.toLowerCase() === 'z' || e.key.toLowerCase() === 'y') {
          e.preventDefault(); this.undo(e.key.toLowerCase() === 'y' || e.shiftKey);
        }
      }
      if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','PageUp','PageDown'].includes(e.key)) this.current?.history.breakGroup();
    });
    document.addEventListener('keydown', e => {
      if (e.isComposing || this.composing) return;
      if (e.target !== this.textarea && (e.target as HTMLElement).closest('.markdown-document') && (e.ctrlKey || e.metaKey) && !e.altKey && ['z', 'y'].includes(e.key.toLowerCase())) { e.preventDefault(); this.undo(e.key.toLowerCase() === 'y' || e.shiftKey); }
      if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'n') { e.preventDefault(); void this.newNote(); }
      if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'p') { e.preventDefault(); void this.openList(false); }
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
        this.disposed.push(await this.bridge.listen('focus-editor', () => { if (!this.busy) { this.closePanel(); this.menu.close(); this.focusEditor(); } }));
        this.disposed.push(await this.bridge.listen('pinned-changed', pinned => this.updatePin(Boolean(pinned))));
        this.disposed.push(await this.bridge.listen('desktop-error', message => this.notice(String(message))));
      }
      const boot = await this.bridge.data<Bootstrap>({ type: 'bootstrap' });
      this.settings = boot.settings; this.applyTheme(); this.updatePin(boot.settings.pinned);
      this.activate(boot.active);
      this.info = await this.bridge.info(); this.updatePin(this.info.pinned);
      if (this.info.shortcut_error) this.notice(this.info.shortcut_error);
      if (this.info.autostart_error) this.notice(this.info.autostart_error);
      $('#loading').hidden = true; this.textarea.disabled = false;
    } catch (e) { $('#loading span').textContent = '暂时无法打开便签'; $('#boot-retry').hidden = false; $('#boot-quit').hidden = false; this.notice(String(e)); }
    finally { this.booting = false; this.textarea.readOnly = false; this.renderStatus(); this.focusEditor(); this.transitions.drainPendingLifecycle(); }
  }
  private readSelection(): Selection { return this.markdown.getSelection(); }
  private readState(): EditorState { return { text: this.markdown.text, selection: this.readSelection() }; }
  private selectionChanged() {
    if (!this.current || this.composing || this.busy) return;
    this.current.selection = this.readSelection();
    clearTimeout(this.selectionTimer);
    const session = this.current;
    this.selectionTimer = setTimeout(() => {
      if (!session.saved) return;
      void session.saveSelection().catch(e => this.notice(`光标位置未保存：${e}`));
    }, 250);
  }
  private focusEditor() {
    if (!this.current || this.panel.open || this.menu.open || this.textarea.disabled) return;
    this.markdown.focus(this.current.selection);
  }
  private activate(note: Note, target?: SelectionTarget) {
    this.current = this.sessions.getOrCreate(note, this.bridge.data, () => this.renderStatus(), note.id);
    this.sessions.setActive(note.id);
    if (target) {
      const len = this.current.note.content.length;
      const start = Math.max(0, Math.min(target.start, len));
      const end = Math.max(start, Math.min(target.end, len));
      this.current.selection = { start, end, direction: target.direction ?? 'none' };
    }
    this.markdown.set(this.current.note.content, this.current.selection); this.before = undefined;
    this.current.history.breakGroup(); this.renderStatus();
  }
  private renderStatus() {
    const s = this.current; if (!s) return;
    $('#note-title').textContent = title(s.note.content);
    document.title = `${title(s.note.content)} · Jotmori`;
    $('#count').textContent = `${s.codePointCount.toLocaleString('zh-CN')} 字`;
    const state = this.composing ? 'composing' : (s.error || s.versionError) ? 'failed' : !s.saved ? 'pending' : 'saved';
    const label = this.composing ? '正在输入' : s.error ? '未保存 · 重试' : !s.saved ? '保存中…' : s.versionError ? '版本未保存 · 重试' : '已保存';
    $('#save-label').textContent = label;
    const status = $('#save-status');
    status.dataset.saveState = state;
    status.classList.toggle('failed', !!s.error || !!s.versionError);
    status.classList.toggle('pending', !s.saved || this.composing);
    status.title = s.error || s.versionError || '正文自动保存在这台电脑上';
  }
  private updateHistoryButtons() { ($('#undo') as HTMLButtonElement).disabled = !this.current?.history.canUndo; ($('#redo') as HTMLButtonElement).disabled = !this.current?.history.canRedo; }
  private undo(redo: boolean) {
    if (!this.current || this.busy || this.composing) return;
    const next = redo ? this.current.history.redo(this.current.state) : this.current.history.undo(this.current.state);
    if (!next) return;
    this.markdown.restoreHistory(next.text, next.selection); this.current.edit(next.text, next.selection); this.focusEditor(); this.renderStatus();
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
    this.textarea.blur(); // Ask the native IME to commit; do not replace or disable its text mid-composition.
    await done;
  }
  private async perform(action: () => Promise<void>, invalidateNav = false) {
    if (this.booting) return;
    await this.transitions.runExclusive(action, { invalidateNav });
  }
  private async lifecycle(action: 'hide' | 'quit') {
    if (this.busy) { this.transitions.queueLifecycle(action); return; }
    if (!this.current) {
      if (action === 'quit') {
        await this.bridge.window('force_quit').catch(e => this.notice(String(e)));
        return;
      }
      await this.bridge.window('cancel').catch(() => {}); this.notice('便签尚未打开，请先重试打开。'); return;
    }
    await this.perform(async () => {
      try {
        this.menu.close(); this.closePanel();
        await this.sessions.checkpointDirty(action);
        if (this.current && !this.current.note.deleted_at) await this.current.saveSelection();
        await this.bridge.window(action);
      } catch (e) { await this.bridge.window('cancel'); await this.bridge.window('show'); throw new Error(`无法${action === 'hide' ? '隐藏' : '退出'}：${e}。当前文字仍保留，请重试。`); }
    }, true);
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
    }, true);
  }
  private async switchNote(id: string, target?: SelectionTarget, kind: TransitionKind = 'switch') {
    if (this.booting) return;
    await this.transitions.transition(
      { kind, noteId: id, selection: target },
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
          if (!ctx.isCurrent()) return;
          this.closePanel();
          this.activate(note, target);
        },
      },
    );
  }
  private openPanel(mode: string, heading: string, html: string) {
    this.menu.close(); $('#panel-notice').hidden = true; this.panelMode = mode; $('#panel-title').textContent = heading; $('#panel-body').innerHTML = html;
    if (!this.panel.open) this.panel.showModal();
  }
  private closePanel() { this.searchSeq++; this.previewSeq++; this.panel.close(); this.panelMode = ''; }
  private async openList(deleted: boolean) {
    if (this.busy || !this.current) return;
    this.openPanel(deleted ? 'trash' : 'notes', deleted ? '回收站' : '我的便签', `<label class="search">${icon('search')}<input id="search" type="search" placeholder="搜索便签内容" aria-label="搜索便签内容" autocomplete="off"/></label><p class="panel-caption">${deleted ? '删除的便签会留在这里，不会自动清空。' : '按最近编辑排序'}</p><div id="note-list" class="note-list"></div>`);
    $('#search').oninput = () => void this.loadList(deleted);
    $('#search').focus(); await this.loadList(deleted);
  }
  private async loadList(deleted: boolean) {
    const seq = ++this.searchSeq;
    try {
      const query = ($('#search') as HTMLInputElement).value;
      const notes = await this.bridge.data<Summary[]>({ type: 'list_notes', query, deleted });
      if (seq !== this.searchSeq || !['trash','notes'].includes(this.panelMode)) return;
      const list = $('#note-list'); list.replaceChildren();
      if (!notes.length) { const empty = document.createElement('p'); empty.className = 'empty'; empty.textContent = query ? '没有找到匹配的便签' : deleted ? '回收站是空的' : '还没有便签'; list.append(empty); }
      for (const n of notes) {
        const row = document.createElement('button'); row.className = 'note-row'; row.type = 'button';
        row.classList.toggle('active', !deleted && n.id === this.current?.note.id);
        const name = document.createElement('strong'); name.textContent = n.title;
        const preview = document.createElement('span'); preview.className = 'preview'; preview.textContent = n.preview || '没有更多内容';
        const meta = document.createElement('small'); meta.textContent = `${date(deleted ? n.deleted_at! : n.updated_at)}${deleted ? ' · 点击恢复' : ''}`;
        row.append(name, preview, meta); row.onclick = () => deleted ? void this.restoreDeleted(n.id) : void this.switchNote(n.id, undefined, query ? 'search_jump' : 'switch');
        if (deleted) { list.append(row); continue; }
        const entry = document.createElement('div'); entry.className = 'note-entry';
        const remove = document.createElement('button'); remove.className = 'note-delete icon-button'; remove.type = 'button';
        remove.innerHTML = icon('trash'); remove.title = '移入回收站'; remove.setAttribute('aria-label', `删除便签：${n.title}`);
        remove.onclick = () => void this.deleteListedNote(n.id);
        entry.append(row, remove); list.append(entry);
      }
    } catch (e) { if (seq === this.searchSeq) this.notice(String(e)); }
  }
  private async deleteListedNote(id: string) {
    await this.perform(async () => {
      // Flush the target's cached edits before using its revision for deletion.
      const session = this.sessions.get(id);
      if (session) await session.checkpoint('switch');
      const target = session?.note ?? await this.bridge.data<Note>({ type: 'get_note', id });
      const next = await this.bridge.data<Note>({ type: 'trash_note', id, revision: target.revision });
      if (session) session.note.deleted_at = Date.now();
      if (id === this.current!.note.id) this.activate(next);
      await this.loadList(false);
      this.notice('便签已移入回收站，可以随时恢复。');
      $('#search').focus();
    }, true);
  }
  private async deleteNote() {
    await this.perform(async () => {
      const session = this.current!; await session.checkpoint('switch');
      const next = await this.bridge.data<Note>({ type: 'trash_note', id: session.note.id, revision: session.note.revision });
      session.note.deleted_at = Date.now();
      this.menu.close(); this.closePanel(); this.activate(next); this.notice('便签已移入回收站，可以随时恢复。');
    }, true);
  }
  private async restoreDeleted(id: string) {
    await this.perform(async () => {
      await this.current!.checkpoint('switch');
      const note = await this.bridge.data<Note>({ type: 'restore_note', id });
      const cached = this.sessions.get(id); if (cached) cached.note.deleted_at = null;
      await this.bridge.data({ type: 'set_active', id });
      this.closePanel(); this.activate(note); this.notice('便签已恢复。');
    }, true);
  }
  private async openHistory() {
    await this.perform(async () => {
      await this.current!.checkpoint('history');
      const versions = await this.bridge.data<Version[]>({ type: 'list_versions', id: this.current!.note.id });
      this.selectedVersion = undefined;
      this.openPanel('history', '版本历史', `<p class="panel-caption">保留这篇便签最近 200 个版本。恢复前会保存当前正文。</p><div id="version-list" class="version-list" aria-label="历史版本"></div><label class="preview-label" for="version-preview">版本预览</label><textarea id="version-preview" class="version-preview" readonly aria-label="版本预览" placeholder="选择一个版本，查看当时的文字"></textarea><div class="panel-actions"><span id="version-date"></span><button id="restore-version" class="primary" disabled>恢复这个版本</button></div>`);
      const list = $('#version-list');
      for (const version of versions) {
        const row = document.createElement('button'); row.className = 'version-row'; row.setAttribute('aria-pressed', 'false');
        const heading = document.createElement('strong'); heading.textContent = date(version.created_at);
        const caption = document.createElement('span'); caption.textContent = `${reasons[version.reason] || '保存版本'} · ${title(version.content)}`;
        row.append(heading, caption);
        row.onclick = () => void this.previewVersion(version.id, row);
        list.append(row);
      }
      $('#restore-version').onclick = () => void this.restoreVersion();
      if (!versions.length) list.textContent = '暂无历史版本';
    });
  }
  private async previewVersion(version_id: number, row: HTMLElement) {
    const seq = ++this.previewSeq;
    ($('#restore-version') as HTMLButtonElement).disabled = true;
    try {
      const version = await this.bridge.data<Version>({ type: 'get_version', id: this.current!.note.id, version_id });
      if (seq !== this.previewSeq || this.panelMode !== 'history') return;
      this.selectedVersion = version;
      for (const el of document.querySelectorAll('.version-row')) el.setAttribute('aria-pressed', String(el === row));
      ($('#version-preview') as HTMLTextAreaElement).value = version.content;
      $('#version-date').textContent = date(version.created_at);
      ($('#restore-version') as HTMLButtonElement).disabled = false;
    } catch (e) { if (seq === this.previewSeq) this.notice(String(e)); }
  }
  private async restoreVersion() {
    if (!this.selectedVersion) return;
    const version = this.selectedVersion;
    await this.perform(async () => {
      await this.current!.flush();
      const note = await this.bridge.data<Note>({ type: 'restore_version', id: this.current!.note.id, version_id: version.id, expected_revision: this.current!.note.revision });
      this.current!.acceptRestored(note); this.markdown.set(note.content, this.current!.selection);
      this.closePanel(); this.notice('已恢复这个版本。恢复前的文字仍在版本历史中。');
    }, true);
  }
  private openSettings() {
    if (!this.settings || this.busy) return;
    this.openPanel('settings', '设置', `<div class="settings-content">
      <fieldset><legend>外观</legend><div class="theme-options"><label><input type="radio" name="theme" value="system"/>跟随系统</label><label><input type="radio" name="theme" value="light"/>浅色</label><label><input type="radio" name="theme" value="dark"/>深色</label></div></fieldset>
      <fieldset><legend>启动</legend><label class="check-option"><input id="autostart" type="checkbox"/>开机时自动启动</label><p class="help">登录 Windows 后随手记留在托盘，不打开窗口。按快捷键或点托盘图标再呼出。</p></fieldset>
      <form id="shortcut-form"><label class="setting-label" for="shortcut-input">全局呼出快捷键</label><div class="shortcut-field"><input id="shortcut-input" aria-describedby="shortcut-help" autocomplete="off" spellcheck="false"/><button class="secondary" type="submit">应用</button></div><p id="shortcut-help" class="help">输入组合，例如 Ctrl+Alt+N。再次按下会隐藏已聚焦的便签。</p><p id="shortcut-result" class="help" role="status"></p></form>
      <div class="setting-info"><h2>留在这台电脑上</h2><p>所有便签与版本只保存在本机，无需联网。</p><span class="setting-label">数据位置</span><code id="data-path"></code></div>
      <div class="setting-info"><h2>使用小提示</h2><p>关闭窗口会隐藏到托盘。右键托盘图标可打开、置顶或退出。</p><p>Ctrl+Z 撤销 · Ctrl+Y 或 Ctrl+Shift+Z 重做<br/>Ctrl+N 新建 · Ctrl+P 查找便签</p></div>
      <p class="app-version">Jotmori · 随手记 ${version}</p>
    </div>`);
    ($(`input[name="theme"][value="${this.settings.theme}"]`) as HTMLInputElement).checked = true;
    for (const input of document.querySelectorAll<HTMLInputElement>('input[name="theme"]')) input.onchange = () => void this.perform(async () => {
      const old = this.settings!.theme;
      try { await this.bridge.data({ type: 'set_theme', theme: input.value as Settings['theme'] }); this.settings!.theme = input.value as Settings['theme']; this.applyTheme(); }
      catch (e) { ($(`input[name="theme"][value="${old}"]`) as HTMLInputElement).checked = true; throw e; }
    });
    const autostart = $('#autostart') as HTMLInputElement;
    autostart.checked = this.settings.autostart;
    autostart.onchange = () => {
      const value = autostart.checked;
      void this.perform(async () => {
        try {
          await this.bridge.autostart(value);
          this.settings!.autostart = value;
          if (this.info) this.info.autostart_error = null;
        } catch (e) { autostart.checked = !value; throw e; }
      });
    };
    ($('#shortcut-input') as HTMLInputElement).value = this.info?.shortcut || this.settings.shortcut;
    $('#data-path').textContent = this.info?.data_path || '本地应用数据目录';
    $('#shortcut-form').onsubmit = e => {
      e.preventDefault(); const value = ($('#shortcut-input') as HTMLInputElement).value.trim();
      void this.perform(async () => {
        try {
          const shortcut = await this.bridge.shortcut(value); this.settings!.shortcut = shortcut;
          if (this.info) { this.info.shortcut = shortcut; this.info.shortcut_error = null; }
          $('#shortcut-result').textContent = `已启用 ${shortcut}`;
        } catch (error) { $('#shortcut-result').textContent = String(error).replace(/^Error: /, ''); }
      });
    };
  }
  private bindWindowDrag() {
    const threshold = 5;
    let gesture: AbortController | undefined;
    document.addEventListener('pointerdown', event => {
      // A native window move can consume pointerup. Its click guard belongs only
      // to that press, including when the next press lands in the editor.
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
      const finish = () => {
        window.setTimeout(() => current.abort(), 0);
      };
      window.addEventListener('pointermove', onMove, capture);
      window.addEventListener('pointerup', finish, capture);
      window.addEventListener('pointercancel', finish, capture);
      window.addEventListener('click', onClick, capture);
    }, true);
  }
  private isEditingSurface(target: EventTarget | null) {
    const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    if (!el || el.closest('#data-path, .markdown-document')) return !!el;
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
    $('#pin').setAttribute('aria-pressed', String(pinned));
    $('#pin').title = pinned ? '取消置顶' : '置顶';
    $('#pin').setAttribute('aria-label', pinned ? '取消置顶' : '置顶');
  }
  private applyTheme() { document.documentElement.dataset.theme = this.settings?.theme || 'system'; }
}
