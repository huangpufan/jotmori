export interface Note { id: string; content: string; revision: number; updated_at: number; deleted_at: number | null; selection_start: number; selection_end: number; starred?: boolean }
export interface Summary { id: string; title: string; preview: string; updated_at: number; deleted_at: number | null; starred?: boolean }
export interface Version { id: number; note_id: string; content: string; created_at: number; reason: string }
export interface Settings { theme: 'light' | 'dark' | 'system'; shortcut: string; pinned: boolean; autostart: boolean; active_id: string }
export interface Bootstrap { notes: Summary[]; active: Note; settings: Settings }
export interface DesktopInfo { shortcut_error: string | null; autostart_error: string | null; pinned: boolean; data_path: string; shortcut: string }
export type Request =
  | { type: 'bootstrap' | 'create_note' | 'db_info' }
  | { type: 'list_notes'; query: string; deleted: boolean }
  | { type: 'get_note' | 'set_active' | 'list_versions' | 'restore_note'; id: string }
  | { type: 'save_note'; id: string; content: string; revision: number; selection_start: number; selection_end: number }
  | { type: 'save_selection'; id: string; revision: number; selection_start: number; selection_end: number }
  | { type: 'snapshot'; id: string; revision: number | null; reason: string }
  | { type: 'get_version'; id: string; version_id: number }
  | { type: 'restore_version'; id: string; version_id: number; expected_revision: number }
  | { type: 'trash_note'; id: string; revision: number }
  | { type: 'set_theme'; theme: Settings['theme'] };
export type Data = <T>(request: Request) => Promise<T>;
export type WindowAction = 'hide' | 'quit' | 'force_quit' | 'show' | 'drag' | 'cancel';
export interface Bridge {
  data: Data;
  info(): Promise<DesktopInfo>;
  pin(value: boolean): Promise<boolean>;
  shortcut(value: string): Promise<string>;
  autostart(value: boolean): Promise<boolean>;
  window(action: WindowAction): Promise<void>;
  listen(event: string, handler: (payload: unknown) => void): Promise<() => void>;
}
