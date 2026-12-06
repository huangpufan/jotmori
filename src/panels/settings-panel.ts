import { registerWindowCommand } from '../search/commands';
import { version } from '../../package.json';
import type { MessageKey } from '../i18n';
import { DEFAULT_FONT_SIZE, MIN_FONT_SIZE, MAX_FONT_SIZE, type ZoomAction } from '../settings/font-zoom';
import { mountShortcutRecorder } from '../settings/shortcut-recorder';
import type { MaintenanceService } from '../services/maintenance';
import type { NoteActions } from '../shell/note-actions';
import type { DesktopInfo, LocaleSetting, Settings } from '../types';
import { $, el } from '../ui/dom';
import type { ModalHost } from '../ui/modal-host';

const paperTints = ['paper', 'warm', 'sage', 'slate'] as const;
const tintKey = 'jotmori.paperTint';

export function restorePaperTint() {
  let stored: string | null = null;
  try { stored = window.localStorage.getItem(tintKey); } catch { /* Storage may be unavailable. */ }
  document.documentElement.dataset.paper = paperTints.find(tint => tint === stored) ?? 'paper';
}

interface Preferences {
  readonly settings?: Settings;
  readonly info?: DesktopInfo;
  applyZoom(action: ZoomAction): Promise<void>;
  setLocale(locale: LocaleSetting): Promise<void>;
  applyTheme(): void;
  brandName(): string;
}

export class SettingsPanel {
  constructor(private actions: Pick<NoteActions, 'busy' | 'perform' | 'i18n' | 'bridge' | 'notice'>,
    private host: ModalHost, private preferences: Preferences, private maintenance: MaintenanceService) {
    registerWindowCommand(document.body, 'note.openScratchpad', () =>
      maintenance.openScratchpad(preferences.settings?.scratchpad_id));
  }

  openShortcuts() {
    const { actions, preferences: { info, settings }, host } = this;
    if (actions.busy || !settings) return;
    const { t } = actions.i18n;
    host.openPanel('shortcuts', t('shortcuts'), '<div class="shortcut-sheet" tabindex="0"></div>');
    const sheet = $('.shortcut-sheet', host.panel);
    const groups: [string, [string, string | undefined][]][] = [
      [t('recallGroup'), [
        [t('shortcutLabel'), info?.shortcut_error ? undefined : info?.shortcut || settings.shortcut],
        [t('captureShortcutLabel'), info?.capture_shortcut_error ? undefined : info?.capture_shortcut],
        [t('newNote'), 'Ctrl+N'],
      ]],
      [t('writingGroup'), [[t('insertBlock'), '/'], [t('insertDate'), 'Ctrl+Shift+D']]],
      [t('navGroup'), [
        [t('commandPalette'), 'Ctrl+Shift+P'], [t('searchNotes'), 'Ctrl+P'], [t('previousNote'), 'Ctrl+Tab'],
        [t('outline'), 'Ctrl+Shift+O'], [t('find'), 'Ctrl+F'], [t('replace'), 'Ctrl+H'],
      ]],
      [t('viewGroup'), [
        [t('undo'), 'Ctrl+Z'], [t('redo'), 'Ctrl+Y'], [t('increaseFont'), 'Ctrl++'],
        [t('decreaseFont'), 'Ctrl+-'], [t('resetZoom'), 'Ctrl+0'], [t('backToNote'), 'Esc'],
      ]],
    ];
    for (const [title, rows] of groups) {
      const list = el('dl');
      for (const [label, chord] of rows) {
        if (chord) list.append(el('dt', undefined, label), el('dd', undefined, el('kbd', undefined, chord)));
      }
      sheet.append(el('section', undefined, el('h2', undefined, title), list));
    }
  }

