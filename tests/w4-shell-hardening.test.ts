// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/app';
import { catalog } from '../src/i18n/command-catalog';
import { zhCN } from '../src/i18n/zh-CN';
import { enUS } from '../src/i18n/en-US';
import type { Bridge, Data, Note, Request } from '../src/types';
import { plainTitle } from '../src/ui/dom';

const el = <T extends HTMLElement = HTMLButtonElement>(selector: string) => document.querySelector<T>(selector)!;
const field = () => el<HTMLTextAreaElement>('#editor');
const note = (id: string, content = id, revision = 1): Note => ({
  id, content, revision, updated_at: 0, deleted_at: null, selection_start: 0, selection_end: 0,
});
const bootstrap = (active = note('source')) => ({ active, settings: { theme: 'system', locale: 'en-US', shortcut: 'Ctrl+N' } });
const version = (id: number, content = 'old') => ({ id, note_id: 'source', created_at: id, reason: 'history', content });
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
let app: App;
function mount(handler: (r: Request) => unknown = () => undefined, overrides: Partial<Bridge> = {}) {
  const listeners = new Map<string, (payload: unknown) => void>();
  const data = vi.fn(async (r: Request) => {
    const response = handler(r);
    if (response !== undefined) return response;
    if (r.type === 'bootstrap') return bootstrap();
    if (r.type === 'save_note') return { committed: true, revision: r.revision };
    if (r.type === 'get_note') return note(r.id);
    if (r.type === 'create_note') return note('copy', '', 0);
    return [];
  });
  app = new App({
    data: data as Data,
    listen: async (name, fn) => { listeners.set(name, fn); return () => { listeners.delete(name); }; },
    info: async () => ({ shortcut: '', data_path: '', pinned: false, shortcut_error: null, autostart_error: null }),
    shortcut: async value => value, pin: async value => value, autostart: async value => value, window: async () => {},
    ...overrides,
  });
  return { data, emit: (event: string, payload?: unknown) => listeners.get(event)!(payload) };
}
const ready = () => vi.waitFor(() => expect(field().disabled).toBe(false));
function key(k: string, options: KeyboardEventInit = {}) {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...options }));
}
function edit(value: string) {
  field().dispatchEvent(new InputEvent('beforeinput', { bubbles: true, inputType: 'insertText' }));
  field().value = value;
  field().dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
}
beforeEach(() => {
  document.body.innerHTML = '<div id="app"></div>';
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () {
    if (!this.open) return;
    this.open = false;
    setTimeout(() => this.dispatchEvent(new Event('close')), 0);
  };
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => { app?.destroy(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('retries only the unconfirmed recovery step and opens the single saved copy', async () => {
  let saves = 0, snapshots = 0;
  const { data } = mount(r => {
    if (r.type === 'save_note' && r.id === 'source') return { committed: false, revision: 3 };
    if (r.type === 'save_note') {
      saves++;
      if (saves === 1) return { committed: false, revision: 1 };
      if (saves === 2) return { committed: true, revision: 0 };
    }
    if (r.type === 'snapshot' && r.id === 'copy' && ++snapshots === 1) throw Error('snapshot failed');
    if (r.type === 'get_note') return r.id === 'copy' ? note('copy', 'draft') : note('source', 'remote', 3);
  });
  await ready();
  edit('draft');
  await vi.waitFor(() => expect(el('#save-status').dataset.saveState).toBe('failed'));
  for (let attempt = 1; attempt <= 3; attempt++) {
    el('#save-status').click();
    await vi.waitFor(() => expect(saves).toBe(attempt));
    expect(snapshots).toBe(attempt === 3 ? 1 : 0);
    expect(field().value).toBe('draft');
  }
  el('#save-status').click();
  await vi.waitFor(() => expect(field().value).toBe('remote'));
  expect(data.mock.calls.filter(([r]) => r.type === 'create_note')).toHaveLength(1);
  const writes = data.mock.calls.flatMap(([r]) => r.type === 'save_note' && r.id === 'copy' ? [r] : []);
  expect(writes).toHaveLength(3);
  for (const write of writes) expect(write).toMatchObject({ writer_id: expect.any(String), base_revision: 0, revision: 1, content: 'draft' });
  expect(snapshots).toBe(2);
  const open = el('#notice button.secondary');
  expect(open.textContent).toBe('Open recovered copy');
  open.click();
  await vi.waitFor(() => expect(field().value).toBe('draft'));
  el('#dismiss').click();
  expect(open.isConnected).toBe(false);
});

it('requires a second restore after showing the live revision in the diff', async () => {
  const { data, emit } = mount(r => {
    if (r.type === 'list_versions') return [version(1)];
    if (r.type === 'get_version') return version(1);
    if (r.type === 'restore_version') return note('source', 'old', 3);
  });
  await ready();
  el('#history').click();
  await vi.waitFor(() => expect(el('.version-row')).toBeTruthy());
  el('.version-row').click();
  await vi.waitFor(() => expect(el('#restore-version').disabled).toBe(false));
  emit('scratchpad-appended', { note: note('source', 'unseen capture', 2) });
  el('#restore-version').click();
  await vi.waitFor(() => expect(el('#version-diff').textContent).toContain('unseen capture'));
  expect(el('#history-diff-tab').getAttribute('aria-pressed')).toBe('true');
  expect(el('#panel-notice').textContent).toContain('confirm Restore again');
  expect(data.mock.calls.some(([r]) => r.type === 'restore_version')).toBe(false);
  el('#restore-version').click();
  await vi.waitFor(() => expect(field().value).toBe('old'));
  expect(data).toHaveBeenCalledWith({ type: 'restore_version', id: 'source', expected_revision: 2, version_id: 1 });
});

it('keeps the highest external revision through cancelled composition and cached navigation', async () => {
  const { data, emit } = mount();
  await ready();
  field().dispatchEvent(new Event('compositionstart'));
  field().value = 'preedit';
  for (const rev of [3, 2]) emit('scratchpad-appended', { note: note('source', 'capture ' + rev, rev) });
  expect(field().value).toBe('preedit');
  field().value = 'source';
  field().dispatchEvent(new Event('compositionend'));
  expect(field().value).toBe('capture 3');
  emit('tray-open-note', 'other');
  await vi.waitFor(() => expect(field().value).toBe('other'));
  emit('tray-open-note', 'source');
  await vi.waitFor(() => expect(field().value).toBe('capture 3'));
  expect(data.mock.calls.some(([r]) => r.type === 'save_note' || (r.type === 'get_note' && r.id === 'source'))).toBe(false);
});

it.each(['open', 'new'])('runs only the latest pre-boot tray action (%s)', async last => {
  const boot = gate<ReturnType<typeof bootstrap>>();
  const { data, emit } = mount(r => r.type === 'bootstrap' ? boot.promise : undefined);
  await vi.waitFor(() => expect(data).toHaveBeenCalledWith({ type: 'bootstrap', include_notes: false }));
  emit('tray-new-note'); emit('tray-open-note', 'second');
  if (last === 'new') emit('tray-new-note');
  boot.resolve(bootstrap());
  await vi.waitFor(() => expect(el('#note-title').textContent).toBe(last === 'open' ? 'second' : enUS.untitled));
  expect(data.mock.calls.filter(([r]) => r.type === 'create_note')).toHaveLength(last === 'new' ? 1 : 0);
  expect(data.mock.calls.filter(([r]) => r.type === 'get_note')).toHaveLength(last === 'open' ? 1 : 0);
});

it('suppresses repeated one-shot shortcuts and keeps repeated zoom', async () => {
  const { data } = mount();
  await ready();
  for (const k of ['n','p','o','Tab','f','h']) key(k, { ctrlKey: true, shiftKey: k === 'o', repeat: true });
  expect(document.querySelector('dialog[open]')).toBeNull();
  expect(data.mock.calls.some(([r]) => r.type === 'create_note')).toBe(false);
  key('=', { ctrlKey: true, repeat: true });
  await vi.waitFor(() => expect(data.mock.calls.some(([r]) => r.type === 'set_font_size')).toBe(true));
  key('n', { ctrlKey: true });
  await vi.waitFor(() => expect(data.mock.calls.filter(([r]) => r.type === 'create_note')).toHaveLength(1));
});

it('exposes history selection in both color modes and focuses operable result actions', async () => {
  const hit = { note_id: 'source', note_title: 'Title', version_created_at: 10, disappeared_at: null, still_in_current: true,
    snippet_match_start: 0, snippet_match_end: 4, snippet: 'text to copy', matched_text: 'text' };
  mount(r => r.type === 'search_history' ? { hits: [{ ...hit, version_id: 1 }, { ...hit, version_id: 2 }] } : undefined);
  await ready();
  await app.openList(false, true);
  el<HTMLInputElement>('#search').value = 'text';
  await app.loadList(false);
  key('ArrowDown');
  const cards = document.querySelectorAll<HTMLElement>('.history-hit');
  await vi.waitFor(() => expect(cards[1].getAttribute('aria-selected')).toBe('true'));
  expect(cards[0].getAttribute('aria-selected')).toBe('false');
  expect(el('#search').getAttribute('aria-activedescendant')).toBe(cards[1].id);
  const { readFileSync } = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
  const panels = readFileSync('src/styles/panels.css', 'utf8');
  const additions = readFileSync('src/styles/v2-additions.css', 'utf8');
  expect(panels).toContain('.history-hit[aria-selected="true"]');
  expect(additions).toMatch(/@media \(forced-colors: active\)\s*\{[^@]*\.history-hit\[aria-selected="true"\]/);
  key('Enter');
  const buttons = [...cards[1].querySelectorAll('button')];
  await vi.waitFor(() => expect(document.activeElement).toBe(buttons[0]));
  expect(buttons.map(b => b.textContent)).toEqual([enUS.copySnippet, 'Insert', enUS.restoreAsNew, enUS.openNote]);
  expect(buttons.every(b => b.tabIndex === 0 && !b.disabled)).toBe(true);
  buttons[1].click();
  expect(field().value).toBe('textsource');
});

it('switches language in place during shortcut registration and opts into Trash per ZIP export', async () => {
  const registration = gate<string>();
  const zip = vi.fn(async () => ({ path: 'exports/all.zip', bytes: 42, notes_count: 1 }));
  const { data } = mount(undefined, { exportAllZip: zip, captureShortcut: () => registration.promise,
    hotBackup: async () => ({ path: 'backups/db', bytes: 1, notes_count: 1, versions_count: 1, sha256: 'hash',
      sqlite_version: '', quick_check: 'ok', foreign_key_ok: true, schema_version: 2 }) });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await ready();
  await app.runExportZip();
  expect(zip).toHaveBeenLastCalledWith(false);
  el('#settings').click();
  const draft = el<HTMLInputElement>('#shortcut-input');
  draft.value = 'Ctrl+Alt+8';
  el('#capture-shortcut-record').click();
  key('j', { ctrlKey: true, code: 'KeyJ' });
  el<HTMLSelectElement>('#import-policy').value = 'skip_duplicate';
  el<HTMLInputElement>('#include-trash').checked = true;
  el('#panel-body').scrollTop = 90;
  const radio = el<HTMLInputElement>('[name=locale][value="zh-CN"]');
  radio.click();
  await vi.waitFor(() => expect(el('#panel-title').textContent).toBe(zhCN.settings));
  expect(document.activeElement).toBe(radio);
  expect(el('#panel-body').scrollTop).toBe(90);
  expect(el<HTMLInputElement>('#shortcut-input').value).toBe('Ctrl+Alt+8');
  expect(el('#capture-shortcut-record').textContent).toBe('Ctrl+J');
  registration.resolve('Ctrl+J');
  expect(el<HTMLSelectElement>('#import-policy').value).toBe('skip_duplicate');
  expect(el<HTMLInputElement>('#include-trash').checked).toBe(true);
  expect(data.mock.calls.filter(([r]) => r.type === 'set_locale')).toHaveLength(1);
  el('#btn-export-zip').click();
  await vi.waitFor(() => expect(zip).toHaveBeenLastCalledWith(true));
  const copy = el('#panel-notice button');
  expect(copy.textContent).toBe(zhCN.copyPath);
  copy.click();
  await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith('exports/all.zip'));
  el('#btn-backup').click();
  await vi.waitFor(() => expect(el('#panel-notice').textContent).toContain('backups/db'));
  expect(copy.isConnected).toBe(false);
  el('#panel-notice button').click();
  await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith('backups/db'));
});

it.each(['backlink','task'])('relocates the actual %s after another match is inserted earlier', async kind => {
  const link = kind === 'backlink';
  const wanted = link ? '[[Target]]' : '[ ] buy stamps';
  const snippet = 'line\n' + (link ? '' : '- ') + wanted + '\nnext';
  const start = snippet.indexOf(wanted);
  const body = (link ? '[[Other]]' : '- [ ] buy stamps tomorrow') + '\n' + snippet;
  mount(r => {
    if (r.type === 'bootstrap') return bootstrap(note('source', '# Target'));
    if (r.type === 'search_notes') return [{ id: 'result', revision: 1, display_title: 'result', tags: [], snippet,
      match_start_utf16: start, match_end_utf16: start + (link ? wanted.length : 3),
      snippet_match_start: start, snippet_match_end: start + (link ? wanted.length : 3) }];
    if (r.type === 'get_note') return note('result', body, 2);
  });
  await ready();
  if (link) {
    el('#commands').click();
    const item = [...document.querySelectorAll<HTMLButtonElement>('dialog[open] button')]
      .find(btn => btn.textContent?.startsWith(enUS.backlinks))!;
    item.click();
  } else {
    await app.openList(false);
    el('[data-tasks]').click();
  }
  await vi.waitFor(() => expect(el('#note-list .note-row')).toBeTruthy());
  el('#note-list .note-row').click();
  await vi.waitFor(() => expect(el('#panel').hasAttribute('open')).toBe(false));
  const selected = Reflect.get(app, 'current').selection;
  expect(selected.start).toBe(body.lastIndexOf(wanted));
  expect(body.slice(selected.start, selected.end)).toBe(wanted);
});

it('bounds repeated title projection on a million-code-point line and keeps literal prefixes', async () => {
  expect(plainTitle('## Sub\nother', '-')).toBe('Sub');
  expect(plainTitle('#tag', '-')).toBe('#tag');
  expect(plainTitle('\\# Escaped', '-')).toBe('\\# Escaped');
  expect(plainTitle('  \nother', '-')).toBe('-');
  const huge = '###### ' + '📝'.repeat(1_000_000);
  const expected = '📝'.repeat(80);
  expect(plainTitle(huge, '-')).toBe(expected);
  const start = performance.now();
  for (let i = 0; i < 40; i++) expect(plainTitle(huge, '-')).toBe(expected);
  expect(performance.now() - start).toBeLessThan(200);
  mount(r => {
    if (r.type === 'bootstrap') return bootstrap(note('source', '# Heading'));
    if (r.type === 'list_notes') return [{ id: 'source', title: '# Heading', updated_at: 1 }];
    if (r.type === 'list_versions') return [version(1, '# Heading')];
  });
  await ready();
  expect(el('#note-title').textContent).toBe('Heading');
  expect(document.title).toBe('Heading · Jotmori');
  await app.openList(false);
  expect(el('.note-row strong').textContent).toBe('Heading');
  el('#panel-close').click();
  el('#history').click();
  await vi.waitFor(() => expect(el('.version-row span')?.textContent).toMatch(/· Heading$/));
  expect(Object.keys(enUS).sort()).toEqual(Object.keys(zhCN).sort());
});

it.each(['purge','empty'])('focuses Cancel and returns to the %s trigger, then uses the observed deletion token', async action => {
  const { data } = mount(r => r.type === 'list_notes' ? [{ id: 'old', title: 'old', deleted_at: 4, updated_at: 1 }] : undefined);
  await ready();
  await app.openList(true);
  const invoke = el(action === 'empty' ? '#empty-trash' : '.note-delete');
  invoke.focus();
  invoke.click();
  await vi.waitFor(() => expect(document.activeElement).toBe(el('#panel-notice button.secondary')));
  el('#panel-notice button.secondary').click();
  expect(document.activeElement).toBe(invoke);
  expect(el('#panel-notice').hidden).toBe(true);
  expect(data.mock.calls.some(([r]) => r.type === 'purge_note' || r.type === 'empty_trash')).toBe(false);
  invoke.click();
  await vi.waitFor(() => expect(el('#panel-notice button.primary')).toBeTruthy());
  el('#panel-notice button.primary').click();
  await vi.waitFor(() => expect(data).toHaveBeenCalledWith(action === 'empty'
    ? { type: 'empty_trash', expected_ids: ['old'], expected_tokens: [{ id: 'old', deleted_at: 4 }] }
    : { type: 'purge_note', id: 'old', expected_deleted_at: 4 }));
});

it('clears stale preview metadata during a failed read and keeps diff-fold focus', async () => {
  const body = Array.from({ length: 20 }, (_, i) => 'line ' + i).join('\n');
  const delayed = gate<void>();
  mount(r => {
    if (r.type === 'bootstrap') return bootstrap(note('source', body + '\nlive'));
    if (r.type === 'list_versions') return [version(1, body), version(2)];
    if (r.type === 'get_version') return r.version_id === 1 ? version(1, body)
      : delayed.promise.then(() => { throw Error('read failed'); });
  });
  await ready();
  el('#history').click();
  await vi.waitFor(() => expect(el('.version-row')).toBeTruthy());
  const [a,b] = document.querySelectorAll<HTMLButtonElement>('.version-row');
  a.click();
  await vi.waitFor(() => expect(a.getAttribute('aria-pressed')).toBe('true'));
  el('#history-diff-tab').click();
  el('#version-diff button').focus();
  el('#version-diff button').click();
  expect(el('#version-diff').contains(document.activeElement)).toBe(true);
  b.click();
  expect(a.getAttribute('aria-pressed')).toBe('false');
  expect(b.getAttribute('aria-busy')).toBe('true');
  expect(el('#version-date').textContent).toBe('');
  delayed.resolve();
  await vi.waitFor(() => expect(el('#panel-notice').textContent).toContain('read failed'));
  expect(b.hasAttribute('aria-busy')).toBe(false);
  expect(el('#restore-version').disabled).toBe(true);
});

it('navigates outline rows, reaches overflow tags, and runs the previous-note command', async () => {
  const { emit, data } = mount(r => {
    if (r.type === 'bootstrap') return bootstrap(note('source', '# First\n## Second\n## Third'));
    if (r.type === 'list_tags') return Array.from({ length: 15 }, (_, i) => ({ tag: 'tag' + i, count: 1 }));
  });
  await ready();
  key('o', { ctrlKey: true, shiftKey: true });
  for (const [k, title] of [['End','Third'],['Home','First'],['ArrowDown','Second'],['ArrowUp','First']]) {
    key(k);
    expect(document.activeElement?.textContent).toBe(title);
  }
  el('#panel-close').click();
  key('p', { ctrlKey: true });
  await vi.waitFor(() => expect(el('#list-caption')?.textContent).toBe(enUS.searchNotesCaption));
  el('[data-sort]').click();
  expect(el('#list-caption').textContent).toBe(enUS.sortTitle);
  const strip = el('#tag-strip');
  expect(strip.childElementCount).toBe(13);
  const more = strip.lastElementChild as HTMLButtonElement;
  expect(more.textContent).toBe('All tags (+3)');
  more.click();
  const pills = strip.querySelectorAll('button');
  expect(pills).toHaveLength(15);
  expect(document.activeElement).toBe(pills[12]);
  expect(pills[14].hidden).toBe(false);
  pills[14].click();
  await vi.waitFor(() => expect(data).toHaveBeenCalledWith(expect.objectContaining({ type: 'search_notes', tag: 'tag14' })));
  el('#panel-close').click();
  emit('tray-open-note', 'other');
  await vi.waitFor(() => expect(field().value).toBe('other'));
  el('#commands').click();
  const previous = [...document.querySelectorAll<HTMLButtonElement>('dialog[open] button')]
    .find(btn => btn.textContent?.startsWith('Switch to previous note'))!;
  expect(previous.textContent).toContain('Ctrl+Tab');
  expect(catalog['note.previous'].zh).toBe('切换到上一篇便签');
  previous.click();
  await vi.waitFor(() => expect(el('#note-title').textContent).toBe('First'));
});

it('applies a later capture when an earlier local save acknowledgement finally arrives', async () => {
  const ack = gate<{ committed: boolean; revision: number }>();
  const { emit } = mount(r => r.type === 'save_note' ? ack.promise : undefined);
  await ready();
  edit('local');
  emit('scratchpad-appended', { note: note('source', 'local plus capture', 3) });
  expect(field().value).toBe('local');
  ack.resolve({ committed: true, revision: 2 });
  await vi.waitFor(() => expect(field().value).toBe('local plus capture'));
  expect(el('#save-status').dataset.saveState).toBe('saved');
});

it('scopes ZIP export include-trash to Settings even if a checked checkbox precedes it', async () => {
  const zip = vi.fn(async () => ({ path: 'exports/all.zip', notes_count: 1, bytes: 32 }));
  mount(r => r.type === 'bootstrap'
    ? bootstrap(note('source', '<input id="include-trash" type="checkbox" disabled checked>\n\nbody'))
    : undefined, { exportAllZip: zip });
  await ready();
  expect(document.querySelector('.markdown-document #include-trash')).toBeNull();
  const decoy = document.createElement('input');
  decoy.id = 'include-trash';
  decoy.type = 'checkbox';
  decoy.checked = true;
  document.body.prepend(decoy);
  try {
    el('#settings').click();
    const real = el<HTMLInputElement>('.settings-content #include-trash');
    expect(real.checked).toBe(false);
    el('.settings-content #btn-export-zip').click();
    await vi.waitFor(() => expect(zip).toHaveBeenLastCalledWith(false));
    real.checked = true;
    el('.settings-content #btn-export-zip').click();
    await vi.waitFor(() => expect(zip).toHaveBeenLastCalledWith(true));
  } finally {
    decoy.remove();
  }
});

it('preserves a live reading selection when Copy Markdown runs through the command palette', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const body = '# Title\n\nFirst paragraph\n\nSecond paragraph';
  mount(r => r.type === 'bootstrap' ? bootstrap(note('source', body)) : undefined);
  await ready();
  const leaf = document.querySelector<HTMLElement>('.markdown-document [data-source="First paragraph"]')!;
  const textNode = leaf.firstChild!;
  window.getSelection()!.setBaseAndExtent(textNode, 0, textNode, 5);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  const input = document.querySelector<HTMLInputElement>('dialog[open] input')!;
  input.value = 'copy markdown';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith('First'));
  window.getSelection()!.collapse(textNode, 0);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  const input2 = document.querySelector<HTMLInputElement>('dialog[open] input')!;
  input2.value = 'copy markdown';
  input2.dispatchEvent(new Event('input', { bubbles: true }));
  input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith(body));
  // More -> Commands -> Copy Markdown keeps the reading selection even after menu's queued close fires.
  let menuClosed = false;
  el('#menu').addEventListener('close', () => { menuClosed = true; }, { once: true });
  window.getSelection()!.setBaseAndExtent(textNode, 0, textNode, 5);
  el('#more').dispatchEvent(new Event('pointerdown', { bubbles: true }));
  el('#more').click();
  el('#commands').click();
  await vi.waitFor(() => expect(menuClosed).toBe(true));
  const menuInput = document.querySelector<HTMLInputElement>('dialog[open] input')!;
  menuInput.value = 'copy markdown';
  menuInput.dispatchEvent(new Event('input', { bubbles: true }));
  menuInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith('First'));
});

