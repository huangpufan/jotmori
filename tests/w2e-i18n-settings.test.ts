import { afterEach, describe, expect, it, vi } from 'vitest';
import { createI18n, resolveLocale, type MessageKey } from '../src/i18n';
import { NoteSession } from '../src/session';
import type { Data, Note } from '../src/types';
import { enUS } from '../src/i18n/en-US';
import { zhCN } from '../src/i18n/zh-CN';
import {
  formatShortcutFromEvent, mountShortcutRecorder, type ShortcutKeyLike,
} from '../src/settings/shortcut-recorder';
import {
  applyEditorFontSize, clampFontSize, DEFAULT_FONT_SIZE, FONT_STEP, fontZoomFromKeyEvent,
  MAX_FONT_SIZE, MIN_FONT_SIZE, zoomStep, type KeyLike, type ZoomAction,
} from '../src/settings/font-zoom';

describe('localization', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('provides matching, nonempty catalogs with identical interpolation parameters', () => {
    expect(Object.keys(enUS).sort()).toEqual(Object.keys(zhCN).sort());
    const slots = (message: string) => (message.match(/\{\w+\}/g) ?? []).sort();
    for (const key of Object.keys(zhCN) as MessageKey[]) {
      expect(enUS[key].trim(), key).toBeTruthy();
      expect(zhCN[key].trim(), key).toBeTruthy();
      expect(slots(enUS[key]), key).toEqual(slots(zhCN[key]));
    }
  });

  it('discloses that previously created external backups retain their copies', () => {
    expect(zhCN.emptyTrashConfirmBody).toContain('此前创建的外部备份仍保留其中的副本');
    expect(enUS.emptyTrashConfirmBody).toContain('External backups created earlier still retain their copies');
  });

  it('reports save conflicts in the selected language and preserves the unsaved text', async () => {
    const note: Note = { id: 'one', content: '', revision: 0, updated_at: 0, deleted_at: null, selection_start: 0, selection_end: 0 };
    const data: Data = async <T>() => ({ revision: 0, committed: false }) as T;
    const session = new NoteSession(note, data, () => {});
    const i18n = createI18n('en-US');
    session.t = i18n.t;
    try {
      session.edit('pending', session.selection);
      await expect(session.flush()).rejects.toThrow(enUS.saveConflict);
      i18n.setSetting('zh-CN');
      expect(session.error).toBe(zhCN.saveConflict);
      expect(session.saved).toBe(false);
      expect(session.note.content).toBe('pending');
    } finally { session.cancelTimers(); }
  });

  it('resolves system preferences and explicit overrides', () => {
    expect(resolveLocale('system')).toBe('zh-CN');
    expect(resolveLocale('system', '')).toBe('zh-CN');
    for (const language of ['zh', 'zh-TW', 'ZH-Hans']) expect(resolveLocale('system', language)).toBe('zh-CN');
    for (const language of ['en', 'en-GB', 'fr']) expect(resolveLocale('system', language)).toBe('en-US');
    expect(resolveLocale('en-US', 'zh')).toBe('en-US');
    expect(resolveLocale('zh-CN', 'en')).toBe('zh-CN');
    vi.stubGlobal('window', { navigator: { language: 'ja-JP' } });
    expect(createI18n().getLocale()).toBe('en-US');
  });

  it('refreshes text, dates and counts when switching languages in either direction', () => {
    const i18n = createI18n('system', 'en-GB');
    const ts = Date.UTC(2026, 0, 8, 15, 41);
    const date = (locale: string) => new Intl.DateTimeFormat(locale, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(ts);
    expect(i18n.getSetting()).toBe('system');
    expect(i18n.formatDate(ts)).toBe(date('en-US'));
    expect(i18n.formatCharCount(1)).toBe('1 character');
    expect(i18n.formatCharCount(1234, 58)).toBe('58 selected / 1,234 characters');
    i18n.setSetting('zh-CN');
    expect(i18n.getLocale()).toBe('zh-CN');
    expect(i18n.getSetting()).toBe('zh-CN');
    expect(i18n.formatDate(ts)).toBe(date('zh-CN'));
    expect(i18n.formatNumber(1234)).toBe('1,234');
    expect(i18n.formatCharCount(1234, 0)).toBe('1,234 字');
    expect(i18n.formatCharCount(1234, 58)).toBe('已选 58 / 共 1,234 字');
    expect(i18n.t('shortcut.enabled', { shortcut: 'Ctrl+Alt+N' })).toBe('已启用 Ctrl+Alt+N');
    i18n.setSetting('system');
    expect(i18n.t('shortcut.enabled', { shortcut: 'Ctrl+Alt+N' })).toBe('Ctrl+Alt+N enabled');
    expect(i18n.t('exportSuccess', { path: '$&{path}' })).toBe('Exported to $&{path}');
  });
});

