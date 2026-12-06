import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app';
import { createFindBar, FindReplaceController } from '../src/editor/find-replace';
import { disappearanceBadge } from '../src/search/palette';
import type { HistoryHit } from '../src/search/types';
import { SessionCache } from '../src/session-cache';
import { ActiveNoteTransitionOwner } from '../src/transition';
import type { Bridge, Data, Note, Request } from '../src/types';

const selection = { start: 0, end: 0, direction: 'none' as const };
const note = (id: string, content = id, revision = 1): Note =>
  ({ id, content, revision, selection_start: 0, selection_end: 0, updated_at: 0, deleted_at: null });

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Node Vitest surface. App installs its real event handlers, transition owner,
// cache and sessions. Only the Markdown rendering surface and host I/O are doubles.
vi.mock('../src/markdown', () => ({
  MarkdownEditor: class {
    find = new FindReplaceController(this, () => {});
    currentMode = 'source';
    constructor(private input: HTMLTextAreaElement) {}
    get text() { return this.input.value; }
    getSelection() { return selection; }
    set(text: string) { this.input.value = text; }
    focus() {}
    revealRange() {}
    replaceRange() { return false; }
  },
}));

class Control extends EventTarget {
  children: Control[] = [];
  textContent = '';
  innerHTML = '';
  value = '';
  open = false;
  disabled = false;
  hidden = false;
  placeholder = '';
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  style = { setProperty: vi.fn() };
  classList = { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() };
  onclick?: () => unknown;
  onchange?: () => unknown;
  constructor(readonly tagName = 'BUTTON') { super(); }
  append(...nodes: Control[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Control[]) { this.children = nodes; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  focus() {}
  blur() { this.dispatchEvent(new Event('blur')); }
  select() {}
  close() { this.open = false; }
  showModal() { this.open = true; }
}

let controls: Map<string, Control>;
function el(key: string) {
  if (!controls.has(key)) controls.set(key, new Control());
  return controls.get(key)!;
}

beforeEach(() => {
  controls = new Map();
  const language = el('english-radio');
  language.value = 'en-US';
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    documentElement: el('html'), body: el('body'), querySelector: el,
    querySelectorAll: (selector: string) => selector === 'input[name="locale"]' ? [language] : [],
    createDocumentFragment: () => new Control('FRAGMENT'),
    createElement: (name: string) => new Control(name.toUpperCase()),
  }));
  vi.stubGlobal('window', Object.assign(new EventTarget(), { navigator: { language: 'en-US' } }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const sampleShortcut = 'Ctrl+<em data-sample>Key</em>';
async function mount(handler?: (req: Request) => unknown) {
  const listeners = new Map<string, (payload: unknown) => void>();
  const hostWindow = vi.fn(async (_action: string) => {});
  const data = vi.fn(async (req: Request) => {
    if (req.type === 'bootstrap') return { active: note('scratch'), settings: {
      theme: 'system', shortcut: sampleShortcut, capture_shortcut: sampleShortcut, locale: 'zh-CN',
    } };
    const response = handler?.(req);
    if (response !== undefined) return response;
    if (req.type === 'save_note') return { committed: true, revision: req.revision };
    if (req.type === 'get_note') return note(req.id);
    if (['list_tags', 'list_notes', 'search_notes'].includes(req.type)) return [];
    return null;
  });
  const bridge = {
    data: data as Data, window: hostWindow,
    info: async () => ({ pinned: false, shortcut: sampleShortcut, data_path: sampleShortcut,
      sqlite_version: sampleShortcut, shortcut_error: null, autostart_error: null }),
    listen: async (name, listener) => { listeners.set(name, listener); return () => {}; },
    pin: async value => value, shortcut: async value => value, autostart: async value => value,
    cancelHistorySearch: vi.fn(async () => {}), recallTraceMark: vi.fn(async () => {}),
    hotBackup: vi.fn(), exportAllZip: vi.fn(), exportNoteMarkdown: vi.fn(),
  } satisfies Bridge;
  const app = new App(bridge);
  await vi.waitFor(() => expect(el('#editor').value).toBe('scratch'));
  return { app, data, bridge, hostWindow, emit: (name: string, payload?: unknown) => listeners.get(name)!(payload),
    sessions: Reflect.get(app, 'sessions') as SessionCache };
}

function owner() {
  return new ActiveNoteTransitionOwner({ hasCurrent: () => true, prepareOperation: async () => {},
    finishOperation() {}, onError: e => { throw e; }, onPendingLifecycle() {} });
}

describe('note identity and lifecycle boundaries', () => {
  it('supersedes jumps made before and during restore, then accepts a fresh jump', async () => {
    const transitions = owner(), entered = gate(), restored = gate(), read = gate();
    const commit = vi.fn(async () => {});
    const jump = (resolve: () => Promise<void>) => transitions.transition({ kind: 'switch' }, { resolve, commit });
    const before = jump(() => read.promise);
    const restoring = transitions.runExclusive(async () => { entered.resolve(); await restored.promise; });
    await entered.promise;
    read.resolve();
    const during = jump(async () => {});
    // Give a broken independent commit queue a turn before releasing restore.
    await new Promise(done => setTimeout(done, 0));
    expect(commit).not.toHaveBeenCalled();
    restored.resolve();
    expect(await restoring).toBe(true);
    expect(await before).toBe(false);
    expect(await during).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    expect(await jump(async () => {})).toBe(true);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('queues a restore behind an already running navigation checkpoint', async () => {
    const transitions = owner(), started = gate(), release = gate();
    const commit = vi.fn(), restore = vi.fn(async () => {});
    const jump = transitions.transition({ kind: 'switch' }, {
      beforeRead: async () => { started.resolve(); await release.promise; },
      resolve: async () => {}, commit,
    });
    await started.promise;
    const mutation = transitions.runExclusive(restore);
    expect(restore).not.toHaveBeenCalled();
    release.resolve();
    expect(await jump).toBe(false);
    expect(await mutation).toBe(true);
    expect(restore).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it('a late restore response and its undo belong only to the originally requested note', async () => {
    const entered = gate(), reply = gate<Note>();
    const { app, sessions, data } = await mount(req => {
      if (req.type === 'list_versions') return [];
      if (req.type === 'restore_version') { entered.resolve(); return reply.promise; }
    });
    const original = sessions.get('scratch')!;
    const other = sessions.getOrCreate(note('other'), data as Data, () => {});
    await Reflect.get(app, 'history').openHistory();
    Reflect.set(app, 'selectedVersion', { note_id: 'scratch', id: 7 });
    const restore = Reflect.get(app, 'restoreVersion').call(app);
    await entered.promise;
    expect(data).toHaveBeenCalledWith({ type: 'restore_version', id: 'scratch', version_id: 7, expected_revision: 1 });
    // Simulate loss of ownership outside the transition queue.
    Reflect.set(app, 'current', other);
    reply.resolve(note('scratch', 'restored', 2));
    await restore;
    expect(original.note.content).toBe('restored');
    expect(original.history.undo(original.state)?.text).toBe('scratch');
    expect(other.note.content).toBe('other');
    expect(other.history.canUndo).toBe(false);
    expect(() => other.acceptRestored(note('scratch'))).toThrow('Note identity mismatch during restore');
    expect(other.history.canUndo).toBe(false);
    expect(other.note.id).toBe('other');
  });

  it.each([false, true])('keeps preedit through capture and checkpoints on quit (detached=%s)', async detached => {
    const { emit, sessions, data, hostWindow } = await mount();
    const live = sessions.get('scratch')!;
    const field = el('#editor');
    field.dispatchEvent(new Event('compositionstart'));
    field.value = 'scratch 新文字';
    emit('scratchpad-appended', { note: note('scratch', 'scratch clipboard', 2) });
    expect(sessions.get('scratch')).toBe(live);
    expect(field.value).toBe('scratch 新文字');
    expect(el('#notice').hidden).toBe(false);
    expect(el('#notice-text').textContent).toContain('剪贴板');
    if (detached) sessions.delete('scratch');
    const blurred = gate();
    field.addEventListener('blur', () => blurred.resolve(), { once: true });
    emit('lifecycle-request', 'quit');
    await blurred.promise;
    expect(hostWindow).not.toHaveBeenCalled();
    field.dispatchEvent(new Event('compositionend'));
    await vi.waitFor(() => expect(hostWindow).toHaveBeenCalledWith('quit'));
    expect(data).toHaveBeenCalledWith(expect.objectContaining({ type: 'save_note', content: 'scratch 新文字' }));
    expect(data.mock.calls.filter(([r]) => r.type === 'snapshot')).toEqual([
      [{ type: 'snapshot', id: 'scratch', revision: 2, reason: 'quit' }],
    ]);
  });

  it('keeps unsaved scratchpad text on a revision conflict and cancels quit', async () => {
    const { emit, sessions, hostWindow } = await mount(req => {
      if (req.type === 'save_note') throw new Error('revision conflict');
    });
    const live = sessions.get('scratch')!;
    const field = el('#editor');
    field.value = 'my edits';
    field.dispatchEvent(new Event('input'));
    emit('scratchpad-appended', { note: note('scratch', 'clipboard', 2) });
    expect(sessions.get('scratch')).toBe(live);
    emit('lifecycle-request', 'quit');
    await vi.waitFor(() => expect(hostWindow).toHaveBeenCalledWith('cancel'));
    expect(hostWindow).not.toHaveBeenCalledWith('quit');
    expect(field.value).toBe('my edits');
    expect(live.saved).toBe(false);
  });

  it('cancels an in-flight navigation epoch without starting another navigation', async () => {
    const transitions = owner(), read = gate(), commit = vi.fn();
    const jump = transitions.transition({ kind: 'search_jump' }, { resolve: () => read.promise, commit });
    transitions.cancelPendingNavigation();
    read.resolve();
    expect(await jump).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });
});

describe('settings and host operations', () => {
  it('assigns markup-shaped setting values only to text or input values', async () => {
    await mount();
    el('#settings').onclick!();
    // No value crosses the HTML parsing sink, including the initial recorder label.
    expect(el('#panel-body').innerHTML).not.toContain(sampleShortcut);
    expect(el('#capture-shortcut-record').textContent).toBe(sampleShortcut);
    expect(el('.app-version').textContent).toContain('SQLite ' + sampleShortcut);
    expect(el('#data-path').textContent).toBe(sampleShortcut);
    expect(el('#shortcut-input').value).toBe(sampleShortcut);
    expect(el('#shortcut-record').textContent).not.toBe(sampleShortcut);
    await el('english-radio').onchange!();
    expect(el('#panel-title').textContent).toBe('Settings');
  });

  it.each([
    [{ foreign_key_ok: false, ok: true, quick_check_ok: true }, false],
    [{ foreign_key_ok: true, ok: false, quick_check_ok: true }, false],
    [{ foreign_key_ok: true, ok: true, quick_check_ok: false }, false],
    [{ foreign_key_ok: true, quick_check: 'page error' }, false],
    [{ foreign_key_ok: true }, true],
  ])('reports the actual integrity outcome for %j', async (flags, passed) => {
    const { app } = await mount(req => req.type === 'integrity_check' ? {
      quick_check: 'ok', sqlite_version: '3', db_bytes: 1024, wal_bytes: 0, notes_count: 1, versions_count: 2, ...flags,
    } : undefined);
    await Reflect.get(app, 'runIntegrityCheck').call(app);
    expect(el('#maintenance-result').textContent).toContain(passed ? '通过' : '数据库完整性检查发现异常');
    expect(el('#maintenance-result').textContent).toContain('versions=2');
  });

  it.each(['runHotBackup', 'runExportMarkdown', 'runExportZip', 'runVacuum'])(
    '%s waits for the current flush and aborts before host I/O on failure', async method => {
      const { app, sessions, bridge, data } = await mount();
      const live = sessions.get('scratch')!;
      vi.spyOn(live, 'flush').mockRejectedValue(new Error('disk full'));
      await Reflect.get(app, method).call(app);
      expect(live.flush).toHaveBeenCalledOnce();
      expect(bridge.hotBackup).not.toHaveBeenCalled();
      expect(bridge.exportNoteMarkdown).not.toHaveBeenCalled();
      expect(bridge.exportAllZip).not.toHaveBeenCalled();
      expect(data).not.toHaveBeenCalledWith({ type: 'vacuum' });
      expect(el('#notice-text').textContent).toContain('disk full');
    });

  it('cancels a slow history scan on toggling off and a pending note jump on dismissal', async () => {
    const scan = gate(), scanResult = gate(), reading = gate(), reply = gate<Note>();
    const { app, data, bridge } = await mount(req => {
      if (req.type === 'search_history') { scan.resolve(); return scanResult.promise; }
      if (req.type === 'get_note') { reading.resolve(); return reply.promise; }
    });
    await Reflect.get(app, 'openList').call(app, false, true);
    el('#search').value = 'word';
    const searching = Reflect.get(app, 'loadList').call(app, false);
    await scan.promise;
    bridge.cancelHistorySearch.mockClear();
    el('#toggle-history-search').onclick!();
    expect(bridge.cancelHistorySearch).toHaveBeenCalledOnce();
    scanResult.resolve();
    await searching;
    const jump = Reflect.get(app, 'switchNote').call(app, 'later');
    await reading.promise;
    el('#panel-close').onclick!();
    expect(bridge.cancelHistorySearch).toHaveBeenCalledTimes(2);
    reply.resolve(note('later'));
    await jump;
    expect(data).not.toHaveBeenCalledWith({ type: 'set_active', id: 'later' });
    expect(el('#editor').value).toBe('scratch');
  });

  it('copies the displayed context from a history result', async () => {
    const result = { ...hit, matched_text: 'word', snippet: 'surrounding word and context',
      snippet_match_start: 12, snippet_match_end: 16 };
    const { app } = await mount(req => req.type === 'search_history' ? { hits: [result] } : undefined);
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await Reflect.get(app, 'openList').call(app, false, true);
    el('#search').value = 'word';
    await Reflect.get(app, 'loadList').call(app, false);
    const [card] = el('#note-list').children;
    const actions = card.children.at(-1)!;
    actions.children[0].onclick!();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('surrounding word and context');
  });

  it('marks only the first input for each numeric recall, including input without beforeinput', async () => {
    const { emit, bridge } = await mount();
    for (const id of [0, 81]) {
      emit('focus-editor', id);
      if (id === 0) el('#editor').dispatchEvent(new Event('beforeinput'));
      el('#editor').dispatchEvent(new Event('input'));
      el('#editor').dispatchEvent(new Event('input'));
    }
    expect(bridge.recallTraceMark.mock.calls).toEqual([
      [0, 'editor_ready'], [0, 'first_input'], [81, 'editor_ready'], [81, 'first_input'],
    ]);
  });
});

const hit: HistoryHit = { note_id: 'A', version_id: 1, version_created_at: 1000, version_reason: 'idle',
  disappeared_at: 3000, disappeared_reason: 'quit', disappeared_before_version_id: 3, still_in_current: false,
  note_title: '', note_deleted: false, matched_text: 'a', snippet: 'a', snippet_match_start: 0, snippet_match_end: 1,
  match_start_utf16: 0, match_end_utf16: 1 };

describe('localized, bounded find', () => {
  function finder(text: string) {
    const editor = { text, getSelection: () => selection, revealRange() {},
      replaceRange(from: number, to: number, insert: string) {
        this.text = this.text.slice(0, from) + insert + this.text.slice(to); return true;
      } };
    return { editor, find: new FindReplaceController(editor, () => {}) };
  }

  it('changes every label in the existing find bar without clearing the query', () => {
    const { find } = finder('hello'), host = new Control();
    const bar = createFindBar(host as unknown as HTMLElement, find);
    const form = host.children[0];
    const [query, , close, label, prev, next, row] = form.children;
    const [replacement, replace, all] = row.children;
    expect(query.placeholder).toBe('查找');
    query.value = 'hello';
    bar.setLocale('en-US');
    const labels = [form.attributes.get('aria-label'), query.attributes.get('aria-label'), replacement.attributes.get('aria-label'),
      query.placeholder, replacement.placeholder, label.children[1].textContent, prev.textContent, next.textContent,
      replace.textContent, all.textContent, close.textContent];
    expect(labels).toEqual(['Find in note', 'Find', 'Replace with', 'Find', 'Replace with', 'Match case',
      'Previous', 'Next', 'Replace', 'Replace all', 'Close']);
    expect(labels.join('')).not.toMatch(/\p{Script=Han}/u);
    bar.setLocale('zh-CN');
    expect(query.placeholder).toBe('查找');
    expect(query.value).toBe('hello');
  });

  it('localizes dates, reasons, presence and both disappearance boundaries', () => {
    const between = disappearanceBadge(hit, 'en-US');
    expect(between).toMatch(/Disappeared between .*Saved after a pause.* and .*Before quitting/);
    expect(between).not.toMatch(/\p{Script=Han}/u);
    expect(disappearanceBadge({ ...hit, disappeared_before_version_id: null }, 'en-US')).toMatch(/^Disappeared after /);
    expect(disappearanceBadge({ ...hit, disappeared_at: null, still_in_current: true }, 'en-US')).toBe('Still present in current note');
    expect(disappearanceBadge({ ...hit, still_in_current: true }, 'en-US')).toContain('present again');
  });

  it('allocates at most 200 reading ranges and keeps the middle or final active match', async () => {
    const { MarkdownEditor } = await vi.importActual<typeof import('../src/markdown')>('../src/markdown');
    const renderer = Object.create(MarkdownEditor.prototype);
    const text = 'one two\n'.repeat(10_000);
    const leaf = { textContent: text }, node = { length: text.length };
    const createRange = vi.fn(() => ({
      startOffset: 0, selectNodeContents() {}, setStart(_node: unknown, offset: number) { this.startOffset = offset; }, setEnd() {},
    }));
    Object.assign(document, { createRange, createTreeWalker: () => ({ nextNode: () => node }) });
    vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
    const show = vi.fn();
    Object.assign(renderer, { mode: 'reading', highlights: { show },
      preview: { getElementsByClassName: () => ({ item: (i: number) => i === 0 ? leaf : null }) },
      ranges: new Map([[leaf, { start: 0, end: text.length, source: text }]]) });
    renderer.find = finder(text).find;
    const matches = renderer.find.search(' ');
    for (const index of [0, 1000, matches.length - 1]) {
      createRange.mockClear();
      renderer.paintMatches(matches, index);
      expect(createRange.mock.calls.length).toBeLessThanOrEqual(200);
      const painted = show.mock.lastCall![0] as { range: Range; active: boolean }[];
      expect(painted.filter(item => item.active).map(item => item.range.startOffset)).toEqual([matches[index].start]);
    }
  });

  it('bounds collection in 10,000 lines and replaces every occurrence as literal text', () => {
    const text = 'one two\n'.repeat(10_000);
    const { editor, find } = finder(text);
    const host = new Control();
    createFindBar(host as unknown as HTMLElement, find);
    const start = performance.now();
    const matches = find.search(' ');
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(5);
    expect(matches).toHaveLength(2000);
    expect(find.truncated).toBe(true);
    expect(host.children[0].children[1].value).toBe('1 / 2000+');
    expect(find.replaceAll('$&')).toBe(10_000);
    expect(editor.text).toBe('one$&two\n'.repeat(10_000));
    editor.text = ' '.repeat(2000);
    find.search(' ');
    expect(find.truncated).toBe(false);
  });
});
