import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditHistory, type EditorState } from '../src/history';
import { NoteSession } from '../src/session';
import { SessionCache } from '../src/session-cache';
import { countCodePoints, selectionCodePoints, TextMetricsCache } from '../src/text-metrics';
import type { Data, Note, Request } from '../src/types';

const noop = () => {};
const state = (text: string): EditorState => ({
  text, selection: { start: text.length, end: text.length, direction: 'none' },
});
function note(id: string, content = ''): Note {
  return { id, content, revision: 0, updated_at: 0, deleted_at: null, selection_start: 0, selection_end: 0 };
}
function bridge() {
  const calls: Request[] = [];
  const data: Data = async <T>(request: Request) => {
    calls.push(request);
    return (request.type === 'save_note' ? { revision: request.revision, committed: true } : null) as T;
  };
  return { data, calls };
}
function edit(session: NoteSession, text: string) {
  const next = state(text);
  const delta = session.history.record(session.state, next);
  session.edit(text, next.selection, delta);
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('session retention and lifecycle writes', () => {
  it('visits 1,000 clean notes within both limits and hides without any RPC', async () => {
    const maxBytes = 4096, maxCleanSessions = 5;
    const cache = new SessionCache({ maxBytes, maxCleanSessions });
    const { data, calls } = bridge();
    const flush = vi.spyOn(NoteSession.prototype, 'flush');
    for (let i = 0; i < 1000; i++) {
      cache.getOrCreate(note(String(i), '字'.repeat(i % 400)), data, noop);
      expect(cache.size).toBeLessThanOrEqual(maxCleanSessions);
      expect(cache.estimatedBytes).toBeLessThanOrEqual(maxBytes);
    }
    expect(cache.dirtyCount).toBe(0);
    expect(await cache.checkpointDirty('hide')).toBe(0);
    expect(flush).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('retains a dirty note across 500 visits and checkpoints just that note once', async () => {
    const cache = new SessionCache({ maxCleanSessions: 2, maxBytes: 1200 });
    const { data, calls } = bridge();
    const dirty = cache.getOrCreate(note('dirty'), data, noop);
    edit(dirty, 'unsnapshotted');
    await dirty.flush();
    expect(dirty.saved).toBe(true);
    calls.length = 0;
    for (let i = 0; i < 500; i++) cache.getOrCreate(note(String(i)), data, noop);
    expect(cache.get('dirty')).toBe(dirty);
    expect(cache.dirtyCount).toBe(1);
    expect(await cache.checkpointDirty('hide')).toBe(1);
    expect(await cache.checkpointDirty('hide')).toBe(0);
    expect(calls.map(r => [r.type, 'id' in r && r.id])).toEqual([
      ['save_selection', 'dirty'], ['snapshot', 'dirty'],
    ]);
  });

  it('rehydrates undo from a matching revision after body eviction and 500 visits', async () => {
    const cache = new SessionCache({ maxCleanSessions: 1 });
    const { data } = bridge();
    const first = cache.getOrCreate(note('edited', 'original'), data, noop);
    edit(first, 'revised');
    await first.checkpoint('switch');
    const disk = { ...first.note };
    for (let i = 0; i < 500; i++) cache.getOrCreate(note(String(i)), data, noop);
    expect(cache.get(disk.id)).toBeUndefined();
    const reopened = cache.getOrCreate(disk, data, noop);
    expect(reopened).not.toBe(first);
    expect(reopened.history.canUndo).toBe(true);
    expect(reopened.history.undo(reopened.state)?.text).toBe('original');
  });

  it('uses recency within a tier, prefers history-free victims, and pins the active session', () => {
    const cache = new SessionCache({ maxCleanSessions: 4 });
    const { data } = bridge();
    const visit = (id: string) => cache.getOrCreate(note(id), data, noop);
    const active = visit('active');
    cache.setActive('active');
    const withRedo = visit('redo');
    withRedo.history.record(state(''), state('a'));
    withRedo.history.undo(state('a'));
    visit('old'); visit('new');
    cache.touch('old');
    visit('next');
    expect(cache.get('new')).toBeUndefined();
    expect(cache.get('redo')?.history.canRedo).toBe(true);
    expect(cache.get('active')).toBe(active);
    expect(cache.get('old')).toBeDefined();
  });

  it.each([
    { maxPreservedHistories: 1 },
    { maxPreservedHistoryBytes: 130 },
    { maxBytes: 514 + 130 },
  ])('bounds detached histories by %j and counts them in the total', options => {
    const cache = new SessionCache({ maxCleanSessions: 1, ...options });
    const { data } = bridge();
    for (const id of ['a', 'b']) {
      const session = cache.getOrCreate(note(id, 'x'), data, noop);
      session.history.record(state(''), session.state);
    }
    const body = cache.getOrCreate(note('c', 'x'), data, noop);
    expect(cache.estimatedBytes).toBe(body.estimatedBytes + 130);
    expect(cache.getOrCreate(note('a', 'x'), data, noop).hasHistory).toBe(false);
    expect(cache.getOrCreate(note('b', 'x'), data, noop).history.undo(state('x'))?.text).toBe('');
  });

  it('discards detached histories on revision mismatch and explicit deletion', () => {
    const cache = new SessionCache({ maxCleanSessions: 1 });
    const { data } = bridge();
    for (const id of ['changed', 'removed']) {
      const session = cache.getOrCreate(note(id, 'x'), data, noop);
      session.history.record(state(''), session.state);
    }
    cache.getOrCreate(note('other'), data, noop);
    cache.delete('removed');
    expect(cache.getOrCreate({ ...note('changed', 'y'), revision: 1 }, data, noop).hasHistory).toBe(false);
    expect(cache.getOrCreate(note('removed', 'x'), data, noop).hasHistory).toBe(false);
  });

  it('skips deleted sessions and cancels scheduled writes on removal', async () => {
    vi.useFakeTimers();
    const cache = new SessionCache();
    const { data, calls } = bridge();
    let finish!: () => void;
    const writing = new Promise<void>(resolve => { finish = resolve; });
    const delayed: Data = async <T>(request: Request) => {
      const ack = data<T>(request);
      if (request.type === 'save_note') await writing;
      return ack;
    };
    const deleted = cache.getOrCreate(note('deleted'), delayed, noop);
    edit(deleted, 'x');
    deleted.note.deleted_at = 1;
    expect(await cache.checkpointDirty('hide')).toBe(0);
    await vi.advanceTimersByTimeAsync(2000); // Idle snapshot is now waiting for the save.
    cache.delete('deleted');
    finish();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls.map(r => r.type)).toEqual(['save_note']);
  });
});

describe('checkpoint revision tracking', () => {
  it.each(['idle', 'switch'])('keeps an edit made during a %s snapshot dirty until the next snapshot', async reason => {
    vi.useFakeTimers();
    let finish!: () => void;
    let started!: () => void;
    let delayFirstSnapshot = true;
    const snapshotStarted = new Promise<void>(resolve => { started = resolve; });
    const { data } = bridge();
    const delayed: Data = async request => {
      if (request.type === 'snapshot' && request.reason === reason && delayFirstSnapshot) {
        delayFirstSnapshot = false;
        started();
        await new Promise<void>(resolve => { finish = resolve; });
      }
      return data(request);
    };
    const session = new NoteSession(note('n'), delayed, noop);
    session.edit('a', state('a').selection);
    const checkpoint = reason === 'idle' ? vi.advanceTimersByTimeAsync(2000) : session.checkpoint(reason);
    await snapshotStarted;
    session.edit('b', state('b').selection);
    finish();
    await checkpoint;
    await session.flush();
    expect(session.needsCheckpoint).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(session.needsCheckpoint).toBe(false);
    session.acceptRestored({ ...session.note, content: '🚀', revision: 3 });
    expect(session.needsCheckpoint).toBe(true);
    expect(session.codePointCount).toBe(1);
    await session.checkpoint('hide');
    expect(session.needsCheckpoint).toBe(false);
  });

  it('pins pending writes and snapshot failures until a successful retry', async () => {
    let finish!: () => void;
    const write = new Promise<void>(resolve => { finish = resolve; });
    const { data } = bridge();
    const delayed: Data = async request => {
      if (request.type === 'save_note') await write;
      if (request.type === 'snapshot' && request.reason === 'fail') throw Error('disk full');
      return data(request);
    };
    const cache = new SessionCache({ maxCleanSessions: 1 });
    const session = cache.getOrCreate(note('n'), delayed, noop);
    const pending = session.submit();
    expect(session.saved && session.hasPendingWrites && session.needsCheckpoint).toBe(true);
    cache.getOrCreate(note('other'), delayed, noop);
    expect(cache.get('n')).toBe(session);
    finish(); await pending;
    await expect(session.checkpoint('fail')).rejects.toThrow('disk full');
    cache.getOrCreate(note('other2'), delayed, noop);
    expect(cache.get('n')).toBe(session);
    expect(await cache.checkpointDirty('retry')).toBe(1);
    expect(session.needsCheckpoint).toBe(false);
  });
});

describe('bounded edit history', () => {
  it.each([{ maxBytes: 260 }, { maxEntries: 2 }])('trims oldest edits by %j and round-trips the remaining states', limits => {
    const h = new EditHistory(limits);
    h.record(state(''), state('a')); h.record(state('a'), state('ab')); h.record(state('ab'), state('abc'));
    expect(h.entryCount).toBe(2);
    expect(h.estimatedBytes).toBe(260);
    expect(h.undo(state('abc'))).toEqual(state('ab'));
    expect(h.undo(state('ab'))).toEqual(state('a'));
    expect(h.undo(state('a'))).toBeNull();
    expect(h.estimatedBytes).toBe(260);
    expect(h.redo(state('a'))).toEqual(state('ab'));
    expect(h.redo(state('ab'))).toEqual(state('abc'));
    expect(h.entryCount).toBe(2);
  });

  it('charges merged entries once, frees the redo branch and retains an oversized latest edit', () => {
    const h = new EditHistory({ maxBytes: 262 });
    h.record(state(''), state('a'));
    h.record(state('a'), state('ab'), 'insertText', 1);
    h.record(state('ab'), state('abc'), 'insertText', 2);
    expect(h.estimatedBytes).toBe(262);
    h.record(state('abc'), state('abcd'), 'insertText', 3);
    expect(h.estimatedBytes).toBe(134);
    expect(h.undo(state('abcd'))).toEqual(state('a'));
    const large = state('📝'.repeat(1000));
    h.record(state('a'), large);
    expect(h.canRedo).toBe(false);
    expect(h.entryCount).toBe(1);
    expect(h.estimatedBytes).toBe(128 + 2 * (1 + large.text.length));
    expect(h.undo(large)).toEqual(state('a'));
    expect(h.redo(state('a'))).toEqual(large);
  });
});

describe('code-point metrics', () => {
  const samples = ['', 'hello', '漢字', '📝🚀👨‍👩‍👧‍👦', '\ud800A\udfff', '\r\n'];
  it('counts every selection in both directions, including half of a pair', () => {
    const cache = new TextMetricsCache();
    for (const text of samples) {
      expect(cache.count(text)).toBe(Array.from(text).length);
      for (let start = 0; start <= text.length; start++) {
        for (let end = start; end <= text.length; end++) {
          const expected = Array.from(text.slice(start, end)).length;
          expect(countCodePoints(text, start, end)).toBe(expected);
          expect(selectionCodePoints(text, end, start)).toBe(expected);
          expect(cache.selectionCodePoints(text, start, end)).toBe(expected);
        }
      }
    }
  });

  it('counts replacements across every surrogate seam with and without the edit offset', () => {
    const cache = new TextMetricsCache();
    const text = 'x📝\ud800q\udfff🚀';
    for (let at = 0; at <= text.length; at++) {
      for (let end = at; end <= text.length; end++) {
        for (const inserted of [...samples, '\udfff\ud800']) {
          const removed = text.slice(at, end);
          const next = text.slice(0, at) + inserted + text.slice(end);
          for (const offset of [at, undefined]) {
            cache.set(text);
            expect(cache.updateDelta(next, removed, inserted, offset)).toBe(Array.from(next).length);
            expect(cache.count(next)).toBe(Array.from(next).length);
          }
        }
      }
    }
  });

  it('keeps session counts current on selection changes, delta edits and ordinary edits', async () => {
    const session = new NoteSession(note('n', '📝'), bridge().data, noop);
    session.edit('📝', state('📝').selection);
    expect(session.needsCheckpoint).toBe(false);
    edit(session, '\ud83dx\udcdd');
    expect(session.codePointCount).toBe(3);
    session.edit('A🚀', state('A🚀').selection);
    expect(session.codePointCount).toBe(2);
    await session.checkpoint('hide');
  });

  it('counts 1,000 middle edits on a 1 MiB UTF-16 note within 250 ms', () => {
    const cache = new TextMetricsCache();
    const side = '字'.repeat(262143);
    const whole = side + '📝' + side;
    const split = side + '\ud83dx\udcdd' + side;
    const at = side.length + 1;
    const expected = Array.from(whole).length;
    const expectedSplit = Array.from(split).length;
    expect(cache.set(whole)).toBe(expected);
    // Reuse prepared input strings to measure the counter independently of editor string construction.
    const start = performance.now();
    let sum = 0;
    for (let i = 0; i < 500; i++) {
      sum += cache.updateDelta(split, '', 'x', at);
      sum += cache.updateDelta(whole, 'x', '', at);
    }
    const elapsed = performance.now() - start;
    expect(sum).toBe(500 * (expectedSplit + expected));
    expect(cache.count(whole)).toBe(expected);
    expect(elapsed).toBeLessThan(250);
  });
});
