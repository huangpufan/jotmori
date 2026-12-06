// Physical offsets count UTF-16 code units. Markdown indentation counts columns.
export function nextColumn(column: number, ch: string) {
  return column + (ch === '\t' ? 4 - column % 4 : 1);
}

export const maxContainerDepth = 32;

export class ContainerPrefix {
  private text = '';
  pos = 0;
  column = 0;

  reset(text: string, pos = 0) {
    this.text = text;
    this.pos = pos;
    this.column = 0;
    this.skipIndent();
  }

  private skipIndent() {
    while (this.text[this.pos] === ' ' || this.text[this.pos] === '\t') {
      this.column = nextColumn(this.column, this.text[this.pos++]);
    }
  }

  quoteBase() {
    this.pos++;
    this.column++;
    const base = this.column + Number(this.text[this.pos] === ' ' || this.text[this.pos] === '\t');
    this.skipIndent();
    return base;
  }

  listBase(markerLength: number) {
    this.pos += markerLength;
    this.column += markerLength;
    const end = this.column;
    this.skipIndent();
    const padding = this.column - end;
    return end + (padding === 0 || padding > 4 ? 1 : padding);
  }
}

const fenceLine = /(`{3,}|~{3,})([^\r\n]*)(?:\r\n?|\n|$)/y;

export function matchFence(text: string, pos: number) {
  fenceLine.lastIndex = pos;
  return fenceLine.exec(text);
}

export function validFenceOpening(match: RegExpExecArray) {
  return match[1][0] === '~' || !match[2].includes('`');
}
