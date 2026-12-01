import { afterEach, describe, expect, it, vi } from 'vitest';
import { collapseDiffHunks, computeInlineWordDiff, computeLineDiff } from '../src/diff';
import { HistoryPanelController, type HistoryRequest } from '../src/panels/history-panel';

describe('line diff', () => {
  it('keeps historical and current line numbers across insertions and deletions', () => {
    const result = computeLineDiff('第一行\n旧\n相同\n结尾', '开头\n第一行\n新\n相同\n结尾');
    expect(result).toEqual({
      lines: [
        { kind: 'insert', text: '开头', newLine: 1 },
        { kind: 'equal', text: '第一行', oldLine: 1, newLine: 2 },
        { kind: 'delete', text: '旧', oldLine: 2 },
        { kind: 'insert', text: '新', newLine: 3 },
        { kind: 'equal', text: '相同', oldLine: 3, newLine: 4 },
        { kind: 'equal', text: '结尾', oldLine: 4, newLine: 5 },
      ], added: 2, removed: 1, unchanged: 3, truncated: false,
    });
  });

  it('normalizes mixed CRLF, LF and CR while preserving whitespace and trailing empty lines', () => {
    const result = computeLineDiff('中文\r\n\r\n \t\rX\r\n', '中文\n\n \t\rX\n');
    expect(result.lines.map(line => line.text)).toEqual(['中文', '', ' \t', 'X', '']);
    expect(result.unchanged).toBe(5);
    expect(computeLineDiff('x', 'x\n').lines.at(-1)).toEqual({ kind: 'insert', text: '', newLine: 2 });
  });

  it('defines an empty document as zero lines', () => {
    expect(computeLineDiff('', '').lines).toEqual([]);
    expect(computeLineDiff('', '🌱').lines).toEqual([{ kind: 'insert', text: '🌱', newLine: 1 }]);
    expect(computeLineDiff('\n', '').removed).toBe(2);
  });

  it('guards the trimmed line budget including trailing empty lines', () => {
    expect(computeLineDiff('x\ny', 'x\ny', { maxLines: 2 }).unchanged).toBe(2);
    expect(computeLineDiff('x\ny\n', 'x', { maxLines: 2 }).removed).toBe(2);
    expect(computeLineDiff('x\ny\n', 'x', { maxLines: 1 }).fallbackReason).toBe('too_large');
    expect(computeLineDiff('x\n'.repeat(4000), '').truncated).toBe(true);
    expect(computeLineDiff('x'.repeat(5 * 1024 * 1024), '').fallbackReason).toBe('too_large');
  });

  it('diffs a 10k-line document and folds only the lines outside the change context', () => {
    const old = Array.from({ length: 10_000 }, (_, i) => 'line ' + i).join('\n');
    const diff = computeLineDiff(old, old.replace('line 5000', 'changed'));
    expect([diff.unchanged, diff.added, diff.removed]).toEqual([9999, 1, 1]);
    const hunks = collapseDiffHunks(diff.lines);
    expect(hunks.map(h => h.kind === 'fold' ? h.lines.length : h.kind)).toEqual([
      4997, 'equal', 'equal', 'equal', 'delete', 'insert', 'equal', 'equal', 'equal', 4996,
    ]);
    expect(hunks.flatMap(h => h.kind === 'fold' ? h.lines : [h])).toEqual(diff.lines);
    expect(collapseDiffHunks(diff.lines, 0)).toHaveLength(4);
  });

  it('highlights multiple changed characters without splitting Unicode code points', () => {
    const parts = computeInlineWordDiff('旧😀末甲', '新🙂末乙');
    expect(parts).toEqual([
      { kind: 'delete', text: '旧😀' }, { kind: 'insert', text: '新🙂' },
      { kind: 'equal', text: '末' }, { kind: 'delete', text: '甲' }, { kind: 'insert', text: '乙' },
    ]);
    expect(computeInlineWordDiff('x'.repeat(4000), 'y')).toEqual([]);
  });

  it('allows exactly the specified edit distance and rejects a larger one', () => {
    expect(computeLineDiff('a\nb', 'a\nc', { maxEditDistance: 2 }).truncated).toBe(false);
    expect(computeLineDiff('a\nb', 'a\nc', { maxEditDistance: 1 }).fallbackReason).toBe('too_large');
    expect(computeLineDiff('same', 'same', { maxEditDistance: 0 }).unchanged).toBe(1);
    expect(computeLineDiff('', 'x', { maxEditDistance: 0 }).fallbackReason).toBe('too_large');
  });

  it('checks elapsed time during the search and returns a bounded fallback', () => {
    let ticks = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ++ticks);
    try {
      const old = Array.from({ length: 500 }, (_, i) => 'old' + i).join('\n');
      expect(computeLineDiff(old, old.replaceAll('old', 'new'), { maxMs: 20 })).toEqual({
        truncated: true, fallbackReason: 'timeout', lines: [], added: 0, removed: 0, unchanged: 0,
      });
      expect(ticks).toBeGreaterThanOrEqual(20);
    } finally {
      clock.mockRestore();
    }
  });

  it('reconstructs both inputs and matches an independent LCS oracle for repeated lines', () => {
    const words = [[] as string[]];
    for (let n = 1; n <= 4; n++) {
      for (let mask = 0; mask < 2 ** n; mask++) words.push(Array.from({ length: n }, (_, i) => (mask >> i) & 1 ? 'a' : 'b'));
    }
    for (const a of words) for (const b of words) {
      const lcs = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
      for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) {
        lcs[i + 1][j + 1] = a[i] === b[j] ? 1 + lcs[i][j] : Math.max(lcs[i][j + 1], lcs[i + 1][j]);
      }
      const result = computeLineDiff(a.join('\n'), b.join('\n'), { maxMs: 1000 });
      expect(result.truncated).toBe(false);
      expect(result.unchanged).toBe(lcs[a.length][b.length]);
      const old = result.lines.filter(l => l.kind !== 'insert');
      const next = result.lines.filter(l => l.kind !== 'delete');
      expect(old.map(l => l.text)).toEqual(a);
      expect(next.map(l => l.text)).toEqual(b);
      expect(old.map(l => l.oldLine)).toEqual(a.map((_, i) => i + 1));
      expect(next.map(l => l.newLine)).toEqual(b.map((_, i) => i + 1));
    }
  });
});

