import { on } from '../ui/dom';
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
  shortcuts(): void;
  outline(): void;
  quickSwitch(): void;
}

export function bindShellShortcuts(actions: ShortcutActions, signal: AbortSignal) {
  // Claim Escape before the Markdown field can switch to reading mode.
  on(document, 'keydown', e => {
    const k = e as KeyboardEvent;
    if (k.key !== 'Escape' || k.isComposing || actions.editor.composing ||
        actions.modals.isOpen() || isRecordingShortcut() || actions.findBar.element.hidden) return;
    k.preventDefault();
    k.stopPropagation();
    actions.findBar.close();
  }, { capture: true, signal });
  on(document, 'keydown', event => {
    const e = event as KeyboardEvent;
    if (e.defaultPrevented || e.isComposing || actions.editor.composing || actions.modals.isOpen() || isRecordingShortcut() || !actions.canFind()) return;
    const key = e.key.toLowerCase(), modifier = (e.ctrlKey || e.metaKey) && !e.altKey;
    const claim = (fn: () => unknown) => { e.preventDefault(); if (!e.repeat) void fn(); };
    if (e.target !== actions.textarea && e.target instanceof Element &&
        !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) &&
        e.target.closest('.markdown-document') && modifier && (key === 'z' || key === 'y')) {
      e.preventDefault();
      actions.editor.undo(key === 'y' || e.shiftKey);
      return;
    }
    if (key === 'f1' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.keyCode !== 229) return claim(actions.shortcuts);
    const zoom = fontZoomFromKeyEvent(e);
    if (zoom) { e.preventDefault(); void actions.zoom(zoom); return; }
    if (e.ctrlKey && !e.metaKey && !e.altKey && ((e.shiftKey && key === 'o') || (!e.shiftKey && key === 'tab'))) {
      return claim(key === 'o' ? actions.outline : actions.quickSwitch);
    }
    if (modifier && !e.shiftKey && (key === 'f' || key === 'h')) return claim(() => actions.findBar.open(key === 'h'));
    if (e.ctrlKey && !e.altKey && !e.shiftKey && (key === 'n' || key === 'p')) return claim(key === 'n' ? actions.newNote : actions.search);
  }, { signal });
}
