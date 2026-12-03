// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/app';
import { SessionCache } from '../src/session-cache';
import { ActiveNoteTransitionOwner } from '../src/transition';
import type { Bridge, Data, Note, Request } from '../src/types';

const note = (id: string, revision = 1, content = id): Note => ({
  id, revision, content, updated_at: revision, deleted_at: null, selection_start: 0, selection_end: 0,
});
const el = <T extends HTMLElement = HTMLButtonElement>(selector: string) => document.querySelector<T>(selector)!;
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

let app: App;
beforeEach(() => {
  document.body.innerHTML = '<div id="app"></div>';
  // jsdom models dialog attributes but leaves native opening and dismissal to browsers.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => { app?.destroy(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function mount(respond: (r: Request) => unknown = () => undefined, overrides: Partial<Bridge> = {}) {
  const data = vi.fn(async (r: Request) => {
    const result = respond(r);
    if (result !== undefined) return result;
    if (r.type === 'bootstrap') return { active: note('first'), settings: { theme: 'system', locale: 'en-US', font_size: 16 } };
    if (r.type === 'get_note') return note(r.id);
    if (r.type === 'save_note') return { revision: r.revision, committed: true };
    return [];
  });
  const handlers = new Map<string, (payload: unknown) => void>();
  const bridge = {
    data: data as Data, info: async () => ({ shortcut: '', pinned: false, data_path: '', shortcut_error: null, autostart_error: null }),
    pin: async (v: boolean) => v, autostart: async (v: boolean) => v, shortcut: async (v: string) => v,
    window: vi.fn(async () => {}), cancelHistorySearch: vi.fn(async () => {}), recallTraceMark: vi.fn(async () => {}),
    listen: async (name: string, handler: (payload: unknown) => void) => {
      handlers.set(name, handler); return () => { handlers.delete(name); };
    }, ...overrides,
  } satisfies Bridge;
  app = new App(bridge);
  return { data, bridge, handlers };
}
const ready = () => vi.waitFor(() => expect(el<HTMLTextAreaElement>('#editor').disabled).toBe(false));
const key = (key: string, init: KeyboardEventInit = {}) =>
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...init }));

it('marks a recall received during bootstrap only once when the editor becomes writable', async () => {
  const reply = gate<unknown>();
  const { handlers, bridge, data } = mount(r => r.type === 'bootstrap' ? reply.promise : undefined);
  await vi.waitFor(() => expect(data).toHaveBeenCalledWith({ type: 'bootstrap', include_notes: false }));
  handlers.get('focus-editor')!(0);
  key('P', { ctrlKey: true, shiftKey: true });
  expect(document.querySelector('dialog[open]')).toBeNull();
  reply.resolve({ active: note('first'), settings: { theme: 'system', locale: 'en-US' } });
  await ready();
  expect(bridge.recallTraceMark).toHaveBeenCalledExactlyOnceWith(0, 'editor_ready');
});

it('recovers every listener exactly once after a partial registration failure', async () => {
  const registered = new Set<string>();
  let fail = true;
  mount(undefined, { listen: async name => {
    if (name === 'pinned-changed' && fail) { fail = false; throw new Error('registration failed'); }
    if (registered.has(name)) throw new Error('duplicate listener ' + name);
    registered.add(name); return () => { registered.delete(name); };
  } });
  await vi.waitFor(() => expect(el('#boot-retry').hidden).toBe(false));
  el('#boot-retry').click();
  await ready();
  expect(registered.size).toBe(7);
});

it('serializes zoom requests and rolls a rejected write back before applying the next step', async () => {
  const first = gate<void>();
  let calls = 0;
  const { data } = mount(r => {
    if (r.type === 'set_font_size' && ++calls === 1) return first.promise.then(() => { throw new Error('disk full'); });
  });
  await ready();
  key('=', { ctrlKey: true }); key('=', { ctrlKey: true });
  await vi.waitFor(() => expect(calls).toBeGreaterThan(0));
  expect(calls).toBe(1);
  first.resolve();
  await vi.waitFor(() => expect(calls).toBe(2));
  expect(data.mock.calls.flatMap(([r]) => r.type === 'set_font_size' ? [r.font_size] : [])).toEqual([17, 17]);
  expect(document.documentElement.style.getPropertyValue('--editor-font-size')).toBe('17px');
});

