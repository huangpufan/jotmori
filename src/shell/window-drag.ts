import type { Bridge } from '../types';

export function bindWindowDrag(bridge: Bridge, notice: (message: string) => void, signal: AbortSignal) {
  const threshold = 5;
  let gesture: AbortController | undefined;
  document.addEventListener('pointerdown', event => {
    gesture?.abort();
    if (event.button !== 0 || isEditingSurface(event.target)) return;
    const current = new AbortController();
    gesture = current;
    const capture = { capture: true, signal: current.signal };
    const originX = event.clientX;
    const originY = event.clientY;
    const needsMove = isControl(event.target);
    let dragged = false;
    let moved = false;
    const beginDrag = () => {
      if (dragged) return;
      dragged = true;
      void bridge.window('drag').catch(e => notice(String(e)));
    };
    if (!needsMove) beginDrag();
    const onMove = (next: PointerEvent) => {
      if (!(next.buttons & 1)) return;
      if (Math.hypot(next.clientX - originX, next.clientY - originY) < threshold) return;
      moved = true;
      if (needsMove) beginDrag();
    };
    const onClick = (click: MouseEvent) => {
      if (moved && click.detail) { click.preventDefault(); click.stopPropagation(); }
    };
    const finish = () => { window.setTimeout(() => current.abort(), 0); };
    window.addEventListener('pointermove', onMove, capture);
    window.addEventListener('pointerup', finish, capture);
    window.addEventListener('pointercancel', finish, capture);
    window.addEventListener('click', onClick, capture);
  }, { capture: true, signal });
  signal.addEventListener('abort', () => gesture?.abort(), { once: true });
}

function isEditingSurface(target: EventTarget | null) {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (!el || el.closest('#data-path, .markdown-document, .jot-find-bar')) return !!el;
  const field = el.closest('textarea, input, select, [contenteditable="true"]');
  if (!(field instanceof HTMLInputElement)) return !!field;
  return !['button', 'checkbox', 'radio', 'submit', 'reset', 'file', 'range', 'color'].includes(field.type);
}

function isControl(target: EventTarget | null) {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return !!el?.closest('button, a, label, summary, [role="button"], input, select, textarea');
}
