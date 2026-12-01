import type { EditHistory } from './history';
import { NoteSession } from './session';
import type { Data, Note } from './types';

interface CacheOptions {
  maxBytes?: number;
  maxCleanSessions?: number;
  maxPreservedHistories?: number;
  maxPreservedHistoryBytes?: number;
}

/** Map insertion order tracks recency, oldest first. Dirty bodies stay resident
 * until their save and snapshot have both succeeded. */
export class SessionCache {
  private readonly sessions = new Map<string, NoteSession>();
  private readonly preservedHistories = new Map<string, { history: EditHistory; revision: number }>();
  private activeId?: string;
  private readonly maxBytes: number;
  private readonly maxCleanSessions: number;
  private readonly maxPreservedHistories: number;
  private readonly maxPreservedHistoryBytes: number;

  constructor(options: CacheOptions = {}) {
    this.maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    this.maxCleanSessions = options.maxCleanSessions ?? 128;
    this.maxPreservedHistories = options.maxPreservedHistories ?? 64;
    this.maxPreservedHistoryBytes = options.maxPreservedHistoryBytes ?? 8 * 1024 * 1024;
  }

  get size() { return this.sessions.size; }
  values(): IterableIterator<NoteSession> { return this.sessions.values(); }

  get estimatedBytes(): number {
    let bytes = this.preservedBytes;
    for (const session of this.values()) bytes += session.estimatedBytes;
    return bytes;
  }

  private get preservedBytes(): number {
    let bytes = 0;
    for (const { history } of this.preservedHistories.values()) bytes += history.estimatedBytes;
    return bytes;
  }

  get dirtyCount(): number {
    let count = 0;
    for (const session of this.values()) if (session.needsCheckpoint) count++;
    return count;
  }

  get(id: string): NoteSession | undefined {
    const session = this.sessions.get(id);
    if (session) {
      this.sessions.delete(id);
      this.sessions.set(id, session);
    }
    return session;
  }

  touch(id: string): void { this.get(id); }

  setActive(id: string): void {
    this.activeId = id;
    this.touch(id);
    this.evict();
  }

  getOrCreate(note: Note, data: Data, changed: () => void, activeId?: string): NoteSession {
    let session = this.get(note.id);
    if (session && !session.needsCheckpoint && note.revision > session.note.revision) {
      session.acceptRestored(note);
    }
    if (!session) {
      const preserved = this.preservedHistories.get(note.id);
      this.preservedHistories.delete(note.id);
      const history = preserved?.revision === note.revision ? preserved.history : undefined;
      // The desktop restore and scratchpad transactions snapshot their returned revision.
      session = new NoteSession(note, data, changed, history, true);
      this.sessions.set(note.id, session);
    }
    this.evict(activeId ?? note.id);
    return session;
  }

  delete(id: string): void {
    this.sessions.get(id)?.cancelTimers();
    this.sessions.delete(id);
    this.preservedHistories.delete(id);
    if (this.activeId === id) this.activeId = undefined;
  }

  evict(protectedId = this.activeId): void {
    let bodyBytes = 0;
    let cleanCount = 0;
    for (const session of this.values()) {
      bodyBytes += session.estimatedBytes;
      if (!session.needsCheckpoint) cleanCount++;
    }
    // Make room in the body cache first. Detached history uses the remaining
    // total budget and has its own tighter count and byte limits.
    for (const withHistory of [false, true]) {
      if (bodyBytes <= this.maxBytes && cleanCount <= this.maxCleanSessions) break;
      for (const [id, session] of this.sessions) {
        if (id === protectedId || id === this.activeId || session.needsCheckpoint || session.hasHistory !== withHistory) continue;
        bodyBytes -= session.estimatedBytes;
        cleanCount--;
        session.cancelTimers();
        this.sessions.delete(id);
        if (withHistory && session.history.estimatedBytes <= this.maxPreservedHistoryBytes) {
          this.preservedHistories.set(id, { history: session.history, revision: session.note.revision });
        }
        if (bodyBytes <= this.maxBytes && cleanCount <= this.maxCleanSessions) break;
      }
    }
    let bytes = this.preservedBytes;
    const budget = Math.min(this.maxBytes - bodyBytes, this.maxPreservedHistoryBytes);
    for (const [id, { history }] of this.preservedHistories) {
      if (bytes <= budget && this.preservedHistories.size <= this.maxPreservedHistories) break;
      this.preservedHistories.delete(id);
      bytes -= history.estimatedBytes;
    }
  }

  async checkpointDirty(reason: string, active?: NoteSession): Promise<number> {
    // The editor owns its note even if the cached entry is missing or stale.
    const dirty = new Map<string, NoteSession>();
    for (const session of this.values()) {
      if (session.needsCheckpoint) dirty.set(session.note.id, session);
    }
    if (active) dirty.set(active.note.id, active);
    let count = 0;
    for (const session of dirty.values()) {
      if (session.note.deleted_at) continue;
      if (session !== active && this.sessions.get(session.note.id) !== session) continue;
      await session.checkpoint(reason);
      count++;
    }
    this.evict();
    return count;
  }
}
