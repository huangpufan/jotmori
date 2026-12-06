export const $ = <T extends HTMLElement>(selector: string, root: ParentNode = document) =>
  (typeof root?.querySelector === 'function' ? root : document).querySelector<T>(selector)!;

type PropName = 'className' | 'textContent' | 'id' | 'type' | 'hidden' | 'disabled' | 'title' |
  'onclick' | 'value' | 'placeholder' | 'autocomplete' | 'popover';
type ElementProps<K extends keyof HTMLElementTagNameMap> =
  Partial<Pick<HTMLElementTagNameMap[K], Extract<PropName, keyof HTMLElementTagNameMap[K]>>> &
  { role?: string; [attribute: `aria-${string}` | `data-${string}`]: string };

type Child = Node | string | false | null | undefined;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props?: ElementProps<K>, ...children: Child[]) {
  const node = document.createElement(tag);
  if (props) for (const [key, value] of Object.entries(props)) {
    if (key === 'role' || key.includes('-')) node.setAttribute(key, String(value));
    else Reflect.set(node, key, value);
  }
  for (const child of children) if (child != null && child !== false) node.append(child);
  return node;
}

export function btn(text: string, props?: ElementProps<'button'>) {
  return el('button', { type: 'button', textContent: text, ...props });
}

export function on<K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K,
  listener: (event: HTMLElementEventMap[K]) => void, options?: boolean | AddEventListenerOptions): void;
export function on(target: EventTarget, type: string, listener: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions): void;
export function on(target: EventTarget, type: string, listener: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions) {
  target.addEventListener(type, listener, options);
}

export function plainTitle(text: string, fallback: string) {
  const start = /^[^\S\n]*(?:#{1,6}[ \t]+)?/.exec(text)![0].length;
  let end = start;
  for (let count = 0; count < 80 && end < text.length && text[end] !== '\n'; count++) {
    end += text.codePointAt(end)! > 0xffff ? 2 : 1;
  }
  return text.slice(start, end).trimEnd() || fallback;
}

export function isBackdropClick(event: MouseEvent, dialog: HTMLDialogElement) {
  if (event.target !== dialog) return false;
  const r = dialog.getBoundingClientRect();
  return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
}
