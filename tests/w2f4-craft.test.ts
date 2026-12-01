// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app';
import type { WindowBridge } from '../src/bridge';
import { createI18n } from '../src/i18n';
import type { Data, Request } from '../src/types';
import { computeNoteStats } from '../src/panels/stats-popover';
import { canOpenSlash, isoDate } from '../src/editor/slash-menu';
import { plainText } from '../src/search/commands';

describe('note statistics', () => {
  it('counts CJK scripts, Latin words, and Unicode code points independently', () => {
    const text = "𠀀漢かなカナ한글 café don't 👩‍💻";
    expect(computeNoteStats(text)).toEqual({
      cjk: 8, words: 2, codePoints: 23, lines: 1, paragraphs: 1, completed: 0, tasks: 0,
    });
  });

  it('counts physical lines and blank-separated paragraphs across newline styles', () => {
    expect(computeNoteStats('a\r\nb\r \t\n文\n')).toMatchObject({ lines: 5, paragraphs: 2 });
    expect(computeNoteStats('')).toMatchObject({ lines: 0, paragraphs: 0, codePoints: 0 });
    expect(computeNoteStats(' \n ')).toMatchObject({ lines: 2, paragraphs: 0 });
  });

  it('counts nested and ordered GFM tasks and ignores literals inside fences', () => {
    const text = ['- [x] done', '  - [ ] nested', '', '> 1. [X] quoted', '',
      '~~~~md', '- [ ] example', '~~~', '- [x] still code', '~~~~', '',
      '```', '- [x] example', '```', '', '    - [ ] indented', 'ordinary [ ] prose'].join('\n');
    expect(computeNoteStats(text)).toMatchObject({ completed: 2, tasks: 3 });
  });
});

