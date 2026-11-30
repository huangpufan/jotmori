export interface Selection { start: number; end: number; direction: 'forward' | 'backward' | 'none' }
export interface EditorState { text: string; selection: Selection }
export interface EditDelta { at: number; removed: string; inserted: string }
interface Change extends EditDelta { before: Selection; after: Selection; kind: string; time: number }
const equal = (a: Selection, b: Selection) => a.start === b.start && a.end === b.end && a.direction === b.direction;
const entryBytes = (c: EditDelta) => (c.removed.length + c.inserted.length) * 2 + 128;

/** Store only text differences, never one whole document per keystroke. */
export class EditHistory {
  private undoStack: Change[] = [];
  private redoStack: Change[] = [];
  private boundary = true;
  // Both stacks own their entries. Moving an entry on undo/redo retains its bytes.
  private bytes = 0;
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  constructor({ maxBytes = 4 * 1024 * 1024, maxEntries = 1000 } = {}) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
  }
  get estimatedBytes() { return this.bytes; }
  get entryCount() { return this.undoStack.length + this.redoStack.length; }
  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  breakGroup() { this.boundary = true; }
  record(before: EditorState, after: EditorState, kind = 'replace', time = Date.now()) {
    if (before.text === after.text) return;
    let at = 0;
    while (at < before.text.length && at < after.text.length && before.text[at] === after.text[at]) at++;
    let endBefore = before.text.length, endAfter = after.text.length;
    while (endBefore > at && endAfter > at && before.text[endBefore - 1] === after.text[endAfter - 1]) { endBefore--; endAfter--; }
    const delta: EditDelta = { at, removed: before.text.slice(at, endBefore), inserted: after.text.slice(at, endAfter) };
    const c: Change = { ...delta, before: { ...before.selection }, after: { ...after.selection }, kind, time };
    const prev = this.undoStack.at(-1);
    let merged = false;
    if (!this.boundary && prev && prev.kind === kind && time - prev.time < 800 && equal(prev.after, c.before)) {
      if (kind === 'insertText' && !prev.removed && !c.removed && !c.inserted.includes('\n') && c.at === prev.at + prev.inserted.length) {
        prev.inserted += c.inserted; merged = true;
      } else if (kind === 'deleteContentBackward' && !prev.inserted && !c.inserted && c.at + c.removed.length === prev.at) {
        prev.at = c.at; prev.removed = c.removed + prev.removed; merged = true;
      } else if (kind === 'deleteContentForward' && !prev.inserted && !c.inserted && c.at === prev.at) {
        prev.removed += c.removed; merged = true;
      }
      if (merged) { prev.after = c.after; prev.time = time; }
    }
    if (!merged) this.undoStack.push(c);
    for (const discarded of this.redoStack) this.bytes -= entryBytes(discarded);
    this.redoStack.length = 0;
    this.bytes += entryBytes(c) - (merged ? 128 : 0);
    while (this.undoStack.length > 1 && (this.bytes > this.maxBytes || this.undoStack.length > this.maxEntries)) {
      this.bytes -= entryBytes(this.undoStack.shift()!);
    }
    this.boundary = false;
    return delta;
  }
  undo(state: EditorState): EditorState | null {
    const c = this.undoStack.pop();
    if (!c) return null;
    this.redoStack.push(c); this.breakGroup();
    return { text: state.text.slice(0, c.at) + c.removed + state.text.slice(c.at + c.inserted.length), selection: { ...c.before } };
  }
  redo(state: EditorState): EditorState | null {
    const c = this.redoStack.pop();
    if (!c) return null;
    this.undoStack.push(c); this.breakGroup();
    return { text: state.text.slice(0, c.at) + c.inserted + state.text.slice(c.at + c.removed.length), selection: { ...c.after } };
  }
}
