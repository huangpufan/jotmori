import { lineStart } from './line-ops';
import { tableCell, tablePieces } from './table-edit';
import { marked, type Token, type Tokens, type TokensList, type Links } from 'marked';
import type { Selection } from '../history';
import { icon } from '../icons';
import { safeMarkedLexer } from './safe-marked';
import { taskCheckboxSelector } from './task-toggle';
import { sourceMap } from './offsets';
import { blankLine, blockSelectors, consumeRawBlock, containerOffsets, fenceContinuation, markChildBlock, markInlineLines, markQuote } from './quote';
import { isMarkdown, openHTMLContext, sanitizedHTML } from './html';
import type { MarkdownEditorLabels, Mark, RenderBlock, SourceRange } from './types';

type Leaf = SourceRange & { maxEnd: number; el: HTMLElement; links: Links };
type Block = { el: HTMLElement; token?: Token; start: number; end: number; leaves: Leaf[]; tasks: HTMLInputElement[] };
const crossBlockHTML = /<(?:table|title|textarea)(?=[\s>])/i;

type CopyLabel = 'copyCode' | 'copiedCode' | 'copyFailed';

export class RenderTree {
  get ranges() { return this.registry.ranges; }
  readonly taskMarkers = new WeakMap<HTMLInputElement, number>();
  get links() { return this.registry.links; }
  text = '';
  private blockOffsets = new WeakMap<Token, { start: number; end: number }>();
  private blocks: Block[] = [];
  private owners = new WeakMap<HTMLElement, Block>();
  private local?: { leaf: HTMLElement; children: DocumentFragment };
  private patchable = false;
  private structuralMarkdown = false;
  markdown = false;
  generation = 0;
  leafIndex: Leaf[] = [];

  linksFor(el: HTMLElement) { return (this.ranges.get(el) as Leaf).links; }

  firstLeaf(at: number) {
    let low = 0, high = this.leafIndex.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.leafIndex[mid].maxEnd < at) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  containing(start: number, end = start) {
    for (let i = this.firstLeaf(start); i < this.leafIndex.length; i++) {
      const leaf = this.leafIndex[i];
      if (leaf.start > start) break;
      if (leaf.end >= end) return leaf.el;
    }
  }
  readonly fences = new WeakMap<HTMLElement, { continuation: string; empty: boolean }>();
  private missingCells = new WeakMap<HTMLElement, { before: string; after: string }>();
  cellPadding(leaf: HTMLElement) {
    return this.missingCells.get(leaf);
  }
  private copyLabels = new WeakMap<HTMLButtonElement, CopyLabel>();
  private copyTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(readonly input: HTMLTextAreaElement, readonly preview: HTMLElement,
    private registry: { readonly text: string; readonly composing: boolean; ranges: WeakMap<HTMLElement, SourceRange>; links: Links;
      getSelection(): Selection; resumeAt(selection: Selection): void;
      leafShift(leaf: HTMLElement, start: number): number;
      replaceRange(start: number, end: number, replacement: string): boolean; render(): void },
    private labels: MarkdownEditorLabels, private signal: AbortSignal) {
    const materialize = () => {
      const leaf = input.parentElement;
      const cell = leaf && this.missingCells.get(leaf);
      if (!cell || !input.value) return;
      const { selectionStart, selectionEnd, selectionDirection } = input;
      input.setRangeText(cell.after, input.value.length, input.value.length);
      input.setRangeText(cell.before, 0, 0);
      input.setSelectionRange(cell.before.length + selectionStart, cell.before.length + selectionEnd, selectionDirection);
      // Rebind the textarea to the actual cell. History observes the separators
      // and the typed content together in the original input event.
      registry.resumeAt(registry.getSelection());
    };
    input.addEventListener('input', e => {
      if (!registry.composing && !(e as InputEvent).isComposing) materialize();
    }, { signal });
    input.addEventListener('compositionend', materialize, { signal });
  }