it('closes the command palette on mid-flight note switch and aligns table columns via palette and More menu', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const tbl = '| a | b |\n| --- | --- |\n| 1 | two |';
  const noteB = gate<ReturnType<typeof note>>();
  const { emit } = mount(r => {
    if (r.type === 'bootstrap') return bootstrap(note('source', tbl));
    if (r.type === 'get_note' && r.id === 'other') return noteB.promise;
  });
  await ready();
  const cell = document.querySelector<HTMLElement>('.markdown-document [data-source="two"]')!;
  window.getSelection()!.setBaseAndExtent(cell.firstChild!, 0, cell.firstChild!, 3);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  const input = document.querySelector<HTMLInputElement>('dialog[open] input')!;
  input.value = 'align';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(field().value).toBe('| a | b |\n| --- | :---: |\n| 1 | two |'));
  // More -> Commands -> Align Table also preserves column 2 after the menu's queued close event.
  let menuClosed = false;
  el('#menu').addEventListener('close', () => { menuClosed = true; }, { once: true });
  const cell2 = document.querySelector<HTMLElement>('.markdown-document [data-source="two"]')!;
  window.getSelection()!.setBaseAndExtent(cell2.firstChild!, 0, cell2.firstChild!, 3);
  el('#more').dispatchEvent(new Event('pointerdown', { bubbles: true }));
  el('#more').click();
  el('#commands').click();
  await vi.waitFor(() => expect(menuClosed).toBe(true));
  const input2 = document.querySelector<HTMLInputElement>('dialog[open] input')!;
  input2.value = 'align';
  input2.dispatchEvent(new Event('input', { bubbles: true }));
  input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(field().value).toBe('| a | b |\n| --- | ---: |\n| 1 | two |'));
  // Open palette while a tray switch to note B is pending; activating B closes the palette.
  emit('tray-open-note', 'other');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  noteB.resolve(note('other', '# Secret B'));
  await vi.waitFor(() => expect(field().value).toBe('# Secret B'));
  expect(document.querySelector('dialog[open]')).toBeNull();
  expect(writeText).not.toHaveBeenCalled();
});

it('scopes the F1 shortcuts sheet inside the panel even when a decoy exists earlier', async () => {
  mount(r => r.type === 'bootstrap' ? bootstrap(note('source', '<div class="shortcut-sheet">decoy</div>')) : undefined);
  await ready();
  const decoy = document.createElement('div');
  decoy.className = 'shortcut-sheet';
  decoy.textContent = 'decoy';
  document.body.prepend(decoy);
  try {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F1', bubbles: true, cancelable: true }));
    expect(decoy.textContent).toBe('decoy');
    expect(el('#panel .shortcut-sheet').textContent).toContain('Ctrl+Shift+P');
  } finally {
    decoy.remove();
  }
});
