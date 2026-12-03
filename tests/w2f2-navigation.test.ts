// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { extractOutline } from '../src/editor/outline';
import { hasBacklink, localReferences, resolveWikiTitle } from '../src/editor/wikilink';
import { NotesPanelController, RecentNotes, hasOpenTask } from '../src/panels/notes-panel';
import { createI18n } from '../src/i18n';
import { CommandPalette, CommandRegistry } from '../src/search/commands';
import { SessionCache } from '../src/session-cache';
import { ChromeView } from '../src/shell/chrome-view';
import type { NoteActions } from '../src/shell/note-actions';
import type { Bridge, Data, Note, Request } from '../src/types';
import { ModalHost } from '../src/ui/modal-host';

describe('heading outline', () => {
  it('keeps original UTF-16 ranges across emoji, CRLF, and nested containers', () => {
    const text = '😀\r\n\r\n  # One ###\r\n> - ### Two\r\n\r\n###### 六';
    expect(extractOutline(text)).toEqual([
      { level: 1, title: 'One', start: 8, end: 17 },
      { level: 3, title: 'Two', start: 23, end: 30 },
      { level: 6, title: '六', start: 34, end: 42 },
    ]);
  });
  it('includes setext headings while skipping indented, fenced, unterminated code and malformed headings', () => {
    const text = '    # literal\n\nTitle\n===\n\n> ~~~~ts\n> # code\n> ~~~\n> # still code\n> ~~~~\n#nospace\n####### many\n##\n```\n# hidden';
    expect(extractOutline(text).map(h => [h.level, h.title])).toEqual([[1, 'Title'], [2, '']]);
  });
});


describe('local references', () => {
  it('preserves titles and Unicode tags while excluding code, escaped brackets and destinations', () => {
    const text = '😀 [[Road Map]] (#工作/今日)\n\n> - [[猫]]\n\n`[[A]] #bad` and ``spans\n[[B]]``\n\n' +
      '~~~\n[[C]] #c\n~~~\n\n    [[D]]\n\n\\[[escaped]] [normal](https://example.test/#anchor)\n[[ ]]';
    expect(localReferences(text)).toEqual([
      { kind: 'wiki', value: 'Road Map' }, { kind: 'tag', value: '工作/今日' }, { kind: 'wiki', value: '猫' },
    ]);
    expect(hasBacklink(text, '# ROAD MAP')).toBe(true);
    expect(hasBacklink(text, 'Road')).toBe(false);
    expect(hasBacklink(text, 'B')).toBe(false);
  });
  it('keeps Markdown punctuation in a title and ignores external link labels', () => {
    expect(localReferences('[[*Spec* v2]] and [see [[outside]]](https://example.test)')).toEqual([
      { kind: 'wiki', value: '*Spec* v2' },
    ]);
    expect(localReferences('| Column |\n|---|\n| [[Cell]] |')).toEqual([{ kind: 'wiki', value: 'Cell' }]);
  });
  it('resolves an entire local title including an ATX heading, ignoring case', () => {
    const notes = [{ id: 'other', title: 'Plan B' }, { id: 'right', title: '## Plan ###' }];
    expect(resolveWikiTitle('pLaN', notes)?.id).toBe('right');
    expect(resolveWikiTitle('pla', notes)).toBeUndefined();
  });
});


it('quick-switches between the last two distinct visits and skips removed notes', () => {
  const visits = new RecentNotes();
  visits.visit('a');
  expect(visits.previous()).toBeUndefined();
  for (const id of ['b', 'c', 'b', 'b']) visits.visit(id);
  expect(visits.previous()).toBe('c');
  visits.visit('c');
  expect(visits.previous()).toBe('b');
  visits.forget('b');
  expect(visits.previous()).toBe('a');
});

it('finds real open tasks beyond the preview, including nested tasks with either bullet', () => {
  expect(hasOpenTask('x'.repeat(500) + '\n\n- [ ] later')).toBe(true);
  expect(hasOpenTask('> * [ ] nested')).toBe(true);
  expect(hasOpenTask('- [x] done\n\ninline - [ ] example\n\n~~~\n* [ ] code\n~~~')).toBe(false);
});

it('shows every live backlink past the normal result cap and dismisses stale lookups', async () => {
  document.body.innerHTML = '<div id="app"></div>';
  const i18n = createI18n('en-US');
  new ChromeView(i18n);
  const lifetime = new AbortController();
  const palette = new CommandPalette(document.body, new CommandRegistry(), 'en');
  const host = new ModalHost(palette, () => {}, lifetime.signal);
  host.panel.showModal = () => { host.panel.open = true; };
  host.panel.close = () => { host.panel.open = false; };
  host.menu.close = () => { host.menu.open = false; };

  const target = '📌'.repeat(84);
  const active: Note = { id: 'current', content: '# ' + target + '\n[[' + target + ']]', revision: 1, updated_at: 0,
    selection_start: 0, selection_end: 0, deleted_at: null };
  const summaries = [{ id: active.id, title: '# ' + '📌'.repeat(78) }];
  const ids = Array.from({ length: 54 }, (_, n) => String(n));
  const hits = [...ids, active.id].map(id => ({ id, display_title: id, display_preview: '', tags: [] }));
  let resolveLookup!: (result: typeof summaries) => void;
  let defer = false;
  const data = (async (req: Request) => {
    if (req.type === 'list_tags') return [];
    if (req.type === 'search_notes') {
      const matched = req.backlink_target
        ? hits.filter(h => h.id === '53' || h.id === active.id)
        : hits;
      return matched.slice(0, req.limit ?? matched.length);
    }
    if (req.type === 'list_notes') return defer ? new Promise<typeof summaries>(done => { resolveLookup = done; }) : summaries;
    if (req.type === 'get_note') {
      if (req.id === active.id) return active;
      const content = req.id === '53' ? '[[' + target + ']]' : '`[[' + target + ']]`';
      return { ...active, id: req.id, content };
    }
    throw Error('Unexpected ' + req.type);
  }) as Data;
  const sessions = new SessionCache();
  const switchNote = vi.fn(async () => {});
  const actions: NoteActions = {
    bridge: { data } as Bridge, sessions, i18n, current: sessions.getOrCreate(active, data, () => {}),
    busy: false, composing: false, perform: vi.fn(), activate: vi.fn(), switchNote, notice: vi.fn(),
  };
  const controller = new NotesPanelController(actions, host, () => {}, vi.fn(), vi.fn());
  try {
    await controller.openBacklinks();
    expect([...host.panel.querySelectorAll('.note-row strong')].map(el => el.textContent)).toEqual(['53', 'current']);
    await controller.openReference({ kind: 'wiki', value: target });
    expect(switchNote).toHaveBeenCalledExactlyOnceWith(active.id);
    defer = true;
    const pending = controller.openReference({ kind: 'wiki', value: 'absent' });
    host.closePanel();
    resolveLookup([]);
    await pending;
    expect(host.panel.open).toBe(false);
    expect(host.panel.textContent).not.toContain('Create note');
    expect(actions.notice).not.toHaveBeenCalled();
  } finally {
    palette.destroy();
    lifetime.abort();
    document.body.replaceChildren();
  }
});
