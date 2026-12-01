// This entry point is served by Vite only for verification; production uses src/main.ts.
import { App } from '../src/app';
import type { BackupEntry, BackupReport, Bridge, IntegrityReport, Note, Request } from '../src/types';

const handlers = new Map<string, ((payload: unknown) => void)[]>();
const state = {
  hidden: false,
  quit: false,
  pinned: false,
  autostart: false,
  shortcut: 'Ctrl+Alt+N',
  capture_shortcut: '',
  openedUrls: [] as string[],
  requests: [] as Request[],
  actions: [] as string[],
  emit(event: string, payload?: unknown) {
    if (event === 'focus-editor') state.hidden = false;
    handlers.get(event)?.forEach(fn => fn(payload));
  },
};
Object.assign(window, { __test: state });

// Filesystem commands belong to the native host. Keep their fixtures per page while
// maintenance data requests (including import, integrity and vacuum) use real SQLite.
const backups = new Map<string, BackupReport>();
const fixtureSha = '0123456789abcdef'.repeat(4);

const bridge: Bridge = {
  data: async request => {
    state.requests.push(request);
    const response = await fetch('/__test/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    const result = await response.json();
    if (!result.ok) throw new Error(result.error);
    return result.value;
  },
  info: async () => ({
    pinned: state.pinned,
    shortcut: state.shortcut,
    shortcut_error: null,
    capture_shortcut: state.capture_shortcut,
    capture_shortcut_error: null,
    autostart_error: null,
    data_path: '测试专用临时目录 / notes.db',
    sqlite_version: '3.54.1',
  }),
  pin: async value => {
    state.pinned = value;
    state.emit('pinned-changed', value);
    return value;
  },
  shortcut: async value => {
    if (value === 'Ctrl+Alt+X') throw new Error('这个快捷键已被占用。原有快捷键仍然保留。');
    state.shortcut = value;
    return value;
  },
  captureShortcut: async value => {
    if (value === 'Ctrl+Alt+X') throw new Error('这个快捷键已被占用。原有快捷键仍然保留。');
    state.capture_shortcut = value;
    return value;
  },
  autostart: async value => {
    state.autostart = value;
    return value;
  },
  window: async action => {
    state.actions.push(action);
    if (action === 'hide') state.hidden = true;
    if (action === 'quit' || action === 'force_quit') state.quit = true;
    if (action === 'show') state.emit('focus-editor');
  },
  listen: async (event, handler) => {
    handlers.set(event, [...(handlers.get(event) || []), handler]);
    return () => handlers.set(event, (handlers.get(event) || []).filter(fn => fn !== handler));
  },
  openExternalUrl: async url => {
    state.openedUrls.push(url);
  },
  captureClipboard: async () => {
    const text = await navigator.clipboard.readText();
    return bridge.data<{ note: Note; created: boolean }>({ type: 'append_scratchpad', text });
  },
  listBackups: async () => Array.from(backups.values(), (report): BackupEntry => ({
    name: report.path.split('/').at(-1)!, relative_path: report.path,
    kind: 'manual', bytes: report.bytes, modified_at: 1700000000000,
  })),
  hotBackup: async () => {
    const path = `backups/test-${backups.size + 1}.db`;
    const stats = await bridge.data<IntegrityReport>({ type: 'integrity_check' });
    const report = { ...stats, path, bytes: stats.db_bytes, sha256: fixtureSha };
    backups.set(path, report);
    return report;
  },
  runAutoBackup: async () => null,
  restoreBackup: async path => {
    const report = backups.get(path);
    if (!report) throw new Error('Missing test backup');
    state.actions.push('restore:' + path);
    return { db_path: 'restored/test/notes.db', notes_count: report.notes_count,
      versions_count: report.versions_count, schema_version: 2, sha256: fixtureSha };
  },
  exportAllZip: async () => {
    const stats = await bridge.data<IntegrityReport>({ type: 'integrity_check' });
    return { path: 'exports/notes.zip', bytes: stats.db_bytes, notes_count: stats.notes_count };
  },
  exportNoteMarkdown: async id => {
    const note = await bridge.data<Note>({ type: 'get_note', id });
    return { path: 'exports/note.md', bytes: new Blob([note.content]).size, notes_count: 1 };
  },
  refreshTray: async () => {},
  cancelHistorySearch: async () => {},
  recallTraceMark: async () => {},
};
new App(bridge);
