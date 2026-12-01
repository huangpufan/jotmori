import '../src/style.css';
import { MarkdownEditor } from '../src/markdown';
import { Lexer, marked, Renderer, type Token, type Links } from 'marked';
import DOMPurify from 'dompurify';
import type { Category, Example, Result } from './markdown-spec-corpus';
import { checkOffsets, compare } from './markdown-spec-offsets';
import { readingHTML, semanticHTML, textNodes } from './markdown-spec-dom';
import { checkSelection } from './markdown-spec-selection';

const input = document.querySelector<HTMLTextAreaElement>('#editor')!;
const editor = new MarkdownEditor(input);
const doc = input.closest<HTMLElement>('.markdown-document')!;
const selection = { start: 0, end: 0, direction: 'none' } as const;
const leaves = () => [...doc.querySelectorAll<HTMLElement>('.markdown-leaf')];
function set(md: string) {
  window.getSelection()?.removeAllRanges();
  editor.set(md, selection);
}
function open(md: string) {
  set(md);
  if (doc.dataset.mode !== 'reading') editor.render();
}
function range(el: HTMLElement) { return [Number(el.dataset.editStart), Number(el.dataset.editEnd)] as const; }

function localEdit(md: string, i: number, check: (label: string, fn: () => void) => void) {
  const el = leaves()[i];
  const [start, end] = range(el);
  const pos = Math.floor((end - start) / 2);
  const close = el.tagName === 'CODE' && start === end && /^ {0,3}(?:`{3,}|~{3,})[ \t]*(?:\r?\n|$)/.test(md.slice(end));
  let inserted = close ? 'Z' + (md.slice(0, end).endsWith('\r\n') ? '\r\n' : '\n') : 'Z';
  const cell = start === end && el.classList.contains('table-cell-content') ? el.closest<HTMLTableCellElement>('td,th') : null;
  if (cell) {
    const lineStart = md.lastIndexOf('\n', start - 1) + 1;
    const rawEnd = md.indexOf('\n', start);
    const row = md.slice(lineStart, rawEnd < 0 ? md.length : rawEnd).replace(/\r$/, '').trimEnd();
    const pieces = [...row.matchAll(/((?:\\.|[^|\\]|\\$)*)(?:\||$)/g)].filter(m => m[0].length);
    const opening = row.trimStart().startsWith('|');
    if (opening) pieces.shift();
    if (cell.cellIndex >= pieces.length) {
      const last = pieces.at(-1);
      const closing = Boolean(last && last[0].length > last[1].length);
      const sep = closing ? '| ' : opening && !last ? ' ' : ' | ';
      inserted = sep + '| '.repeat(cell.cellIndex - pieces.length) + 'Z' + (closing ? ' ' : '');
    }
  }
  const expected = md.slice(0, start + pos) + inserted + md.slice(start + pos);
  const label = 'leaf ' + i + ' [' + start + ',' + end + ')';
  el.click(); // Bubbles through the editor's leaf resolution and focus path.
  check(label, () => compare('active leaf owns textarea', el.contains(input) || leaves()[i]?.contains(input), true));
  check(label, () => compare('visible', input.checkVisibility() && input.getClientRects().length > 0, true));
  check(label, () => compare('focused', document.activeElement === input, true));
  check(label, () => compare('textarea', input.value, md.slice(start, end)));
  check(label, () => compare('pre-edit text', editor.text, md));
  input.setSelectionRange(pos, pos);
  const init = { bubbles: true, inputType: 'insertText', data: 'Z' };
  if (input.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }))) {
    input.setRangeText('Z', input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new InputEvent('input', init));
  }
  check(label, () => compare('after input', editor.text, expected));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  check(label, () => compare('Escape mode', doc.dataset.mode, 'reading'));
  check(label, () => compare('after Escape', editor.text, expected));
}

// Whole-document oracle, independent of the editor's per-token sanitization.
function referenceHTML(html: string) {
  const root = document.createElement('div');
  root.innerHTML = DOMPurify.sanitize(html, { FORBID_TAGS:
    'style textarea form iframe object embed base meta applet script title xmp noembed noframes plaintext'.split(' ') });
  root.querySelectorAll('input:not([type="checkbox" i][disabled])').forEach(el => el.remove());
  return root.innerHTML;
}

// A raw HTML block may contain Markdown reparsed in a shared table context.
// Exempt only text at the same DOM position in the independently sanitized raw
// token. A Markdown paragraph or code block inside that table still needs leaves.
function rawBlockText(block: HTMLElement, html: string) {
  const raw = document.createElement('div');
  raw.innerHTML = referenceHTML(html);
  const exempt = new Set<Text>();
  function match(source: Node, actual?: Node) {
    if (actual?.nodeName !== source.nodeName) return;
    if (actual instanceof Text && actual.data === source.textContent) exempt.add(actual);
    else source.childNodes.forEach((child, i) => match(child, actual.childNodes[i]));
  }
  match(raw, block);
  return exempt;
}

// Identify text emitted by raw block tokens independently of editor leaves.
// Sentinels in a separate render retain provenance even for identically named
// Markdown and HTML siblings (<p>, <li>, etc.). Require the entire text to align.
function nestedRawText(block: HTMLElement, token: Token, links: Links) {
  const exempt = new Set<Text>();
  let nested = false;
  marked.walkTokens([token], t => { if (t.type === 'html' && t.block) nested = true; });
  if (!nested) return exempt;
  let sentinel = 'RawBlockQz';
  while (token.raw.includes(sentinel) || block.textContent?.includes(sentinel)) sentinel += 'Q';
  const renderer = new Renderer();
  renderer.html = t => t.block ? sentinel + t.text + sentinel : t.text;
  const reference = document.createElement('div');
  reference.innerHTML = referenceHTML(marked.parser(Object.assign([token], { links }), { renderer }));
  const chunks = (reference.textContent ?? '').replace(/\s/g, '').split(sentinel);
  const nodes = textNodes(block);
  compare('raw HTML reference text', chunks.join(''), nodes.map(n => n.data).join('').replace(/\s/g, ''));
  if (chunks.length % 2 !== 1) throw Error('unpaired raw HTML witness');
  let end = 0;
  const ranges = chunks.map(chunk => { const start = end; end += chunk.length; return [start, end]; }).filter((_, i) => i % 2);
  let at = 0;
  for (const node of nodes) {
    const end = at + node.data.replace(/\s/g, '').length;
    if (ranges.some(([from, to]) => from <= at && end <= to)) exempt.add(node);
    at = end;
  }
  return exempt;
}

export type HTMLContract = { parserDifferenceHTML?: string; splitBlockHTML?: string };
function run(row: Example, category: Category, contract: HTMLContract = {}): Result {
  const { suite, section, id, markdown: md } = row;
  const result: Result = { suite, section, id, category, checks: 0, failures: [], unresolved: [] };
  const fail = (error: unknown) => result.failures.push(error instanceof Error ? error.message : String(error));
  const check = (label: string, fn: () => void) => {
    result.checks++;
    try { fn(); } catch (error) { fail(label + ' ' + (error instanceof Error ? error.message : String(error))); }
  };
  const onError = (event: ErrorEvent) => fail('uncaught browser error: ' + event.message);
  window.addEventListener('error', onError);
  try {
    if (category === 'parser HTML') {
      const parsed = semanticHTML(marked.parse(md, { async: false })), official = semanticHTML(row.html);
      const expected = contract.parserDifferenceHTML ?? official;
      if (contract.parserDifferenceHTML !== undefined) {
        check('retire obsolete parser difference', () => compare('still differs from official', parsed !== official, true));
      }
      check('parser', () => compare('HTML', parsed, expected));
      return result;
    }
    set(md);
    if (category === 'set/render') {
      check('set', () => compare('text', editor.text, md));
      check('set', () => compare('mode agrees with textarea visibility', doc.dataset.mode, input.hidden ? 'reading' : 'source'));
    }
    editor.render(); // Force reading DOM for plain-source startup as well.
    switch (category) {
      case 'set/render':
        check('render', () => compare('text', editor.text, md));
        check('render', () => compare('reading mode', doc.dataset.mode, 'reading'));
        check('render', () => compare('source textarea hidden', input.hidden, true));
        break;
      case 'reading HTML': {
        const parsed = semanticHTML(referenceHTML(marked.parse(md, { async: false })));
        if (contract.splitBlockHTML !== undefined) {
          check('split raw HTML', () => compare('documented wrapper difference still present', contract.splitBlockHTML !== parsed, true));
        }
        check('reading', () => compare('semantic HTML', readingHTML(doc), contract.splitBlockHTML ?? parsed));
        break;
      }
      case 'leaf ranges': {
        let previous = 0;
        leaves().forEach((el, i) => {
          const [start, end] = range(el);
          check('leaf ' + i, () => {
            if (!el.dataset.editStart?.trim() || !el.dataset.editEnd?.trim() ||
                !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > md.length) {
              throw Error('invalid range [' + start + ',' + end + ') for ' + md.length + ' UTF-16 units');
            }
          });
          check('leaf ' + i, () => compare('source [' + start + ',' + end + ')', el.dataset.source, md.slice(start, end)));
          check('leaf ' + i, () => { if (el.parentElement?.closest('.markdown-leaf')) throw Error('nested leaf'); });
          check('leaf ' + i, () => { if (previous > start) throw Error('previous end ' + previous + ' exceeds start ' + start); });
          previous = end;
        });
        break;
      }
      case 'visible coverage': {
        const blocks = [...doc.querySelectorAll<HTMLElement>(':scope > .markdown-block')];
        const lexed = marked.lexer(md);
        const tokens = lexed.filter(t => t.type !== 'def');
        // One editor wrapper per top-level token, plus a possible trailing blank.
        if (blocks.length < tokens.length || blocks.slice(tokens.length).some(el => el.textContent?.trim())) {
          throw Error('cannot associate rendered blocks with lexer tokens');
        }
        const exempt = new Set<Text>();
        tokens.forEach((t, i) => {
          if (t.type === 'html') {
            for (const n of rawBlockText(blocks[i], t.text)) exempt.add(n);
          } else if (t.type === 'blockquote' || t.type === 'list') {
            for (const n of nestedRawText(blocks[i], t, lexed.links)) exempt.add(n);
          }
        });
        for (const node of textNodes(doc)) {
          const el = node.parentElement!;
          if (!node.data.trim() || !el.closest('p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,code,td,th')) continue;
          if (exempt.has(node)) continue;
          check('visible text', () => {
            if (!el.closest('.markdown-leaf')) throw Error('unmapped <' + el.localName + '> ' + JSON.stringify(node.data));
          });
        }
        break;
      }
      case 'inline offsets': {
        const links = marked.lexer(md).links;
        leaves().forEach((el, i) => {
          if (el.matches('code,.markdown-blank-line')) return;
          const [start, end] = range(el);
          const source = md.slice(start, end);
          const lexer = new Lexer();
          lexer.tokens.links = links;
          let raw = false;
          marked.walkTokens(lexer.inlineTokens(source), t => { if (t.type === 'html') raw = true; });
          if (raw) return;
          check('leaf ' + i, () => {
            for (const reason of checkOffsets(source, links, el.textContent ?? '', el.classList.contains('table-cell-content'))) fail('leaf ' + i + ' ' + reason);
          });
        });
        break;
      }
      case 'local edit': {
        const count = Math.min(6, leaves().length);
        for (let i = 0; i < count; i++) {
          check('local edit ' + i, () => {
            if (i) open(md);
            localEdit(md, i, check);
          });
        }
        break;
      }
      case 'selection within':
      case 'selection across':
        if (checkSelection(md, category === 'selection across', { doc, open, text: () => editor.text },
          why => result.unresolved.push(why))) result.checks++;
        break;
      case 'CRLF': {
        const html = readingHTML(doc);
        const lf = leaves().map(el => ({ tag: el.tagName, bounds: range(el), display: el.textContent }));
        const crlf = md.replaceAll('\n', '\r\n');
        const offset = (n: number) => md.slice(0, n).replaceAll('\n', '\r\n').length;
        set(crlf);
        check('CRLF set', () => compare('text', editor.text, crlf));
        editor.render();
        check('CRLF render', () => compare('text', editor.text, crlf));
        check('CRLF render', () => compare('semantic HTML', readingHTML(doc), html));
        const actual = leaves();
        check('CRLF leaves', () => compare('count', actual.length, lf.length));
        lf.forEach(({ tag, bounds: [from, to], display }, i) => {
          if (!actual[i]) return;
          const [start, end] = range(actual[i]);
          const label = 'CRLF leaf ' + i;
          check(label, () => compare('tag', actual[i].tagName, tag));
          check(label, () => compare('display', actual[i].textContent, display));
          check(label, () => compare('start', start, offset(from)));
          check(label, () => compare('end', end, offset(to)));
          check(label, () => compare('source', actual[i].dataset.source, crlf.slice(offset(from), offset(to))));
        });
        break;
      }
      case 'sanitization':
        check('sanitized DOM', () => {
          for (const el of doc.querySelectorAll('*')) {
            if (el !== input && el.matches('script,style,iframe,textarea,form,object,embed,base,meta,applet,title,xmp,noembed,noframes,plaintext,input:not([type="checkbox" i][disabled])')) fail('retained <' + el.localName + '>');
            for (const { name, value } of el.attributes) {
              const url = value.replace(/[\u0000-\u0020]/g, '');
              if (/^on/i.test(name) || (/^(href|xlink:href|src|action|formaction)$/i.test(name) && /^(javascript|vbscript|data):/i.test(url))) {
                fail('retained ' + el.localName + '.' + name + '=' + JSON.stringify(value));
              }
              if (/^data-(edit-start|edit-end|source)$/.test(name) && (!el.matches('.markdown-leaf') || el.matches('[data-probe="forged"]'))) {
                fail('untrusted ' + name + '=' + JSON.stringify(value));
              }
            }
          }
          if (id === 'safe control') compare('safe link', doc.querySelector('a')?.getAttribute('href'), 'https://example.org/');
        });
        break;
    }
  } catch (error) { fail(error); }
  finally { window.removeEventListener('error', onError); }
  return result;
}

function initialMode(md: string) {
  set(md);
  return { mode: doc.dataset.mode, text: editor.text, hidden: input.hidden };
}
const harness = { initialMode, run: (rows: Example[], category: Category, contracts: Record<string, HTMLContract> = {}) =>
  rows.map(row => run(row, category, contracts[row.suite + ' #' + row.id])) };
declare global { interface Window { __mdHarness: typeof harness } }
window.__mdHarness = harness;
