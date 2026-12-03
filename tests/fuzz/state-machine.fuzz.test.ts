import assert from 'node:assert/strict';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { App } from '../../src/app';
import { MarkdownEditor } from '../../src/markdown';
import { deletionRange } from '../../src/editor/offsets';
import type { NoteSession } from '../../src/session';
import { SessionCache } from '../../src/session-cache';
import { ActiveNoteTransitionOwner } from '../../src/transition';
import type { Data, Note, Request } from '../../src/types';
import { holdouts, newestOversizedPaste } from './holdouts';
import { caret, generate, initial, Oracle, random, releaseSeeds, type Action, type Durable, type Frame } from './oracle';

function defer<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fresh(id: string): Note {
  return { id, content: '# ' + id + '\r\n', revision: 0, updated_at: 0,
    selection_start: 0, selection_end: 0, deleted_at: null };
}

// Bind the production App composition/input handlers to a Node event target.
// The surface supplies the text/selection a browser would expose during preedit.
class Control extends EventTarget {
  setAttribute() {}
  before() {}
  append() {}
}
beforeEach(() => {
  // Keep the 800 ms typing group window independent of OS scheduling.
  let tick = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => ++tick);
  vi.stubGlobal('document', Object.assign(new Control(), {
    querySelector: () => new Control(), createElement: () => new Control(),
  }));
  vi.stubGlobal('window', new Control());
  vi.stubGlobal('ResizeObserver', class { observe() {} });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function inputs(current: () => NoteSession) {
  const textarea = new Control();
  const pasteTarget = new Control();
  new MarkdownEditor(pasteTarget as unknown as HTMLTextAreaElement);
  let field: Frame;
  const app = Object.create(App.prototype);
  Object.defineProperty(app, 'current', { get: current });
  Object.assign(app, { textarea, panel: new Control(), menu: new Control(),
    readState: () => field, renderStatus() {} });
  app.bind();
  function event(type: string, frame: Frame, inputType?: string, isComposing = false) {
    field = frame;
    textarea.dispatchEvent(Object.assign(new Event(type), { inputType, isComposing }));
  }
  function acceptsPaste(types: string[], text: string) {
    const clipboardData = { types, files: { length: Number(types.includes('Files')) }, getData: () => text };
    return pasteTarget.dispatchEvent(Object.assign(new Event('paste', { cancelable: true }), { clipboardData }));
  }
  return { event, acceptsPaste };
}

type Save = Extract<Request, { type: 'save_note' }>;
class Machine {
  readonly oracle = new Oracle();
  readonly disk = new Map<string, Note>();
  readonly queue: { req: Save; ack: ReturnType<typeof defer<unknown>>; expected?: Durable }[] = [];
  readonly awaitingReply = new Set<Save>();
  cache = new SessionCache();
  session: NoteSession;
  readonly input = inputs(() => this.session);
  rpcCount = 0;
  readonly owner = new ActiveNoteTransitionOwner({
    hasCurrent: () => true, prepareOperation: async () => {}, finishOperation() {},
    onError: e => { throw e; }, onPendingLifecycle() {},
  });

  readonly data: Data = <T>(req: Request): Promise<T> => {
    this.rpcCount++;
    if (req.type === 'save_note') {
      const ack = defer<unknown>();
      this.queue.push({ req, ack });
      return ack.promise as Promise<T>;
    }
    if (req.type === 'save_selection') {
      const n = this.disk.get(req.id);
      if (n && n.revision === req.revision) Object.assign(n, { selection_start: req.selection_start, selection_end: req.selection_end });
    } else if (req.type !== 'snapshot') throw Error('unhandled RPC ' + req.type);
    return Promise.resolve(null as T);
  };
  constructor() { this.session = this.open('A'); }
  open(id: string, fetched = this.disk.get(id) ?? fresh(id)) {
    const s = this.cache.getOrCreate(fetched, this.data, () => {});
    this.cache.setActive(id);
    s.history.breakGroup();
    return s;
  }
  dispose() {
    for (const s of this.cache.values()) s.cancelTimers();
    for (const w of this.queue.splice(0)) w.ack.reject(Error('process ended'));
  }

  expected() {
    const n = this.oracle.get();
    const id = this.oracle.active;
    const pending = this.queue.some(slot => slot.req.id === id) || [...this.awaitingReply].some(req => req.id === id);
    return { id: this.oracle.active, ...n.frame, revision: n.revision, acknowledged: n.acknowledged,
      saved: n.saved, pending, undo: !!n.past.length, redo: !!n.future.length, points: Array.from(n.frame.text).length };
  }
  actual() {
    const s = this.session;
    return { id: s.note.id, ...s.state, revision: s.note.revision, acknowledged: s.acknowledged,
      saved: s.saved, pending: s.hasPendingWrites, undo: s.history.canUndo, redo: s.history.canRedo, points: s.codePointCount };
  }

  check() {
    assert.deepEqual(this.actual(), this.expected());
  }

  private fieldEdit(value: string, kind: string, deletion?: 'back' | 'forward') {
    const before = this.session.state;
    let { start, end } = before.selection;
    if (deletion && start === end) ({ start, end } = deletionRange(before.text, start, deletion === 'back'));
    this.input.event('beforeinput', before, kind);
    this.input.event('input', { text: before.text.slice(0, start) + value + before.text.slice(end),
      selection: caret(start + value.length) }, kind);
  }

  private expectWrite(start: number, shouldWrite: boolean) {
    assert.equal(this.queue.length, start + Number(shouldWrite), 'save request count');
    if (!shouldWrite) return;
    const slot = this.queue[start];
    const model = this.oracle.get();
    const snapshot = model.receipt();
    slot.expected = snapshot;
    assert.deepEqual(
      {
        type: slot.req.type, id: slot.req.id, revision: slot.req.revision,
        content: slot.req.content, selection_start: slot.req.selection_start, selection_end: slot.req.selection_end,
      },
      {
        type: 'save_note', id: this.oracle.active, revision: snapshot.revision,
        content: snapshot.text, selection_start: snapshot.selection.start, selection_end: snapshot.selection.end,
      },
    );
    assert.equal(typeof slot.req.base_revision, 'number');
    assert.equal(typeof slot.req.writer_id, 'string');
  }

  private completeIO(index: number, fail: boolean) {
    const slot = this.queue.splice(index, 1)[0];
    if (!slot) return;
    const { req, expected, ack } = slot;
    this.awaitingReply.add(req);
    if (!expected) throw new Error('an unverified request reached the disk');
    const disk = this.disk.get(req.id) ?? fresh(req.id);
    const committed = !fail && req.revision >= disk.revision;
    const expectedCommit = !fail && this.oracle.commit(req.id, expected);
    assert.equal(committed, expectedCommit);
    if (committed) {
      this.disk.set(req.id, { ...disk, content: req.content, revision: req.revision,
        selection_start: req.selection_start, selection_end: req.selection_end });
    }
    return async () => {
      if (fail) ack.reject(Error('transient I/O failure'));
      else ack.resolve({ revision: Math.max(req.revision, disk.revision), committed });
      if (expectedCommit) this.oracle.acknowledge(req.id, expected.revision);
      // Drain the save promise chain before checking even an inactive note.
      await ack.promise.catch(() => {});
      await Promise.resolve();
      this.awaitingReply.delete(req);
      const s = this.cache.get(req.id)!;
      const n = this.oracle.get(req.id);
      assert.equal(s.acknowledged, n.acknowledged);
      assert.equal(s.saved, n.saved);
      if (fail && req.revision === n.revision) assert.ok(s.error);
    };
  }

  private async navigate(ids: string[]) {
    const reads = ids.map(() => defer<Note>());
    const committed: string[] = [];
    const calls = this.rpcCount;
    const tasks = ids.map((id, i) => this.owner.transition({ kind: 'switch', noteId: id }, {
      resolve: () => reads[i].promise,
      commit: async note => { committed.push(note.id); this.session = this.open(note.id, note); },
    }));
    const newest = ids.length - 1;
    for (const i of [newest, ...ids.slice(0, -1).map((_, i) => i)]) {
      reads[i].resolve(this.disk.get(ids[i]) ?? fresh(ids[i]));
      assert.equal(await tasks[i], i === newest);
    }
    assert.deepEqual(committed, [ids[newest]]);
    assert.equal(this.rpcCount, calls);
    this.oracle.active = ids[newest];
  }

  // Start each trace with a reproducible eviction/rehydration prefix. A single
  // clean slot forces detachment even with the preferential history retention.
  private async cachePressure() {
    this.cache = new SessionCache({ maxCleanSessions: 1 });
    this.session = this.open('A');
    await this.step({ kind: 'insert', value: 'saved A' });
    await this.step({ kind: 'settle', index: 0, fail: false });
    await this.session.checkpoint('switch');
    await this.step({ kind: 'switch', id: 'dirty' });
    await this.step({ kind: 'insert', value: 'pending' });
    const dirty = this.session;
    for (let i = 0; i < 160; i++) {
      await this.step({ kind: 'switch', id: 'clean-' + i });
      assert.equal(this.cache.get('dirty'), dirty);
    }
    assert.equal(this.cache.get('A'), undefined);
    await this.step({ kind: 'settle', index: 0, fail: false });
    assert.equal(await this.cache.checkpointDirty('hide'), 1);
    const calls = this.rpcCount;
    assert.equal(await this.cache.checkpointDirty('hide'), 0);
    assert.equal(this.rpcCount, calls);
    await this.step({ kind: 'switch', id: 'A' });
    await this.step({ kind: 'undo' });
    assert.equal(this.session.note.content, fresh('A').content);
    await this.step({ kind: 'crash' });
  }

  async step(action: Action) {
    const s = this.session, n = this.oracle.get();
    const rev = n.revision, start = this.queue.length;
    switch (action.kind) {
      case 'cachePressure': await this.cachePressure(); return;
      case 'select':
        n.select(action.range); s.selection = { ...action.range }; s.history.breakGroup(); break;
      case 'back': case 'forward':
        s.history.breakGroup();
        n.replace('', action.kind);
        this.fieldEdit('', action.kind === 'back' ? 'deleteContentBackward' : 'deleteContentForward', action.kind);
        break;
      case 'insert':
        s.history.breakGroup(); n.replace(action.value); this.fieldEdit(action.value, 'insertText'); break;
      case 'group': {
        // One burst of two adjacent keystrokes after moving the cursor to the end.
        s.history.breakGroup(); s.selection = caret(s.note.content.length); n.select(caret(n.frame.text.length));
        n.replace('q'); this.fieldEdit('q', 'insertText'); this.expectWrite(start, true);
        n.replace('j', undefined, true); this.fieldEdit('j', 'insertText'); this.expectWrite(start + 1, true);
        this.check(); return;
      }
      case 'files': case 'paste': {
        const text = action.kind === 'paste' ? action.value : '';
        if (action.kind === 'paste') n.replace(text);
        const accepted = this.input.acceptsPaste(action.kind === 'files' ? ['Files'] : ['text/plain'], text);
        if (accepted) this.fieldEdit(text, 'insertFromPaste');
        assert.equal(accepted, action.kind === 'paste');
        break;
      }
      case 'imeCancel': case 'imeCommit': {
        const before = s.state, { start: from, end } = before.selection;
        const field = (value: string): Frame => ({ text: before.text.slice(0, from) + value + before.text.slice(end),
          selection: caret(from + value.length) });
        this.input.event('compositionstart', before);
        for (const preedit of ['s', 'shui']) {
          this.input.event('input', field(preedit), 'insertCompositionText', true);
          this.check();
          assert.equal(this.queue.length, start);
        }
        if (action.kind === 'imeCommit') n.replace(action.value);
        this.input.event('compositionend', action.kind === 'imeCommit' ? field(action.value) : before);
        break;
      }
      case 'undo': case 'redo': {
        n.travel(action.kind === 'redo');
        const next = action.kind === 'redo' ? s.history.redo(s.state) : s.history.undo(s.state);
        if (next) s.edit(next.text, next.selection);
        break;
      }
      case 'settle': await this.completeIO(action.index, action.fail)?.(); this.check(); return;
      case 'reverseAcks': {
        s.selection = caret(s.note.content.length); n.select(caret(n.frame.text.length));
        await this.step({ kind: 'insert', value: 'N' });
        const older = this.completeIO(start, false)!;
        await this.step({ kind: 'insert', value: '+' });
        await this.completeIO(start, false)!();
        await older();
        this.check(); return;
      }
      case 'retry':
        if (!s.hasPendingWrites && !n.saved) {
          void s.submit();
          this.expectWrite(start, true);
        }
        this.check(); return;
      case 'switch': case 'race':
        await this.navigate(action.kind === 'race' ? action.ids : [action.id]);
        this.check(); return;
      case 'restore': {
        // The mock backend restores the note's initial version as a new committed revision.
        const base = fresh(s.note.id);
        const restored = { ...base, revision: s.note.revision + 1 };
        this.disk.set(base.id, restored);
        s.acceptRestored(restored);
        const origin = initial(this.oracle.active);
        n.put({ text: origin.text, selection: origin.selection });
        n.revision = rev + 1;
        this.oracle.commit(this.oracle.active, n.receipt());
        this.oracle.acknowledge(this.oracle.active, n.revision);
        this.expectWrite(start, false); this.check(); return;
      }
      case 'crash':
        this.dispose(); this.cache = new SessionCache(); this.oracle.crash();
        for (const [id, record] of this.oracle.disk) {
          const committed = this.disk.get(id)!;
          assert.equal(committed.revision, record.revision);
          assert.equal(committed.content, record.text);
        }
        this.session = this.open(this.oracle.active); this.check(); return;
    }
    this.expectWrite(start, n.revision !== rev);
    this.check();
  }
}

async function execute(seed: number | string, count: number, next: (m: Machine, i: number) => Action) {
  const m = new Machine();
  const tail: Action[] = [];
  let step = 0;
  try {
    for (; step < count; step++) {
      const action = next(m, step);
      tail.push(action);
      if (tail.length > 20) tail.shift();
      await m.step(action);
    }
  } catch (error) {
    throw new Error(JSON.stringify({ seed, step, tail, expected: m.expected(), actual: m.actual() }), { cause: error });
  } finally { m.dispose(); }
}

const override = process.env.JOTMORI_FUZZ_SEED;
if (override !== undefined && (!/^(0x[\da-f]+|\d+)$/i.test(override) || Number(override) > 0xffffffff)) {
  throw Error('JOTMORI_FUZZ_SEED must be a decimal or hexadecimal uint32');
}
const seeds = override === undefined ? releaseSeeds : [Number(override)];
for (const seed of seeds) {
  const count = 100_000 / seeds.length;
  it('differential state machine seed=' + seed + ' steps=' + count, async () => {
    const pick = random(seed), start = performance.now();
    await execute(seed, count, (m, i) => i === 0 ? { kind: 'cachePressure' } : generate(pick, m.oracle, m.queue.length));
    console.log('fuzz seed=%d steps=%d elapsed_ms=%d', seed, count, Math.round(performance.now() - start));
  }, 30_000);
}

for (const { name, actions } of holdouts) {
  it(name, () => execute(name, actions.length, (_, i) => actions[i]));
}

it('a newest 2 MiB paste survives the default history byte cap and round-trips exactly', async () => {
  const m = new Machine();
  try {
    await m.step({ kind: 'insert', value: newestOversizedPaste.previous });
    const before = m.session.state;
    const value = newestOversizedPaste.character.repeat(newestOversizedPaste.bytes);
    await m.step({ kind: 'paste', value });
    const after = m.session.state;
    assert.equal(Buffer.byteLength(value), 2 * 1024 ** 2);
    assert.equal(m.session.history.entryCount, 1);
    assert.deepEqual(m.session.history.undo(after), before);
    assert.deepEqual(m.session.history.redo(before), after);
  } finally { m.dispose(); }
});

it('retains dirty bodies under eviction pressure and rehydrates clean undo history from the saved revision',
  () => execute('eviction', 1, () => ({ kind: 'cachePressure' })));
