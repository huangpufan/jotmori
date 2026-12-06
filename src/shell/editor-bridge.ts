import { on } from '../ui/dom';
import type { EditorState, Selection } from '../history';
import type { MarkdownEditor } from '../markdown';
import type { NoteActions } from './note-actions';

interface EditorActions extends Pick<NoteActions, 'current' | 'busy' | 'bridge' | 'notice' | 'i18n'> {
  reconcileScratchpad(): void;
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
    const options = { signal };
    const markFirstInput = () => {
      const id = this.pendingRecallId;
      if (typeof id !== 'number') return;
      this.pendingRecallId = null;
      void actions.bridge.recallTraceMark?.(id, 'first_input').catch(() => {});
    };
    on(textarea, 'beforeinput', markFirstInput, options);
    on(textarea, 'input', markFirstInput, options);
    on(textarea, 'beforeinput', event => {
      const e = event as InputEvent;
      if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') { event.preventDefault(); this.undo(e.inputType === 'historyRedo'); return; }
      if (!this.composing && actions.current) this.before = actions.readState();
    }, options);
    on(textarea, 'input', event => {
      if (!actions.current || this.composing || (event as InputEvent).isComposing) return;
      const after = actions.readState();
      const delta = actions.current.history.record(this.before || actions.current.state, after, (event as InputEvent).inputType);
      actions.current.edit(after.text, after.selection, delta);
      this.before = undefined;
      actions.renderStatus();
    }, options);
    on(textarea, 'compositionstart', () => {
      this.composing = true; this.compositionBefore = actions.readState(); actions.current?.history.breakGroup(); actions.renderStatus();
    }, options);
    on(textarea, 'compositionend', () => {
      if (!this.composing) return;
      this.composing = false;
      if (actions.current) {
        const after = actions.readState();
        const delta = actions.current.history.record(this.compositionBefore || actions.current.state, after, 'composition');
        actions.current.history.breakGroup();
        actions.current.edit(after.text, after.selection, delta);
      }
      actions.reconcileScratchpad();
      this.before = undefined; this.compositionBefore = undefined; actions.renderStatus();
      this.compositionDone?.(); this.compositionDone = undefined;
    }, options);
    on(textarea, 'select', () => this.selectionChanged(), options);
    on(textarea, 'keyup', () => this.selectionChanged(), options);
    on(textarea, 'pointerup', () => { actions.current?.history.breakGroup(); this.selectionChanged(); }, options);
    on(textarea, 'keydown', e => {
      if (e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === 'z' || key === 'y') {
          e.preventDefault(); this.undo(key === 'y' || e.shiftKey);
        }
      }
      if (/^(?:Arrow|Home$|End$|Page)/.test(e.key)) actions.current?.history.breakGroup();
    }, options);
    window.addEventListener('beforeunload', e => {
      if (actions.current && (!actions.current.saved || this.composing)) { e.preventDefault(); e.returnValue = ''; }
    }, options);
  }

  private readSelection(): Selection { return this.markdown.getSelection(); }

  private selectionChanged() {
    const { actions } = this;
    if (!actions.current || this.composing || actions.busy) return;
    actions.current.selection = this.readSelection();
    actions.renderCount();
    clearTimeout(this.selectionTimer);
    const session = actions.current;
    this.selectionTimer = setTimeout(() => {
      if (!session.saved) return;
      void session.saveSelection().catch(e => actions.notice(actions.i18n.t('cursorSaveFailed', { error: String(e) })));
    }, 250);
  }

  undo(redo: boolean) {
    const { actions } = this;
    if (!actions.current || actions.busy || this.composing) return;
    const next = actions.current.stepHistory(redo);
    if (!next) return;
    this.markdown.restoreHistory(next.text, next.selection);
    actions.focusEditor();
    actions.renderStatus();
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
