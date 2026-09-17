import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Bridge } from './types';

export const bridge: Bridge = {
  data: request => invoke('data', { request }),
  info: () => invoke('desktop_info'),
  pin: value => invoke('set_pinned', { value }),
  shortcut: value => invoke('set_shortcut', { value }),
  autostart: value => invoke('set_autostart', { value }),
  window: action => invoke('window_action', { action }),
  listen: (event, handler) => listen(event, event => handler(event.payload)),
};
