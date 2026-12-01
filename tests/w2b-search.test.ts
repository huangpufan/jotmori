import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette, CommandRegistry } from '../src/search/commands';
import { disappearanceBadge, renderHighlightedSnippet, resolveSearchSelection, SearchPaletteController } from '../src/search/palette';
import type { HistoryHit, SearchHit, SearchPaletteActions } from '../src/search/types';

// Vitest runs in Node. This small event/DOM spy records the nodes and actions
// emitted by the controller, without launching a browser or a desktop bridge.
class TestNode extends EventTarget {
  children: (TestNode | string)[] = [];
  attributes = new Map<string, string>();
  className = '';
  style = {};
  classList = { add: vi.fn(), remove: vi.fn() };
  disabled = false;
  open = false;
  value = '';
  focus = vi.fn();
  scrollIntoView = vi.fn();
  constructor(readonly tagName: string) { super(); }
  get textContent(): string { return this.children.map(n => typeof n === 'string' ? n : n.textContent).join(''); }
  set textContent(s: string) { this.children = [s]; }
  append(...nodes: (TestNode | string)[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: (TestNode | string)[]) { this.children = nodes; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  remove() {}
  find(predicate: (node: TestNode) => boolean): TestNode | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) {
      if (typeof child === 'string') continue;
      const found = child.find(predicate);
      if (found) return found;
    }
  }
  querySelector(tag: string) { return this.find(el => el.tagName === tag); }
}

class TestDocument extends TestNode {
  constructor() { super('document'); }
  createElement(tag: string) { return new TestNode(tag); }
  createDocumentFragment() { return new TestNode('fragment'); }
}

const note = (id: string): SearchHit => ({
  id, revision: 17, starred: false, tags: ['工作'], display_title: id, display_preview: 'note',
  match_start_utf16: 7, match_end_utf16: 9, snippet: '…📝发票', snippet_match_start: 3, snippet_match_end: 5,
});

const historical: HistoryHit = {
  ...note('v2'), note_id: 'a', note_title: '账本', note_deleted: false, version_id: 2, version_created_at: 1000,
  version_reason: 'idle', disappeared_before_version_id: 3, disappeared_at: 9000, disappeared_reason: 'interval',
  still_in_current: false, matched_text: '发票',
};

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

describe('UTF-16 match coordinates', () => {
  const hit = { revision: 2, query: 'x📝', match_start_utf16: 9, match_end_utf16: 12 };
  it('uses the exact offsets when the revision matches', () => {
    expect(resolveSearchSelection('x📝......X📝', hit, 2)).toEqual({ start: 9, end: 12 });
  });
  it.each([
    ['İ🧾X📝text', 'x📝', 3, 6],
    ['İ🧾X📝text', 'i\u0307', 0, 1],
    ['税 ς终', 'Σ终', 2, 4],
    ['已删', '发票', 0, 0],
    ['start', '', 0, 0],
  ] as const)('re-finds %s / %s after an edit', (text, query, start, end) => {
    expect(resolveSearchSelection(text, { ...hit, query }, 3)).toEqual({ start, end });
  });
});

