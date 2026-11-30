// Fixed release cases. No dependency on the generator or the system under test.
import type { Action } from './oracle';

export const fence = '```md\r\n📝x\ry\n```';
export const holdouts: { name: string; actions: Action[] }[] = [
  { name: 'two committed saves acknowledge newest first', actions: [
    { kind: 'reverseAcks' }, { kind: 'crash' },
  ] },
  { name: 'fenced mixed newlines and a split surrogate survive history travel', actions: [
    { kind: 'select', range: { start: 0, end: 5, direction: 'backward' } },
    { kind: 'paste', value: fence },
    { kind: 'select', range: { start: 8, end: 9, direction: 'backward' } },
    { kind: 'insert', value: '中' }, { kind: 'undo' }, { kind: 'redo' }, { kind: 'undo' },
  ] },
  { name: 'revision N fails after acknowledgement of N+1', actions: [
    { kind: 'insert', value: '甲' }, { kind: 'insert', value: '乙' },
    { kind: 'settle', index: 1, fail: false }, { kind: 'settle', index: 0, fail: true },
    { kind: 'crash' },
  ] },
  { name: 'slow B and C resolve after D and never activate or write', actions: [
    { kind: 'race', ids: ['B', 'C', 'D'] }, { kind: 'insert', value: 'only D' },
    { kind: 'settle', index: 0, fail: false }, { kind: 'crash' },
    { kind: 'switch', id: 'B' }, { kind: 'switch', id: 'C' }, { kind: 'switch', id: 'D' },
  ] },
  { name: 'transient failure retries the latest body and crash drops the following draft', actions: [
    { kind: 'insert', value: 'durable' }, { kind: 'settle', index: 0, fail: true },
    { kind: 'retry' }, { kind: 'settle', index: 0, fail: false },
    { kind: 'paste', value: 'lost' }, { kind: 'crash' },
  ] },
  { name: 'cancelled preedit and files preserve the selection before one-step IME commit', actions: [
    { kind: 'select', range: { start: 1, end: 4, direction: 'backward' } },
    { kind: 'files' }, { kind: 'imeCancel' }, { kind: 'imeCommit', value: '税📝' },
    { kind: 'undo' }, { kind: 'redo' },
  ] },
];

export const newestOversizedPaste = { bytes: 2 * 1024 ** 2, previous: 'a', character: 'x' } as const;