  openSettings() {
    const { actions, preferences, maintenance, host } = this;
    const settings = preferences.settings;
    if (!settings || actions.busy) return;
    const info = preferences.info;
    const t = actions.i18n.t;
    host.openPanel('settings', t('settings'), `<div class="settings-content">
      <fieldset><legend data-label="appearance"></legend><div class="theme-options"><label><input type="radio" name="theme" value="system"/><span data-label="themeSystem"></span></label><label><input type="radio" name="theme" value="light"/><span data-label="themeLight"></span></label><label><input type="radio" name="theme" value="dark"/><span data-label="themeDark"></span></label></div></fieldset>
      <fieldset><label class="setting-label" for="paper-tint" data-label="paperTint"></label><select id="paper-tint" name="paper-tint"><option value="paper" data-label="paper"></option><option value="warm" data-label="warm"></option><option value="sage" data-label="sage"></option><option value="slate" data-label="slate"></option></select></fieldset>
      <fieldset><legend data-label="language"></legend><div class="theme-options"><label><input type="radio" name="locale" value="system"/><span data-label="langSystem"></span></label><label><input type="radio" name="locale" value="zh-CN"/><span data-label="langZh"></span></label><label><input type="radio" name="locale" value="en-US"/><span data-label="langEn"></span></label></div></fieldset>
      <fieldset><legend data-label="fontSizeLabel"></legend><div class="zoom-controls"><button id="font-dec" class="secondary" type="button">A-</button><span id="font-size-val"></span><button id="font-inc" class="secondary" type="button">A+</button><button id="font-reset" class="secondary" type="button" data-label="zoomReset"></button></div></fieldset>
      <fieldset><legend data-label="startup"></legend><label class="check-option"><input id="autostart" type="checkbox"/><span data-label="autostartLabel"></span></label><p class="help" data-label="autostartHelp"></p></fieldset>
      <form id="shortcut-form"><label class="setting-label" for="shortcut-input" data-label="shortcutLabel"></label><div class="shortcut-field"><input id="shortcut-input" aria-describedby="shortcut-help" autocomplete="off" spellcheck="false"/><button id="shortcut-record" class="secondary" type="button" data-label="shortcutRecord"></button><button class="secondary" type="submit" data-label="shortcutApply"></button></div><p id="shortcut-help" class="help" data-label="shortcutRecordHint"></p><p id="shortcut-result" class="help" role="status"></p></form>
      <div class="setting-info"><label class="setting-label" data-label="captureShortcutLabel"></label><div class="shortcut-field"><button id="capture-shortcut-record" class="secondary shortcut-recorder" type="button"></button><button id="capture-shortcut-clear" class="secondary" type="button" data-label="shortcutClear"></button></div><p id="capture-shortcut-result" class="help" role="status"></p></div>
      <div class="setting-info"><h2 data-label="dataMaintenance"></h2><div class="maintenance-actions"><button id="btn-backup" class="secondary" type="button" data-label="hotBackupBtn"></button><button id="btn-export-zip" class="secondary" type="button" data-label="exportZipBtn"></button><button id="btn-integrity" class="secondary" type="button" data-label="integrityCheckBtn"></button><button id="btn-vacuum" class="secondary" type="button" data-label="vacuumBtn"></button></div>
        <label class="check-option"><input type="checkbox" id="include-trash"/><span data-label="includeTrash"></span></label>
        <p class="help" data-label="autoBackupSchedule"></p>
        <label class="setting-label" for="backup-list" data-label="backupInventory"></label>
        <select id="backup-list" style="max-width:100%" disabled></select>
        <button id="btn-restore" class="secondary" type="button" data-label="restoreBackupBtn" disabled></button>
        <label class="setting-label" for="import-policy" data-label="importPolicy"></label>
        <select id="import-policy"><option value="create_new" data-label="importCreate"></option><option value="skip_duplicate" data-label="importSkip"></option><option value="overwrite_by_title" data-label="importOverwrite"></option></select>
        <button id="btn-import" class="secondary" type="button" data-label="importFilesBtn"></button>
        <p id="maintenance-result" class="help" role="status"></p></div>
      <div class="setting-info"><h2 data-label="localOnlyHeading"></h2><p data-label="localOnlyBody"></p><span class="setting-label" data-label="dataLocation"></span><code id="data-path"></code></div>
      <div class="setting-info"><h2 data-label="tipsHeading"></h2><p data-label="tipsBody"></p><p data-label="tipsShortcuts"></p></div>
      <p class="app-version"></p>
    </div>`);
    const root = $('.settings-content', host.panel);
    const q = <T extends HTMLElement = HTMLElement>(selector: string) => $<T>(selector, root);
    const all = <T extends HTMLElement = HTMLElement>(selector: string) =>
      (typeof root?.querySelectorAll === 'function' ? root : document).querySelectorAll<T>(selector);
    const currentPanel = host.panelScope();
    const localize = () => {
      $('#panel-title').textContent = t('settings');
      for (const el of all('[data-label]')) {
        el.textContent = t(el.dataset.label as MessageKey);
      }
      q('#font-dec').setAttribute('aria-label', t('zoomOutLabel'));
      q('#font-inc').setAttribute('aria-label', t('zoomInLabel'));
      q('#data-path').textContent = info?.data_path || t('defaultDataPath');
      q('.app-version').textContent = `${preferences.brandName()} ${version}` +
        (info?.sqlite_version ? ` · SQLite ${info.sqlite_version}` : '');
    };
    localize();

    const radios = (name: string) => all<HTMLInputElement>(`input[name="${name}"]`);
    const syncThemeRadios = () => {
      if (!currentPanel()) return;
      for (const radio of radios('theme')) radio.checked = radio.value === settings.theme;
    };
    syncThemeRadios();
    for (const input of radios('theme')) {
      input.onchange = async () => {
        try {
          await actions.perform(async () => {
            await actions.bridge.data({ type: 'set_theme', theme: input.value as Settings['theme'] });
            settings.theme = input.value as Settings['theme'];
            preferences.applyTheme();
          });
        } finally {
          syncThemeRadios();
        }
      };
    }

    const tint = q<HTMLSelectElement>('select[name="paper-tint"]');
    tint.value = document.documentElement.dataset.paper ?? 'paper';
    tint.onchange = () => {
      document.documentElement.dataset.paper = tint.value;
      try { window.localStorage.setItem(tintKey, tint.value); }
      catch (error) { actions.notice(String(error)); }
    };

    for (const input of radios('locale')) {
      input.checked = input.value === (settings.locale ?? 'system');
      input.onchange = async () => {
        const body = $('#panel-body');
        const scroll = body.scrollTop;
        const changed = await actions.perform(() => preferences.setLocale(input.value as LocaleSetting));
        if (!currentPanel()) return;
        if (changed) {
          localize();
          void refreshBackups();
          input.focus({ preventScroll: true });
          body.scrollTop = scroll;
        }
        else for (const radio of radios('locale')) radio.checked = radio.value === (settings.locale ?? 'system');
      };
    }

    const fontDec = q<HTMLButtonElement>('#font-dec');
    const fontInc = q<HTMLButtonElement>('#font-inc');
    const syncFontLabel = () => {
      if (!currentPanel()) return;
      const size = settings.font_size ?? DEFAULT_FONT_SIZE;
      q('#font-size-val').textContent = `${size} px`;
      fontDec.disabled = size <= MIN_FONT_SIZE;
      fontInc.disabled = size >= MAX_FONT_SIZE;
    };
    syncFontLabel();
    fontDec.onclick = () => void preferences.applyZoom('out').then(syncFontLabel);
    fontInc.onclick = () => void preferences.applyZoom('in').then(syncFontLabel);
    q('#font-reset').onclick = () => void preferences.applyZoom('reset').then(syncFontLabel);

    const autostart = q<HTMLInputElement>('#autostart');
    autostart.checked = settings.autostart;
    autostart.onchange = async () => {
      const value = autostart.checked;
      try {
        await actions.perform(async () => {
          await actions.bridge.autostart(value);
          settings.autostart = value;
          if (info) info.autostart_error = null;
        });
      } finally {
        if (currentPanel()) autostart.checked = Boolean(settings.autostart);
      }
    };

    const shortcutInput = q<HTMLInputElement>('#shortcut-input');
    const shortcutResult = q('#shortcut-result');
    shortcutInput.value = info?.shortcut || settings.shortcut;
    const applyMainShortcut = async (value: string) => {
      const shortcut = await actions.bridge.shortcut(value);
      settings.shortcut = shortcut;
      if (info) { info.shortcut = shortcut; info.shortcut_error = null; }
      if (currentPanel()) shortcutInput.value = shortcut;
      return shortcut;
    };

    q('#shortcut-form').onsubmit = e => {
      e.preventDefault();
      const value = shortcutInput.value.trim();
      void actions.perform(async () => {
        try {
          const shortcut = await applyMainShortcut(value);
          if (currentPanel()) shortcutResult.textContent = t('shortcut.enabled', { shortcut });
        } catch (error) {
          if (currentPanel()) shortcutResult.textContent = String(error).replace(/^Error: /, '');
        }
      });
    };

    // The same field supports typing and chord capture. Only mount the
    // read-only recorder while the user has explicitly selected Record.
    const recordButton = q('#shortcut-record');
    let stopRecording: (() => void) | undefined;
    recordButton.onmousedown = event => {
      if (stopRecording) event.preventDefault();
    };
    recordButton.onclick = () => {
      if (stopRecording) {
        if (!shortcutInput.hasAttribute('aria-busy')) stopRecording();
        return;
      }
      const recorder = mountShortcutRecorder({
        control: shortcutInput, initialShortcut: shortcutInput.value,
        status: shortcutResult, t, apply: applyMainShortcut,
      });
      const observer = new MutationObserver(() => {
        if (!shortcutInput.classList.contains('recording') && !shortcutInput.hasAttribute('aria-busy')) {
          stopRecording?.();
        }
      });
      stopRecording = () => {
        observer.disconnect();
        recorder.destroy();
        shortcutInput.classList.remove('shortcut-recorder');
        recordButton.textContent = t('shortcutRecord');
        stopRecording = undefined;
      };
      observer.observe(shortcutInput, { attributes: true, attributeFilter: ['class', 'aria-busy'] });
      recordButton.textContent = t('shortcutCancel');
      shortcutInput.click();
    };
    host.onPanelClose(() => stopRecording?.());

    const capBtn = q<HTMLButtonElement>('#capture-shortcut-record');
    const capStatus = q('#capture-shortcut-result');
    const clearCapture = q<HTMLButtonElement>('#capture-shortcut-clear');
    const capInitial = info?.capture_shortcut || settings.capture_shortcut || '—';
    const captureRecorder = mountShortcutRecorder({
      control: capBtn,
      initialShortcut: capInitial,
      status: capStatus,
      t,
      apply: async value => {
        if (!actions.bridge.captureShortcut) throw new Error('unavailable');
        clearCapture.disabled = true;
        let saved: string;
        try {
          saved = await actions.bridge.captureShortcut(value);
        } finally {
          if (currentPanel()) clearCapture.disabled = false;
        }
        settings.capture_shortcut = saved;
        if (info) { info.capture_shortcut = saved; info.capture_shortcut_error = null; }
        return saved || '—';
      },
    });
    host.onPanelClose(() => captureRecorder.destroy());
    clearCapture.onclick = () => void actions.perform(async () => {
      if (!actions.bridge.captureShortcut || capBtn.hasAttribute('aria-busy')) return;
      capBtn.disabled = true;
      try {
        await actions.bridge.captureShortcut('');
        settings.capture_shortcut = '';
        if (info) info.capture_shortcut = '';
        if (!currentPanel()) return;
        captureRecorder.setValue('—');
        capStatus.textContent = '';
      } finally {
        if (currentPanel()) capBtn.disabled = false;
      }
    });

    const list = q<HTMLSelectElement>('#backup-list');
    const restore = q<HTMLButtonElement>('#btn-restore');
    const option = (textContent: string, value: string) => el('option', { textContent, value });
    let load = 0;
    const refreshBackups = async () => {
      const request = ++load;
      const selected = list.value;
      try {
        const entries = await actions.bridge.listBackups?.() ?? [];
        if (!currentPanel() || request !== load) return;
        const options = entries.map(entry => {
          const kind = t(entry.kind === 'manual' ? 'manualBackup' : entry.kind === 'auto' ? 'autoBackup' : 'rollbackBackup');
          const label = `${kind} · ${actions.i18n.formatDate(entry.modified_at)} · ${entry.relative_path} (${(entry.bytes / 1024).toFixed(1)} KB)`;
          return option(label, entry.relative_path);
        });
        list.replaceChildren(...(options.length ? options : [option(t('noBackups'), '')]));
        if (entries.some(entry => entry.relative_path === selected)) list.value = selected;
        list.disabled = !entries.length;
        restore.disabled = list.disabled || !actions.bridge.restoreBackup;
      } catch (error) {
        if (!currentPanel() || request !== load) return;
        list.disabled = restore.disabled = true;
        list.replaceChildren(option(t('backupListFailed', { error: String(error) }), ''));
      }
    };
    void refreshBackups();
    const includeTrash = q<HTMLInputElement>('#include-trash');
    restore.onclick = () => { if (list.value) void maintenance.restoreBackup(list.value); };
    q('#btn-backup').onclick = () => void maintenance.runHotBackup().then(refreshBackups);
    q('#btn-export-zip').onclick = () => void maintenance.runExportZip(includeTrash.checked);
    q('#btn-import').onclick = () => { ($('#import-file-input') as HTMLInputElement).click(); };
    q('#btn-integrity').onclick = () => void maintenance.runIntegrityCheck();
    q('#btn-vacuum').onclick = () => void maintenance.runVacuum();
  }
}
