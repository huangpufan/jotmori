import { version } from '../../package.json';
import type { MessageKey } from '../i18n';
import { DEFAULT_FONT_SIZE, MIN_FONT_SIZE, MAX_FONT_SIZE, type ZoomAction } from '../settings/font-zoom';
import { mountShortcutRecorder } from '../settings/shortcut-recorder';
import type { MaintenanceService } from '../services/maintenance';
import type { NoteActions } from '../shell/note-actions';
import type { DesktopInfo, LocaleSetting, Settings } from '../types';
import { $ } from '../ui/dom';
import type { ModalHost } from '../ui/modal-host';

interface Preferences {
  readonly settings?: Settings;
  readonly info?: DesktopInfo;
  applyZoom(action: ZoomAction): Promise<void>;
  setLocale(locale: LocaleSetting): Promise<void>;
  applyTheme(): void;
  brandName(): string;
}

export class SettingsPanel {
  constructor(private actions: Pick<NoteActions, 'busy' | 'perform' | 'i18n' | 'bridge'>,
    private host: ModalHost, private preferences: Preferences, private maintenance: MaintenanceService) {}

  openSettings() {
    if (!this.preferences.settings || this.actions.busy) return;
    const t = this.actions.i18n.t;
    this.host.openPanel('settings', t('settings'), `<div class="settings-content">
      <fieldset><legend data-label="appearance"></legend><div class="theme-options"><label><input type="radio" name="theme" value="system"/><span data-label="themeSystem"></span></label><label><input type="radio" name="theme" value="light"/><span data-label="themeLight"></span></label><label><input type="radio" name="theme" value="dark"/><span data-label="themeDark"></span></label></div></fieldset>
      <fieldset><legend data-label="language"></legend><div class="theme-options"><label><input type="radio" name="locale" value="system"/><span data-label="langSystem"></span></label><label><input type="radio" name="locale" value="zh-CN"/><span data-label="langZh"></span></label><label><input type="radio" name="locale" value="en-US"/><span data-label="langEn"></span></label></div></fieldset>
      <fieldset><legend data-label="fontSizeLabel"></legend><div class="zoom-controls"><button id="font-dec" aria-label="${t('zoomOutLabel')}" class="secondary" type="button">A-</button><span id="font-size-val"></span><button id="font-inc" aria-label="${t('zoomInLabel')}" class="secondary" type="button">A+</button><button id="font-reset" class="secondary" type="button" data-label="zoomReset"></button></div></fieldset>
      <fieldset><legend data-label="startup"></legend><label class="check-option"><input id="autostart" type="checkbox"/><span data-label="autostartLabel"></span></label><p class="help" data-label="autostartHelp"></p></fieldset>
      <form id="shortcut-form"><label class="setting-label" for="shortcut-input" data-label="shortcutLabel"></label><div class="shortcut-field"><input id="shortcut-input" aria-describedby="shortcut-help" autocomplete="off" spellcheck="false"/><button id="shortcut-record" class="secondary" type="button" data-label="shortcutRecord"></button><button class="secondary" type="submit" data-label="shortcutApply"></button></div><p id="shortcut-help" class="help" data-label="shortcutRecordHint"></p><p id="shortcut-result" class="help" role="status"></p></form>
      <div class="setting-info"><label class="setting-label" data-label="captureShortcutLabel"></label><div class="shortcut-field"><button id="capture-shortcut-record" class="secondary shortcut-recorder" type="button"></button><button id="capture-shortcut-clear" class="secondary" type="button" data-label="shortcutClear"></button></div><p id="capture-shortcut-result" class="help" role="status"></p></div>
      <div class="setting-info"><h2 data-label="dataMaintenance"></h2><div class="maintenance-actions"><button id="btn-backup" class="secondary" type="button" data-label="hotBackupBtn"></button><button id="btn-export-zip" class="secondary" type="button" data-label="exportZipBtn"></button><button id="btn-import" class="secondary" type="button" data-label="importFilesBtn"></button><button id="btn-integrity" class="secondary" type="button" data-label="integrityCheckBtn"></button><button id="btn-vacuum" class="secondary" type="button" data-label="vacuumBtn"></button></div><p id="maintenance-result" class="help" role="status"></p></div>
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

    for (const input of document.querySelectorAll<HTMLInputElement>('input[name="theme"]')) {
      input.checked = input.value === this.preferences.settings.theme;
      input.onchange = () => void this.actions.perform(async () => {
        const old = this.preferences.settings!.theme;
        try {
          await this.actions.bridge.data({ type: 'set_theme', theme: input.value as Settings['theme'] });
          this.preferences.settings!.theme = input.value as Settings['theme'];
          this.preferences.applyTheme();
        } catch (e) {
          if (currentPanel()) $<HTMLInputElement>(`input[name="theme"][value="${old}"]`).checked = true;
          throw e;
        }
      });
    }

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
    autostart.onchange = () => {
      const value = autostart.checked;
      void this.actions.perform(async () => {
        try {
          await this.actions.bridge.autostart(value);
          this.preferences.settings!.autostart = value;
          if (this.preferences.info) this.preferences.info.autostart_error = null;
        } catch (e) {
          if (currentPanel()) autostart.checked = !value;
          throw e;
        }
      });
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

    $('#btn-backup').onclick = () => void this.maintenance.runHotBackup();
    $('#btn-export-zip').onclick = () => void this.maintenance.runExportZip();
    $('#btn-import').onclick = () => { ($('#import-file-input') as HTMLInputElement).click(); };
    $('#btn-integrity').onclick = () => void this.maintenance.runIntegrityCheck();
    $('#btn-vacuum').onclick = () => void this.maintenance.runVacuum();
  }
}
