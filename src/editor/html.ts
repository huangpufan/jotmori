import { safeMarkedLexer } from './safe-marked';
import DOMPurify from 'dompurify';

const readingOptions = {
  RETURN_DOM_FRAGMENT: true as const,
  FORBID_TAGS: ['style', 'textarea', 'form', 'iframe', 'object', 'embed', 'base', 'meta',
    'applet', 'script', 'title', 'xmp', 'noembed', 'noframes', 'plaintext', 'button', 'select',
    'option', 'optgroup', 'fieldset', 'legend', 'datalist', 'output', 'noscript', 'foreignobject'],
  FORBID_ATTR: ['style', 'srcdoc', 'data-edit-start', 'data-edit-end', 'data-source'],
};

const reservedNames = new Set([
  'location', 'document', 'window', 'body', 'cookie', 'domain', 'createelement', 'getelementbyid',
  'innerhtml', 'eval', 'top', 'parent', 'self', 'frames', 'localstorage', 'sessionstorage',
  'constructor', '__proto__', 'attributes', 'children', 'forms', 'submit', 'action',
]);

// Tests and external benchmarks can supply a purifier bound to their own DOM.
export function sanitizeReadingFragment(html: string, purifier = DOMPurify) {
  const fragment = purifier.sanitize(html, readingOptions);
  // NodeIterator tolerates removals. Its document may belong to an injected DOM.
  const elements = fragment.ownerDocument.createNodeIterator(fragment, 1 /* SHOW_ELEMENT */);
  for (let node = elements.nextNode(); node; node = elements.nextNode()) {
    const el = node as Element;
    if (el.localName === 'input' && !el.matches('input[type="checkbox" i][disabled]')) {
      el.remove();
      continue;
    }
    if (el.localName === 'a') el.setAttribute('draggable', 'false');
    if (!el.hasAttributes()) continue;
    for (const attr of ['id', 'name']) {
      const value = el.getAttribute(attr);
      if (value && reservedNames.has(value.toLowerCase())) el.removeAttribute(attr);
    }
  }
  // Unwrapped elements can leave adjacent text nodes in a single source range.
  fragment.normalize();
  return fragment;
}

export { sanitizeReadingFragment as sanitizedFragment };

export function sanitizedHTML(block: HTMLElement, html: string) {
  block.replaceChildren(sanitizeReadingFragment(html));
}

// Inspect the tree builder at a token boundary without attaching unsanitized
// nodes to the document. In RCDATA the comment itself is consumed as text.
export function openHTMLContext(html: string) {
  const template = document.createElement('template');
  const marker = 'md-boundary';
  template.innerHTML = html + '<!--' + marker + '-->';
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_TEXT);
  let last: Node | null = null;
  while (walker.nextNode()) last = walker.currentNode;
  if (last instanceof Comment && last.data === marker && last.parentElement?.closest('table')) return 'table';
  if (last instanceof Text && last.data.endsWith('<!--' + marker + '-->') && last.parentElement?.matches('title,textarea')) {
    return last.parentElement.localName;
  }
}

export function isMarkdown(text: string, tokens = safeMarkedLexer(text)) {
  return !tokens || tokens.some(t => !['paragraph', 'space', 'text'].includes(t.type)) || /[*_`\[~]/.test(text);
}

export function clipboardText(data: Pick<DataTransfer, 'types' | 'files' | 'getData'> | null) {
  if (!data) return;
  const types = Array.from(data.types);
  if (!types.includes('text/plain')) return;
  const text = data.getData('text/plain');
  if (!text && (data.files.length || types.includes('Files'))) return;
  return text;
}
