// Compare inert HTML fragments as DOM. Keep inline whitespace, attributes and
// code payloads. Block containers may contain indentation from HTML serializers.
function canonical(root: DocumentFragment) {
  const isBlock = (node: Node | null) => node instanceof Element &&
    /^(P|DIV|PRE|UL|OL|LI|BLOCKQUOTE|H[1-6]|TABLE|THEAD|TBODY|TR|TD|TH|HR)$/.test(node.tagName);
  for (const el of root.querySelectorAll('*')) {
    const attrs = [...el.attributes].sort((a, b) => a.name.localeCompare(b.name));
    for (const { name } of attrs) el.removeAttribute(name);
    for (const { name, value } of attrs) el.setAttribute(name, value);
  }
  for (const parent of [root, ...root.querySelectorAll('*')]) {
    if (parent instanceof Element && parent.closest('pre,code')) continue;
    for (const child of [...parent.childNodes]) {
      if (!(child instanceof Text)) continue;
      const prev = child.previousSibling, next = child.nextSibling;
      if (!child.data.trim() && (parent === root || isBlock(prev) || isBlock(next)) && child.data.includes('\n')) child.remove();
      else {
        if (isBlock(prev) || prev instanceof Element && prev.tagName === 'BR') child.data = child.data.replace(/^\n/, '');
        if (isBlock(next)) child.data = child.data.replace(/\n$/, '');
      }
    }
  }
  const template = document.createElement('template');
  template.content.append(root);
  return template.innerHTML;
}

export function semanticHTML(html: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  return canonical(template.content);
}

export function readingHTML(doc: HTMLElement) {
  const fragment = document.createDocumentFragment();
  for (const element of doc.querySelectorAll(':scope > .markdown-block')) {
    const block = element.cloneNode(true) as HTMLElement;
    for (const el of block.querySelectorAll('button.code-copy, .markdown-blank-line')) el.remove();
    for (const leaf of block.querySelectorAll<HTMLElement>('.markdown-leaf[data-edit-start]')) {
      if (leaf.matches('span.markdown-line') && leaf.previousElementSibling?.matches('span.markdown-line')) leaf.before('\n');
    }
    for (const leaf of block.querySelectorAll<HTMLElement>('.markdown-leaf[data-edit-start]')) {
      if (leaf.tagName === 'SPAN') { leaf.replaceWith(...leaf.childNodes); continue; }
      for (const name of ['data-edit-start', 'data-edit-end', 'data-source', 'tabindex']) leaf.removeAttribute(name);
      if (leaf.getAttribute('aria-label') === '编辑此段') leaf.removeAttribute('aria-label');
      leaf.classList.remove('markdown-leaf');
      if (!leaf.className) leaf.removeAttribute('class');
    }
    for (const a of block.querySelectorAll('a[draggable="false"]')) a.removeAttribute('draggable');
    for (const table of block.querySelectorAll('table.markdown-table-wrap')) {
      table.classList.remove('markdown-table-wrap');
      if (!table.className) table.removeAttribute('class');
    }
    fragment.append(...block.childNodes);
  }
  return canonical(fragment);
}

export function textNodes(root: HTMLElement) {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!node.parentElement?.closest('textarea,button.code-copy,.markdown-append,[hidden]')) nodes.push(node);
  }
  return nodes;
}
