const high = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const low = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;
const surrogate = /[\uD800-\uDFFF]/;

/** Count a UTF-16 range in isolation, including an unpaired unit at either end. */
export function countCodePoints(text: string, from = 0, to = text.length): number {
  const end = Math.min(text.length, Math.trunc(to));
  let count = 0;
  for (let i = Math.max(0, Math.trunc(from)); i < end; i++) {
    if (high(text.charCodeAt(i)) && i + 1 < end && low(text.charCodeAt(i + 1))) i++;
    count++;
  }
  return count;
}

export function selectionCodePoints(text: string, start: number, end: number): number {
  return countCodePoints(text, Math.min(start, end), Math.max(start, end));
}

function seamPairs(segment: string, leftHigh: boolean, rightLow: boolean): number {
  if (!segment.length) return Number(leftHigh && rightLow);
  return Number(leftHigh && low(segment.charCodeAt(0))) +
    Number(rightLow && high(segment.charCodeAt(segment.length - 1)));
}

export class TextMetricsCache {
  private lastText = '';
  private total = 0;
  private mayHaveSurrogates = false;

  set(text: string): number {
    this.lastText = text;
    this.total = countCodePoints(text);
    this.mayHaveSurrogates = surrogate.test(text);
    return this.total;
  }

  count(text: string): number {
    return text === this.lastText ? this.total : this.set(text);
  }

  selectionCodePoints(text: string, start: number, end: number): number {
    return selectionCodePoints(text, start, end);
  }

  /** Apply one exact replacement relative to the cached text. Pass its UTF-16
   * offset for bounded work even when the edit can join or split a pair. */
  updateDelta(nextText: string, removedText: string, insertedText: string, at?: number): number {
    const previous = this.lastText;
    if (nextText.length !== previous.length - removedText.length + insertedText.length) return this.set(nextText);
    let correction = 0;
    if (this.mayHaveSurrogates) {
      // If both exposed edges behave alike, the unchanged neighbors cancel out.
      const sameEdges = removedText.length > 0 && insertedText.length > 0 &&
        low(removedText.charCodeAt(0)) === low(insertedText.charCodeAt(0)) &&
        high(removedText.charCodeAt(removedText.length - 1)) === high(insertedText.charCodeAt(insertedText.length - 1));
      if (!sameEdges) {
        if (at === undefined) return this.set(nextText);
        const leftHigh = high(previous.charCodeAt(at - 1));
        const rightLow = low(previous.charCodeAt(at + removedText.length));
        correction = seamPairs(removedText, leftHigh, rightLow) - seamPairs(insertedText, leftHigh, rightLow);
      }
    }
    this.total += countCodePoints(insertedText) - countCodePoints(removedText) + correction;
    this.lastText = nextText;
    this.mayHaveSurrogates ||= surrogate.test(insertedText);
    return this.total;
  }
}
