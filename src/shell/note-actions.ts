import type { I18n } from '../i18n';
import type { NoteSession } from '../session';
import type { SessionCache } from '../session-cache';
import type { ModalHost } from '../ui/modal-host';
import { resolveSearchSelection } from '../search/palette';
import type { ActiveNoteTransitionOwner, SelectionTarget, TransitionKind } from '../transition';
import type { Bridge, Note } from '../types';

export interface SearchContext {
  revision: number;
  query: string;
  taskLine?: 'complete' | 'prefix';
}

export interface NoticeAction {
  label: string;
  run(): void | Promise<void>;
}

export interface NoteActions {
  readonly bridge: Bridge;
  readonly i18n: I18n;
  readonly sessions: SessionCache;
  readonly current?: NoteSession;
  readonly busy: boolean;
  readonly composing: boolean;
  perform(action: () => Promise<void>): Promise<boolean>;
  activate(note: Note, target?: SelectionTarget): void;
  switchNote(id: string, target?: SelectionTarget, kind?: TransitionKind,
    searchContext?: SearchContext): Promise<void>;
  reconcileScratchpad?(session: NoteSession): void;
  notice(message: string, action?: NoticeAction): void;
}

export async function checkpointOrSaveSelection(session: NoteSession, reason: string) {
  if (session.needsCheckpoint) await session.checkpoint(reason);
  else if (!session.note.deleted_at) await session.saveSelection();
}

export async function navigateToNote(transitions: ActiveNoteTransitionOwner, actions: NoteActions,
  modals: ModalHost, id: string, target: SelectionTarget | undefined, kind: TransitionKind,
  searchContext?: SearchContext) {
  let prepared: { session: NoteSession; revision: number; selection: SelectionTarget } | undefined;
  await transitions.transition(
    { kind, noteId: id, selection: target, expectedRevision: searchContext?.revision },
    {
      beforeRead: async () => {
        const session = actions.current;
        if (!session) return;
        await checkpointOrSaveSelection(session, 'switch');
        prepared = { session, revision: session.note.revision, selection: { ...session.selection } };
      },
      resolve: async () => {
        const cached = actions.sessions.get(id);
        if (cached) actions.reconcileScratchpad?.(cached);
        if (cached && (!searchContext || cached.note.revision >= searchContext.revision || cached.needsCheckpoint)) {
          return cached.note;
        }
        return actions.bridge.data<Note>({ type: 'get_note', id });
      },
      commit: async (note, ctx) => {
        const session = actions.current;
        if (session && (session !== prepared?.session || session.needsCheckpoint ||
            session.note.revision !== prepared.revision || session.selection.start !== prepared.selection.start ||
            session.selection.end !== prepared.selection.end)) {
          await checkpointOrSaveSelection(session, 'switch');
        }
        if (!ctx.isCurrent()) return;
        await actions.bridge.data({ type: 'set_active', id: note.id });
        if (!ctx.isCurrent()) {
          // Dismissal can also arrive after the host has started committing.
          if (actions.current && actions.current.note.id !== note.id) {
            await actions.bridge.data({ type: 'set_active', id: actions.current.note.id });
          }
          return;
        }
        const cached = actions.sessions.get(id);
        if (cached && cached.note.revision >= note.revision) note = cached.note;
        let resolvedTarget = target;
        if (target && searchContext) {
          const sel = searchContext.taskLine && note.revision !== searchContext.revision
            ? relocateTask(note.content, searchContext)
            : resolveSearchSelection(note.content, {
              revision: searchContext.revision, query: searchContext.query,
              match_start_utf16: target.start, match_end_utf16: target.end,
            }, note.revision);
          resolvedTarget = { ...sel, direction: 'none' };
        }
        modals.closePanel();
        actions.activate(note, resolvedTarget);
      },
    },
  );
}

// A clipped excerpt may describe multiple tasks. Leave the caret at the start
// if the selected task can no longer be identified on the new revision.
function relocateTask(content: string, { query, taskLine }: SearchContext) {
  let match;
  if (query) {
    for (let at = content.indexOf(query); at >= 0; at = content.indexOf(query, at + query.length)) {
      let end = at + query.length;
      if (taskLine === 'complete' && end < content.length && !/[\r\n]/.test(content[end])) continue;
      if (match) return { start: 0, end: 0 };
      if (taskLine === 'prefix') {
        const newline = content.indexOf('\n', end);
        end = newline < 0 ? content.length : newline;
        if (content[end - 1] === '\r') end--;
      }
      match = { start: at, end };
    }
  }
  return match ?? { start: 0, end: 0 };
}
