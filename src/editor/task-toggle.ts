import type { EditorState, Selection } from '../history';

export function toggleTask(text: string, marker: number, selection: Selection): EditorState | null {
  if (!/^\[[ xX]\]$/.test(text.slice(marker - 1, marker + 2))) return null;
  const next = text[marker] === ' ' ? 'x' : ' ';
  return { text: text.slice(0, marker) + next + text.slice(marker + 1), selection };
}

// The generated checkbox remains disabled. CSS gives the containing li the pointer event.
export function taskAtPointer(event: MouseEvent, markers: WeakMap<HTMLInputElement, number>) {
  const item = event.target instanceof Element && event.target.closest('li');
  if (!item) return;
  const box = item.querySelector<HTMLInputElement>(':scope > input[type=checkbox], :scope > p:first-child > input[type=checkbox]');
  if (!box || !markers.has(box)) return;
  const rect = box.getBoundingClientRect();
  if (event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom) {
    return markers.get(box);
  }
}
