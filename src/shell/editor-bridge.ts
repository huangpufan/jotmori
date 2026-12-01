import type { EditorState, Selection } from '../history';
import type { MarkdownEditor } from '../markdown';
import type { NoteActions } from './note-actions';

interface EditorActions extends Pick<NoteActions, 'current' | 'busy' | 'bridge' | 'notice' | 'i18n'> {
  readState(): EditorState;
  renderStatus(): void;
  renderCount(): void;
  focusEditor(): void;
}

export class EditorBridge {
  composing = false;
  pendingRecallId: number | null = null;
  private before?: EditorState;
  private compositionBefore?: EditorState;
  private compositionDone?: () => void;
  private selectionTimer?: ReturnType<typeof setTimeout>;

  constructor(private textarea: HTMLTextAreaElement, private markdown: MarkdownEditor,
    private actions: EditorActions, signal?: AbortSignal) {
    const markFirstInput = () => {
      const id = this.pendingRecallId;
      if (typeof id !== 'number') return;
      this.pendingRecallId = null;
      void this.actions.bridge.recallTraceMark?.(id, 'first_input').catch(() => {});
    };
    this.textarea.addEventListener('beforeinput', markFirstInput, { signal });
    this.textarea.addEventListener('input', markFirstInput, { signal });
    this.textarea.addEventListener('beforeinput', event => {
      const e = event as InputEvent;
      if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') { event.preventDefault(); this.undo(e.inputType === 'historyRedo'); return; }
      if (!this.composing && this.actions.current) this.before = this.actions.readState();
    }, { signal });
    this.textarea.addEventListener('input', event => {
      if (!this.actions.current || this.composing || (event as InputEvent).isComposing) return;
      const after = this.actions.readState();
      const delta = this.actions.current.history.record(this.before || this.actions.current.state, after, (event as InputEvent).inputType);
      this.actions.current.edit(after.text, after.selection, delta);
      this.before = undefined;
      this.actions.renderStatus();
    }, { signal });
    this.textarea.addEventListener('compositionstart', () => {
      this.composing = true; this.compositionBefore = this.actions.readState(); this.actions.current?.history.breakGroup(); this.actions.renderStatus();
    }, { signal });
    this.textarea.addEventListener('compositionend', () => {
      if (!this.composing) return;
      this.composing = false;
      if (this.actions.current) {
        const after = this.actions.readState();
        const delta = this.actions.current.history.record(this.compositionBefore || this.actions.current.state, after, 'composition');
        this.actions.current.history.breakGroup();
        this.actions.current.edit(after.text, after.selection, delta);
      }
      this.before = undefined; this.compositionBefore = undefined; this.actions.renderStatus();
      this.compositionDone?.(); this.compositionDone = undefined;
    }, { signal });
    this.textarea.addEventListener('select', () => this.selectionChanged(), { signal });
    this.textarea.addEventListener('keyup', () => this.selectionChanged(), { signal });
    this.textarea.addEventListener('pointerup', () => { this.actions.current?.history.breakGroup(); this.selectionChanged(); }, { signal });
    this.textarea.addEventListener('keydown', e => {
      if (e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === 'z' || key === 'y') {
          e.preventDefault(); this.undo(key === 'y' || e.shiftKey);
        }
      }
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
        this.actions.current?.history.breakGroup();
      }
    }, { signal });
    window.addEventListener('beforeunload', e => {
      if (this.actions.current && (!this.actions.current.saved || this.composing)) { e.preventDefault(); e.returnValue = ''; }
    }, { signal });
  }

  private readSelection(): Selection { return this.markdown.getSelection(); }

  private selectionChanged() {
    if (!this.actions.current || this.composing || this.actions.busy) return;
    this.actions.current.selection = this.readSelection();
    this.actions.renderCount();
    clearTimeout(this.selectionTimer);
    const session = this.actions.current;
    this.selectionTimer = setTimeout(() => {
      if (!session.saved) return;
      void session.saveSelection().catch(e => this.actions.notice(this.actions.i18n.t('cursorSaveFailed', { error: String(e) })));
    }, 250);
  }

  undo(redo: boolean) {
    if (!this.actions.current || this.actions.busy || this.composing) return;
    const next = this.actions.current.stepHistory(redo);
    if (!next) return;
    this.markdown.restoreHistory(next.text, next.selection);
    this.actions.focusEditor();
    this.actions.renderStatus();
  }

  resetInput() { this.before = undefined; }

  async prepareOperation() {
    await this.finishComposition();
    if (this.actions.current) this.actions.current.selection = this.readSelection();
    clearTimeout(this.selectionTimer);
    this.textarea.readOnly = true;
  }

  destroy() {
    clearTimeout(this.selectionTimer);
    this.compositionDone?.();
    this.compositionDone = undefined;
  }

  private async finishComposition() {
    if (!this.composing) return;
    // Blur commits the IME's displayed value. If WebView drops its end event,
    // settle both Markdown and session listeners against that same field once.
    const done = new Promise<void>(resolve => { this.compositionDone = resolve; });
    const timer = setTimeout(() => {
      if (this.composing) this.textarea.dispatchEvent(new Event('compositionend', { bubbles: true }));
    }, 1500);
    try {
      this.textarea.blur();
      await done;
    } finally {
      clearTimeout(timer);
    }
  }
}