describe('editing utilities', () => {
  it('offers slash blocks only for a standalone slash outside code', () => {
    for (const text of ['/', '你好\r\n/', '```\n/\n```\n/']) expect(canOpenSlash(text, text.length)).toBe(true);
    for (const text of ['abc/', 'https://', '    /', '````md\n```\n/', '~~~\r\n/']) {
      expect(canOpenSlash(text, text.length)).toBe(false);
    }
    expect(canOpenSlash('/tail', 1)).toBe(false);
  });

  it('uses the local calendar date and pads month and day', () => {
    expect(isoDate(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });

  it('copies visible Markdown text, including image descriptions and literal code', () => {
    const text = '# Title\n\n**bold** [link](https://example.com) ![cat](cat.jpg) &amp; `*x*`\n\n```md\n# raw\n```';
    expect(plainText(text)).toMatch(/Title\s+bold link cat & \*x\*\s+# raw/);
    expect(plainText(text)).not.toMatch(/https:|\*\*|cat.jpg|```/);
  });
});

let app: App | undefined;
afterEach(() => {
  app?.destroy();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.replaceChildren();
});

async function mount(content = '', locale = 'en-US') {
  document.body.innerHTML = '<div id="app"></div>';
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => media);
  const selection = content.length;
  const original = { content, id: 'original', revision: 1, updated_at: 1000,
    selection_start: selection, selection_end: selection, deleted_at: null };
  const data = vi.fn(async (r: Request) => {
    if (r.type === 'bootstrap') return { active: original, settings: { theme: 'system', locale, pinned: false } };
    if (r.type === 'create_note') return { ...original, id: 'copy', content: '', selection_start: 0, selection_end: 0 };
    if (r.type === 'save_note') return { committed: true, revision: r.revision };
    return [];
  });
  const bridge = {
    data: data as Data, info: async () => ({ pinned: false, data_path: '', shortcut: '', shortcut_error: null, autostart_error: null }),
    setWindowTheme: vi.fn(async (_dark: boolean) => {}), listen: async () => () => {},
    pin: async value => value, shortcut: async value => value, autostart: async value => value, window: async () => {},
  } satisfies WindowBridge;
  app = new App(bridge);
  const field = document.querySelector<HTMLTextAreaElement>('#editor')!;
  await vi.waitFor(() => expect(field.disabled).toBe(false));
  const type = (data: string, isComposing = false) => {
    const init = { data, inputType: 'insertText', bubbles: true, isComposing };
    field.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }));
    field.setRangeText(data, field.selectionStart, field.selectionEnd, 'end');
    field.dispatchEvent(new InputEvent('input', init));
  };
  const key = (key: string, init: KeyboardEventInit = {}) => field.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
  return { bridge, data, field, key, type, media, click };
}

it('inserts a fenced template with the local newline, keeps the caret inside, and undoes once', async () => {
  const { type, key, field, data } = await mount('before\r\n');
  type('/');
  const menu = document.querySelector<HTMLElement>('.jot-slash')!;
  expect(menu.hidden).toBe(false);
  expect(menu.children).toHaveLength(7);
  key('ArrowDown'); key('ArrowDown'); key('Enter');
  expect(menu.hidden).toBe(true);
  expect(data).toHaveBeenCalledWith(expect.objectContaining({ type: 'save_note', content: 'before\r\n```\r\n\r\n```' }));
  expect(field.value.slice(0, field.selectionStart)).toBe('before\n```\n');
  key('z', { ctrlKey: true });
  expect(field.value).toBe('before\n/');
});

it('keeps slash literal on Escape, replacement or IME input', async () => {
  const { field, type, key } = await mount();
  const menu = document.querySelector<HTMLElement>('.jot-slash')!;
  type('/'); key('Escape');
  expect(menu.hidden).toBe(true);
  expect(field.value).toBe('/');
  field.select(); type('/');
  expect(menu.hidden).toBe(true);
  field.select();
  field.dispatchEvent(new Event('compositionstart'));
  type('/', true);
  field.dispatchEvent(new Event('compositionend'));
  expect(menu.hidden).toBe(true);
});

it('inserts a date at the selected range and duplicates the current Markdown under a fresh id', async () => {
  const { field, key, data, click } = await mount('a😀b');
  field.setSelectionRange(1, 3);
  key('D', { ctrlKey: true, shiftKey: true });
  const content = 'a' + isoDate() + 'b';
  expect(field.value).toBe(content);
  click('#more'); click('#commands');
  const duplicate = [...document.querySelectorAll<HTMLButtonElement>('dialog[open] button')]
    .find(button => button.textContent?.startsWith('Duplicate note'))!;
  duplicate.click();
  await vi.waitFor(() => expect(data).toHaveBeenCalledWith(expect.objectContaining({ type: 'save_note', id: 'copy', content })));
  expect(data.mock.calls.filter(([request]) => request.type === 'create_note')).toHaveLength(1);
});

it('resolves system theme changes and persists the paper setting without a database write', async () => {
  const { bridge, media, click, data } = await mount();
  expect(bridge.setWindowTheme).toHaveBeenLastCalledWith(true);
  media.matches = false;
  media.dispatchEvent(new Event('change'));
  expect(bridge.setWindowTheme).toHaveBeenLastCalledWith(false);
  click('#more'); click('#settings');
  const select = document.querySelector<HTMLSelectElement>('select[name="paper-tint"]')!;
  const writesBefore = data.mock.calls.length;
  select.value = 'sage';
  select.dispatchEvent(new Event('change'));
  expect(document.documentElement.dataset.paper).toBe('sage');
  expect(data.mock.calls).toHaveLength(writesBefore);
  app!.destroy();
  await mount();
  expect(document.documentElement.dataset.paper).toBe('sage');
});

it.each(['zh-CN', 'en-US'] as const)('renders localized stats and the updated time on demand in %s', async locale => {
  await mount('- [x] item', locale);
  const panel = document.querySelector<HTMLElement>('.jot-stats')!;
  const event = Object.assign(new Event('beforetoggle'), { newState: 'open' });
  panel.dispatchEvent(event);
  expect([...panel.querySelectorAll('dd')].map(el => el.textContent)).toContain('1 / 1');
  const i18n = createI18n(locale);
  expect(panel.querySelector('dt')?.textContent).toBe(i18n.t('cjk'));
  expect(panel.lastElementChild!.lastElementChild!.textContent).toBe(i18n.formatDate(1000));
});

it('keeps GFM table rows and cells legible on the clipboard', () => {
  expect(plainText('| A | B |\n| - | - |\n| **一** | 二 |')).toBe('A\tB\n一\t二');
});

it.each([
  ['Heading', '## '], ['Task', '- [ ] '], ['Table', '|  |  |\n| --- | --- |\n|  |  |'],
  ['Quote', '> '], ['Divider', '---'], ["Insert today's date", isoDate()],
])('replaces only the slash when choosing %s', async (label, expected) => {
  const { field, type } = await mount('before\n\nafter');
  field.setSelectionRange(7, 7);
  type('/');
  const option = [...document.querySelectorAll<HTMLButtonElement>('.jot-slash button')]
    .find(item => item.textContent === label)!;
  option.click();
  expect(field.value).toBe('before\n' + expected + '\nafter');
});

it('copies readable text from the command palette without saving an edit', async () => {
  const { click, data } = await mount('# Heading\n\n*one*');
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  click('#more'); click('#commands');
  const copy = [...document.querySelectorAll<HTMLButtonElement>('dialog[open] button')]
    .find(item => item.textContent?.startsWith('Copy as plain text'))!;
  copy.click();
  expect(writeText).toHaveBeenCalledExactlyOnceWith('Heading\none');
  expect(data.mock.calls.some(([request]) => request.type === 'save_note')).toBe(false);
});
