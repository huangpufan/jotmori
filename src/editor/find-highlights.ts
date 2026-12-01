// Highlight ranges never wrap or split the text nodes used for caret mapping.
export class FindHighlights {
  private registered: [Highlight, Range][] = [];
  private overlay?: HTMLDivElement;
  private observer?: ResizeObserver;
  private redraw?: () => void;
  private frame?: number;
  active?: Range;

  constructor(private preview: HTMLElement) {}

  show(ranges: { range: Range; active: boolean }[]) {
    for (const [group, range] of this.registered) group.delete(range);
    this.registered.length = 0;
    this.observer?.disconnect();
    if (this.redraw) this.preview.removeEventListener('scroll', this.redraw);
    this.observer = undefined;
    this.redraw = undefined;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.overlay?.remove();
    this.active = ranges.find(r => r.active)?.range;
    if (!ranges.length) return;
    if (typeof Highlight !== 'undefined' && CSS.highlights) {
      for (const { range, active } of ranges) {
        const key = active ? 'jot-find-current' : 'jot-find-match';
        let group = CSS.highlights.get(key);
        if (!group) { group = new Highlight(); CSS.highlights.set(key, group); }
        group.add(range);
        this.registered.push([group, range]);
      }
      return;
    }

    const overlay = this.overlay ??= document.createElement('div');
    overlay.className = 'jot-find-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    this.preview.after(overlay);
    const draw = () => {
      this.frame = undefined;
      const bounds = overlay.getBoundingClientRect();
      const marks = document.createDocumentFragment();
      for (const { range, active } of ranges) {
        for (const r of range.getClientRects()) {
          if (r.bottom <= bounds.top || r.top >= bounds.bottom || !r.width) continue;
          const mark = document.createElement('i');
          mark.classList.toggle('current', active);
          Object.assign(mark.style, { top: r.top - bounds.top + 'px', left: r.left - bounds.left + 'px',
            width: r.width + 'px', height: r.height + 'px' });
          marks.append(mark);
        }
      }
      overlay.replaceChildren(marks);
    };
    draw();
    this.redraw = () => { this.frame ??= requestAnimationFrame(draw); };
    this.preview.addEventListener('scroll', this.redraw, { passive: true });
    this.observer = new ResizeObserver(this.redraw);
    this.observer.observe(this.preview);
  }
}
