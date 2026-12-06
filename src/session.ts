import { createI18n } from './i18n';
import { EditHistory, type EditDelta, type Selection } from './history';
import { TextMetricsCache } from './text-metrics';
import type { Data, Note } from './types';

const defaultT = createI18n('zh-CN').t;
const revisionConflict = Symbol('revisionConflict');

let nextWriterSeq = 0;

export class NoteSession {
  t = defaultT;
  readonly history: EditHistory;
  private readonly metrics = new TextMetricsCache();
  readonly writerId = `s${++nextWriterSeq}-${Date.now().toString(36)}`;
  private dirtySnapshot = false;
  note: Note;
  selection: Selection;
  acknowledged: number;
  private saveFailure: string | typeof revisionConflict = '';
  get error() { return this.saveFailure === revisionConflict ? this.t('saveConflict') : this.saveFailure; }
  get isConflict() { return this.saveFailure === revisionConflict || (typeof this.saveFailure === 'string' && /修订冲突|revision conflict/i.test(this.saveFailure)); }
  versionError = '';
  private selectionWrite: Promise<unknown> = Promise.resolve();
  private pending = new Set<Promise<void>>();
  private idleTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setTimeout>;
  private timerGeneration = 0;
  constructor(note: Note, private data: Data, private changed: () => void, existingHistory?: EditHistory,
    private readonly restoresAreSnapshotted = false) {
    this.note = { ...note };
    this.history = existingHistory ?? new EditHistory();
    this.metrics.set(note.content);
    this.selection = { start: note.selection_start, end: note.selection_end, direction: 'none' };
    this.acknowledged = note.revision;
  }
  get state() { return { text: this.note.content, selection: { ...this.selection } }; }
  get saved() { return this.acknowledged === this.note.revision && !this.error; }
  get hasPendingWrites() { return this.pending.size > 0; }
  get needsCheckpoint() { return this.dirtySnapshot || !this.saved || !!this.error || !!this.versionError || this.hasPendingWrites; }
  get hasHistory() { return this.history.canUndo || this.history.canRedo; }
  get estimatedBytes() { return this.note.content.length * 2 + this.history.estimatedBytes + 512; }
  get codePointCount() { return this.metrics.count(this.note.content); }
  edit(text: string, selection: Selection, delta?: EditDelta) {
    if (delta ? delta.removed === delta.inserted : text === this.note.content) { this.selection = selection; return; }
    if (delta) this.metrics.updateDelta(text, delta.removed, delta.inserted, delta.at);
    else this.metrics.set(text);
    this.dirtySnapshot = true;
    this.note.content = text; this.selection = selection; this.note.revision++; this.note.updated_at = Date.now();
    this.saveFailure = ''; void this.submit(); this.schedule();
  }
  stepHistory(redo: boolean) {
    const next = redo ? this.history.redo(this.state) : this.history.undo(this.state);
    if (!next) return null;
    // EditHistory returns the selection and moves its exact (possibly coalesced)
    // replacement to the opposite stack. Use it without diffing the note again.
    const change = (redo ? this.history['undoStack'] : this.history['redoStack']).at(-1)!;
    const delta = redo ? change : { at: change.at, removed: change.inserted, inserted: change.removed };
    this.edit(next.text, next.selection, delta);
    return next;
  }
  submit(): Promise<void> {
    const revision = this.note.revision;
    const content = this.note.content;
    const promise = this.data<{ revision: number; committed: boolean }>({
      type: 'save_note',
      id: this.note.id,
      content,
      revision,
      selection_start: this.selection.start,
      selection_end: this.selection.end,
      base_revision: this.acknowledged,
      writer_id: this.writerId,
    })
      .then(ack => {
        if (!ack.committed || ack.revision !== revision) {
          if (revision === this.note.revision) this.saveFailure = revisionConflict;
          return;
        }
        this.acknowledged = Math.max(this.acknowledged, revision);
        if (revision === this.note.revision) this.saveFailure = '';
      }).catch(e => { if (revision === this.note.revision) this.saveFailure = String(e); })
      .finally(() => { this.pending.delete(promise); this.changed(); });
    this.pending.add(promise); this.changed(); return promise;
  }
  async flush() {
    // Boundary callers freeze edits first. Normal acknowledgements never rewrite textarea.value.
    await Promise.all([...this.pending]);
    if (!this.saved) await this.submit();
    if (!this.saved) throw new Error(this.error || this.t('saveFailed'));
    await this.saveSelection();
  }
  saveSelection() {
    const request = { type: 'save_selection' as const, id: this.note.id, revision: this.note.revision,
      selection_start: this.selection.start, selection_end: this.selection.end };
    this.selectionWrite = this.selectionWrite.catch(() => {}).then(() => this.data(request));
    return this.selectionWrite;
  }
  async snapshot(reason: string, exact = true, revision = this.note.revision) {
    try {
      await this.data({ type: 'snapshot', id: this.note.id, revision: exact ? this.note.revision : null, reason });
      this.versionError = '';
      if (this.note.revision === revision && this.saved) this.dirtySnapshot = false;
    } catch (e) { this.versionError = String(e); throw e; }
    finally { this.changed(); }
  }
  async checkpoint(reason: string) {
    this.cancelTimers();
    await this.flush(); await this.snapshot(reason);
  }
  acceptRestored(note: Note, alreadySnapshotted = this.restoresAreSnapshotted) {
    if (note.id !== this.note.id) throw new Error('Note identity mismatch during restore');
    const selection: Selection = { start: note.selection_start, end: note.selection_end, direction: 'none' };
    this.history.record(this.state, { text: note.content, selection }, 'restore');
    this.history.breakGroup(); this.note = { ...note }; this.selection = selection;
    this.cancelTimers();
    this.metrics.set(note.content); this.dirtySnapshot = !alreadySnapshotted;
    this.acknowledged = note.revision; this.saveFailure = ''; this.versionError = ''; this.changed();
  }
  private schedule() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      // Snapshot the last committed body. A late save is still drained at lifecycle boundaries.
      void this.timedSnapshot('idle');
    }, 2000);
    this.intervalTimer ??= setTimeout(() => { this.intervalTimer = undefined; void this.timedSnapshot('interval'); }, 30_000);
  }
  private async timedSnapshot(reason: string) {
    const generation = this.timerGeneration;
    const revision = this.note.revision;
    await Promise.all([...this.pending]);
    if (generation !== this.timerGeneration || this.error) return;
    try {
      await this.snapshot(reason, false, revision);
      if (generation !== this.timerGeneration) return;
      if (this.note.revision === revision) this.cancelTimers();
      else if (!this.intervalTimer) this.intervalTimer = setTimeout(() => { this.intervalTimer = undefined; void this.timedSnapshot('interval'); }, 30_000);
    } catch { /* visible in status; retry and lifecycle checkpoints remain available */ }
  }
  cancelTimers() {
    this.timerGeneration++;
    clearTimeout(this.idleTimer); clearTimeout(this.intervalTimer);
    this.idleTimer = undefined; this.intervalTimer = undefined;
  }
}
