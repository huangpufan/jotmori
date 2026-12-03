import { registerWindowCommand } from '../search/commands';
import { version } from '../../package.json';
import type { MessageKey } from '../i18n';
import { DEFAULT_FONT_SIZE, MIN_FONT_SIZE, MAX_FONT_SIZE, type ZoomAction } from '../settings/font-zoom';
import { mountShortcutRecorder } from '../settings/shortcut-recorder';
import type { MaintenanceService } from '../services/maintenance';
import type { NoteActions } from '../shell/note-actions';
import type { DesktopInfo, LocaleSetting, Settings } from '../types';
import { $ } from '../ui/dom';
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

  openSettings() {
    if (!this.preferences.settings || this.actions.busy) return;
    const t = this.actions.i18n.t;
    this.host.openPanel('settings', t('settings'), `<div class="settings-content">
      <fieldset><legend data-label="appearance"></legend><div class="theme-options"><label><input type="radio" name="theme" value="system"/><span data-label="themeSystem"></span></label><label><input type="radio" name="theme" value="light"/><span data-label="themeLight"></span></label><label><input type="radio" name="theme" value="dark"/><span data-label="themeDark"></span></label></div></fieldset>
      <label><span data-label="paperTint"></span> <select name="paper-tint"><option value="paper" data-label="paper"></option><option value="warm" data-label="warm"></option><option value="sage" data-label="sage"></option><option value="slate" data-label="slate"></option></select></label>
      <fieldset><legend data-label="language"></legend><div class="theme-options"><label><input type="radio" name="locale" value="system"/><span data-label="langSystem"></span></label><label><input type="radio" name="locale" value="zh-CN"/><span data-label="langZh"></span></label><label><input type="radio" name="locale" value="en-US"/><span data-label="langEn"></span></label></div></fieldset>
      <fieldset><legend data-label="fontSizeLabel"></legend><div class="zoom-controls"><button id="font-dec" aria-label="${t('zoomOutLabel')}" class="secondary" type="button">A-</button><span id="font-size-val"></span><button id="font-inc" aria-label="${t('zoomInLabel')}" class="secondary" type="button">A+</button><button id="font-reset" class="secondary" type="button" data-label="zoomReset"></button></div></fieldset>
      <fieldset><legend data-label="startup"></legend><label class="check-option"><input id="autostart" type="checkbox"/><span data-label="autostartLabel"></span></label><p class="help" data-label="autostartHelp"></p></fieldset>
      <form id="shortcut-form"><label class="setting-label" for="shortcut-input" data-label="shortcutLabel"></label><div class="shortcut-field"><input id="shortcut-input" aria-describedby="shortcut-help" autocomplete="off" spellcheck="false"/><button id="shortcut-record" class="secondary" type="button" data-label="shortcutRecord"></button><button class="secondary" type="submit" data-label="shortcutApply"></button></div><p id="shortcut-help" class="help" data-label="shortcutRecordHint"></p><p id="shortcut-result" class="help" role="status"></p></form>
      <div class="setting-info"><label class="setting-label" data-label="captureShortcutLabel"></label><div class="shortcut-field"><button id="capture-shortcut-record" class="secondary shortcut-recorder" type="button"></button><button id="capture-shortcut-clear" class="secondary" type="button" data-label="shortcutClear"></button></div><p id="capture-shortcut-result" class="help" role="status"></p></div>
      <div class="setting-info"><h2 data-label="dataMaintenance"></h2><div class="maintenance-actions"><button id="btn-backup" class="secondary" type="button" data-label="hotBackupBtn"></button><button id="btn-export-zip" class="secondary" type="button" data-label="exportZipBtn"></button><button id="btn-integrity" class="secondary" type="button" data-label="integrityCheckBtn"></button><button id="btn-vacuum" class="secondary" type="button" data-label="vacuumBtn"></button></div>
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
    const currentPanel = this.host.panelScope();
    for (const el of document.querySelectorAll<HTMLElement>('.settings-content [data-label]')) {
      el.textContent = t(el.dataset.label as MessageKey);
    }
    $('.app-version').textContent = `${this.preferences.brandName()} ${version}` +
      (this.preferences.info?.sqlite_version ? ` · SQLite ${this.preferences.info.sqlite_version}` : '');

    const syncThemeRadios = () => {
      if (!currentPanel()) return;
      const confirmed = this.preferences.settings?.theme;
      for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="theme"]')) {
        radio.checked = radio.value === confirmed;
      }
    };
    for (const input of document.querySelectorAll<HTMLInputElement>('input[name="theme"]')) {
      input.checked = input.value === this.preferences.settings.theme;
      input.onchange = async () => {
        try {
          await this.actions.perform(async () => {
            await this.actions.bridge.data({ type: 'set_theme', theme: input.value as Settings['theme'] });
            this.preferences.settings!.theme = input.value as Settings['theme'];
            this.preferences.applyTheme();
          });
        } finally {
          syncThemeRadios();
        }
      };
    }

    const tint = $<HTMLSelectElement>('.settings-content select[name="paper-tint"]');
    tint.value = document.documentElement.dataset.paper ?? 'paper';
    tint.onchange = () => {
      document.documentElement.dataset.paper = tint.value;
      try { window.localStorage.setItem(tintKey, tint.value); }
      catch (error) { this.actions.notice(String(error)); }
    };

    const currentLocale = this.preferences.settings.locale ?? 'system';
    for (const input of document.querySelectorAll<HTMLInputElement>('input[name="locale"]')) {
      input.checked = input.value === currentLocale;
      input.onchange = async () => {
        const changed = await this.actions.perform(() => this.preferences.setLocale(input.value as LocaleSetting));
        if (!currentPanel()) return;
        if (changed) this.openSettings();
        else for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="locale"]')) {
          radio.checked = radio.value === (this.preferences.settings?.locale ?? 'system');
        }
      };
    }

    const syncFontLabel = () => {
      if (!currentPanel()) return;
      const size = this.preferences.settings?.font_size ?? DEFAULT_FONT_SIZE;
      $('#font-size-val').textContent = `${size} px`;
      $<HTMLButtonElement>('#font-dec').disabled = size <= MIN_FONT_SIZE;
      $<HTMLButtonElement>('#font-inc').disabled = size >= MAX_FONT_SIZE;
    };
    syncFontLabel();
    $('#font-dec').onclick = () => void this.preferences.applyZoom('out').then(syncFontLabel);
    $('#font-inc').onclick = () => void this.preferences.applyZoom('in').then(syncFontLabel);
    $('#font-reset').onclick = () => void this.preferences.applyZoom('reset').then(syncFontLabel);

    const autostart = $('#autostart') as HTMLInputElement;
    autostart.checked = this.preferences.settings.autostart;
    autostart.onchange = async () => {
      const value = autostart.checked;
      try {
        await this.actions.perform(async () => {
          await this.actions.bridge.autostart(value);
          this.preferences.settings!.autostart = value;
          if (this.preferences.info) this.preferences.info.autostart_error = null;
        });
      } finally {
        if (currentPanel()) autostart.checked = Boolean(this.preferences.settings?.autostart);
      }
    };

    const shortcutInput = $('#shortcut-input') as HTMLInputElement;
    shortcutInput.value = this.preferences.info?.shortcut || this.preferences.settings.shortcut;
    $('#data-path').textContent = this.preferences.info?.data_path || t('defaultDataPath');

    const applyMainShortcut = async (value: string) => {
      const shortcut = await this.actions.bridge.shortcut(value);
      this.preferences.settings!.shortcut = shortcut;
      if (this.preferences.info) { this.preferences.info.shortcut = shortcut; this.preferences.info.shortcut_error = null; }
      if (currentPanel()) shortcutInput.value = shortcut;
      return shortcut;
    };

    $('#shortcut-form').onsubmit = e => {
      e.preventDefault();
      const value = shortcutInput.value.trim();
      void this.actions.perform(async () => {
        try {
          const shortcut = await applyMainShortcut(value);
          if (currentPanel()) $('#shortcut-result').textContent = t('shortcut.enabled', { shortcut });
        } catch (error) {
          if (currentPanel()) $('#shortcut-result').textContent = String(error).replace(/^Error: /, '');
        }
      });
    };

    // The same field supports typing and chord capture. Only mount the
    // read-only recorder while the user has explicitly selected Record.
    const recordButton = $('#shortcut-record');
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
        status: $('#shortcut-result'), t, apply: applyMainShortcut,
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
    this.host.onPanelClose(() => stopRecording?.());

    const capBtn = $('#capture-shortcut-record') as HTMLButtonElement;
    const capStatus = $('#capture-shortcut-result');
    const clearCapture = $<HTMLButtonElement>('#capture-shortcut-clear');
    const capInitial = this.preferences.info?.capture_shortcut || this.preferences.settings.capture_shortcut || '—';
    const captureRecorder = mountShortcutRecorder({
      control: capBtn,
      initialShortcut: capInitial,
      status: capStatus,
      t,
      apply: async value => {
        if (!this.actions.bridge.captureShortcut) throw new Error('unavailable');
        clearCapture.disabled = true;
        let saved: string;
        try {
          saved = await this.actions.bridge.captureShortcut(value);
        } finally {
          if (currentPanel()) clearCapture.disabled = false;
        }
        this.preferences.settings!.capture_shortcut = saved;
        if (this.preferences.info) { this.preferences.info.capture_shortcut = saved; this.preferences.info.capture_shortcut_error = null; }
        return saved || '—';
      },
    });
    this.host.onPanelClose(() => captureRecorder.destroy());
    clearCapture.onclick = () => void this.actions.perform(async () => {
      if (!this.actions.bridge.captureShortcut || capBtn.hasAttribute('aria-busy')) return;
      capBtn.disabled = true;
      try {
        await this.actions.bridge.captureShortcut('');
        this.preferences.settings!.capture_shortcut = '';
        if (this.preferences.info) this.preferences.info.capture_shortcut = '';
        if (!currentPanel()) return;
        captureRecorder.setValue('—');
        capStatus.textContent = '';
      } finally {
        if (currentPanel()) capBtn.disabled = false;
      }
    });

    const list = $<HTMLSelectElement>('#backup-list');
    const restore = $<HTMLButtonElement>('#btn-restore');
    const option = (label: string, value: string) => {
      const el = document.createElement('option');
      el.textContent = label;
      el.value = value;
      return el;
    };
    let load = 0;
    const refreshBackups = async () => {
      const request = ++load;
      const selected = list.value;
      try {
        const entries = await this.actions.bridge.listBackups?.() ?? [];
        if (!currentPanel() || request !== load) return;
        const options = entries.map(entry => {
          const kind = t(entry.kind === 'manual' ? 'manualBackup' : entry.kind === 'auto' ? 'autoBackup' : 'rollbackBackup');
          const label = `${kind} · ${this.actions.i18n.formatDate(entry.modified_at)} · ${entry.relative_path} (${(entry.bytes / 1024).toFixed(1)} KB)`;
          return option(label, entry.relative_path);
        });
        list.replaceChildren(...(options.length ? options : [option(t('noBackups'), '')]));
        if (entries.some(entry => entry.relative_path === selected)) list.value = selected;
        list.disabled = !entries.length;
        restore.disabled = list.disabled || !this.actions.bridge.restoreBackup;
      } catch (error) {
        if (!currentPanel() || request !== load) return;
        list.disabled = restore.disabled = true;
        list.replaceChildren(option(t('backupListFailed', { error: String(error) }), ''));
      }
    };
    void refreshBackups();
    restore.onclick = () => { if (list.value) void this.maintenance.restoreBackup(list.value); };
    $('#btn-backup').onclick = () => void this.maintenance.runHotBackup().then(refreshBackups);
    $('#btn-export-zip').onclick = () => void this.maintenance.runExportZip();
    $('#btn-import').onclick = () => { ($('#import-file-input') as HTMLInputElement).click(); };
    $('#btn-integrity').onclick = () => void this.maintenance.runIntegrityCheck();
    $('#btn-vacuum').onclick = () => void this.maintenance.runVacuum();
  }
}
