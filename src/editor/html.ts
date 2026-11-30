import { marked } from 'marked';
import DOMPurify from 'dompurify';

export function sanitizedHTML(block: HTMLElement, html: string) {
  block.innerHTML = DOMPurify.sanitize(html, { FORBID_TAGS: ['style'] });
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

export function isMarkdown(text: string) { return marked.lexer(text).some(t => !['paragraph', 'space', 'text'].includes(t.type)) || /[*_`\[~]/.test(text); }

export function clipboardText(data: Pick<DataTransfer, 'types' | 'files' | 'getData'> | null) {
  if (!data) return;
  const types = Array.from(data.types);
  if (!types.includes('text/plain')) return;
  const text = data.getData('text/plain');
  if (!text && (data.files.length || types.includes('Files'))) return;
  return text;
}