// The Node test environment has no document. This double records only the DOM operations
// used by the controller and makes accidental HTML parsing a test failure.
class TestElement {
  children: TestElement[] = [];
  attrs = new Map<string, string>();
  private value = '';
  get textContent() { return this.value; }
  set textContent(value: string) { this.children = []; this.value = value; }
  disabled = false;
  onclick?: () => void;
  constructor(readonly tag: string) {}
  set innerHTML(_: string) { throw new Error('unexpected HTML parser'); }
  setAttribute(key: string, value: string) { this.attrs.set(key, value); }
  append(...els: TestElement[]) { this.children.push(...els); }
  replaceChildren(...els: TestElement[]) { this.value = ''; this.children = els; }
  querySelectorAll(tag: string): TestElement[] {
    return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]);
  }
  get text(): string { return this.textContent + this.children.map(child => child.text).join(''); }
}

const element = (tag: string) => new TestElement(tag);
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function panelFixture(locale?: 'en-US' | 'zh-CN') {
  vi.stubGlobal('document', { createElement: element, createDocumentFragment: () => element('fragment') });
  const root = element('main');
  const requests: HistoryRequest[] = [];
  const copyText = vi.fn(async (_s: string) => {});
  const onRestored = vi.fn();
  const full = '旧版本\r\n' + '中'.repeat(140) + '\n<img src=x onerror=alert(1)>';
  const base = { id: 'n', revision: 7, content: '冻结基线' };
  const version = { id: 2, note_id: 'n', content: full, created_at: 99, reason: 'import' };
  const slow = deferred<typeof version>();
  const commit = deferred<typeof base>();
  const data = async <T>(request: HistoryRequest): Promise<T> => {
    requests.push(request);
    switch (request.type) {
      case 'list_versions': return [version, { ...version, id: 1 }].map(v => ({ ...v, content: v.content.slice(0, 120) })) as T;
      case 'get_version': return (request.version_id === 1 ? await slow.promise : version) as T;
      default: return await commit.promise as T;
    }
  };
  const panel = new HistoryPanelController(root as unknown as HTMLElement, { data, copyText, onRestored, locale });
  function click(label: string) {
    const target = root.querySelectorAll('button').find(b => b.textContent === label);
    expect(target?.disabled).toBe(false);
    target!.onclick!();
  }
  return { root, panel, click, full, base, version, slow, commit, requests, copyText, onRestored };
}

