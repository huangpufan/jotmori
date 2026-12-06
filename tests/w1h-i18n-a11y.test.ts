// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { App } from '../src/app';
import type { Bridge, Request } from '../src/types';
import { createI18n, type MessageKey } from '../src/i18n';
import { enUS } from '../src/i18n/en-US';
import { zhCN } from '../src/i18n/zh-CN';
import { HistoryPanel } from '../src/panels/history-panel';
import { disappearanceBadge } from '../src/search/palette';
import type { HistoryHit } from '../src/search/types';
import { ChromeView } from '../src/shell/chrome-view';
import type { NoteActions } from '../src/shell/note-actions';
import type { ModalHost } from '../src/ui/modal-host';

describe('translation catalogs', () => {
  it('has exactly the same nonempty keys in both locales', () => {
    expect(Object.keys(enUS).sort()).toEqual(Object.keys(zhCN).sort());
    for (const messages of [zhCN, enUS]) {
      for (const [key, value] of Object.entries(messages)) expect(value.trim(), key).not.toBe('');
    }
  });

  it('requires a production translation lookup for every key', () => {
    const modules = import.meta.glob<string>(['../src/**/*.ts', '!../src/i18n/zh-CN.ts', '!../src/i18n/en-US.ts'],
      { query: '?raw', import: 'default', eager: true });
    const used = new Set<string>();
    for (const source of Object.values(modules)) {
      // Direct and conditional lookup arguments, declarative settings labels, and static tuple tables.
      for (const [, argument] of source.matchAll(/\b(?:t|commandText)\(([^(),]+)[,)]/g)) {
        for (const [, key] of argument.matchAll(/'([\w.]+)'/g)) used.add(key);
      }
      for (const [, key] of source.matchAll(/data-label="([\w.]+)"/g)) used.add(key);
      for (const [, key] of source.matchAll(/\['(?:note|app)\.\w+',\s*'([\w.]+)'/g)) used.add(key);
      if (source.includes('shortcut-sheet')) {
        for (const [, key] of source.matchAll(/\['([a-z][A-Za-z0-9]+)',\s*(?:\[|'|info\?)/g)) used.add(key);
      }
      // Shortcut recorder builds its two validation messages from the reason discriminant.
      if (source.includes('t(`shortcut.${result.reason}`)')) {
        for (const [, reason] of source.matchAll(/status: 'invalid', reason: '(\w+)'/g)) used.add('shortcut.' + reason);
      }
    }
    expect(Object.keys(zhCN).filter(key => !used.has(key)), 'Wire unused messages into the UI or remove them').toEqual([]);
  });
});

describe('disappearance intervals', () => {
  it.each(['zh-CN', 'en-US'] as const)('%s covers every combination of bounds, presence, deletion and reasons', locale => {
    const { t } = createI18n(locale);
    const messages = locale === 'zh-CN' ? zhCN : enUS;
    const reasons = [...Object.keys(messages).filter(key => key.startsWith('reason.')).map(key => key.slice(7)), 'future'];
    const date = new Intl.DateTimeFormat(locale, {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      second: '2-digit', fractionalSecondDigits: 3, hour12: false,
    });
    function boundary(ts: number, reason: string | null, trashed = false) {
      const label = trashed ? messages.movedToTrash : messages[('reason.' + reason) as MessageKey] ?? messages['reason.unknown'];
      return t('datedReason', { date: date.format(ts), reason: label });
    }
    for (const disappeared_at of [null, 2000]) for (const still_in_current of [true, false]) {
      for (const note_deleted of [true, false]) for (const disappeared_before_version_id of [null, 2]) {
        for (const version_reason of reasons) for (const disappeared_reason of [...reasons, null]) {
          const hit = { version_created_at: 1000, version_reason, disappeared_at, disappeared_before_version_id,
            disappeared_reason, note_deleted, still_in_current } as HistoryHit;
          const from = boundary(1000, version_reason);
          let expected: string;
          if (disappeared_at === null) {
            expected = still_in_current ? messages.stillInCurrent : t('disappearedAfter', { from });
          } else {
            const trashed = note_deleted && disappeared_before_version_id === null && disappeared_reason === 'delete';
            const to = boundary(disappeared_at, disappeared_reason, trashed);
            const interval = t(disappeared_before_version_id === null ? 'disappearedBy' : 'disappearedBetween', { from, to });
            expected = still_in_current ? t('reappeared', { interval }) : interval;
          }
          expect(disappearanceBadge(hit, locale)).toBe(expected);
        }
      }
    }
  });
});

it('localizes open chrome and skips disabled menu items when cycling with the keyboard', async () => {
  document.body.innerHTML = '<div id="app"></div>';
  const chrome = new ChromeView(createI18n('zh-CN'));
  chrome.applyFontSize(28);
  chrome.applyLocale('en-US', true, false);
  const menu = document.querySelector<HTMLDialogElement>('#menu')!;
  const more = document.querySelector('#more')!;
  expect(menu.getAttribute('role')).toBe('menu');
  expect(menu.ariaLabel).toBe(enUS.more);
  expect(more.getAttribute('aria-controls')).toBe(menu.id);
  expect(document.querySelector('#loading span')?.textContent).toBe(enUS.openingNote);
  expect(document.querySelector('#zoom-indicator')?.textContent).toContain('Font size 28');
  chrome.updateHistoryButtons();
  const items = menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled');
  expect(items.length).toBe(menu.querySelectorAll('button:enabled').length);
  menu.setAttribute('open', '');
  await Promise.resolve();
  expect(more.ariaExpanded).toBe('true');
  items[0].focus();
  menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  expect(document.activeElement).toBe(items[items.length - 1]);
  menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  expect(document.activeElement).toBe(items[0]);
  menu.removeAttribute('open');
  await Promise.resolve();
  expect(more.ariaExpanded).toBe('false');
});

it('keeps history tabs consistent before selection and shows exact raw text below a truncated diff', async () => {
  const version = { id: 3, created_at: 123, reason: 'capture', content: 'before\r\nend' };
  const actions = {
    i18n: createI18n('en-US'),
    perform: (action: () => Promise<void>) => action(),
    current: { note: { id: 'n', content: 'after', revision: 7 }, checkpoint: async () => {} },
    bridge: { data: async (req: { type: string }) => req.type === 'list_versions' ? [version] : version },
  };
  const host = { openPanel: (_mode: string, _title: string, html: string) => { document.body.innerHTML = html; },
    onPanelClose: () => {} };
  const panel = new HistoryPanel(actions as unknown as NoteActions, host as unknown as ModalHost, () => {});
  await panel.openHistory();
  const raw = document.querySelector<HTMLTextAreaElement>('#version-preview')!;
  const diff = document.querySelector<HTMLElement>('#version-diff')!;
  const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
  click('#history-diff-tab');
  const pressed = document.querySelector('#history-diff-tab')?.ariaPressed === 'true';
  expect(diff.hidden).toBe(!pressed);
  expect(raw.hidden).toBe(pressed);
  click('.version-row');
  await Promise.resolve();
  click('#history-diff-tab');
  expect(diff.textContent).toContain('+1 / -2');
  expect([...diff.querySelectorAll('.diff-line.delete')].map(row => row.firstElementChild?.textContent)).toEqual(['1', '2']);
  version.content = '<raw>\n'.repeat(4000);
  click('.version-row');
  await Promise.resolve();
  expect(diff.querySelector('.diff-fallback-note')?.textContent).toBe(enUS.diffTruncatedFallback);
  expect(diff.hidden || raw.hidden).toBe(false);
  expect(diff.compareDocumentPosition(raw) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(raw.value).toBe(version.content);
  click('#history-raw-tab');
  expect(diff.hidden).toBe(true);
  expect(raw.hidden).toBe(false);
});

it('uses the active language for Markdown and maintenance errors, and enforces both font limits', async () => {
  document.body.innerHTML = '<div id="app"></div>';
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const panel = HTMLDialogElement.prototype;
  const open = Object.getOwnPropertyDescriptor(panel, 'showModal');
  const close = Object.getOwnPropertyDescriptor(panel, 'close');
  panel.showModal = function () { this.open = true; };
  panel.close = function () { this.open = false; };
  const requests: Request[] = [];
  const data = async <T>(req: Request): Promise<T> => {
    requests.push(req);
    if (req.type === 'vacuum') throw new Error('disk full');
    if (req.type === 'bootstrap') return {
      active: { id: 'one', content: 'first', revision: 1, updated_at: 0, deleted_at: null, selection_start: 0, selection_end: 0 },
      settings: { theme: 'system', locale: 'en-US', font_size: 28, shortcut: 'Ctrl+Alt+N' },
    } as T;
    return undefined as T;
  };
  const bridge = {
    data, info: async () => ({ pinned: false, data_path: '', shortcut: '', shortcut_error: null, autostart_error: null }),
    listen: async () => () => {}, window: async () => {}, pin: async value => value,
    shortcut: async value => value, autostart: async value => value,
  } satisfies Bridge;
  const app = new App(bridge);
  const button = (id: string) => document.querySelector<HTMLButtonElement>(id)!;
  try {
    await vi.waitFor(() => expect(button('#editor').disabled).toBe(false));
    expect(document.querySelector('.markdown-document')?.ariaLabel).toBe(enUS.markdownBody);
    button('#settings').click();
    expect(button('#font-inc').ariaLabel).toBe(enUS.zoomInLabel);
    expect(button('#font-dec').ariaLabel).toBe(enUS.zoomOutLabel);
    expect(button('#font-inc').disabled).toBe(true);
    for (let size = 27; size >= 12; size--) {
      button('#font-dec').click();
      await vi.waitFor(() => expect(document.querySelector('#font-size-val')?.textContent).toBe(size + ' px'), { interval: 2 });
    }
    expect(button('#font-dec').disabled).toBe(true);
    expect(button('#font-inc').disabled).toBe(false);
    button('#btn-vacuum').click();
    await vi.waitFor(() => expect(document.querySelector('#panel-notice')?.textContent).toContain('Could not compact database'));
    expect(document.querySelector('#panel-notice')?.textContent).toContain('disk full');
    expect(requests.filter(req => req.type === 'vacuum')).toHaveLength(1);
  } finally {
    app.destroy();
    if (open) Object.defineProperty(panel, 'showModal', open); else Reflect.deleteProperty(panel, 'showModal');
    if (close) Object.defineProperty(panel, 'close', close); else Reflect.deleteProperty(panel, 'close');
    vi.unstubAllGlobals();
  }
});

it('applies selected and destructive styles after the base button rules', async () => {
  // Vitest stubs stylesheet imports. Load the real cascade for jsdom.
  const { readFileSync } = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
  function stylesheet(path: string): string {
    return readFileSync(path, 'utf8').replace(/@import '\.\/(.*?)';/g, (_, child: string) =>
      stylesheet(path.slice(0, path.lastIndexOf('/') + 1) + child));
  }
  const style = document.createElement('style');
  style.textContent = ['editor/chrome.css', 'style.css', 'styles/v2-additions.css']
    .map(path => stylesheet('src/' + path)).join('\n');
  document.head.append(style);
  try {
    document.body.innerHTML = '<dialog class="panel" open><button class="note-row selected"></button>' +
      '<button class="note-row" aria-selected="true"></button><button id="empty-trash" class="secondary danger"></button>' +
      '<button class="primary danger"></button><div class="notice"></div><div class="shortcut-field"></div>' +
      '<div class="diff-view"></div><div class="statusbar-right"></div></dialog>';
    const css = (selector: string) => getComputedStyle(document.querySelector(selector)!);
    for (const selector of ['.selected', '[aria-selected="true"]']) {
      expect(css(selector).boxShadow).toContain('inset');
      expect(css(selector).backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
    }
    expect(css('#empty-trash').color).toBe(css('.primary.danger').backgroundColor);
    expect(css('#empty-trash').color).toBe('rgb(178, 68, 69)');
    document.documentElement.dataset.theme = 'dark';
    expect(css('#empty-trash').color).toBe('rgb(244, 156, 155)');
    expect(css('.primary.danger').backgroundColor).toBe(css('#empty-trash').color);
    expect(css('.selected').boxShadow).toContain('inset');
    expect(css('.notice').flexWrap).toBe('wrap');
    expect(css('.shortcut-field').flexWrap).toBe('wrap');
    expect(css('.statusbar-right').display).toBe('flex');
    expect(css('.statusbar-right').minWidth).toBe('0px');
    expect(css('.diff-view').flexGrow).toBe('1');
    expect(css('.diff-view').minHeight).toBe('64px');
  } finally { style.remove(); delete document.documentElement.dataset.theme; }
});
