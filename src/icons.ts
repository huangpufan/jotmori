const paths: Record<string, string> = {
  note: 'M6 3h9l4 4v14H6zM15 3v5h4M9 12h7M9 16h5',
  down: 'm7 10 5 5 5-5',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3"/>',
  check: 'm5 12 4 4L19 6',
  plus: 'M12 5v14M5 12h14',
  pin: 'm8 3 8 0-1 6 3 3v2H6v-2l3-3zM12 14v7',
  star: 'm12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 20.9l1.1-6.5L2.6 9.8l6.5-.9z',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  close: 'm6 6 12 12M18 6 6 18',
  history: 'M4 9a8 8 0 1 1 0 6M4 3v6h6M12 7v5l3 2',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7',
  settings: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  undo: 'M4 4v6h6M4 10c3-6 14-6 15 2 1 6-5 9-10 7',
  redo: 'M20 4v6h-6M20 10C17 4 6 4 5 12c-1 6 5 9 10 7',
  exit: 'M10 4H5v16h5M10 12h11m-4-4 4 4-4 4',
  command: 'M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3z',
  find: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.3-4.3M8 11h6"/>',
  download: 'M12 3v12m-4-4 4 4 4-4M4 19h16',
};
export const icon = (name: string) => {
  const p = paths[name] || '';
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${p && p[0] !== '<' ? `<path d="${p}"/>` : p}</svg>`;
};
