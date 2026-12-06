import { btn, el, on } from '../ui/dom';

export const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, textContent?: string) =>
  el(tag, { ...(className && { className }), ...(textContent !== undefined && { textContent }) } as never);
export const setLabel = (node: Element, label: string) => node.setAttribute('aria-label', label);
export const editorButton = (className?: string, text = '') => btn(text, className ? { className } : undefined);
export const listeners = (signal: AbortSignal) =>
  <K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, handler: (event: HTMLElementEventMap[K]) => void, capture = false) =>
    on(target, type, handler, { signal, capture });