describe('palette actions', () => {
  let doc: TestDocument;
  let actions: SearchPaletteActions;
  const root = () => doc as unknown as HTMLElement;
  const get = (tag: string) => doc.querySelector(tag)!;
  const getButton = (label: string) => doc.find(el => el.tagName === 'button' && el.textContent === label)!;
  const type = (value: string) => {
    const input = get('input');
    input.value = value;
    input.dispatchEvent(new Event('input'));
  };
  const key = (name: string, receiver = get('dialog'), target = get('input'), flags = {}) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: name, ...flags });
    Object.defineProperty(event, 'target', { value: target });
    receiver.dispatchEvent(event);
    return event;
  };
  const flush = () => new Promise<void>(resolve => queueMicrotask(resolve));
  beforeEach(() => {
    doc = new TestDocument();
    vi.stubGlobal('document', doc);
    actions = {
      searchNotes: vi.fn().mockResolvedValue([note('a'), note('b')]),
      listTags: vi.fn().mockResolvedValue([{ tag: '工作', count: 2 }]),
      searchHistory: vi.fn().mockResolvedValue({ hits: [historical], scanned_versions: 4, cancelled: false }),
      onJumpToNote: vi.fn(), onCopySnippet: vi.fn(), onRestoreAsNew: vi.fn(),
    };
  });
  afterEach(() => vi.unstubAllGlobals());

  it('uses text nodes for markup-shaped input and highlights a whole emoji', () => {
    const text = '<b>📝</b><img src=x>';
    const fragment = renderHighlightedSnippet(text, 3, 5) as unknown as TestNode;
    expect(fragment.textContent).toBe(text);
    expect(fragment.querySelector('mark')?.textContent).toBe('📝');
    expect(fragment.querySelector('img')).toBeUndefined();
    expect(fragment.querySelector('b')).toBeUndefined();
    expect(renderHighlightedSnippet('safe', 5, 8).textContent).toBe('safe');
  });

  it('toggles star and tag filters and jumps with the selected raw source range', async () => {
    new SearchPaletteController(root(), actions).open({ query: '发票' });
    await flush();
    getButton('仅星标').click();
    getButton('#工作 (2)').click();
    await flush();
    expect(actions.searchNotes).toHaveBeenLastCalledWith({
      query: '发票', deleted: false, tag: '工作', starred_only: true, limit: 20,
    }, expect.any(AbortSignal));
    key('ArrowDown');
    key('ArrowUp');
    key('ArrowUp');
    key('Enter', get('dialog'), get('input'), { isComposing: true });
    expect(actions.onJumpToNote).not.toHaveBeenCalled();
    key('Enter');
    expect(actions.onJumpToNote).toHaveBeenCalledExactlyOnceWith({
      noteId: 'b', expectedRevision: 17, selection: { start: 7, end: 9 }, query: '发票',
    });
    await flush();
    expect(get('dialog').open).toBe(false);
  });

  it('opens history from zero results and guards both recovery actions', async () => {
    vi.mocked(actions.searchNotes).mockResolvedValue([]);
    const restore = deferred<void>();
    vi.mocked(actions.onRestoreAsNew).mockReturnValue(restore.promise);
    new SearchPaletteController(root(), actions).open({ query: '发票' });
    await flush();
    expect(getButton('没找到？搜索历史版本（找回删掉的句子）')).toBeDefined();
    key('Enter');
    await flush();
    expect(actions.searchHistory).toHaveBeenCalledWith('发票', 20, expect.any(AbortSignal));
    expect(get('mark').textContent).toBe('发票');
    expect(doc.textContent).toContain('（停笔保存） 与');
    expect(doc.textContent).toContain('（编辑中保存） 之间消失');
    getButton('仅复制片段').click();
    await flush();
    expect(actions.onCopySnippet).toHaveBeenCalledExactlyOnceWith('…📝发票');
    const restoreButton = getButton('恢复为新便签');
    restoreButton.click();
    restoreButton.click();
    expect(actions.onRestoreAsNew).toHaveBeenCalledExactlyOnceWith(historical);
    restore.resolve();
    await flush();
    expect(get('dialog').open).toBe(false);
  });

  it('cancels superseded history requests and ignores late results after switching and closing', async () => {
    const pending = deferred<{ hits: HistoryHit[]; cancelled: boolean; scanned_versions: number }>();
    vi.mocked(actions.searchHistory).mockReturnValue(pending.promise);
    new SearchPaletteController(root(), actions).open({ mode: 'history' });
    expect(actions.searchHistory).not.toHaveBeenCalled();
    type('发');
    const first = vi.mocked(actions.searchHistory).mock.calls[0][2];
    type('发票');
    expect(first.aborted).toBe(true);
    getButton('搜索历史版本').click();
    await flush();
    const regular = vi.mocked(actions.searchNotes).mock.calls[0][1];
    key('Escape');
    expect(regular.aborted).toBe(true);
    pending.resolve({ hits: [historical], scanned_versions: 4, cancelled: true });
    await flush();
    expect(doc.textContent).not.toContain('账本');
    expect(get('dialog').open).toBe(false);
  });

  it('distinguishes a retained sentence from one that reappeared', () => {
    expect(disappearanceBadge({ ...historical, disappeared_at: null, still_in_current: true })).toContain('仍有');
    expect(disappearanceBadge({ ...historical, still_in_current: true })).toContain('重新出现');
  });

  it('lists all 22 semantic commands and searches both locales, aliases and shortcuts', async () => {
    const ids = ['note.new','note.search','note.searchHistory','note.toggleStar','note.find','note.replace','note.toggleMode',
      'note.history','note.trash','note.exportMarkdown','note.exportZip','note.backup','note.import','app.settings',
      'app.togglePin','app.captureClipboard','app.zoomIn','app.zoomOut','app.zoomReset','app.toggleLocale','app.hide','app.quit'] as const;
    const run = vi.fn();
    const registry = new CommandRegistry(Object.fromEntries(ids.map(id => [id, run])));
    expect(registry.search().map(c => c.id)).toEqual(ids);
    for (const [query, expected] of [['CTRL + N', 'note.new'], ['偏好', 'app.settings'],
      ['deleted sentences','note.searchHistory'], ['固定窗口', 'app.togglePin'], ['恢复默认字号','app.zoomReset']]) {
      expect(registry.search(query, 'en').map(c => c.id)).toContain(expected);
    }
    expect(registry.search('新建', 'en')[0]).toMatchObject({ label: 'New note', subtitle: '新建便签' });
    await registry.execute('app.quit');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('leaves a reserved chord with its owner and restores focus on dismissal', () => {
    let available = false;
    const closed = vi.fn();
    const palette = new CommandPalette(root(), new CommandRegistry(), 'en', undefined, () => available, closed);
    expect(key('P', doc, doc, { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    palette.open();
    expect(palette.isOpen()).toBe(false);
    available = true;
    palette.open();
    expect(palette.isOpen()).toBe(true);
    key('Escape');
    expect(closed).toHaveBeenCalledOnce();
    palette.destroy();
  });

  it('claims Ctrl+Shift+P, navigates commands, executes once and releases the shortcut on destroy', () => {
    const create = vi.fn(), find = vi.fn();
    const palette = new CommandPalette(root(), new CommandRegistry({ 'note.new': create, 'note.find': find }));
    expect(key('p', doc, doc, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(key('P', doc, doc, { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    type('note');
    key('ArrowUp');
    key('Enter');
    expect(find).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    palette.open('en');
    key('Escape');
    expect(get('dialog').open).toBe(false);
    palette.destroy();
    expect(key('P', doc, doc, { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
  });
});
