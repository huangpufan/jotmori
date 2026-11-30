// A specification in whole-document snapshots and UTF-16 units. No production imports.
export type Direction = 'none' | 'forward' | 'backward';
export type Range = { start: number; end: number; direction: Direction };
export type Frame = { text: string; selection: Range };
export type Durable = Frame & { revision: number };
export const caret = (at: number): Range => ({ start: at, end: at, direction: 'none' });
export const initial = (id: string): Durable => ({ text: '# ' + id + '\r\n', selection: caret(0), revision: 0 });

export const releaseSeeds = [0x51a7e001, 0xc0ffee02, 0xdecaf003, 0xbadc0d04];
export function random(seed: number) {
  let state = seed >>> 0;
  return (length: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let word = Math.imul(state ^ (state >>> 15), state | 1);
    word ^= word + Math.imul(word ^ (word >>> 7), word | 61);
    return Math.floor((((word ^ (word >>> 14)) >>> 0) / 0x100000000) * length);
  };
}

type Entry = { before: Frame; after: Frame };
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export class ExpectedNote {
  frame: Frame;
  revision: number;
  acknowledged: number;
  past: Entry[] = [];
  future: Entry[] = [];
  constructor(saved: Durable) {
    this.frame = { text: saved.text, selection: { ...saved.selection, direction: 'none' } };
    this.revision = this.acknowledged = saved.revision;
  }
  get saved() { return this.revision === this.acknowledged; }

  put(after: Frame, merge = false) {
    const before = this.frame;
    this.frame = after;
    if (before.text === after.text) return;
    this.revision++;
    if (merge) this.past[this.past.length - 1].after = after;
    else this.past.push({ before, after });
    this.future = [];
  }

  replace(value: string, deletion?: 'back' | 'forward', merge = false) {
    let { start, end } = this.frame.selection;
    if (start === end && deletion) {
      const unit = deletion === 'back' ? start - 1 : start;
      for (const { index, segment } of graphemes.segment(this.frame.text)) {
        if (index <= unit && unit < index + segment.length) {
          start = index;
          end = index + segment.length;
          break;
        }
      }
    }
    // The slice bounds count UTF-16 units, even inside a surrogate pair or CRLF.
    const units = this.frame.text.split('');
    units.splice(start, end - start, value);
    this.put({ text: units.join(''), selection: caret(start + value.length) }, merge);
  }

  travel(redo: boolean) {
    const entry = (redo ? this.future : this.past).pop();
    if (!entry) return;
    (redo ? this.past : this.future).push(entry);
    this.frame = redo ? entry.after : entry.before;
    this.revision++;
  }

  select(selection: Range) { this.frame = { ...this.frame, selection }; }
  receipt(): Durable {
    return { ...this.frame, selection: { ...this.frame.selection, direction: 'none' }, revision: this.revision };
  }
}

export class Oracle {
  active = 'A';
  private notes = new Map<string, ExpectedNote>();
  readonly disk = new Map<string, Durable>();

  get(id = this.active) {
    let note = this.notes.get(id);
    if (!note) {
      note = new ExpectedNote(this.disk.get(id) ?? initial(id));
      this.notes.set(id, note);
    }
    return note;
  }
  commit(id: string, request: Durable) {
    if (request.revision >= (this.disk.get(id)?.revision ?? 0)) {
      this.disk.set(id, request);
      return true;
    }
    return false;
  }
  acknowledge(id: string, revision: number) {
    const note = this.get(id);
    note.acknowledged = Math.max(note.acknowledged, revision);
  }
  crash() { this.notes.clear(); }
}

export type Action =
  | { kind: 'select'; range: Range }
  | { kind: 'insert' | 'paste' | 'imeCommit'; value: string }
  | { kind: 'back' | 'forward' | 'files' | 'imeCancel' | 'group' | 'undo' | 'redo' | 'retry' | 'crash' | 'restore' | 'reverseAcks' | 'cachePressure' }
  | { kind: 'switch'; id: string }
  | { kind: 'race'; ids: [string, string, string] }
  | { kind: 'settle'; index: number; fail: boolean };

export function generate(pick: (n: number) => number, model: Oracle, pending: number): Action {
  const n = model.get().frame.text.length;
  const pieces = ['a', '税', '📝', '👨‍👩‍👧‍👦', '# ', '- [ ] ', '**', '```', '\r\n', '\n', '\r', 'e\u0301'];
  const value = () => pieces[pick(pieces.length)];
  const id = () => 'n' + pick(12);
  switch (pick(32)) {
    case 0: case 1: case 2: case 3: {
      const a = pick(n + 1), b = pick(3) ? pick(n + 1) : a;
      return { kind: 'select', range: { start: Math.min(a, b), end: Math.max(a, b),
        direction: (['none', 'forward', 'backward'] as const)[pick(3)] } };
    }
    case 4: case 5: return { kind: 'back' };
    case 6: case 7: return { kind: 'forward' };
    case 8: return { kind: 'files' };
    case 9: return { kind: 'imeCancel' };
    case 10: return { kind: 'imeCommit', value: value() };
    case 11: case 12: return { kind: 'paste', value: value() + value() };
    case 13: case 14: return { kind: 'undo' };
    case 15: case 16: return { kind: 'redo' };
    case 17: case 18: return { kind: 'switch', id: id() };
    case 19: return { kind: 'race', ids: [id(), id(), id()] };
    case 20: return { kind: pick(2) ? 'group' : 'reverseAcks' };
    case 21: return { kind: 'retry' };
    case 22: return pick(8) ? { kind: 'restore' } : { kind: 'crash' };
    case 23: case 24: case 25: case 26: case 27:
      return { kind: 'settle', index: pick(Math.max(1, pending)), fail: !pick(4) };
    default: return { kind: 'insert', value: value() };
  }
}
