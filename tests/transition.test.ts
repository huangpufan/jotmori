import { describe, it, expect } from 'vitest';
import { ActiveNoteTransitionOwner } from '../src/transition';

describe('ActiveNoteTransitionOwner', () => {
  it('discards stale async navigation reads when superseded by a newer transition', async () => {
    const events: string[] = [];
    let releaseSlow!: (value: string) => void;
    const slowRead = new Promise<string>(resolve => { releaseSlow = resolve; });

    const owner = new ActiveNoteTransitionOwner({
      hasCurrent: () => true,
      prepareOperation: async () => { events.push('prepare'); },
      finishOperation: () => { events.push('finish'); },
      onError: e => { events.push(`error:${String(e)}`); },
      onPendingLifecycle: action => { events.push(`lifecycle:${action}`); },
    });

    const first = owner.transition(
      { kind: 'search_jump', noteId: 'note-b' },
      {
        beforeRead: async () => { events.push('before:b'); },
        resolve: () => slowRead,
        commit: async value => { events.push(`commit:${value}`); },
      },
    );

    // Wait for first transition to enter its async resolve stage
    await Promise.resolve();
    await Promise.resolve();

    const second = owner.transition(
      { kind: 'switch', noteId: 'note-c' },
      {
        beforeRead: async () => { events.push('before:c'); },
        resolve: async () => 'note-c-body',
        commit: async value => { events.push(`commit:${value}`); },
      },
    );

    expect(await second).toBe(true);
    releaseSlow('note-b-body');
    expect(await first).toBe(false);

    expect(events).toContain('commit:note-c-body');
    expect(events).not.toContain('commit:note-b-body');
    expect(events.filter(e => e.startsWith('error:'))).toHaveLength(0);
  });

  it('coalesces lifecycle requests with quit taking precedence over hide', async () => {
    const lifecycleCalls: string[] = [];
    let releaseOp!: () => void;
    const gate = new Promise<void>(resolve => { releaseOp = resolve; });

    const owner = new ActiveNoteTransitionOwner({
      hasCurrent: () => true,
      prepareOperation: async () => {},
      finishOperation: () => {},
      onError: () => {},
      onPendingLifecycle: action => { lifecycleCalls.push(action); },
    });

    const op = owner.runExclusive(async () => { await gate; }, { invalidateNav: true });
    owner.queueLifecycle('hide');
    owner.queueLifecycle('quit');
    owner.queueLifecycle('hide');
    expect(lifecycleCalls).toEqual([]);
    releaseOp();
    await op;
    expect(lifecycleCalls).toEqual(['quit']);
  });
});
