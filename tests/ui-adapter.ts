// This entry point is served by Vite only for verification; production uses src/main.ts.
import { App } from '../src/app';
import type { Bridge, Note, Request } from '../src/types';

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
  refreshTray: async () => {},
  cancelHistorySearch: async () => {},
  recallTraceMark: async () => {},
};
new App(bridge);
