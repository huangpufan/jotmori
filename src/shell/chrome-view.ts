import { icon } from '../icons';
import type { I18n, LocaleSetting, MessageKey } from '../i18n';
import type { NoteSession } from '../session';
import { applyEditorFontSize, clampFontSize, DEFAULT_FONT_SIZE } from '../settings/font-zoom';
import { selectionCodePoints } from '../text-metrics';
import { $, plainTitle } from '../ui/dom';

const button = (id: string, label: string, glyph: string) =>
  `<button id="${id}" class="icon-button" type="button" aria-label="${label}" title="${label}">${icon(glyph)}</button>`;

export class ChromeView {
  private fontSize = DEFAULT_FONT_SIZE;

  constructor(readonly i18n: I18n) {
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
          <span id="count"><button type="button" title="${t('noteStats')}">${t('appName')}</button></span>
        </div>
      </footer>
      <dialog role="menu" id="menu" class="more-menu" aria-label="${t('more')}">
        <button role="menuitem" id="undo">${icon('undo')}<span class="menu-label">${t('undo')}</span><span class="menu-key">Ctrl+Z</span></button>
        <button role="menuitem" id="redo">${icon('redo')}<span class="menu-label">${t('redo')}</span><span class="menu-key">Ctrl+Y</span></button>
        <button role="menuitem" id="find">${icon('find')}<span class="menu-label">${t('find')}</span><span class="menu-key">Ctrl+F</span></button>
        <button role="menuitem" id="commands">${icon('command')}<span class="menu-label">${t('commandPalette')}</span><span class="menu-key">Ctrl+Shift+P</span></button><hr/>
        <button role="menuitem" id="history">${icon('history')}<span class="menu-label">${t('history')}</span></button>
        <button role="menuitem" id="export-markdown">${icon('download')}<span class="menu-label">${t('exportMarkdown')}</span></button>
        <button role="menuitem" id="trash">${icon('trash')}<span class="menu-label">${t('trash')}</span></button>
        <button role="menuitem" id="settings">${icon('settings')}<span class="menu-label">${t('settings')}</span></button><hr/>
        <button role="menuitem" id="delete" class="danger">${icon('trash')}<span class="menu-label">${t('deleteNote')}</span></button>
        <button role="menuitem" id="quit">${icon('exit')}<span class="menu-label">${t('quit')}</span></button>
      </dialog>
      <dialog id="panel" class="panel" aria-labelledby="panel-title"><header class="panel-header"><h1 id="panel-title"></h1>${button('panel-close', t('backToNote'), 'close')}</header><p id="panel-notice" class="notice" role="alert" hidden></p><div id="panel-body"></div></dialog>
      <input id="import-file-input" type="file" accept=".md,.txt,text/markdown,text/plain" multiple hidden/>
    </main>`;
    const more = $('#more');
    const menu = $<HTMLDialogElement>('#menu');
    more.setAttribute('aria-controls', 'menu');
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    const observer = document.defaultView && new document.defaultView.MutationObserver(() => {
      more.setAttribute('aria-expanded', String(menu.open));
    });
    observer?.observe(menu, { attributes: true, attributeFilter: ['open'] });
    menu.addEventListener('keydown', event => {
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

  applyLocale(setting: LocaleSetting, pinned: boolean, starred: boolean) {
    this.i18n.setSetting(setting);
    const locale = this.i18n.getLocale();
    document.documentElement.lang = locale;
    document.querySelector<HTMLElement>('.note-window')?.setAttribute('aria-label', this.brandName());

    const t = this.i18n.t;
    $('#notes').setAttribute('aria-label', t('switchNote'));
    $('#count button').title = t('noteStats');
    $('#notes').title = `${t('switchNote')} · Ctrl+P`;
    $('#new').setAttribute('aria-label', t('newNote')); $('#new').title = t('newNote');
    $('#more').setAttribute('aria-label', t('more')); $('#more').title = t('more');
    $('#hide').setAttribute('aria-label', t('hide')); $('#hide').title = t('hide');
    $('#dismiss').setAttribute('aria-label', t('dismissNotice')); $('#dismiss').title = t('dismissNotice');
    $('#panel-close').setAttribute('aria-label', t('backToNote')); $('#panel-close').title = t('backToNote');
    $<HTMLTextAreaElement>('#editor').setAttribute('aria-label', t('noteBody'));
    $<HTMLTextAreaElement>('#editor').placeholder = t('editorPlaceholder');
    $('#menu').setAttribute('aria-label', t('more'));
    $('#loading span').textContent = $('#boot-retry').hidden ? t('openingNote') : t('bootFailed');
    this.applyFontSize(this.fontSize);
    $('#boot-retry').textContent = t('retry');
    $('#boot-quit').textContent = t('quit');
    const menuLabels: [string, MessageKey][] = [
      ['#undo .menu-label', 'undo'],
      ['#redo .menu-label', 'redo'],
      ['#find .menu-label', 'find'],
      ['#commands .menu-label', 'commandPalette'],
      ['#history .menu-label', 'history'],
      ['#export-markdown .menu-label', 'exportMarkdown'],
      ['#trash .menu-label', 'trash'],
      ['#settings .menu-label', 'settings'],
      ['#delete .menu-label', 'deleteNote'],
      ['#quit .menu-label', 'quit'],
    ];
    for (const [sel, key] of menuLabels) {
      const el = document.querySelector(sel);
      if (el) el.textContent = t(key);
    }
    this.updatePin(pinned);
    this.updateStar(starred);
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

  notice(message: string) {
    const text = message.replace(/^(Error: )+/, '');
    if ($<HTMLDialogElement>('#panel').open) { $('#panel-notice').textContent = text; $('#panel-notice').hidden = false; }
    else { $('#notice-text').textContent = text; $('#notice').hidden = false; }
  }

  updatePin(pinned: boolean) {
    const label = this.i18n.t(pinned ? 'unpin' : 'pin');
    $('#pin').setAttribute('aria-pressed', String(pinned));
    $('#pin').title = label;
    $('#pin').setAttribute('aria-label', label);
  }

  updateStar(starred: boolean) {
    const label = this.i18n.t(starred ? 'unstar' : 'star');
    $('#star').setAttribute('aria-pressed', String(starred));
    $('#star').title = label;
    $('#star').setAttribute('aria-label', label);
  }
}