it('waits for outstanding history cancellation, then lets the host replace a running query', async () => {
  const cancel = gate<void>();
  const cancelHistorySearch = vi.fn(() => cancel.promise);
  const { data } = mount(r => r.type === 'search_history' ? { cancelled: true, hits: [] } : undefined, { cancelHistorySearch });
  await ready();
  await app.openList(false, true);
  el<HTMLInputElement>('#search').value = 'first';
  const loading = app.loadList(false);
  expect(data.mock.calls.some(([r]) => r.type === 'search_history')).toBe(false);
  cancel.resolve();
  await loading;
  cancelHistorySearch.mockClear();
  el<HTMLInputElement>('#search').value = 'second';
  await app.loadList(false);
  expect(cancelHistorySearch).not.toHaveBeenCalled();
  expect(data).toHaveBeenCalledWith({ type: 'search_history', query: 'second', limit: 30 });
  expect(el('#note-list').textContent).not.toMatch(/No matching/i);
  expect(el('#filter-starred').disabled || el('#filter-starred').hidden).toBe(true);
});

it('keeps restored sessions evictable and refreshes only clean cached revisions', async () => {
  const cache = new SessionCache({ maxCleanSessions: 1 });
  const data: Data = async <T>(r: Request) => ({ committed: true, revision: 'revision' in r ? r.revision : 0 }) as T;
  const get = (n: Note) => cache.getOrCreate(n, data, () => {});
  const restored = get(note('a'));
  restored.acceptRestored(note('a', 2, 'restored'));
  expect(restored.needsCheckpoint).toBe(false);
  expect(get(note('a', 3, 'updated')).note.content).toBe('updated');
  const next = get(note('b'));
  expect(cache.get('a')).toBeUndefined();
  next.edit('uncheckpointed', next.selection);
  await next.flush();
  expect(get(note('b', 9, 'remote')).note.content).toBe('uncheckpointed');
  next.cancelTimers();
});

it('preserves pending navigation across a non-invalidating exclusive operation', async () => {
  const reply = gate<void>();
  const commit = vi.fn();
  const owner = new ActiveNoteTransitionOwner({ hasCurrent: () => true, prepareOperation: async () => {},
    finishOperation() {}, onError: error => { throw error; }, onPendingLifecycle() {} });
  const jump = owner.transition({ kind: 'switch' }, { resolve: () => reply.promise, commit });
  await owner.runExclusive(async () => {}, { invalidateNav: false });
  reply.resolve();
  expect(await jump).toBe(true);
  expect(commit).toHaveBeenCalledOnce();
});

it('leaves dialog content, backdrop, notice selection and scrollbar gutters to the browser', async () => {
  const { bridge } = mount();
  await ready();
  const press = (target: Element, x = 5) => target.dispatchEvent(new PointerEvent('pointerdown',
    { bubbles: true, button: 0, buttons: 1, clientX: x, clientY: 5 }));
  press(el('#notice-text'));
  const scroller = document.createElement('div');
  document.body.append(scroller);
  scroller.style.overflowY = 'auto';
  Object.defineProperties(scroller, { clientWidth: { value: 80 }, offsetWidth: { value: 100 },
    clientHeight: { value: 50 }, scrollHeight: { value: 200 } });
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 50));
  press(scroller, 93);
  await app.openList(false);
  press(el('#panel-body')); press(el('#panel'));
  expect(bridge.window).not.toHaveBeenCalledWith('drag');
  el('#panel-close').click();
  press(el('#drag')); press(el('#count'));
  expect(bridge.window).toHaveBeenCalledTimes(2);
});

it('releases the operation lock and keeps visible text when compositionend is lost', async () => {
  const { handlers } = mount();
  await ready();
  vi.useFakeTimers();
  const field = el<HTMLTextAreaElement>('#editor');
  field.dispatchEvent(new Event('compositionstart'));
  field.value = 'preedit';
  handlers.get('lifecycle-request')!('hide');
  await vi.advanceTimersByTimeAsync(2000);
  expect(Reflect.get(app, 'busy')).toBe(false);
  expect(field.readOnly).toBe(false);
  expect(field.value).toBe('preedit');
});

