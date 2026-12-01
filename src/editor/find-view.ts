import type { Selection } from '../history';
import { visibleBoundary } from './offsets';
import type { EditMode, SourceRange } from './types';
import type { SelectionBridge } from './selection-bridge';
import type { Links } from 'marked';
import { offsetRuns } from './selection-bridge';
import type { CaretGeometry } from './caret-geometry';
import type { FieldCodec } from './field-codec';
import type { FindMatch, FindReplaceController } from './find-replace';
import type { FindHighlights } from './find-highlights';

import type { RenderTree } from './render-tree';

interface PaintView {
  tree?: RenderTree;
  mode: EditMode;
  preview: HTMLElement;
  ranges: WeakMap<HTMLElement, SourceRange>;
  links: Links;
  find: FindReplaceController;
  highlights: FindHighlights;
}

interface FindView extends PaintView {
  bridge: SelectionBridge;
  text: string;
  composing: boolean;
  prefix: string;
  suffix: string;
  input: HTMLTextAreaElement;
  field: FieldCodec;
  caret: CaretGeometry;
  render(): void;
  setSelection(selection: Selection): void;
  resumeAt(selection: Selection, takeFocus: boolean): void;
  showSource(text: string, selection: Selection): void;
}

const MAX_FIND_HIGHLIGHTS = 200;
// Dense queries spend the input frame on the nearest matches.
const TRUNCATED_FIND_HIGHLIGHTS = 32;

export function validRange(start: number, end: number, length: number) {
  return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end <= length;
}

export function revealRange(start: number, end: number, mode: EditMode, view: FindView) {
  if (view.composing || !validRange(start, end, view.text.length)) return;
  const selection: Selection = { start, end, direction: 'forward' };
  const takeFocus = view.preview.contains(document.activeElement);
  if (mode === 'reading') {
    if (view.mode !== 'reading') view.render();
    view.setSelection(selection);
    const range = view.highlights.active;
    const match = view.find.matches[view.find.index];
    if (range && match?.start === start && match.end === end) {
      const box = range.getBoundingClientRect(), viewport = view.preview.getBoundingClientRect();
      if (box.top < viewport.top || box.bottom > viewport.bottom) view.preview.scrollTop += box.top - viewport.top - viewport.height / 2;
      return;
    }
    const from = view.bridge.renderedPoint(start), to = view.bridge.renderedPoint(end);
    if (from && to && (from.node !== to.node || from.offset !== to.offset || start === end)) {
      if (takeFocus) window.getSelection()?.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
      const owner = from.node instanceof Element ? from.node : from.node.parentElement;
      owner?.scrollIntoView({ block: 'nearest' });
      return;
    }
    // A destination, fence or other source-only match has no visible DOM range.
    mode = 'source';
  }
  if (mode === view.mode && start >= view.prefix.length && end <= view.text.length - view.suffix.length) {
    view.field.selectField(start - view.prefix.length, end - view.prefix.length, selection.direction);
  } else if (mode === 'local' || mode === 'insertion') {
    if (view.mode !== 'reading') view.render();
    view.resumeAt(selection, takeFocus);
  } else view.showSource(view.text, selection);
  view.input.scrollIntoView({ block: 'nearest' });
  view.caret.revealClickedCaret(view.preview.getBoundingClientRect().top + view.preview.clientHeight / 2);
  if (takeFocus) view.input.focus({ preventScroll: true });
  if (view.find.query) paintMatches(view, view.find.matches, view.find.index);
}

export function paintMatches(view: PaintView, matches: FindMatch[], active: number) {
  const ranges = new Map<number, Range>();
  if (view.mode === 'reading' && matches.length) {
    const budget = view.find.truncated ? TRUNCATED_FIND_HIGHLIGHTS : MAX_FIND_HIGHLIGHTS;
    const first = Math.max(0, Math.min(active - budget / 2, matches.length - budget));
    const limit = Math.min(matches.length, first + budget);
    const tree = view.tree;
    const leaves = tree ? undefined : view.preview.getElementsByClassName('markdown-leaf');
    let complete = 0;
    for (let n = tree?.firstLeaf(matches[first].start) ?? 0; complete < limit - first; n++) {
      const leaf = tree?.leafIndex[n]?.el ?? leaves?.item(n) as HTMLElement | undefined;
      if (!leaf) break;
      const source = view.ranges.get(leaf);
      if (!source) continue;
      const { start, end } = source;
      if (tree && start >= matches[limit - 1].end) break;
      if (end <= matches[first].start) continue;
      // HTML table foster parenting can move a later source leaf ahead of an earlier one.
      let index = first, high = limit;
      while (index < high) {
        const mid = (index + high) >>> 1;
        if (matches[mid].end <= start) index = mid + 1;
        else high = mid;
      }
      if (index === limit) continue;
      if (matches[index].start >= end) {
        if (tree) n = Math.max(n, tree.firstLeaf(matches[index].start) - 1);
        continue;
      }
      const runs = offsetRuns(leaf, source.source, tree?.linksFor(leaf) ?? view.links);
      const walker = document.createTreeWalker(leaf, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode() as Text | null, base = 0;
      const point = (source: number) => {
        const offset = visibleBoundary(runs, source - start);
        while (node && offset > base + node.length) {
          base += node.length; node = walker.nextNode() as Text | null;
        }
        if (node) return { node, offset: offset - base };
      };
      for (let i = index; i < limit && matches[i].start < end; i++) {
        const a = point(Math.max(start, matches[i].start)), b = point(Math.min(end, matches[i].end));
        if (!a || !b || (a.node === b.node && a.offset === b.offset)) continue;
        // Several rendered leaves may contribute to a single source match.
        let range = ranges.get(i);
        if (!range) {
          if (start <= matches[i].start && end >= matches[i].end) complete++;
          range = document.createRange();
          // Start on the leaf instead of comparing each endpoint to the document root.
          range.selectNodeContents(a.node);
          range.setStart(a.node, a.offset);
          ranges.set(i, range);
          range.setEnd(b.node, b.offset);
        } else {
          // Foster parenting can reverse two leaves in the visible document.
          if (range.comparePoint(a.node, a.offset) < 0) range.setStart(a.node, a.offset);
          if (range.comparePoint(b.node, b.offset) > 0) range.setEnd(b.node, b.offset);
        }
      }
    }
  }
  view.highlights.show(Array.from(ranges, ([index, range]) => ({ range, active: index === active })));
}