  resolveEditBlock(start: number, end: number, caret: number, target: HTMLElement | undefined, rerender?: () => void) {
    const sameRange = (el: HTMLElement, from: number, to: number) => {
      const range = this.ranges.get(el)!;
      return range.start === from && range.end === to;
    };
    let ordinal = 0;
    if (rerender) {
      if (target) {
        const range = this.ranges.get(target)!;
        for (let i = this.firstLeaf(range.start); i < this.leafIndex.length; i++) {
          const { el, start } = this.leafIndex[i];
          if (el === target || start > range.start) break;
          if (sameRange(el, range.start, range.end)) ordinal++;
        }
      }
      rerender();
    }
    let block: HTMLElement | undefined;
    if (target) {
      const at = start + caret;
      if (this.preview.contains(target)) block = target;
      else {
        const exact = [];
        for (let i = this.firstLeaf(start); i < this.leafIndex.length && this.leafIndex[i].start <= start; i++) {
          const { el } = this.leafIndex[i];
          if (sameRange(el, start, end)) exact.push(el);
        }
        block = exact[ordinal] ?? exact.find(el => el.tagName === target.tagName) ?? exact[0] ?? this.containing(at);
      }
      if (block) {
        ({start, end} = this.ranges.get(block)!);
        caret = at - start;
      }
    } else {
      const next = this.blockAtOrAfter(start);
      if (next?.el.dataset.start === String(start)) block = next.el;
    }
    return { block, start, end, caret };
  }

