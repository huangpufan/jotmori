import type { createFindBar } from '../editor/find-replace';
import { fontZoomFromKeyEvent, type ZoomAction } from '../settings/font-zoom';
import { isRecordingShortcut } from '../settings/shortcut-recorder';
import type { ModalHost } from '../ui/modal-host';
import type { EditorBridge } from './editor-bridge';

interface ShortcutActions {
  textarea: HTMLTextAreaElement;
  editor: EditorBridge;
  modals: ModalHost;
  findBar: ReturnType<typeof createFindBar>;
  canFind(): boolean;
  zoom(action: ZoomAction): Promise<void>;
  newNote(): Promise<void>;
  search(): Promise<void>;
  outline(): void;
  quickSwitch(): void;
}

export function bindShellShortcuts(actions: ShortcutActions, signal: AbortSignal) {
  // Claim Escape before the Markdown field can switch to reading mode.
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing || actions.editor.composing ||
        actions.modals.isOpen() || isRecordingShortcut() || actions.findBar.element.hidden) return;
    e.preventDefault();
    e.stopPropagation();
    actions.findBar.close();
  }, { capture: true, signal });
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing || actions.editor.composing || actions.modals.isOpen() || isRecordingShortcut() || !actions.canFind()) return;
    const key = e.key.toLowerCase();
    const modifier = (e.ctrlKey || e.metaKey) && !e.altKey;
    if (e.target !== actions.textarea && e.target instanceof Element &&
        !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) &&
        e.target.closest('.markdown-document') &&
        modifier && (key === 'z' || key === 'y')) {
      e.preventDefault();
      actions.editor.undo(key === 'y' || e.shiftKey);
      return;
    }
    const zoom = fontZoomFromKeyEvent(e);
    if (zoom) {
      e.preventDefault();
      void actions.zoom(zoom);
      return;
    }
    if (e.ctrlKey && !e.metaKey && !e.altKey && ((e.shiftKey && key === 'o') || (!e.shiftKey && key === 'tab'))) {
      e.preventDefault();
      if (!e.repeat) {
        if (key === 'o') actions.outline();
        else actions.quickSwitch();
      }
      return;
    }
    if (modifier && !e.shiftKey && (key === 'f' || key === 'h')) {
      e.preventDefault();
      actions.findBar.open(key === 'h');
      return;
    }
    if (e.ctrlKey && !e.altKey && !e.shiftKey && (key === 'n' || key === 'p')) {
      e.preventDefault();
      void (key === 'n' ? actions.newNote() : actions.search());
    }
  }, { signal });
}
