export const DEFAULT_FONT_SIZE = 16;
export const MIN_FONT_SIZE = 12;
export const MAX_FONT_SIZE = 28;
export const FONT_STEP = 1;

export type ZoomAction = 'in' | 'out' | 'reset';
export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export function clampFontSize(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_FONT_SIZE;
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(n)));
}

export function zoomStep(current: number, action: ZoomAction): number {
  if (action === 'reset') return DEFAULT_FONT_SIZE;
  return clampFontSize(clampFontSize(current) + (action === 'in' ? FONT_STEP : -FONT_STEP));
}

export function fontZoomFromKeyEvent(e: KeyLike): ZoomAction | null {
  if (!e.ctrlKey || e.altKey || e.metaKey || e.isComposing || e.key === 'Process' || e.keyCode === 229) return null;
  switch (e.key) {
    case '=':
    case '+': return 'in';
    case '-': return 'out';
    case '0': return 'reset';
    default: return null;
  }
}

export function applyEditorFontSize(root: HTMLElement, size: number): void {
  root.style.setProperty('--editor-font-size', `${clampFontSize(size)}px`);
}
