import type { HistorySearchResult, SearchHit, TagSummary } from './search/types';

export type LocaleSetting = 'system' | 'zh-CN' | 'en-US';
export type ImportConflictPolicy = 'create_new' | 'skip_duplicate' | 'overwrite_by_title';

export interface Note {
  id: string;
  content: string;
  revision: number;
  updated_at: number;
  deleted_at: number | null;
  selection_start: number;
  selection_end: number;
  starred?: boolean;
}
export interface Summary {
  id: string;
  title: string;
  preview: string;
  updated_at: number;
  deleted_at: number | null;
  starred?: boolean;
}
export interface Version {
  id: number;
  note_id: string;
  content: string;
  created_at: number;
  reason: string;
}
export interface Settings {
  theme: 'light' | 'dark' | 'system';
  shortcut: string;
  pinned: boolean;
  autostart: boolean;
  active_id: string;
  locale?: LocaleSetting;
  font_size?: number;
  capture_shortcut?: string;
  scratchpad_id?: string;
}
export interface Bootstrap {
  notes: Summary[];
  active: Note;
  settings: Settings;
}
export interface DesktopInfo {
  shortcut_error: string | null;
  autostart_error: string | null;
  pinned: boolean;
  data_path: string;
  shortcut: string;
  capture_shortcut?: string;
  capture_shortcut_error?: string | null;
  sqlite_version?: string;
}
export interface BackupReport {
  path: string;
  bytes: number;
  notes_count: number;
  versions_count: number;
  sqlite_version: string;
  quick_check: string;
  foreign_key_ok: boolean;
  sha256: string;
}
export interface BackupEntry {
  name: string;
  relative_path: string;
  bytes: number;
  modified_at: number;
  kind: 'manual' | 'auto' | 'v1_rollback';
}
export interface RestoreReport {
  sha256: string;
  db_path: string;
  notes_count: number;
  versions_count: number;
  schema_version: number;
}
export interface ExportReport {
  path: string;
  bytes: number;
  notes_count: number;
}
export interface IntegrityReport {
  quick_check: string;
  foreign_key_ok: boolean;
  sqlite_version: string;
  schema_version: number;
  notes_count: number;
  trashed_count: number;
  versions_count: number;
  db_bytes: number;
  wal_bytes: number;
}
export interface VacuumReport {
  before_bytes: number;
  after_bytes: number;
  freed_bytes: number;
}
export interface ImportInput {
  filename: string;
  content: string;
}
export interface ImportReport {
  imported_ids: string[];
  skipped: number;
  overwritten: number;
}
export interface PurgeReport {
  purged_notes: number;
  purged_versions: number;
}

export type { HistorySearchResult, SearchHit, TagSummary };

export type Request =
  | { type: 'bootstrap'; include_notes?: boolean }
  | { type: 'create_note' | 'db_info' | 'list_tags' | 'integrity_check' | 'vacuum' }
  | { type: 'list_notes'; query: string; deleted: boolean }
  | {
    type: 'search_notes';
    query: string;
    deleted: boolean;
    tag?: string | null;
    starred_only?: boolean;
    limit?: number;
    backlink_target?: string | null;
    open_tasks_only?: boolean;
    sort_by_title?: boolean;
  }
  | { type: 'search_history'; query: string; limit?: number }
  | { type: 'get_note' | 'set_active' | 'list_versions' | 'restore_note'; id: string }
  | { type: 'purge_note'; id: string; expected_deleted_at?: number }
  | { type: 'set_starred'; id: string; starred: boolean }
  | {
    type: 'save_note';
    id: string;
    content: string;
    revision: number;
    selection_start: number;
    selection_end: number;
    base_revision?: number;
    writer_id?: string;
  }
  | { type: 'save_selection'; id: string; revision: number; selection_start: number; selection_end: number }
  | { type: 'snapshot'; id: string; revision: number | null; reason: string }
  | { type: 'get_version'; id: string; version_id: number }
  | { type: 'restore_version_as_new_note'; id: string; version_id: number }
  | { type: 'restore_version'; id: string; version_id: number; expected_revision: number }
  | { type: 'trash_note'; id: string; revision: number }
  | { type: 'empty_trash'; expected_ids: string[]; expected_tokens?: Array<{ id: string; deleted_at: number }> }
  | { type: 'import_files'; files: ImportInput[]; policy: ImportConflictPolicy }
  | { type: 'append_scratchpad'; text: string }
  | { type: 'set_theme'; theme: Settings['theme'] }
  | { type: 'set_locale'; locale: LocaleSetting }
  | { type: 'set_font_size'; font_size: number };

export type Data = <T>(request: Request) => Promise<T>;
export type WindowAction = 'hide' | 'quit' | 'force_quit' | 'show' | 'drag' | 'cancel';

export interface Bridge {
  data: Data;
  info(): Promise<DesktopInfo>;
  pin(value: boolean): Promise<boolean>;
  shortcut(value: string): Promise<string>;
  captureShortcut?(value: string): Promise<string>;
  autostart(value: boolean): Promise<boolean>;
  window(action: WindowAction): Promise<void>;
  listen(event: string, handler: (payload: unknown) => void): Promise<() => void>;
  openExternalUrl?(url: string): Promise<void>;
  captureClipboard?(): Promise<{ note: Note; created: boolean }>;
  refreshTray?(locale?: string): Promise<void>;
  cancelHistorySearch?(): Promise<void>;
  recallTraceMark?(id: number, stage: 'editor_ready' | 'first_input'): Promise<void>;
  hotBackup?(destPath?: string): Promise<BackupReport>;
  listBackups?(): Promise<BackupEntry[]>;
  runAutoBackup?(): Promise<BackupReport | null>;
  restoreBackup?(backupPath: string, targetDir?: string): Promise<RestoreReport>;
  exportNoteMarkdown?(noteId: string, destPath?: string): Promise<ExportReport>;
  exportAllZip?(includeDeleted: boolean, destPath?: string): Promise<ExportReport>;
}