it.each([false, true])('checkpoints again only if the user edited during a navigation read (edit=%s)', async edit => {
  const reply = gate<Note>();
  const { data, handlers } = mount(r => r.type === 'get_note' ? reply.promise : undefined);
  await ready();
  handlers.get('tray-open-note')!('second');
  await vi.waitFor(() => expect(data).toHaveBeenCalledWith({ type: 'get_note', id: 'second' }));
  if (edit) {
    const editor = el<HTMLTextAreaElement>('#editor');
    editor.value = 'new text';
    editor.dispatchEvent(new InputEvent('input', { inputType: 'insertText' }));
  }
  reply.resolve(note('second'));
  await vi.waitFor(() => expect(el<HTMLTextAreaElement>('#editor').value).toBe('second'));
  expect(data.mock.calls.filter(([r]) => r.type === 'save_selection')).toHaveLength(edit ? 2 : 1);
  if (edit) expect(data).toHaveBeenCalledWith(expect.objectContaining({ type: 'snapshot', id: 'first', revision: 2 }));
});

it('closes Find on Escape from the editor before Markdown handles the key', async () => {
  mount();
  await ready();
  const editor = el<HTMLTextAreaElement>('#editor');
  key('f', { ctrlKey: true });
  expect(el('.jot-find-bar').hidden).toBe(false);
  editor.focus();
  key('Escape');
  expect(el('.jot-find-bar').hidden).toBe(true);
  expect(document.activeElement).toBe(editor);
  expect(editor.hidden).toBe(false);
});

it('restores the editor on palette backdrop dismissal and ignores global shortcuts while modal', async () => {
  const { data } = mount();
  await ready();
  key('P', { ctrlKey: true, shiftKey: true });
  const palette = el<HTMLDialogElement>('dialog[open]');
  for (const chord of ['n', 'p', 'f', 'h', '=', '-', '0']) key(chord, { ctrlKey: true });
  expect(document.querySelectorAll('dialog[open]')).toHaveLength(1);
  expect(el('.jot-find-bar').hidden).toBe(true);
  expect(data.mock.calls.map(([r]) => r.type)).not.toContain('create_note');
  expect(data.mock.calls.map(([r]) => r.type)).not.toContain('set_font_size');
  palette.dispatchEvent(new MouseEvent('click', { clientX: -1, clientY: -1, bubbles: true }));
  expect(palette.open).toBe(false);
  expect(document.activeElement).toBe(el('#editor'));
});

it('keeps an integrity response out of a reopened settings panel', async () => {
  const reply = gate<unknown>();
  const { data } = mount(r => r.type === 'integrity_check' ? reply.promise : undefined);
  await ready();
  el('#settings').click();
  const old = el('#maintenance-result');
  const checking = app.runIntegrityCheck();
  await vi.waitFor(() => expect(data).toHaveBeenCalledWith({ type: 'integrity_check' }));
  el('#panel-close').click();
  reply.resolve({ quick_check: 'ok', foreign_key_ok: true, db_bytes: 0, wal_bytes: 0 });
  await checking;
  expect(old.textContent).toBe('');
  el('#settings').click();
  expect(el('#maintenance-result').textContent).toBe('');
});

it('serializes clipboard capture with lifecycle and suppresses a duplicate mutation', async () => {
  const reply = gate<{ note: Note; created: boolean }>();
  const captureClipboard = vi.fn(() => reply.promise);
  const { handlers, bridge } = mount(undefined, { captureClipboard });
  await ready();
  const maintenance = Reflect.get(app, 'maintenance');
  const first = maintenance.runCaptureClipboard();
  await vi.waitFor(() => expect(captureClipboard).toHaveBeenCalledOnce());
  await maintenance.runCaptureClipboard();
  handlers.get('lifecycle-request')!('quit');
  expect(bridge.window).not.toHaveBeenCalled();
  reply.resolve({ note: note('first', 2, 'clipboard'), created: false });
  await first;
  await vi.waitFor(() => expect(bridge.window).toHaveBeenCalledWith('quit'));
  expect(captureClipboard).toHaveBeenCalledOnce();
  expect(el<HTMLTextAreaElement>('#editor').value).toBe('clipboard');
});

