import type { NoticeAction } from './note-actions';
import { icon } from '../icons';
import type { I18n, LocaleSetting } from '../i18n';
import type { NoteSession } from '../session';
import { applyEditorFontSize, clampFontSize, DEFAULT_FONT_SIZE } from '../settings/font-zoom';
import { selectionCodePoints } from '../text-metrics';
import { $, btn, on, plainTitle } from '../ui/dom';

const button = (id: string, glyph: string) =>
  `<button id="${id}" class="icon-button" type="button">${icon(glyph)}</button>`;

const menuItems = (t: I18n['t']): [string, string, string, string?][] => [
  ['undo', 'undo', t('undo'), 'Ctrl+Z'], ['redo', 'redo', t('redo'), 'Ctrl+Y'],
  ['find', 'find', t('find'), 'Ctrl+F'], ['commands', 'command', t('commandPalette'), 'Ctrl+Shift+P'],
  ['shortcuts', 'command', t('shortcuts'), 'F1'],
  ['history', 'history', t('history')], ['export-markdown', 'download', t('exportMarkdown')],
  ['trash', 'trash', t('trash')], ['settings', 'settings', t('settings')],
  ['delete', 'trash', t('deleteNote')], ['quit', 'exit', t('quit')],
];

const localeBindings = (t: I18n['t']): [string, string?, string?, string?][] => [
  ['.note-window', , , t('brandName')], ['#notes', , , t('switchNote')], ['#count button', , t('noteStats')],
  ['#new', , t('newNote'), '='], ['#more', , t('more'), '='], ['#hide', , t('hide'), '='],
  ['#dismiss', , t('dismissNotice'), '='], ['#panel-close', , t('backToNote'), '='],
  ['#editor', , , t('noteBody')], ['#menu', , , t('more')], ['#boot-retry', t('retry')], ['#boot-quit', t('quit')],
];

export class ChromeView {
  private fontSize = DEFAULT_FONT_SIZE;

