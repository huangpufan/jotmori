import { EditHistory, type Selection } from './history';
import type { Data, Note } from './types';

export class NoteSession {
  readonly history = new EditHistory();
  note: Note;
  selection: Selection;
  acknowledged: number;
  error = '';
  versionError = '';
  private selectionWrite: Promise<unknown> = Promise.resolve();
  private pending = new Set<Promise<void>>();
  private idleTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setTimeout>;
  constructor(note: Note, private data: Data, private changed: () => void) {
    this.note = { ...note };
    this.selection = { start: note.selection_start, end: note.selection_end, direction: 'none' };
    this.acknowledged = note.revision;
  }
  get state() { return { text: this.note.content, selection: { ...this.selection } }; }
  get saved() { return this.acknowledged === this.note.revision && !this.error; }
  edit(text: string, selection: Selection) {
    if (text === this.note.content) { this.selection = selection; return; }
    this.note.content = text; this.selection = selection; this.note.revision++; this.note.updated_at = Date.now();
    this.error = ''; void this.submit(); this.schedule();
  }
  submit(): Promise<void> {
    const revision = this.note.revision;
    const promise = this.data<{ revision: number; committed: boolean }>({ type: 'save_note', id: this.note.id,
      content: this.note.content, revision, selection_start: this.selection.start, selection_end: this.selection.end })
      .then(ack => {
        if (!ack.committed || ack.revision !== revision) throw new Error('保存修订冲突，请保留当前文字并重试');
        this.acknowledged = Math.max(this.acknowledged, revision);
        if (revision === this.note.revision) this.error = '';
      }).catch(e => { if (revision === this.note.revision) this.error = String(e); })
      .finally(() => { this.pending.delete(promise); this.changed(); });
    this.pending.add(promise); this.changed(); return promise;
  }
  async flush() {
    // Boundary callers freeze edits first. Normal acknowledgements never rewrite textarea.value.
    await Promise.all([...this.pending]);
    if (!this.saved) await this.submit();
    if (!this.saved) throw new Error(this.error || '正文尚未保存，请重试');
    await this.saveSelection();
  }
  saveSelection() {
    const request = { type: 'save_selection' as const, id: this.note.id, revision: this.note.revision,
      selection_start: this.selection.start, selection_end: this.selection.end };
    this.selectionWrite = this.selectionWrite.catch(() => {}).then(() => this.data(request));
    return this.selectionWrite;
  }
  async snapshot(reason: string, exact = true) {
    try {
      await this.data({ type: 'snapshot', id: this.note.id, revision: exact ? this.note.revision : null, reason });
      this.versionError = '';
    } catch (e) { this.versionError = String(e); throw e; }
    finally { this.changed(); }
  }
  async checkpoint(reason: string) {
    this.cancelTimers();
    await this.flush(); await this.snapshot(reason);
  }
  acceptRestored(note: Note) {
    const selection: Selection = { start: note.selection_start, end: note.selection_end, direction: 'none' };
    this.history.record(this.state, { text: note.content, selection }, 'restore');
    this.history.breakGroup(); this.note = { ...note }; this.selection = selection;
    this.acknowledged = note.revision; this.error = ''; this.versionError = ''; this.changed();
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
    const revision = this.note.revision;
    await Promise.all([...this.pending]);
    if (this.error) return;
    try {
      await this.snapshot(reason, false);
      if (this.note.revision === revision) this.cancelTimers();
      else if (!this.intervalTimer) this.intervalTimer = setTimeout(() => { this.intervalTimer = undefined; void this.timedSnapshot('interval'); }, 30_000);
    } catch { /* visible in status; retry and lifecycle checkpoints remain available */ }
  }
  cancelTimers() { clearTimeout(this.idleTimer); clearTimeout(this.intervalTimer); this.idleTimer = undefined; this.intervalTimer = undefined; }
}
