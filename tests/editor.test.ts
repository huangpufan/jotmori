import { describe, it, expect, vi, afterEach } from 'vitest';
import { EditHistory, type EditorState } from '../src/history';
import { NoteSession } from '../src/session';
import type { Data, Note, Request } from '../src/types';
const state = (text: string, start = text.length, end = start): EditorState => ({ text, selection: { start, end, direction: 'none' } });
const note: Note = { id: 'note', content: '', revision: 0, updated_at: 0, deleted_at: null, selection_start: 0, selection_end: 0 };
afterEach(() => vi.useRealTimers());
describe('editing history', () => {
  it('merges adjacent typing, preserves the selected text for paste undo, and clears the redo branch', () => {
    const h = new EditHistory(); h.record(state(''), state('a'), 'insertText', 1); h.record(state('a'), state('ab'), 'insertText', 2);
    expect(h.undo(state('ab'))).toEqual(state('')); expect(h.redo(state(''))).toEqual(state('ab'));
    h.record(state('ab', 0, 2), state('中文粘贴'), 'insertFromPaste', 3);
    expect(h.undo(state('中文粘贴'))).toEqual(state('ab', 0, 2));
    h.record(state('ab', 0, 2), state('另一条路'), 'insertText', 4); expect(h.canRedo).toBe(false);
  });
  it('keeps Chinese composition as one action and merges backward deletion', () => {
    const h = new EditHistory(); h.record(state(''), state('中文输入'), 'composition', 1); h.breakGroup();
    h.record(state('中文输入'), state('中文输'), 'deleteContentBackward', 2); h.record(state('中文输'), state('中文'), 'deleteContentBackward', 3);
    expect(h.undo(state('中文'))).toEqual(state('中文输入')); expect(h.undo(state('中文输入'))).toEqual(state(''));
  });
  it('has independent undo histories across sessions and makes version restore undoable', () => {
    const a = new NoteSession(note, vi.fn(), () => {}); const b = new NoteSession({ ...note, id: 'b' }, vi.fn(), () => {});
    a.history.record(state(''), state('甲'), 'insertText'); b.history.record(state(''), state('乙'), 'insertText');
    expect(a.history.undo(state('甲'))?.text).toBe(''); expect(b.history.undo(state('乙'))?.text).toBe('');
    a.acceptRestored({ ...note, content: '旧版本', revision: 1 });
    expect(a.history.undo(a.state)?.text).toBe(''); expect(a.saved).toBe(true);
  });
});
describe('save acknowledgement and snapshots', () => {
  it('submits every change immediately; only the current revision can show saved', async () => {
    vi.useFakeTimers();
    const pending: { request: Request; resolve: (value: unknown) => void; reject: (e: Error) => void }[] = [];
    const data: Data = request => new Promise((resolve, reject) => pending.push({ request, resolve: resolve as (value: unknown) => void, reject }));
    const s = new NoteSession(note, data, () => {});
    s.edit('甲', state('甲').selection); s.edit('甲乙', state('甲乙').selection);
    expect(pending).toHaveLength(2); expect(s.saved).toBe(false);
    pending[0].resolve({ revision: 1, committed: true }); await vi.advanceTimersByTimeAsync(0); expect(s.saved).toBe(false);
    pending[1].reject(new Error('disk full')); await vi.advanceTimersByTimeAsync(0);
    expect(s.saved).toBe(false); expect(s.note.content).toBe('甲乙'); expect(s.error).toContain('disk full');
    const retry = s.submit(); pending[2].resolve({ revision: 2, committed: true }); await retry;
    expect(s.saved).toBe(true); expect(s.note.content).toBe('甲乙'); s.cancelTimers();
  });
  it('ignores late errors for older revisions after latest save succeeds', async () => {
    vi.useFakeTimers(); const pending: ((value: unknown) => void)[] = [];
    const s = new NoteSession(note, (() => new Promise<unknown>(resolve => pending.push(resolve))) as Data, () => {});
    s.edit('a', state('a').selection); s.edit('ab', state('ab').selection);
    pending[1]({ revision: 2, committed: true }); await vi.advanceTimersByTimeAsync(0);
    pending[0]({ revision: 2, committed: false }); await vi.advanceTimersByTimeAsync(0);
    expect(s.saved).toBe(true); expect(s.error).toBe(''); s.cancelTimers();
  });
  it('takes idle snapshots at two seconds and intermediate snapshots during continuous typing', async () => {
    vi.useFakeTimers(); const calls: Request[] = [];
    const data = (async (r: Request) => { calls.push(r); return r.type === 'save_note' ? { revision: r.revision, committed: true } : null; }) as Data;
    const s = new NoteSession(note, data, () => {});
    s.edit('a', state('a').selection); await vi.advanceTimersByTimeAsync(1999);
    expect(calls.filter(r => r.type === 'snapshot')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1); expect(calls.filter(r => r.type === 'snapshot')).toHaveLength(1);
    for (let i = 0; i < 31; i++) { s.edit(String(i), state(String(i)).selection); await vi.advanceTimersByTimeAsync(1000); }
    expect(calls.some(r => r.type === 'snapshot' && r.reason === 'interval')).toBe(true);
    s.cancelTimers();
  });
  it('blocks lifecycle checkpoints on save or snapshot failures', async () => {
    vi.useFakeTimers();
    const s = new NoteSession(note, (async () => { throw new Error('unwritable'); }) as Data, () => {});
    s.edit('still here', state('still here').selection);
    await expect(s.checkpoint('quit')).rejects.toThrow('unwritable'); expect(s.note.content).toBe('still here'); expect(s.saved).toBe(false);
    const s2 = new NoteSession(note, (async (r: Request) => { if (r.type === 'snapshot') throw new Error('history failed'); return null; }) as Data, () => {});
    await expect(s2.checkpoint('hide')).rejects.toThrow('history failed'); expect(s2.versionError).toContain('history failed');
  });
});
