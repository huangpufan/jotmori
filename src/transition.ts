import type { Selection } from './history';

export type TransitionKind =
  | 'boot'
  | 'switch'
  | 'search_jump'
  | 'history_jump'
  | 'new_note'
  | 'trash_note'
  | 'restore_note'
  | 'restore_version'
  | 'capture'
  | 'command';

export interface SelectionTarget {
  start: number;
  end: number;
  direction?: Selection['direction'];
  mode?: 'preserve' | 'reading' | 'local' | 'source';
}

export interface TransitionIntent {
  kind: TransitionKind;
  noteId?: string;
  expectedRevision?: number;
  selection?: SelectionTarget;
  reason?: string;
}

export interface TransitionContext {
  readonly epoch: number;
  readonly intent: TransitionIntent;
  isCurrent(): boolean;
}

export interface TransitionHooks {
  hasCurrent(): boolean;
  prepareOperation(): Promise<void>;
  finishOperation(): void;
  onError(error: unknown): void;
  onPendingLifecycle(action: 'hide' | 'quit'): void;
}

/**
 * Single owner for active-note transitions and serialized app mutations.
 *
 * - Read/fetch stages of navigation intents can be superseded by a newer intent
 *   (monotonic epoch), so stale async reads never call set_active, overwrite
 *   state, or hijack focus.
 * - State mutations and commits execute strictly one at a time via a promise
 *   tail queue, preserving lifecycle ('hide' / 'quit') coalescing.
 */
export class ActiveNoteTransitionOwner {
  private epoch = 0;
  private activeOps = 0;
  private exclusivePending = false;
  private queue: Promise<void> = Promise.resolve();
  private pendingLifecycle?: 'hide' | 'quit';

  constructor(private hooks: TransitionHooks) {}

  get busy(): boolean {
    return this.activeOps > 0;
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  /** Advance the transition epoch, invalidating any in-flight navigation intent. */
  cancelPendingNavigation(): number {
    return ++this.epoch;
  }

  /** @deprecated Use cancelPendingNavigation when dismissing a pending intent. */
  invalidateNavigation(): number { return this.cancelPendingNavigation(); }

  /** Record a lifecycle request arriving while an operation is in progress. */
  queueLifecycle(action: 'hide' | 'quit'): void {
    if (this.pendingLifecycle !== 'quit') {
      this.pendingLifecycle = action;
    }
  }

  /** Consume any queued lifecycle action after an operation settles. */
  drainPendingLifecycle(): void {
    if (this.busy) return;
    const pending = this.pendingLifecycle;
    this.pendingLifecycle = undefined;
    if (pending) this.hooks.onPendingLifecycle(pending);
  }

  /**
   * Run a non-supersedable critical operation (pin, theme, shortcut, delete,
   * lifecycle, history restore). Reserve the slot synchronously so repeated
   * clicks cannot queue duplicate mutations. Both boundaries supersede reads.
   */
  async runExclusive(
    action: () => Promise<void>,
    options: { requireCurrent?: boolean; invalidateNav?: boolean } = {},
  ): Promise<boolean> {
    if (this.exclusivePending || (options.requireCurrent !== false && !this.hooks.hasCurrent())) return false;
    if (options.invalidateNav !== false) this.cancelPendingNavigation();
    this.exclusivePending = true;
    this.activeOps++;
    let completed = false;
    await this.enqueue(async () => {
      try {
        await this.hooks.prepareOperation();
        await action();
        completed = true;
      } catch (error) {
        this.hooks.onError(error);
      } finally {
        if (options.invalidateNav !== false) this.cancelPendingNavigation();
        this.exclusivePending = false;
        this.activeOps--;
        this.hooks.finishOperation();
        this.drainPendingLifecycle();
      }
    });
    return completed;
  }

  /**
   * Execute an active-note transition intent with a supersedable async read stage
   * followed by an epoch-checked serialized commit stage.
   *
   * If a newer intent arrives while `resolve()` is awaiting I/O (e.g., slow
   * `get_note` from a search hit), the older intent is silently dropped before
   * touching `set_active`, active session state, or editor focus.
   */
  async transition<T>(
    intent: TransitionIntent,
    stages: {
      beforeRead?: (ctx: TransitionContext) => Promise<void>;
      resolve: (ctx: TransitionContext) => Promise<T>;
      commit: (resolved: T, ctx: TransitionContext) => Promise<void>;
    },
  ): Promise<boolean> {
    if (!this.hooks.hasCurrent()) return false;
    const epoch = ++this.epoch;
    const ctx: TransitionContext = {
      epoch,
      intent,
      isCurrent: () => this.epoch === epoch,
    };

    try {
      if (stages.beforeRead) {
        let ready = false;
        await this.enqueue(async () => {
          if (!ctx.isCurrent() || !this.hooks.hasCurrent()) return;
          this.activeOps++;
          try {
            await this.hooks.prepareOperation();
            if (!ctx.isCurrent()) return;
            await stages.beforeRead!(ctx);
            ready = ctx.isCurrent();
          } finally {
            this.activeOps--;
            if (!this.busy) this.hooks.finishOperation();
            this.drainPendingLifecycle();
          }
        });
        if (!ready || !ctx.isCurrent()) {
          this.drainPendingLifecycle();
          return false;
        }
      }

      const resolved = await stages.resolve(ctx);
      if (!ctx.isCurrent()) return false;

      let committed = false;
      await this.enqueue(async () => {
        if (!ctx.isCurrent() || !this.hooks.hasCurrent()) return;
        this.activeOps++;
        try {
          await this.hooks.prepareOperation();
          if (!ctx.isCurrent()) return;
          await stages.commit(resolved, ctx);
          committed = true;
        } finally {
          this.activeOps--;
          if (!this.busy) this.hooks.finishOperation();
        }
      });
      this.drainPendingLifecycle();
      return committed;
    } catch (error) {
      if (ctx.isCurrent()) this.hooks.onError(error);
      this.drainPendingLifecycle();
      return false;
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.catch(() => {}).then(task);
    this.queue = next.catch(() => {});
    return next;
  }
}