  constructor(readonly i18n: I18n) {
    const t = this.i18n.t;
    $('#app').innerHTML = `<main class="note-window">
      <header class="toolbar">
        <button id="notes" class="note-switch" aria-haspopup="dialog">${icon('note')}<span id="note-title">${t('appName')}</span>${icon('down')}</button>
        <div id="drag" class="drag-space" aria-hidden="true"></div>
        ${button('star', 'star')}${button('new', 'plus')}${button('pin', 'pin')}${button('more', 'more')}${button('hide', 'close')}
      </header>
      <div id="notice" class="notice" role="alert" hidden><span id="notice-text"></span>${button('dismiss', 'close')}</div>
      <section class="writing"><textarea id="editor" spellcheck="false" autocomplete="off" autocapitalize="off" disabled></textarea>
        <div id="loading" class="loading"><span></span><div class="loading-actions"><button id="boot-retry" hidden></button><button id="boot-quit" hidden></button></div></div>
      </section>
      <footer class="statusbar">
        <button id="save-status" data-save-state="pending" aria-live="polite" title="${t('saveStatus')}"><span class="status-dot"></span><span id="save-label">${t('opening')}</span></button>
        <div class="statusbar-right">
          <button id="mode-toggle" class="mode-pill" type="button" title="${t('toggleModeTitle')}">${t('modeSource')}</button>
          <span id="zoom-indicator" class="zoom-pill" hidden></span>
          <span id="count"><button type="button">${t('appName')}</button></span>
        </div>
      </footer>
      <dialog role="menu" id="menu" class="more-menu">
        ${menuItems(t).map(([id, glyph, , shortcut]) =>
          `<button role="menuitem" id="${id}"${id === 'delete' ? ' class="danger"' : ''}>${icon(glyph)}<span class="menu-label"></span>${shortcut ? `<span class="menu-key">${shortcut}</span>` : ''}</button>${id === 'shortcuts' || id === 'settings' ? '<hr/>' : ''}`,
        ).join('')}
      </dialog>
      <dialog id="panel" class="panel" aria-labelledby="panel-title"><header class="panel-header"><h1 id="panel-title"></h1>${button('panel-close', 'close')}</header><p id="panel-notice" class="notice" role="alert" hidden></p><div id="panel-body"></div></dialog>
      <input id="import-file-input" type="file" accept=".md,.txt,text/markdown,text/plain" multiple hidden/>
    </main>`;
    this.localize(false, false);
    const more = $('#more');
    const menu = $<HTMLDialogElement>('#menu');
    more.setAttribute('aria-controls', 'menu');
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    const observer = document.defaultView && new document.defaultView.MutationObserver(() => {
      more.setAttribute('aria-expanded', String(menu.open));
    });
    observer?.observe(menu, { attributes: true, attributeFilter: ['open'] });
    on(menu, 'keydown', event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled')];
      if (!items.length) return;
      event.preventDefault();
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = index < 0 ? (delta > 0 ? 0 : items.length - 1) : (index + delta + items.length) % items.length;
      items[next].focus();
    });
  }

  brandName() {
    return this.i18n.t('brandName');
  }

  private localize(pinned: boolean, starred: boolean) {
    const t = this.i18n.t;
    for (const [selector, text, title, aria] of localeBindings(t)) {
      const node = $(selector);
      if (!node) continue;
      if (text) node.textContent = text;
      if (title) node.title = title;
      if (aria) node.setAttribute('aria-label', aria === '=' ? title! : aria);
    }
    for (const [id, , label] of menuItems(t)) {
      const item = document.querySelector('#' + id + ' .menu-label');
      if (item) item.textContent = label;
    }
    $('#notes').title = `${t('switchNote')} · Ctrl+P`;
    $<HTMLTextAreaElement>('#editor').placeholder = t('editorPlaceholder');
    const loading = $('#boot-retry').hidden;
    $('#loading span').textContent = t(loading ? 'openingNote' : 'bootFailed');
    this.updatePin(pinned);
    this.updateStar(starred);
  }

  applyLocale(setting: LocaleSetting, pinned: boolean, starred: boolean) {
    this.i18n.setSetting(setting);
    document.documentElement.lang = this.i18n.getLocale();
    this.localize(pinned, starred);
    this.applyFontSize(this.fontSize);
  }

  applyFontSize(size: number) {
    const clamped = clampFontSize(size);
    this.fontSize = clamped;
    applyEditorFontSize(document.documentElement, clamped);
    const indicator = $('#zoom-indicator');
    indicator.hidden = clamped === DEFAULT_FONT_SIZE;
    indicator.textContent = this.i18n.t('zoomLabel', { size: clamped });
  }

  renderCount(s?: NoteSession) {
    if (!s) return;
    const selected = s.selection.start !== s.selection.end
      ? selectionCodePoints(s.note.content, s.selection.start, s.selection.end)
      : 0;
    $('#count button').textContent = this.i18n.formatCharCount(s.codePointCount, selected);
  }

  renderStatus(s: NoteSession | undefined, composing: boolean, isReading: boolean) {
    if (!s) return;
    const t = this.i18n.t;
    const heading = plainTitle(s.note.content, t('untitled'));
    $('#note-title').textContent = heading;
    document.title = `${heading} · Jotmori`;
    this.renderCount(s);
    const state = composing ? 'composing' : (s.error || s.versionError) ? 'failed' : !s.saved ? 'pending' : 'saved';
    const label = composing ? t('typing') : s.error ? t('unsavedRetry') : !s.saved ? t('saving') : s.versionError ? t('versionUnsavedRetry') : t('saved');
    $('#save-label').textContent = label;
    const status = $('#save-status');
    status.dataset.saveState = state;
    status.classList.toggle('failed', !!s.error || !!s.versionError);
    status.classList.toggle('pending', !s.saved || composing);
    status.title = s.error || s.versionError || t('autoSaveTooltip');
    const modeBtn = $('#mode-toggle');
    modeBtn.textContent = isReading ? t('modeReading') : t('modeSource');
    modeBtn.title = t('toggleModeTitle');
  }

  updateHistoryButtons(current?: NoteSession) {
    ($('#undo') as HTMLButtonElement).disabled = !current?.history.canUndo;
    ($('#redo') as HTMLButtonElement).disabled = !current?.history.canRedo;
  }

  notice(message: string, action?: NoticeAction) {
    const text = message.replace(/^(Error: )+/, '');
    const panel = $<HTMLDialogElement>('#panel').open;
    const content = $(panel ? '#panel-notice' : '#notice-text');
    content.textContent = text;
    $(panel ? '#panel-notice' : '#notice').hidden = false;
    if (action) {
      const control = btn(action.label, {
        className: 'secondary',
        onclick: () => Promise.resolve().then(() => action.run()).catch(error => this.notice(String(error))),
      });
      content.append(' ', control);
    }
  }

  updatePin(pinned: boolean) {
    this.updateToggle('#pin', pinned, this.i18n.t(pinned ? 'unpin' : 'pin'));
  }

  updateStar(starred: boolean) {
    this.updateToggle('#star', starred, this.i18n.t(starred ? 'unstar' : 'star'));
  }

  private updateToggle(selector: string, pressed: boolean, label: string) {
    const control = $(selector);
    control.title = label;
    control.setAttribute('aria-pressed', String(pressed));
    control.setAttribute('aria-label', control.title);
  }
}
