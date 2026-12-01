import { expect, it } from 'vitest';
import { NoteSession } from '../../src/session';
import { SessionCache } from '../../src/session-cache';
import type { Data, Note, Request } from '../../src/types';

declare const process: { env: Record<string, string | undefined> };

function note(id: string, content: string): Note {
  return { id, content, revision: 0, updated_at: 0, deleted_at: null, selection_start: 0, selection_end: 0 };
}

it('processes 200 incremental start/middle/end edits in a 1 MiB Markdown note at P95 <= 16 ms', async () => {
  const bytes = 1024 ** 2;
  const block = '# 项目记录\n- [ ] 整理今日任务 📝\n\n```ts\nconst ready = true;\n```\n';
  const encoder = new TextEncoder();
  const blockBytes = encoder.encode(block).length;
  const original = block.repeat(Math.floor(bytes / blockBytes)) + ' '.repeat(bytes % blockBytes);
  expect(encoder.encode(original).length).toBe(bytes);
  const data: Data = async <T>(req: Request) => (req.type === 'save_note' ?
    { committed: true, revision: req.revision } : null) as T;
  const session = new NoteSession(note('large', original), data, () => {});
  const originalCount = Array.from(original).length;
  const positions = [0, original.indexOf('#', Math.floor(original.length / 2)), original.length];
  const times: number[] = [];
  let at = 0;
  try {
    for (let i = 0; i < 200; i++) {
      const insert = i % 2 === 0;
      const start = performance.now();
      const text = session.note.content;
      if (insert) at = positions[(i / 2) % positions.length];
      session.selection = { start: at, end: at + Number(!insert), direction: 'none' };
      const next = text.slice(0, at) + (insert ? '税' : '') + text.slice(at + Number(!insert));
      const end = at + Number(insert);
      const selection = { start: end, end, direction: 'none' as const };
      const delta = session.history.record(session.state, { text: next, selection }, insert ? 'insertText' : 'deleteContentBackward');
      session.edit(next, selection, delta);
      const points = session.codePointCount;
      times.push(performance.now() - start);
      expect(points).toBe(originalCount + Number(insert));
      expect(session.note.revision).toBe(i + 1);
      if (!insert) expect(session.note.content).toBe(original);
    }
    await session.flush();
    expect(session.saved).toBe(true);
  } finally { session.cancelTimers(); }
  times.sort((a, b) => a - b);
  const p95 = times[Math.ceil(times.length * 0.95) - 1];
  console.log('Markdown bytes=%d edits=%d P95=%s ms', bytes, times.length, p95.toFixed(3));
  const limit = process.env.CI === undefined && process.env.JOTMORI_RELAX_PERF === '1' ? 64 : 16;
  expect(p95).toBeLessThanOrEqual(limit);
}, 30_000);

it('switches among 1,000 clean notes under both default cache limits and hides with zero RPCs', async () => {
  const cache = new SessionCache();
  const calls: Request[] = [];
  const data: Data = async <T>(req: Request) => { calls.push(req); return null as T; };
  let peakSize = 0, peakBytes = 0;
  for (let i = 0; i < 1000; i++) {
    const id = 'note-' + i;
    const bytes = i % 16 === 0 ? 1024 ** 2 : 2048;
    const heading = '# ' + id + '\n';
    const session = cache.getOrCreate(note(id, heading.padEnd(bytes, 'x')), data, () => {});
    cache.setActive(id);
    expect(cache.get(id)).toBe(session);
    peakSize = Math.max(peakSize, cache.size);
    peakBytes = Math.max(peakBytes, cache.estimatedBytes);
    expect(cache.size).toBeLessThanOrEqual(128);
    expect(cache.estimatedBytes).toBeLessThanOrEqual(16 * 1024 ** 2);
  }
  expect(await cache.checkpointDirty('hide')).toBe(0);
  expect(calls).toEqual([]);
  console.log('clean switches=1000 peak_sessions=%d peak_estimated_bytes=%d hide_rpcs=0', peakSize, peakBytes);
});