describe('shortcut normalization', () => {
  it.each<ShortcutKeyLike>([
    { key: 'Escape', isComposing: true }, { key: 'Process', ctrlKey: true },
    { key: 'n', ctrlKey: true, keyCode: 229 }, { key: 'Control' }, { key: 'Alt' },
    { key: 'Shift' }, { key: 'Meta' },
  ])('waits on %j', e => expect(formatShortcutFromEvent(e)).toEqual({ status: 'ignore' }));

  it('cancels on plain Escape and requires a host-supported modifier', () => {
    expect(formatShortcutFromEvent({ key: 'Escape' })).toEqual({ status: 'cancel' });
    for (const e of [{ key: 'n' }, { key: 'N', shiftKey: true }]) {
      expect(formatShortcutFromEvent(e)).toEqual({ status: 'invalid', reason: 'missing_modifier' });
    }
    expect(formatShortcutFromEvent({ key: 'AudioVolumeUp', ctrlKey: true }))
      .toEqual({ status: 'invalid', reason: 'unsupported_key' });
  });

  it.each<[ShortcutKeyLike, string]>([
    [{ key: 'т', code: 'KeyN', ctrlKey: true, altKey: true, shiftKey: true }, 'Ctrl+Alt+Shift+N'],
    [{ key: 'F9', code: 'F9', ctrlKey: true, shiftKey: true }, 'Ctrl+Shift+F9'],
    [{ key: 'F13', ctrlKey: true }, 'Ctrl+F13'],
    [{ key: 'F24', altKey: true }, 'Alt+F24'],
    [{ key: '0', code: 'Numpad0', ctrlKey: true }, 'Ctrl+Numpad0'],
    [{ key: 'PageUp', code: 'Numpad9', altKey: true }, 'Alt+Numpad9'],
    [{ key: ' ', code: 'Space', altKey: true }, 'Alt+Space'],
    [{ key: '&', code: 'Digit1', ctrlKey: true, altKey: true }, 'Ctrl+Alt+1'],
    [{ key: '%', code: 'Digit5', ctrlKey: true, shiftKey: true }, 'Ctrl+Shift+5'],
    [{ key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true }, 'Shift+Super+BracketLeft'],
    [{ key: 'Escape', ctrlKey: true }, 'Ctrl+Escape'],
    [{ key: 'n', altKey: true }, 'Alt+N'],
  ])('normalizes %j to %s', (event, shortcut) => {
    expect(formatShortcutFromEvent(event)).toEqual({ status: 'ok', shortcut });
  });
});

// Vitest runs in Node. Dispatch real EventTarget events against the small recorder control surface.
function mount(apply: (shortcut: string) => Promise<string | void>, tagName = 'BUTTON') {
  const attributes = new Map<string, string>();
  const classes = new Set<string>();
  const control = Object.assign(new EventTarget(), {
    tagName, textContent: '', value: '', readOnly: false, focus: vi.fn(),
    classList: { add: (s: string) => classes.add(s), remove: (s: string) => classes.delete(s) },
    setAttribute: (k: string, v: string) => attributes.set(k, v),
    removeAttribute: (k: string) => attributes.delete(k),
  });
  const status = { textContent: '' };
  const recorder = mountShortcutRecorder({
    control: control as unknown as HTMLButtonElement, status: status as HTMLElement,
    initialShortcut: 'Alt+Space', t: createI18n('en-US').t, apply,
  });
  function key(event: ShortcutKeyLike & { repeat?: boolean }, type = 'keydown') {
    return control.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), event));
  }
  return { control, status, recorder, key, classes, attributes };
}

