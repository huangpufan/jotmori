export interface SearchParams {
  query: string;
  deleted: boolean;
  tag: string | null;
  starred_only: boolean;
  limit: number;
}

interface Match {
  match_start_utf16: number;
  match_end_utf16: number;
  snippet: string;
  snippet_match_start: number;
  snippet_match_end: number;
}

export interface SearchHit extends Match {
  id: string;
  revision: number;
  starred: boolean;
  tags: string[];
  display_title: string;
  display_preview: string;
}

export interface TagSummary { tag: string; count: number }

export interface HistoryHit extends Match {
  note_id: string;
  note_title: string;
  note_deleted: boolean;
  version_id: number;
  version_created_at: number;
  version_reason: string;
  disappeared_before_version_id: number | null;
  disappeared_at: number | null;
  disappeared_reason: string | null;
  still_in_current: boolean;
  matched_text: string;
}

export interface HistorySearchResult {
  hits: HistoryHit[];
  cancelled: boolean;
  scanned_versions: number;
}

export interface JumpToNote {
  noteId: string;
  expectedRevision: number;
  selection: { start: number; end: number };
  query: string;
}

export interface SearchPaletteActions {
  searchNotes(params: SearchParams, signal: AbortSignal): Promise<SearchHit[]>;
  listTags(signal: AbortSignal): Promise<TagSummary[]>;
  searchHistory(query: string, limit: number, signal: AbortSignal): Promise<HistorySearchResult>;
  onJumpToNote(jump: JumpToNote): void | Promise<void>;
  onCopySnippet(snippet: string): void | Promise<void>;
  /** Use note_id + version_id to fetch the full version for a new note. */
  onRestoreAsNew(hit: HistoryHit): void | Promise<void>;
}
