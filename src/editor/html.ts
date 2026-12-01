import { safeMarkedLexer } from './safe-marked';
import DOMPurify from 'dompurify';

export function sanitizedFragment(html: string) {
  const fragment = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ['style', 'textarea', 'form', 'iframe', 'object', 'embed', 'base', 'meta',
      'applet', 'script', 'title', 'xmp', 'noembed', 'noframes', 'plaintext'],
  });
  for (const input of fragment.querySelectorAll('input')) {
    if (input.type !== 'checkbox' || !input.disabled) input.remove();
  }
  // Unwrapping a forbidden element can leave adjacent text nodes. Restore
  // the text boundaries of a browser-parsed HTML fragment.
  fragment.normalize();
  return fragment;
}

export function sanitizedHTML(block: HTMLElement, html: string) {
  block.replaceChildren(sanitizedFragment(html));
  for (const el of block.querySelectorAll<HTMLElement>('[data-edit-start],[data-edit-end],[data-source]')) {
    delete el.dataset.editStart; delete el.dataset.editEnd; delete el.dataset.source;
  }
  block.querySelectorAll('a').forEach(link => { link.draggable = false; });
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