describe('history panel controller', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows the complete original and formats the version date in the requested language', async () => {
    const f = panelFixture('en-US');
    f.version.content = 'historical text\r\n'.repeat(4000);
    await f.panel.open(f.base);
    const row = f.root.querySelectorAll('button')[0];
    expect(row.textContent).toContain(new Date(f.version.created_at).toLocaleString('en-US'));
    row.onclick!();
    await tick();
    expect(f.root.text).toContain('Showing the original text');
    expect(f.root.querySelectorAll('pre')[0].text).toBe(f.version.content);
    expect(f.root.text).not.toMatch(/\p{Script=Han}/u);
  });

  it('expands a folded interval and renders only the changed characters as marks', async () => {
    const f = panelFixture('en-US');
    f.version.content = Array.from({ length: 12 }, (_, i) => 'line ' + i).join('\n');
    f.base.content = f.version.content.replace('line 8', 'line <');
    await f.panel.open(f.base);
    f.root.querySelectorAll('button')[0].onclick!();
    await tick();
    const view = f.root.querySelectorAll('pre')[0];
    expect(view.querySelectorAll('mark').map(mark => mark.text)).toEqual(['8', '<']);
    expect(view.text).not.toContain('line 0');
    f.click('Show 5 unchanged lines');
    expect(view.text).toContain('line 0');
    expect(view.querySelectorAll('button')).toHaveLength(0);
  });

  it('freezes the baseline, ignores stale snapshots and copies the complete raw text', async () => {
    const f = panelFixture();
    await f.panel.open(f.base);
    f.base.content = '后来改了';
    f.base.revision++;
    const [fast, slow] = f.root.querySelectorAll('button');
    slow.onclick!(); fast.onclick!();
    await tick();
    f.slow.resolve({ ...f.version, id: 1, content: '迟到' });
    await tick();
    expect(f.root.text).toContain('冻结基线');
    expect(f.root.text).toContain('当前修订 7');
    expect(f.root.text).not.toContain('迟到');
    expect(f.root.querySelectorAll('pre')[0].text).toContain('<img src=x onerror=alert(1)>');
    f.click('原文');
    expect(f.root.querySelectorAll('pre')[0].text).toBe(f.full);
    f.click('复制版本文字');
    await tick();
    expect(f.copyText).toHaveBeenCalledExactlyOnceWith(f.full);
    f.click('差异');
    f.click('恢复到当前便签');
    expect(f.requests.at(-1)).toEqual({ type: 'restore_version', id: 'n', expected_revision: 7, version_id: 2 });
    f.commit.resolve(f.base);
    await tick();
    expect(f.onRestored).toHaveBeenCalledExactlyOnceWith(f.base, 'current');
  });

  it('delivers a committed restore-as-new once even if another panel opens during the write', async () => {
    const f = panelFixture();
    await f.panel.open(f.base);
    f.root.querySelectorAll('button')[0].onclick!();
    await tick();
    const newButton = f.root.querySelectorAll('button').find(b => b.textContent === '恢复为新便签')!;
    newButton.onclick!(); newButton.onclick!();
    expect(f.requests.filter(r => r.type === 'restore_version_as_new_note')).toEqual([
      { type: 'restore_version_as_new_note', id: 'n', version_id: 2 },
    ]);
    f.panel.close();
    await f.panel.open({ ...f.base, id: 'different' });
    const restored = { ...f.base, id: 'brand-new' };
    f.commit.resolve(restored);
    await tick();
    expect(f.onRestored).toHaveBeenCalledExactlyOnceWith(restored, 'new');
    expect(f.root.text).toContain('选择一个版本');
  });
});
