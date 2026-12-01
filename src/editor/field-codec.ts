import type { Selection } from '../history';
import { sourceMap } from './offsets';

export class FieldCodec {
  constructor(private input: HTMLTextAreaElement) {}
  private fieldMap?: ReturnType<typeof sourceMap>;
  // A persisted endpoint can fall between CR and LF, which share a native caret.
  private fieldAffinity?: { start: number; end: number; nativeStart: number; nativeEnd: number };
  newline = '\n';

  sync() {
    if (this.fieldMap) this.fieldSource();
  }

  reset() {
    this.fieldMap = undefined;
    this.fieldAffinity = undefined;
  }

  setField(raw: string, documentText: string, start = 0) {
    this.reset();
    this.newline = '\n';
    if (documentText.includes('\r')) {
      // For a one-line leaf inherit its enclosing line's ending (the previous
      // ending at EOF). Untouched mixed endings keep their individual spelling.
      this.newline = raw.match(/\r\n|[\r\n]/)?.[0] ??
        documentText.slice(start).match(/\r\n|[\r\n]/)?.[0] ??
        documentText.slice(0, start).match(/(?:\r\n|[\r\n])(?=[^\r\n]*$)/)?.[0] ?? '\n';
      this.fieldMap = sourceMap(raw);
    }
    this.input.value = this.fieldMap?.value ?? raw;
  }
  fieldSource() {
    const value = this.input.value, previous = this.fieldMap;
    if (!previous) return value;
    if (value === previous.value) return previous.raw;
    // Anchor the unchanged suffix at the post-input caret. This distinguishes
    // adjacent blank lines with different endings on Backspace and Delete.
    let oldEnd = previous.value.length, end = value.length;
    while (end > this.input.selectionEnd && oldEnd && previous.value[oldEnd - 1] === value[end - 1]) { oldEnd--; end--; }
    let start = 0;
    while (start < end && start < oldEnd && previous.value[start] === value[start]) start++;
    while (start < end && start < oldEnd && previous.value[oldEnd - 1] === value[end - 1]) { oldEnd--; end--; }
    const inserted = value.slice(start, end);
    const newline = inserted.includes('\n') ? previous.raw.slice(previous.offsets[start]).match(/\r\n|[\r\n]/)?.[0] ?? this.newline : this.newline;
    const insertedRaw = inserted.replaceAll('\n', newline);
    const rawStart = previous.offsets[start], rawEnd = previous.offsets[oldEnd];
    const raw = previous.raw.slice(0, rawStart) + insertedRaw + previous.raw.slice(rawEnd);
    this.fieldAffinity = undefined;
    this.fieldMap = sourceMap(raw);
    if (this.fieldMap.value !== value) {
      // Removing text between a lone CR and a lone LF can form a new CRLF.
      // Reproject the native selection through the splice before collapsing it.
      const boundary = (at: number) => {
        if (at <= start) return previous.offsets[at];
        if (at >= end) return rawStart + insertedRaw.length + previous.offsets[oldEnd + at - end] - rawEnd;
        return rawStart + sourceMap(insertedRaw).offsets[at - start];
      };
      const { selectionStart, selectionEnd, selectionDirection } = this.input;
      this.input.value = this.fieldMap.value;
      this.selectField(boundary(selectionStart), boundary(selectionEnd), selectionDirection);
    }
    return raw;
  }
  fieldOffset(rawOffset: number) {
    if (!this.fieldMap) return Math.max(0, rawOffset);
    this.fieldSource();
    const { offsets } = this.fieldMap;
    let low = 0, high = offsets.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (offsets[mid] < rawOffset) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  selectField(start: number, end: number, direction?: Selection['direction']) {
    const nativeStart = this.fieldOffset(start), nativeEnd = this.fieldOffset(end);
    this.input.setSelectionRange(nativeStart, nativeEnd, direction);
    const map = this.fieldMap;
    this.fieldAffinity = map && start >= 0 && end <= map.raw.length &&
      (map.offsets[nativeStart] !== start || map.offsets[nativeEnd] !== end)
      ? { start, end, nativeStart, nativeEnd } : undefined;
  }
  getSelection(base: number): Selection {
    if (this.fieldMap) this.fieldSource();
    const offsets = this.fieldMap?.offsets;
    const { selectionStart, selectionEnd, selectionDirection } = this.input;
    const affinity = this.fieldAffinity;
    if (affinity && affinity.nativeStart === selectionStart && affinity.nativeEnd === selectionEnd) {
      return { start: base + affinity.start, end: base + affinity.end, direction: selectionDirection };
    }
    this.fieldAffinity = undefined;
    return { start: base + (offsets?.[selectionStart] ?? selectionStart),
      end: base + (offsets?.[selectionEnd] ?? selectionEnd), direction: selectionDirection };
  }
  replaceField(start: number, end: number, replacement: string, prefix: string, suffix: string) {
    const value = replacement.replace(/\r\n?/g, '\n');
    if (!this.fieldMap) {
      this.input.setRangeText(value, start, end, 'end');
      return;
    }
    // The requested source range can even split a CRLF restored by history.
    const raw = this.fieldSource();
    const newline = raw.slice(start).match(/\r\n|[\r\n]/)?.[0] ?? this.newline;
    const inserted = value.replaceAll('\n', newline);
    const next = raw.slice(0, start) + inserted + raw.slice(end);
    this.setField(next, prefix + next + suffix, prefix.length);
    this.selectField(start + inserted.length, start + inserted.length);
  }
}
