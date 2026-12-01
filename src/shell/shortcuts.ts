import type { createFindBar } from '../editor/find-replace';
import { fontZoomFromKeyEvent, type ZoomAction } from '../settings/font-zoom';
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
}

export function bindShellShortcuts(actions: ShortcutActions, signal: AbortSignal) {
  document.addEventListener('keydown', e => {
    if (e.isComposing || actions.editor.composing) return;
    const key = e.key.toLowerCase();
    const modifier = (e.ctrlKey || e.metaKey) && !e.altKey;
    if (e.target !== actions.textarea && (e.target as HTMLElement).closest('.markdown-document') &&
        modifier && (key === 'z' || key === 'y')) {
      e.preventDefault();
      actions.editor.undo(key === 'y' || e.shiftKey);
      return;
    }
    if (!actions.modals.isOpen()) {
      if (e.key === 'Escape' && !actions.findBar.element.hidden) {
        e.preventDefault();
        actions.findBar.close();
        return;
      }
      const zoom = fontZoomFromKeyEvent(e);
      if (zoom) {
        e.preventDefault();
        void actions.zoom(zoom);
        return;
      }
      if (modifier && !e.shiftKey && (key === 'f' || key === 'h')) {
        e.preventDefault();
        if (actions.canFind()) actions.findBar.open(key === 'h');
        return;
      }
    }
    if (e.ctrlKey && !e.altKey && !e.shiftKey && (key === 'n' || key === 'p')) {
      e.preventDefault();
      void (key === 'n' ? actions.newNote() : actions.search());
    }
  }, { signal });
}