describe('shortcut recorder binding', () => {
  it('previews modifiers and cancels on Escape or blur without registering', () => {
    const apply = vi.fn();
    const { control, classes, recorder, key } = mount(apply, 'INPUT');
    for (const action of ['Escape', 'blur']) {
      control.dispatchEvent(new Event('click'));
      expect(classes.has('recording')).toBe(true);
      key({ key: 'Control', ctrlKey: true });
      expect(control.value).toBe('Ctrl');
      key({ key: 'Process', ctrlKey: true });
      expect(control.value).toBe('Ctrl');
      key({ key: 'Control' }, 'keyup');
      expect(control.value).toBe('Press a key combination…');
      if (action === 'Escape') key({ key: 'Escape' });
      else control.dispatchEvent(new Event('blur'));
      expect(control.value).toBe('Alt+Space');
      expect(classes.has('recording')).toBe(false);
    }
    recorder.destroy();
    expect(control.readOnly).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });

  it('restores the externally cleared capture binding on blur and Escape', () => {
    const { control, recorder, key } = mount(vi.fn());
    recorder.setValue('—');
    control.dispatchEvent(new Event('click'));
    key({ key: 'Escape' });
    expect(control.textContent).toBe('—');
    control.dispatchEvent(new Event('click'));
    control.dispatchEvent(new Event('blur'));
    expect(control.textContent).toBe('—');
  });

  it('serializes registration and rolls a conflict back to the last accepted value', async () => {
    let resolve!: (accepted: string) => void;
    const apply = vi.fn<(shortcut: string) => Promise<string>>()
      .mockImplementationOnce(() => new Promise(done => { resolve = done; }))
      .mockRejectedValueOnce(new Error('already registered'));
    const { control, status, key, attributes } = mount(apply);
    control.dispatchEvent(new Event('click'));
    key({ key: 'n' });
    expect(status.textContent).toContain('Include Ctrl');
    key({ key: 'n', ctrlKey: true });
    key({ key: 'b', altKey: true });
    expect(apply.mock.calls).toEqual([['Ctrl+N']]);
    expect(attributes.get('aria-busy')).toBe('true');
    resolve('Ctrl+N');
    await Promise.resolve();
    expect(status.textContent).toBe('Ctrl+N enabled');
    expect(key({ key: 'n', ctrlKey: true, repeat: true })).toBe(false);
    key({ key: 'n' }, 'keyup');
    expect(key({ key: 'n', ctrlKey: true })).toBe(true);
    control.dispatchEvent(new Event('click'));
    key({ key: 'b', altKey: true });
    expect(control.textContent).toBe('Alt+B');
    await Promise.resolve();
    expect(control.textContent).toBe('Ctrl+N');
    expect(status.textContent).toContain('already registered');
    expect(attributes.has('aria-busy')).toBe(false);
  });
});

describe('editor font zoom', () => {
  it('rounds to CSS pixels, clamps bounds, and resets from either limit', () => {
    expect([DEFAULT_FONT_SIZE, MIN_FONT_SIZE, MAX_FONT_SIZE, FONT_STEP]).toEqual([16, 12, 28, 1]);
    expect([8, 16.6, 60, NaN].map(clampFontSize)).toEqual([12, 17, 28, 16]);
    expect([Infinity, -Infinity].map(clampFontSize)).toEqual([16, 16]);
    expect(zoomStep(16, 'in')).toBe(17);
    expect(zoomStep(16, 'out')).toBe(15);
    expect(zoomStep(28, 'in')).toBe(28);
    expect(zoomStep(12, 'out')).toBe(12);
    expect(zoomStep(28, 'reset')).toBe(16);
    expect(zoomStep(12, 'reset')).toBe(16);
    const setProperty = vi.fn();
    applyEditorFontSize({ style: { setProperty } } as unknown as HTMLElement, 100);
    expect(setProperty).toHaveBeenCalledWith('--editor-font-size', '28px');
  });

  it.each<[KeyLike, ZoomAction | null]>([
    [{ key: '=', ctrlKey: true }, 'in'], [{ key: '+', ctrlKey: true, shiftKey: true }, 'in'],
    [{ key: '-', ctrlKey: true }, 'out'], [{ key: '0', ctrlKey: true }, 'reset'],
    [{ key: '0' }, null], [{ key: '=', ctrlKey: true, altKey: true }, null],
    [{ key: '+', ctrlKey: true, isComposing: true }, null],
    [{ key: '-', ctrlKey: true, keyCode: 229 }, null], [{ key: 'n', ctrlKey: true }, null],
  ])('maps %j to %s', (event, action) => expect(fontZoomFromKeyEvent(event)).toBe(action));
});