  private blockAtOrAfter(start: number) {
    let low = 0, high = this.blocks.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.blocks[mid].start < start) low = mid + 1;
      else high = mid;
    }
    return this.blocks[low];
  }

  styleField(local: boolean, block?: HTMLElement) {
    this.input.style.fontSize = ''; this.input.style.fontWeight = ''; this.input.style.lineHeight = ''; this.input.style.fontFamily = ''; this.input.style.minHeight = '';
    if (local && block) {
      const style = getComputedStyle(block);
      this.input.style.fontSize = style.fontSize; this.input.style.fontWeight = style.fontWeight;
      this.input.style.lineHeight = style.lineHeight; this.input.style.fontFamily = style.fontFamily;
    }
  }

  mountField(start: number, end: number, local: boolean, block?: HTMLElement) {
    if (local && block) {
      const children = document.createDocumentFragment();
      while (block.firstChild) children.append(block.firstChild);
      this.local = { leaf: block, children };
      block.append(this.input);
    }
    else if (block && start === end) block.before(this.input);
    else if (block) block.replaceWith(this.input);
    else {
      const next = this.blockAtOrAfter(start + 1);
      this.preview.insertBefore(this.input, next?.el.hasAttribute('data-start') ? next.el : this.preview.lastChild);
    }
    if (!local && start < end) this.preview.querySelectorAll<HTMLElement>('.markdown-block').forEach(el => { const offset = Number(el.dataset.start); if (offset >= start && offset < end) el.remove(); });
  }

  updateLabels() {
    this.preview.setAttribute('aria-label', this.labels.markdownBody);
    if (this.preview.dataset.ctrlHint !== undefined) this.preview.dataset.ctrlHint = this.labels.externalLinkTooltip;
    for (const el of this.preview.querySelectorAll<HTMLElement>(':scope > .markdown-block[aria-label], .markdown-leaf')) {
      if (el.parentElement === this.preview || (this.ranges.has(el) && !el.matches('h1,h2,h3,h4,h5,h6,.markdown-blank-line'))) {
        el.setAttribute('aria-label', this.labels.editParagraph);
      }
    }
    this.preview.querySelector(':scope > .markdown-append')?.setAttribute('aria-label', this.labels.appendText);
    for (const button of this.preview.querySelectorAll<HTMLButtonElement>('.code-copy')) {
      const key = this.copyLabels.get(button);
      if (key) button.title = button.ariaLabel = this.labels[key];
    }
  }

  clear() {
    this.generation++;
    this.text = '';
    this.local = undefined;
    this.blocks = [];
    this.leafIndex = [];
    this.owners = new WeakMap();
    this.patchable = false;
    this.cancelCopy();
  }

  private copyGeneration = 0;
  private cancelCopy() {
    this.copyGeneration++;
    for (const timer of this.copyTimers) clearTimeout(timer);
    this.copyTimers.clear();
  }

  leaves(container: HTMLElement) {
    return [...container.querySelectorAll<HTMLElement>('.markdown-leaf')].filter(el => this.ranges.has(el));
  }
  private codePayload(code: HTMLElement, token: Tokens.Code, root: Token) {
    if (!code.contains(this.input)) return token.text;
    if (!this.input.value) return '';
    const currentText = this.registry.text;
    if (currentText === this.text) return token.text;
    const { start, end } = this.blockOffsets.get(root)!;
    const block = currentText.slice(start, end + currentText.length - this.text.length);
    // Only this leaf has changed. Code tokens before its opening fence keep
    // their ordinal, including code inside nested lists and blockquotes.
    const codeTokens = (tokens: Token[] | null) => {
      const result: Tokens.Code[] = [];
      if (tokens) marked.walkTokens(tokens, t => { if (t.type === 'code') result.push(t as Tokens.Code); });
      return result;
    };
    const index = codeTokens([root]).indexOf(token);
    const current = codeTokens(safeMarkedLexer(block))[index];
    if (!current) throw new Error('Edited code block is unavailable');
    return current.text;
  }
  private languageBadge(copy: HTMLButtonElement, code: HTMLElement, delimiter: string, hasNewline: boolean) {
    // The passive badge is painted by CSS. Mount its native control when the
    // block receives pointer or keyboard focus, in the same grid cell.
    const pre = code.parentElement!;
    const badge = document.createElement('button');
    badge.type = 'button'; badge.className = 'code-language';
    badge.textContent = copy.dataset.lang!;
    const locked = () => this.signal.aborted || this.input.readOnly || this.input.disabled || this.registry.composing;
    const show = () => {
      if (locked() || pre.querySelector('.code-language')) return;
      badge.title = badge.ariaLabel = document.documentElement.lang === 'en-US' ? 'Edit code language' : '编辑代码语言';
      copy.before(badge);
    };
    pre.addEventListener('pointerenter', show);
    pre.addEventListener('focusin', show);
    const hide = () => { if (!pre.matches(':hover,:focus-within')) badge.remove(); };
    pre.addEventListener('pointerleave', hide);
    pre.addEventListener('focusout', () => queueMicrotask(hide));
    badge.onclick = event => {
      event.stopPropagation();
      if (locked()) return;
      const generation = this.generation;
      const text = this.registry.text, range = this.ranges.get(code)!;
      const body = range.start + this.registry.leafShift(code, range.start);
      let end = body;
      if (hasNewline) {
        const row = lineStart(text, body);
        end = row - (text.slice(row - 2, row) === '\r\n' ? 2 : 1);
      }
      const row = lineStart(text, end);
      const opening = text.slice(row, end);
      const marker = opening.indexOf(delimiter);
      if (marker < 0) return;
      const raw = opening.slice(marker + delimiter.length);
      const start = end - raw.trimStart().length;
      const previous = raw.trim();
      const field = document.createElement('input');
      field.className = 'code-language'; field.value = previous; field.ariaLabel = badge.ariaLabel;
      badge.replaceWith(field);
      let composing = false;
      field.addEventListener('compositionstart', () => { composing = true; });
      field.addEventListener('compositionend', () => { composing = false; });
      const finish = (save: boolean, focus: boolean) => {
        if (!field.isConnected) return;
        if (save && !locked() && !composing && this.generation === generation && this.registry.text === text && previous !== field.value) {
          if (delimiter[0] === '`' && field.value.includes('`')) {
            field.setAttribute('aria-invalid', 'true');
            if (focus) return;
          } else {
            // Removing a focused control can synchronously fire blur in Chromium.
            field.onblur = null;
            if (this.registry.replaceRange(start, start + previous.length, field.value)) {
              this.registry.render();
              if (focus) this.preview.focus({ preventScroll: true });
              return;
            }
          }
        }
        field.onblur = null;
        field.replaceWith(badge);
        if (focus) badge.focus({ preventScroll: true });
      };
      field.onblur = () => finish(true, false);
      field.onkeydown = e => {
        if (composing || e.isComposing || this.registry.composing) return;
        if (e.key === 'Escape' || e.key === 'Enter') {
          e.preventDefault(); e.stopPropagation();
          finish(e.key === 'Enter', true);
        }
      };
      field.onclick = field.onpointerdown = e => e.stopPropagation();
      field.focus(); field.select();
    };
  }
  private addCodeCopy(code: HTMLElement, token: Tokens.Code, root: Token, fence: RegExpMatchArray | null) {
    const pre = code.parentElement!;
    const language = [...code.classList].find(c => c.startsWith('language-'))?.slice(9);
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'code-copy icon-button';
    if (language) button.dataset.lang = language;
    const feedback = (key: CopyLabel, glyph: string, copied = false) => {
      this.copyLabels.set(button, key);
      const label = this.labels[key];
      button.setAttribute('aria-label', label); button.title = label;
      button.innerHTML = icon(glyph); button.classList.toggle('copied', copied);
    };
    feedback('copyCode', 'copy');
    let timer: ReturnType<typeof setTimeout>;
    button.onclick = async event => {
      if (this.signal.aborted) return;
      const generation = this.copyGeneration;
      event.stopPropagation();
      clearTimeout(timer); this.copyTimers.delete(timer); button.disabled = true;
      try {
        await navigator.clipboard.writeText(this.codePayload(code, token, root));
        if (generation !== this.copyGeneration) return;
        feedback('copiedCode', 'check', true);
        timer = setTimeout(() => {
          this.copyTimers.delete(timer);
          feedback('copyCode', 'copy');
        }, 1500);
        this.copyTimers.add(timer);
      } catch { if (generation === this.copyGeneration) feedback('copyFailed', 'copy'); }
      finally { button.disabled = false; }
    };
    pre.append(button);
    if (language && fence) this.languageBadge(button, code, fence[1], fence[0].endsWith('\n'));
  }
  private mark(element: HTMLElement, start: number, end: number, source: string) {
    if (element instanceof HTMLInputElement) { this.taskMarkers.set(element, start); return; }
    this.ranges.set(element, { start, end, source });
    element.dataset.editStart = String(start);
    element.dataset.editEnd = String(end);
    element.dataset.source = source;
    element.classList.add('markdown-leaf'); element.tabIndex = 0;
    if (!/^H[1-6]$/.test(element.tagName)) element.setAttribute('aria-label', this.labels.editParagraph);
  }
  private itemBlocks(owner: HTMLElement, task: boolean) {
    const blocks: HTMLElement[] = [];
    const checkbox = task ? owner.querySelector(taskCheckboxSelector) : null;
    let separator = checkbox?.nextSibling;
    if (separator instanceof Text && separator.data.startsWith(' ')) separator.splitText(1);
    else separator = null;
    const collect = (parent: HTMLElement) => {
      let nodes: ChildNode[] = [];
      const flush = () => {
        if (nodes.some(node => node.textContent?.trim() || node instanceof Element)) {
          // Serializer whitespace next to a block is outside the inline text.
          if (nodes[0] instanceof Text && nodes[0].data.startsWith('\n')) nodes[0] = nodes[0].splitText(1);
          const span = document.createElement('span');
          nodes[0].before(span); span.append(...nodes); blocks.push(span);
        }
        nodes = [];
      };
      for (const node of [...parent.childNodes]) {
        if (node === checkbox || node === separator) continue;
        if (node instanceof HTMLElement && /^(P|UL|OL|PRE|BLOCKQUOTE|H[1-6]|TABLE|HR|DIV)$/.test(node.tagName)) {
          flush();
          if (node === checkbox?.parentElement) collect(node); else blocks.push(node);
        } else nodes.push(node);
      }
      flush();
    };
    collect(owner);
    return blocks;
  }
  private prepareLeaves(block: HTMLElement, token: Token, mark: Mark, root = token) {
    const { raw, type } = token;
    const markChild = (wrapper: HTMLElement, child: Token, childMark: Mark) =>
      this.prepareLeaves(wrapper, child, childMark, root);
    if (type === 'list') {
      const list = token as Tokens.List;
      const owners = block.querySelector('ol,ul')?.children;
      if (!owners) return;
      let itemStart = 0;
      for (const [index, item] of list.items.entries()) {
        const owner = owners[index] as HTMLElement;
        const base = itemStart;
        itemStart += item.raw.length;
        const prefix = (line: string, row: number) => {
          if (row) return 0;
          const marker = line.match(/^ *(?:[-+*]|\d+[.)])/)?.[0].length ?? 0;
          return marker + (item.task ? line.slice(marker).match(/^[ \t]*\[[ xX]\]/)?.[0].length ?? 0 : 0);
        };
        if (item.task) {
          const box = owner.querySelector<HTMLInputElement>(taskCheckboxSelector);
          const marker = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[/.exec(item.raw);
          if (box && marker) mark(box, base + marker[0].length, base + marker[0].length + 1);
        }
        const offsets = containerOffsets(item.raw, item.text, prefix);
        const children = this.itemBlocks(owner, item.task);
        const insertBlanks = (from: number, to: number, before?: HTMLElement) => {
          for (const match of item.raw.slice(from, to).matchAll(/\n([ \t]*)(?=\n)/g)) {
            const blank = blankLine(match[1], base + from + match.index + 1, mark);
            if (before) before.before(blank); else owner.append(blank);
          }
        };
        let cursor = 0, previousEnd = 0;
        for (const child of item.tokens) {
          if (child.type === 'space' || child.type === 'checkbox') continue;
          // Loose tasks put the checkbox token inside the first paragraph.
          const checkbox = 'tokens' in child && child.tokens?.[0];
          const snippet = checkbox && checkbox.type === 'checkbox' ? child.raw.slice(checkbox.raw.length) : child.raw;
          const at = item.text.indexOf(snippet, cursor);
          if (at < 0) continue;
          cursor = at + snippet.length;
          const content = snippet.replace(/\n+$/, '');
          const inline = child.type === 'paragraph' || child.type === 'text';
          const selector = inline ? 'p,span' : blockSelectors[child.type];
          const index = selector ? children.findIndex(el => el.matches(selector)) : -1;
          const target = index >= 0 ? children.splice(0, index + 1)[index] : undefined;
          if (target) insertBlanks(previousEnd, offsets[at], target);
          previousEnd = offsets[at + content.length];
          if (child.type === 'html') consumeRawBlock(children, child.raw);
          if (!target) continue;
          const childMark: Mark = (el, from, to) => mark(el, base + offsets[at + from], base + offsets[at + to]);
          if (inline) {
            let pos = 0;
            const lines = content.split('\n').map(line => {
              const text = line.trimStart();
              const start = pos + line.length - text.length;
              pos += line.length + 1;
              return { start, text };
            });
            markInlineLines(target, lines, childMark, target.tagName === 'SPAN');
          } else {
            markChildBlock(target, child, childMark, markChild);
          }
        }
        insertBlanks(previousEnd, item.raw.length);
        if (!item.tokens.length) {
          const span = document.createElement('span'); owner.prepend(span);
          mark(span, base + offsets[0], base + offsets[0]);
        }
      }
    } else if (type === 'heading') {
      const heading = block.querySelector<HTMLElement>('h1,h2,h3,h4,h5,h6');
      if (heading) {
        const opening = raw.match(/^ {0,3}#{1,6}(?:[ \t]+|(?=\n|$))/);
        const start = opening?.[0].length ?? raw.match(/^ {0,3}/)![0].length;
        const body = opening
          ? raw.slice(start).trimEnd().replace(/(?:^|[ \t]+)#+$/, '')
          : raw.slice(start).replace(/\n {0,3}(?:=+|-+)[ \t]*\n*$/, '').trimEnd();
        if (!opening && /[ \t]\n|\n[ \t]/.test(body)) {
          let pos = start;
          const lines = body.split('\n').map(line => {
            const text = line.trim(), leading = line.slice(0, line.length - line.trimStart().length);
            const start = pos + leading.length;
            pos += line.length + 1;
            return { start, text, leading, trailing: line.slice(leading.length + text.length) };
          });
          markInlineLines(heading, lines, mark);
        } else mark(heading, start, start + body.length);
      }
    } else if (type === 'code') {
      const code = block.querySelector<HTMLElement>('pre code');
      if (code) {
        const fence = raw.match(/^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/);
        const indent = raw.match(/^(?: {4}| {0,3}\t)/)?.[0].length ?? 0;
        const start = fence?.[0].length ?? indent;
        let end = raw.replace(/\n+$/, '').length;
        const closing = fence && new RegExp('\\n {0,3}' + fence[1][0] + '{' + fence[1].length + ',}[ \\t]*\\n*$').exec(raw);
        if (closing) end = closing.index;
        mark(code, start, Math.max(start, end));
        if (fence) {
          const continuation = fenceContinuation(this.text, this.ranges.get(code)!.start, fence[1]);
          this.fences.set(code, { continuation, empty: !!closing && closing.index < start });
        }
        this.addCodeCopy(code, token as Tokens.Code, root, fence);
      }
    } else if (type === 'paragraph' || type === 'text') {
      const paragraph = block.querySelector<HTMLElement>('p');
      if (paragraph) mark(paragraph, 0, raw.replace(/\n+$/, '').length);
    } else if (type === 'blockquote') {
      const quote = block.querySelector<HTMLElement>('blockquote');
      if (quote) markQuote(quote, token as Tokens.Blockquote, mark, markChild);
    } else if (type === 'table') {
      const domRows = block.querySelectorAll<HTMLTableRowElement>(':scope > table > :is(thead, tbody) > tr');
      const rows = raw.split('\n'); let rowOffset = 0; let domRow = 0;
      for (let i = 0; i < rows.length; i++) {
        const line = rows[i];
        if (i === 1) { rowOffset += line.length + 1; continue; }
        const cells = domRows[domRow++]?.cells;
        if (cells) {
          // Keep empty columns in the index and only split on unescaped pipes.
          const parts = tablePieces(line);
          Array.from(cells).forEach((cell, index) => {
            const leaf = document.createElement('span'); leaf.className = 'table-cell-content';
            leaf.append(...cell.childNodes); cell.append(leaf);
            const { start, end, padding } = tableCell(parts, index);
            if (padding) this.missingCells.set(leaf, padding);
            mark(leaf, rowOffset + start, rowOffset + end);
          });
        }
        rowOffset += line.length + 1;
      }
    }
  }
  fitTables() {
    const sizes = Array.from(this.preview.querySelectorAll('table'), table => ({
      table, wrap: table.clientWidth / (table.rows[0]?.cells.length || 1) < 80,
    }));
    for (const { table, wrap } of sizes) table.classList.toggle('markdown-table-wrap', wrap);
  }
  // A table can foster-parent Markdown outside the table, and an unclosed
  // RCDATA element consumes subsequent markup as text. Those HTML parser
  // contexts must see the contiguous input. Ordinary flow wrappers remain
  // independent so users can edit the Markdown between raw HTML blocks.
  private renderHTMLContexts(parts: RenderBlock[]) {
    for (let i = 0; i < parts.length; i++) {
      const first = parts[i];
      if (!/<(?:table|title|textarea)(?=[\s>])/i.test(first.html)) continue;
      const context = openHTMLContext(first.html);
      if (!context) continue;
      const close = new RegExp('</' + context + '\\s*>', 'i');
      let last = i, html = first.html;
      while (last + 1 < parts.length) {
        const next = parts[++last].html;
        html += next;
        if (close.test(next) && openHTMLContext(html) !== context) break;
      }
      if (last === i) continue;
      const group = parts.slice(i, last + 1);
      if (context !== 'table') {
        sanitizedHTML(first.block, html);
        // The browser consumed these tokens inside the original text element.
        // Its editable source includes the swallowed markup and line endings.
        for (const p of group.slice(1)) p.block.replaceChildren();
        const owner = first.block.firstElementChild;
        if (owner instanceof HTMLElement && first.token.type === 'paragraph') first.mark(owner, 0, parts[last].end - first.start);
        else this.prepareLeaves(first.block, first.token, first.mark);
      } else if (group.some(p => blockSelectors[p.token.type])) {
        // Tag only parser-emitted opening tags, then bind the actual nodes
        // after the browser has applied its table insertion rules.
        const attr = 'data-md-' + crypto.randomUUID();
        const html = group.map(({ token, html }, n) => blockSelectors[token.type]
          ? html.replace(/^<(\w+)/, '<$1 ' + attr + '="' + n + '"') : html).join('');
        sanitizedHTML(first.block, html);
        const blanks: HTMLElement[] = [];
        for (const [n, part] of group.entries()) {
          if (part.token.type === 'space') blanks.push(...this.leaves(part.block));
          if (n) part.block.replaceChildren();
          const target = first.block.querySelector<HTMLElement>('[' + attr + '="' + n + '"]');
          if (!target) continue;
          target.removeAttribute(attr);
          target.before(...blanks.splice(0));
          markChildBlock(target, part.token, part.mark, (wrapper, token, mark) => this.prepareLeaves(wrapper, token, mark));
        }
        first.block.append(...blanks);
      }
      i = last;
    }
  }

  private buildBlock(token: Token, start: number, original: (at: number) => number, mark: Mark, links: Links) {
    const block = document.createElement('div');
    block.className = 'markdown-block'; block.dataset.start = String(original(start));
    block.tabIndex = 0; block.setAttribute('aria-label', this.labels.editParagraph);
    const html = marked.parser(Object.assign([token], { links }));
    sanitizedHTML(block, html);
    if (token.type === 'space') {
      const lines = token.raw.split('\n');
      let position = start;
      lines.forEach((line, i) => {
        // At an interior boundary, the first and last fragments belong
        // to the neighboring content lines. Every row between them is real.
        if ((i > 0 || original(start) === 0) && (i < lines.length - 1 || original(start + token.raw.length) === this.text.length)) {
          block.append(blankLine(line, position, mark));
        }
        position += line.length + 1;
      });
    }
    const tokenMark: Mark = (el, from, to) => mark(el, start + from, start + to);
    this.prepareLeaves(block, token, tokenMark);
    const part: Block = { el: block, token, start: original(start), end: original(start + token.raw.length), leaves: [], tasks: [] };
    return { part, tokenMark, html };
  }

  private indexBlock(block: Block, links: Links) {
    this.owners.set(block.el, block);
    if (block.token) this.blockOffsets.set(block.token, block);
    if (block.token?.type === 'list' || block.token?.type === 'blockquote') {
      block.tasks = [...block.el.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].filter(el => this.taskMarkers.has(el));
    }
    block.leaves = this.leaves(block.el).map(el => {
      const range = this.ranges.get(el)!;
      const leaf = { ...range, maxEnd: range.end, el, links };
      this.ranges.set(el, leaf);
      return leaf;
    }).sort((a, b) => a.start - b.start || a.end - b.end);
  }

  restoreLocal() {
    if (!this.local) return false;
    const { leaf, children } = this.local;
    this.local = undefined;
    this.generation++;
    this.preview.prepend(this.input);
    leaf.replaceChildren(children);
    return true;
  }

  preparePatch(text: string, rawField: string, requireMarkdown: boolean) {
    const leaf = this.local?.leaf;
    if (!this.patchable || !leaf) return false;
    // A terminating newline owns a synthetic editable row outside the token.
    if (/[\r\n]$/.test(text) !== /[\r\n]$/.test(this.text)) return false;
    const old = this.owners.get(leaf.closest<HTMLElement>('.markdown-block')!);
    const range = this.ranges.get(leaf)!;
    // Restrict the changed bytes to one physical line. An unchanged multiline
    // prefix or suffix inside the active leaf is still safe to keep.
    if (!old?.token || old.token.type === 'space' || !rawField.trim()) return false;
    let left = 0, before = range.source.length, after = rawField.length;
    while (left < before && left < after && range.source[left] === rawField[left]) left++;
    while (before > left && after > left && range.source[before - 1] === rawField[after - 1]) { before--; after--; }
    if (/[\r\n]/.test(range.source.slice(left, before)) || /[\r\n]/.test(rawField.slice(left, after))) return false;
    const delta = text.length - this.text.length;
    const raw = text.slice(old.start, old.end + delta);
    // Opening an HTML block, a reference, or a fence can absorb later blocks.
    const fenceLine = /^ {0,3}(?:`{3}|~{3})/m;
    if (crossBlockHTML.test(raw) || /<|\]:/.test(rawField) || fenceLine.test(rawField) ||
        old.token.type !== 'code' && fenceLine.test(raw)) return false;
    const index = this.blocks.indexOf(old);
    // Across adjacent blocks the preview safety budget can carry emphasis
    // openers forward. Recheck the document if this edit touches a delimiter.
    if (this.blocks[index - 1]?.token?.type !== 'space' || this.blocks[index + 1]?.token?.type !== 'space') {
      const at = Math.max(0, left - 1);
      if (/[*_]/.test(range.source.slice(at, before + 1)) || /[*_]/.test(rawField.slice(at, after + 1))) return false;
    }
    const tokens = safeMarkedLexer(raw);
    const map = raw.includes('\r') ? sourceMap(raw) : undefined;
    const token = tokens?.[0];
    if (!tokens || tokens.length !== 1 || !token || token.type !== old.token.type ||
        token.raw !== (map?.value ?? raw) || Object.keys(tokens.links).length) return false;
    // A changed first line can become a continuation of the preceding list
    // or table even when it parses as a paragraph by itself.
    if (old.token.type !== 'heading' && index > 0 && this.blocks[index - 1].token?.type !== 'space' &&
        range.start === old.start) return false;
    const markdown = this.structuralMarkdown || isMarkdown(text, tokens);
    if (requireMarkdown && !markdown) return false;
    return () => {
      this.markdown = markdown;
      this.replaceBlock(index, token, tokens.links, text, delta, map);
    };
  }

  private replaceBlock(index: number, token: Token, links: Links, text: string, delta: number, map?: ReturnType<typeof sourceMap>) {
    const old = this.blocks[index];
    this.generation++;
    this.text = text;
    const original = (at: number) => old.start + (map?.offsets[at] ?? at);
    const mark: Mark = (el, from, to) => this.mark(el, original(from), original(to), text.slice(original(from), original(to)));
    const { part } = this.buildBlock(token, 0, original, mark, links);
    this.indexBlock(part, links);
    let at = this.firstLeaf(old.leaves[0].start);
    while (this.leafIndex[at] !== old.leaves[0]) at++;
    const replacement = document.createDocumentFragment();
    replacement.append(part.el);
    this.preview.prepend(this.input);
    old.el.replaceWith(replacement);
    this.local = undefined;
    this.blocks[index] = part;
    // A table may have more cells than the JS argument limit permits.
    let maxEnd = this.leafIndex[at - 1]?.maxEnd ?? 0;
    for (const leaf of part.leaves) leaf.maxEnd = maxEnd = Math.max(maxEnd, leaf.end);
    this.leafIndex = this.leafIndex.slice(0, at).concat(part.leaves, this.leafIndex.slice(at + old.leaves.length));
    if (delta) for (let i = index + 1; i < this.blocks.length; i++) {
      const block = this.blocks[i];
      block.start += delta; block.end += delta;
      if (block.el.hasAttribute('data-start')) block.el.dataset.start = String(block.start);
      for (const r of block.leaves) {
        r.start += delta; r.end += delta; r.maxEnd += delta;
        r.el.dataset.editStart = String(r.start); r.el.dataset.editEnd = String(r.end);
      }
      for (const task of block.tasks) this.taskMarkers.set(task, this.taskMarkers.get(task)! + delta);
    }
    if (token.type === 'table') this.fitTables();
  }

  render(text: string, tokens: TokensList | null, appendAtEnd: () => void) {
    this.clear();
    this.text = text;
    this.structuralMarkdown = isMarkdown('', tokens);
    this.markdown = this.structuralMarkdown || isMarkdown(text, tokens);
    const fragment = document.createDocumentFragment();
    this.patchable = !!tokens && !Object.keys(tokens.links).length && !crossBlockHTML.test(text);
    const map = tokens && text.includes('\r') ? sourceMap(text) : undefined;
    const normalized = map?.value ?? text;
    const original = (at: number) => map?.offsets[at] ?? at;
    let normalizedStart = 0;
    if (!tokens) {
      const block = document.createElement('div');
      block.className = 'markdown-block';
      const literal = document.createElement('pre');
      literal.textContent = text;
      this.mark(literal, 0, text.length, text);
      block.append(literal);
      this.blocks.push({ el: block, start: 0, end: text.length, leaves: [], tasks: [] });
      fragment.append(block);
    }
    const mark: Mark = (el, from, to) => {
      const start = original(from), end = original(to);
      this.mark(el, start, end, text.slice(start, end));
    };
    const contexts: RenderBlock[] | undefined = crossBlockHTML.test(normalized) ? [] : undefined;
    for (const token of tokens ?? []) {
      const tokenStart = normalized.indexOf(token.raw, normalizedStart);
      const start = tokenStart < 0 ? normalizedStart : tokenStart;
      normalizedStart = start + token.raw.length;
      // Definitions supply link targets without drawing a row on the paper.
      if (token.type === 'def') { this.patchable = false; continue; }
      const { part, html, tokenMark } = this.buildBlock(token, start, original, mark, this.links);
      this.blocks.push(part);
      contexts?.push({ block: part.el, token, html, mark: tokenMark, start, end: normalizedStart });
      fragment.append(part.el);
    }
    if (contexts) this.renderHTMLContexts(contexts);
    // Marked absorbs a single terminating newline into the previous token.
    if (normalized.endsWith('\n') && tokens && tokens.at(-1)?.type !== 'space') {
      const trailingLine = document.createElement('div');
      trailingLine.className = 'markdown-block';
      trailingLine.append(blankLine('', normalized.length, mark));
      this.blocks.push({ el: trailingLine, start: text.length, end: text.length, leaves: [], tasks: [] });
      fragment.append(trailingLine);
    }
    const append = document.createElement('button'); append.type = 'button'; append.className = 'markdown-append'; append.setAttribute('aria-label', this.labels.appendText);
    append.onclick = () => { if (!this.signal.aborted) appendAtEnd(); };
    for (const block of this.blocks) {
      this.indexBlock(block, this.links);
      for (const leaf of block.leaves) this.leafIndex.push(leaf);
    }
    this.leafIndex.sort((a, b) => a.start - b.start || a.end - b.end);
    let maxEnd = 0;
    for (const leaf of this.leafIndex) leaf.maxEnd = maxEnd = Math.max(maxEnd, leaf.end);
    fragment.append(append);
    this.preview.replaceChildren(this.input, fragment);
    this.fitTables();
  }
}