it('shows the committed import count on the editor after leaving Settings', async () => {
  const reply = gate<unknown>();
  const { data } = mount(r => r.type === 'import_files' ? reply.promise : undefined);
  await ready();
  el('#settings').click();
  const maintenance = Reflect.get(app, 'maintenance');
  const files = [{ name: 'import.md', text: async () => 'imported' }];
  const importing = maintenance.importFileObjects(files, 'create_new');
  await vi.waitFor(() => expect(data).toHaveBeenCalledWith(expect.objectContaining({ type: 'import_files' })));
  await maintenance.importFileObjects(files, 'create_new');
  reply.resolve({ imported_ids: ['imported'], overwritten: 0, skipped: 0 });
  await importing;
  expect(data.mock.calls.filter(([r]) => r.type === 'import_files')).toHaveLength(1);
  expect(el<HTMLTextAreaElement>('#editor').value).toBe('imported');
  expect(document.querySelector('dialog[open]')).toBeNull();
  expect(el('#notice').hidden).toBe(false);
  expect(el('#notice-text').textContent).toContain('1');
});

it('sends the stored replacement to incremental metrics on undo and redo', async () => {
  const { TextMetricsCache } = await import('../src/text-metrics');
  mount();
  await ready();
  const field = el<HTMLTextAreaElement>('#editor');
  field.value = 'fi🚀rst';
  field.dispatchEvent(new InputEvent('input', { inputType: 'insertText' }));
  const update = vi.spyOn(TextMetricsCache.prototype, 'updateDelta');
  const reset = vi.spyOn(TextMetricsCache.prototype, 'set');
  key('z', { ctrlKey: true });
  key('y', { ctrlKey: true });
  expect(update.mock.calls).toEqual([['first', '🚀', '', 2], ['fi🚀rst', '', '🚀', 2]]);
  expect(reset).not.toHaveBeenCalled();
});

it('confirms all trash IDs even when a filtered list contains a single match', async () => {
  const rows = ['shown', 'hidden'].map(id => ({ id, title: id, preview: id, updated_at: 1, deleted_at: 1 }));
  const { data } = mount(r => r.type === 'list_notes' ? rows.filter(n => n.title.includes(r.query)) : undefined);
  await ready();
  await app.openList(true);
  el<HTMLInputElement>('#search').value = 'shown';
  await app.loadList(true);
  expect(document.querySelectorAll('.note-row')).toHaveLength(1);
  el('#empty-trash').click();
  await vi.waitFor(() => expect(el('#panel-notice').textContent).toContain('(2)'));
  el('#panel-notice button.danger').click();
  await vi.waitFor(() => expect(data).toHaveBeenCalledWith(expect.objectContaining({ type: 'empty_trash', expected_ids: ['shown', 'hidden'] })));
});

it('coalesces search typing and flushes the latest query when Enter arrives early', async () => {
  const { data } = mount(r => r.type === 'search_notes' ? [{ id: 'found', display_title: 'found', revision: 1,
    display_preview: 'found', snippet: 'found', tags: [], match_start_utf16: 0, match_end_utf16: 0 }] : undefined);
  await ready();
  await app.openList(false);
  const search = el<HTMLInputElement>('#search');
  for (const query of ['f', 'fo', 'found']) {
    search.value = query;
    search.dispatchEvent(new Event('input'));
  }
  key('Enter');
  await vi.waitFor(() => expect(el<HTMLTextAreaElement>('#editor').value).toBe('found'));
  expect(data.mock.calls.flatMap(([r]) => r.type === 'search_notes' ? [r.query] : [])).toEqual(['found']);
});

it('refreshes tags after deletion and ignores a late tag list from before the deletion', async () => {
  const stale = gate<unknown>();
  let reads = 0;
  const { data } = mount(r => {
    if (r.type === 'list_tags') return ++reads === 1 ? stale.promise : [];
    if (r.type === 'list_notes') return reads === 1 ? [{ id: 'other', title: 'other', updated_at: 0 }] : [];
    if (r.type === 'trash_note') return note('first');
  });
  await ready();
  await app.openList(false);
  el('.note-delete').click();
  await vi.waitFor(() => expect(data.mock.calls.filter(([r]) => r.type === 'list_tags')).toHaveLength(2));
  stale.resolve([{ tag: 'obsolete', count: 1 }]);
  await stale.promise;
  expect(el('#tag-strip').textContent).toBe('');
});
