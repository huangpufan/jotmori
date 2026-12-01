import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Bridge } from './types';

export interface WindowBridge extends Bridge {
  setWindowTheme?(dark: boolean): Promise<void>;
}

export const bridge: WindowBridge = {
  setWindowTheme: dark => invoke('set_window_theme', { dark }),
  data: request => invoke('data', { request }),
  info: () => invoke('desktop_info'),
  pin: value => invoke('set_pinned', { value }),
  shortcut: value => invoke('set_shortcut', { value }),
  captureShortcut: value => invoke('set_capture_shortcut', { value }),
  autostart: value => invoke('set_autostart', { value }),
  window: action => invoke('window_action', { action }),
  listen: (event, handler) => listen(event, event => handler(event.payload)),
  openExternalUrl: url => invoke('open_external_url', { url }),
  captureClipboard: () => invoke('capture_clipboard'),
  refreshTray: locale => invoke('refresh_tray', { locale }),
  cancelHistorySearch: () => invoke('cancel_history_search'),
  recallTraceMark: (id, stage) => invoke('recall_trace_mark', { id, stage }),
  hotBackup: destPath => invoke('hot_backup', { destPath }),
  listBackups: () => invoke('list_backups'),
  runAutoBackup: () => invoke('run_auto_backup'),
  restoreBackup: (backupPath, targetDir) => invoke('restore_backup', { backupPath, targetDir }),
  exportNoteMarkdown: (noteId, destPath) => invoke('export_note_markdown', { noteId, destPath }),
  exportAllZip: (includeDeleted, destPath) => invoke('export_all_zip', { includeDeleted, destPath }),
};
