export const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

export const plainTitle = (text: string, fallback: string) => Array.from(text.split('\n', 1)[0].trim()).slice(0, 80).join('') || fallback;

export function isBackdropClick(event: MouseEvent, dialog: HTMLDialogElement) {
  if (event.target !== dialog) return false;
  const r = dialog.getBoundingClientRect();
  return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
}
