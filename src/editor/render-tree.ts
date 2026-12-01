import { marked, type Token, type Tokens, type TokensList, type Links } from 'marked';
import type { Selection } from '../history';
import { icon } from '../icons';
import { safeMarkedLexer } from './safe-marked';
import { taskCheckboxSelector } from './task-toggle';
import { sourceMap } from './offsets';
import { blankLine, blockSelectors, consumeRawBlock, containerOffsets, fenceContinuation, markChildBlock, markInlineLines, markQuote } from './quote';
import { openHTMLContext, sanitizedHTML } from './html';
import type { MarkdownEditorLabels, Mark, RenderBlock, SourceRange } from './types';

type CopyLabel = 'copyCode' | 'copiedCode' | 'copyFailed';

export class RenderTree {
  get ranges() { return this.registry.ranges; }
  readonly taskMarkers = new WeakMap<HTMLInputElement, number>();
  get links() { return this.registry.links; }
  text = '';
  private blockOffsets = new WeakMap<Token, { start: number; end: number }>();
  readonly fences = new WeakMap<HTMLElement, { continuation: string; empty: boolean }>();
  private missingCells = new WeakMap<HTMLElement, { before: string; after: string }>();
  private copyLabels = new WeakMap<HTMLButtonElement, CopyLabel>();
  private copyTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(readonly input: HTMLTextAreaElement, readonly preview: HTMLElement,
    private registry: { readonly text: string; readonly composing: boolean; ranges: WeakMap<HTMLElement, SourceRange>; links: Links;
      getSelection(): Selection; resumeAt(selection: Selection): void },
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
        ordinal = this.leaves(this.preview).filter(el => sameRange(el, range.start, range.end)).indexOf(target);
      }
      rerender();
    }
    let block: HTMLElement | undefined;
    if (target) {
      // Writing in a separator can merge its neighbors into one paragraph.
      // Carry the absolute caret into the newly parsed leaf on the next click.
      const at = start + caret;
      const leaves = this.leaves(this.preview);
      if (this.ranges.has(target)) block = target;
      else {
        const exact = leaves.filter(el => sameRange(el, start, end));
        block = exact[ordinal] ?? exact.find(el => el.tagName === target.tagName) ?? exact[0];
      }
      block ??= leaves.find(el => {
        const range = this.ranges.get(el)!;
        return range.start <= at && at <= range.end;
      });
      if (block) {
        ({start, end} = this.ranges.get(block)!);
        caret = at - start;
      }
    } else {
      block = [...this.preview.children].find(el => Number((el as HTMLElement).dataset.start) === start) as HTMLElement | undefined;
    }
    return { block, start, end, caret };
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
    if (local && block) block.replaceChildren(this.input);
    else if (block && start === end) block.before(this.input);
    else if (block) block.replaceWith(this.input);
    else {
      const next = [...this.preview.querySelectorAll<HTMLElement>('.markdown-block')].find(el => Number(el.dataset.start) > start);
      this.preview.insertBefore(this.input, next || this.preview.lastChild);
    }
    if (!local) this.preview.querySelectorAll<HTMLElement>('.markdown-block').forEach(el => { const offset = Number(el.dataset.start); if (offset >= start && offset < end) el.remove(); });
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

  destroy() {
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
  private addCodeCopy(code: HTMLElement, token: Tokens.Code, root: Token) {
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
      event.stopPropagation();
      clearTimeout(timer); this.copyTimers.delete(timer); button.disabled = true;
      try {
        await navigator.clipboard.writeText(this.codePayload(code, token, root));
        if (this.signal.aborted) return;
        feedback('copiedCode', 'check', true);
        timer = setTimeout(() => {
          this.copyTimers.delete(timer);
          feedback('copyCode', 'copy');
        }, 1500);
        this.copyTimers.add(timer);
      } catch { if (!this.signal.aborted) feedback('copyFailed', 'copy'); }
      finally { button.disabled = false; }
    };
    pre.append(button);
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
        this.addCodeCopy(code, token as Tokens.Code, root);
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
          const row = line.trimEnd();
          const pieces = [...row.matchAll(/((?:\\.|[^|\\]|\\$)*)(?:\||$)/g)].filter(m => m[0].length);
          const opening = row.trimStart().startsWith('|');
          if (opening) pieces.shift();
          const last = pieces.at(-1);
          const closing = last && last[0].length > last[1].length;
          const insertion = rowOffset + row.length - (closing ? 1 : 0);
          Array.from(cells).forEach((cell, index) => {
            const leaf = document.createElement('span'); leaf.className = 'table-cell-content';
            leaf.append(...cell.childNodes); cell.append(leaf);
            const piece = pieces[index];
            if (piece) {
              const rawCell = piece[1], content = rawCell.trim();
              const padding = content ? rawCell.length - rawCell.trimStart().length : Math.ceil(rawCell.length / 2);
              const from = rowOffset + piece.index + padding;
              mark(leaf, from, from + content.length);
            } else {
              const separator = closing ? '| ' : opening && !last ? ' ' : ' | ';
              this.missingCells.set(leaf, { before: separator + '| '.repeat(index - pieces.length), after: closing ? ' ' : '' });
              mark(leaf, insertion, insertion);
            }
          });
        }
        rowOffset += line.length + 1;
      }
    }
  }
  fitTables() {
    for (const table of this.preview.querySelectorAll<HTMLTableElement>('table')) {
      const columns = table.rows[0]?.cells.length || 1;
      table.classList.toggle('markdown-table-wrap', table.clientWidth / columns < 80);
    }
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

  render(text: string, tokens: TokensList | null, appendAtEnd: () => void) {
    this.text = text;
    this.preview.replaceChildren(this.input);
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
      this.preview.append(block);
    }
    const mark: Mark = (el, from, to) => {
      const start = original(from), end = original(to);
      this.mark(el, start, end, text.slice(start, end));
    };
    const contexts: RenderBlock[] | undefined = /<(?:table|title|textarea)(?=[\s>])/i.test(normalized) ? [] : undefined;
    for (const token of tokens ?? []) {
      const tokenStart = normalized.indexOf(token.raw, normalizedStart);
      const start = tokenStart < 0 ? normalizedStart : tokenStart;
      normalizedStart = start + token.raw.length;
      // Definitions supply link targets without drawing a row on the paper.
      if (token.type === 'def') continue;
      const block = document.createElement('div');
      block.className = 'markdown-block'; block.dataset.start = String(original(start));
      block.tabIndex = 0; block.setAttribute('aria-label', this.labels.editParagraph);
      const html = marked.parser(Object.assign([token], { links: this.links }));
      sanitizedHTML(block, html);
      if (token.type === 'space') {
        const lines = token.raw.split('\n');
        let position = start;
        lines.forEach((line, i) => {
          // At an interior boundary, the first and last fragments belong
          // to the neighboring content lines. Every row between them is real.
          if ((i > 0 || start === 0) && (i < lines.length - 1 || normalizedStart === normalized.length)) {
            block.append(blankLine(line, position, mark));
          }
          position += line.length + 1;
        });
      }
      const tokenMark: Mark = (el, from, to) => mark(el, start + from, start + to);
      this.blockOffsets.set(token, { start: original(start), end: original(normalizedStart) });
      this.prepareLeaves(block, token, tokenMark);
      contexts?.push({ block, token, html, mark: tokenMark, start, end: normalizedStart });
      this.preview.append(block);
    }
    if (contexts) this.renderHTMLContexts(contexts);
    // Marked absorbs a single terminating newline into the previous token.
    if (normalized.endsWith('\n') && tokens && tokens.at(-1)?.type !== 'space') {
      const trailingLine = document.createElement('div');
      trailingLine.className = 'markdown-block';
      trailingLine.append(blankLine('', normalized.length, mark));
      this.preview.append(trailingLine);
    }
    const append = document.createElement('button'); append.type = 'button'; append.className = 'markdown-append'; append.setAttribute('aria-label', this.labels.appendText);
    append.onclick = () => { if (!this.signal.aborted) appendAtEnd(); };
    this.preview.append(append);
    this.fitTables();
  }
}
