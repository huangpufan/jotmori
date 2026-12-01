import { createI18n } from '../i18n';

export interface ShortcutKeyLike {
  key: string;
  code?: string;
  keyCode?: number;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
}

type ShortcutResult =
  | { status: 'ignore' | 'cancel' }
  | { status: 'invalid'; reason: 'missing_modifier' | 'unsupported_key' }
  | { status: 'ok'; shortcut: string };

const modifierKeys = new Set(['Control', 'Alt', 'Shift', 'Meta', 'OS', 'AltGraph']);
const namedCodes = new Set([
  'Space', 'Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'Insert',
  'Home', 'End', 'PageUp', 'PageDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote',
  'Backquote', 'Comma', 'Period', 'Slash',
]);
const keyCodes = new Map(Object.entries({
  ' ': 'Space', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight',
  '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', '`': 'Backquote', ',': 'Comma',
  '.': 'Period', '/': 'Slash',
}));

function modifiers(e: ShortcutKeyLike): string[] {
  const held = [];
  if (e.ctrlKey) held.push('Ctrl');
  if (e.altKey) held.push('Alt');
  if (e.shiftKey) held.push('Shift');
  if (e.metaKey) held.push('Super');
  return held;
}

function isImeEvent(e: ShortcutKeyLike): boolean {
  return Boolean(e.isComposing || e.key === 'Process' || e.keyCode === 229);
}

export function formatShortcutFromEvent(e: ShortcutKeyLike): ShortcutResult {
  if (isImeEvent(e) || modifierKeys.has(e.key)) {
    return { status: 'ignore' };
  }
  const held = modifiers(e);
  if (e.key === 'Escape' && !held.length) return { status: 'cancel' };
  if (!(e.ctrlKey || e.altKey || e.metaKey)) return { status: 'invalid', reason: 'missing_modifier' };

  let main = e.code;
  if (!main || main === 'Unidentified') main = keyCodes.get(e.key) ?? e.key;
  if (/^Key[A-Z]$/.test(main)) main = main.slice(3);
  else if (/^Digit[0-9]$/.test(main)) main = main.slice(5);
  else if (/^[a-z0-9]$/i.test(main)) main = main.toUpperCase();
  else if (!namedCodes.has(main) && !/^(?:F(?:[1-9]|1\d|2[0-4])|Numpad\d)$/.test(main)) {
    return { status: 'invalid', reason: 'unsupported_key' };
  }
  return { status: 'ok', shortcut: [...held, main].join('+') };
}

export function isRecordingShortcut() {
  return !!document.activeElement?.matches('.shortcut-recorder.recording, .shortcut-recorder[aria-busy]');
}

export interface ShortcutRecorderOptions {
  /** Use a button with type="button" or a text input with an accessible label. */
  control: HTMLButtonElement | HTMLInputElement;
  initialShortcut: string;
  /** Register and persist atomically. A rejection leaves the previous binding active. */
  apply: (shortcut: string) => Promise<string | void>;
  /** A visible role="status" element for prompts and registration errors. */
  status: HTMLElement;
  t?: ReturnType<typeof createI18n>['t'];
}

/** A valid chord previews immediately and is committed once the host accepts it. */
export function mountShortcutRecorder({ control, initialShortcut, apply, status, t = createI18n().t }: ShortcutRecorderOptions) {
  let working = initialShortcut;
  let phase: 'idle' | 'recording' | 'applying' = 'idle';
  let capturedKey: string | undefined;
  const listeners = new AbortController();
  const input = control.tagName === 'INPUT' ? control as HTMLInputElement : undefined;
  const wasReadOnly = input?.readOnly;
  if (input) input.readOnly = true;
  control.classList.add('shortcut-recorder');

  function preview(value: string) {
    if (input) input.value = value;
    else control.textContent = value;
  }

  function cancel() {
    if (phase !== 'recording') return;
    phase = 'idle';
    control.classList.remove('recording');
    status.textContent = '';
    preview(working);
  }

  function start() {
    if (phase !== 'idle' || control.disabled) return;
    phase = 'recording';
    control.focus();
    control.classList.add('recording');
    preview(t('shortcutRecording'));
    status.textContent = t('shortcutRecordHint');
  }

  async function register(shortcut: string) {
    phase = 'applying';
    control.classList.remove('recording');
    control.setAttribute('aria-busy', 'true');
    preview(shortcut);
    try {
      working = (await apply(shortcut)) ?? shortcut;
      if (!listeners.signal.aborted) status.textContent = t('shortcut.enabled', { shortcut: working });
    } catch (error) {
      if (!listeners.signal.aborted) {
        status.textContent = t('shortcut.applyFailed', { error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (!listeners.signal.aborted) {
        control.removeAttribute('aria-busy');
        preview(working);
        phase = 'idle';
      }
    }
  }

  const options = { signal: listeners.signal };
  control.addEventListener('click', (event) => {
    event.preventDefault();
    start();
  }, options);
  control.addEventListener('blur', () => {
    capturedKey = undefined;
    cancel();
  }, options);
  function keydown(e: KeyboardEvent) {
    const physicalKey = e.code || e.key;
    // Registration can finish before keyup. Held Ctrl+N must not leak into New note.
    if (e.repeat && capturedKey === physicalKey) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (phase === 'idle') {
      if (input && !e.repeat && !isImeEvent(e) && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        start();
      }
      return;
    }
    e.stopPropagation();
    // Let Tab leave the control and let the input method handle its own events.
    if ((e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) || isImeEvent(e)) return;
    e.preventDefault();
    if (phase === 'applying' || e.repeat) return;
    const result = formatShortcutFromEvent(e);
    switch (result.status) {
      case 'ignore': preview(modifiers(e).join('+') || t('shortcutRecording')); break;
      case 'cancel': cancel(); break;
      case 'invalid': status.textContent = t(`shortcut.${result.reason}`); break;
      case 'ok':
        capturedKey = physicalKey;
        void register(result.shortcut);
        break;
    }
  }
  // The union of button and input overloads would otherwise erase the event type.
  const target: HTMLElement = control;
  target.addEventListener('keydown', keydown, options);
  target.addEventListener('keyup', e => {
    if (capturedKey === (e.code || e.key)) capturedKey = undefined;
    if (phase === 'recording' && modifierKeys.has(e.key)) {
      preview(modifiers(e).join('+') || t('shortcutRecording'));
    }
  }, options);

  preview(working);
  return {
    cancel,
    setValue(next: string) {
      working = next;
      cancel();
      if (phase === 'idle') preview(next);
    },
    destroy() {
      cancel();
      listeners.abort();
      control.removeAttribute('aria-busy');
      if (input) input.readOnly = wasReadOnly ?? false;
    },
  };
}
