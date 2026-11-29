import { textNodes } from './markdown-spec-dom';
import { compare } from './markdown-spec-offsets';

type Point = { node: number; offset: number; length: number; start: number; end: number };
type Reader = { doc: HTMLElement; open: (md: string) => void; text: () => string };

// Identify a source span independently of the leaf registry and offset functions.
// Replace a candidate literal, escape or entity in the ORIGINAL note. It is a
// witness only if exactly the chosen rendered glyph changes in the entire DOM.
function witness(md: string, all: Text[], leaf: HTMLElement, reader: Reader): Point | undefined {
  const display = all.map(node => node.data).join('');
  let marker = 'ProbeQz';
  while (md.includes(marker) || display.includes(marker)) marker += 'Q';
  const decoder = document.createElement('textarea');
  const entities = [...md.matchAll(/&(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);/gi)].map(m => {
    decoder.innerHTML = m[0];
    return { raw: m[0], text: decoder.value };
  });
  // Cache node membership before the first probe detaches this DOM tree.
  const members = all.map((node, i) => ({ node, i })).filter(({ node }) => leaf.contains(node));
  for (const { node, i } of members) {
    const base = all.slice(0, i).reduce((sum, n) => sum + n.length, 0);
    for (const glyph of node.data.matchAll(/`+|\S/gu)) {
      const offset = glyph.index;
      const forms = [{ raw: glyph[0], text: glyph[0] }];
      if (/^[!-\/:-@\[-`{-~]$/.test(glyph[0])) forms.push({ raw: '\\' + glyph[0], text: glyph[0] });
      forms.push(...entities.filter(e => node.data.startsWith(e.text, offset)));
      const anchor = node.parentElement?.closest('a');
      const anchorStart = anchor && all.slice(0, all.findIndex(n => anchor.contains(n))).reduce((sum, n) => sum + n.length, 0);
      const candidates = new Map<string, Point>();
      for (const { raw, text } of forms) {
        const expected = display.slice(0, base + offset) + marker + display.slice(base + offset + text.length);
        for (let at = md.indexOf(raw); at >= 0; at = md.indexOf(raw, at + 1)) {
          reader.open(md.slice(0, at) + marker + md.slice(at + raw.length));
          const actual = textNodes(reader.doc).map(n => n.data).join('');
          let matches = actual === expected;
          if (!matches && anchor && typeof anchorStart === 'number') {
            // Changing a shortcut/collapsed label can leave its brackets visible.
            // Certify the complete mutated label at the original anchor position.
            const end = anchorStart + anchor.textContent!.length + marker.length - text.length;
            const broken = expected.slice(0, anchorStart) + '[' + expected.slice(anchorStart, end) + ']';
            matches = actual === broken + expected.slice(end) || actual === broken + '[]' + expected.slice(end);
          }
          if (matches) {
            const end = at + raw.length;
            candidates.set(at + ':' + end, { node: i, offset, length: text.length, start: at, end });
          }
        }
      }
      if (candidates.size === 1) return [...candidates.values()][0];
    }
  }
}

export function checkSelection(md: string, across: boolean, reader: Reader, unresolved: (why: string) => void) {
  const { doc, open } = reader;
  const all = textNodes(doc);
  const leaves = [...doc.querySelectorAll<HTMLElement>('.markdown-leaf')].filter(el =>
    all.some(n => el.contains(n) && /\S/.test(n.data)));
  if (leaves.length < (across ? 2 : 1)) return false;
  const points: Point[] = [];
  for (const leaf of leaves) {
    const point = witness(md, all, leaf, reader);
    if (point) points.push(point);
    if (points.length === (across ? 2 : 1)) break;
  }
  open(md);
  if (points.length < (across ? 2 : 1)) { unresolved('could not uniquely identify the selected glyph in source by re-rendering'); return true; }
  const first = points[0], last = points.at(-1)!;

  const nodes = textNodes(doc);
  doc.focus();
  const selection = window.getSelection()!;
  selection.setBaseAndExtent(nodes[first.node], first.offset, nodes[last.node], last.offset + last.length);
  if (selection.isCollapsed || first.start >= last.end) throw Error('empty DOM or source selection');
  const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
  doc.dispatchEvent(event);
  compare('Backspace handled for ' + JSON.stringify([first.start, last.end]), event.defaultPrevented, true);
  compare('deletion [' + first.start + ',' + last.end + ')', reader.text(), md.slice(0, first.start) + md.slice(last.end));
  return true;
}
