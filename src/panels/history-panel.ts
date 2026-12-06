import { createI18n, reasonLabel, type ResolvedLocale } from '../i18n';
import type { Selection } from '../history';
import { checkpointOrSaveSelection, type NoteActions } from '../shell/note-actions';
import { $, btn, el, plainTitle } from '../ui/dom';
import type { ModalHost } from '../ui/modal-host';
import { collapseDiffHunks, computeInlineWordDiff, computeLineDiff, type DiffLine } from '../diff';
import type { Note, Request, Version } from '../types';

export type HistoryRequest = Extract<Request, { type: 'get_version' | 'restore_version' }>
  | { type: 'list_versions'; id: string }
  | { type: 'restore_version_as_new_note'; id: string; version_id: number };

export interface HistoryPanelOptions {
  locale?: ResolvedLocale;
  data<T>(request: HistoryRequest): Promise<T>;
  /** Called once per committed restore, even when its panel has since closed. */
  onRestored(note: Note, destination: 'current' | 'new'): void | Promise<void>;
  copyText?(text: string): Promise<void>;
}

type Baseline = Pick<Note, 'id' | 'revision' | 'content'>;

function diffRow(line: DiffLine, parts?: ReturnType<typeof computeInlineWordDiff>) {
  const row = el('span', { className: `diff-line ${line.kind}` });
  for (const number of [line.oldLine, line.newLine]) {
    const cell = el('span', { className: 'diff-number', textContent: number?.toString() ?? '' });
    row.append(cell);
  }
  const sign = el('span', {
    className: 'diff-sign',
    textContent: line.kind === 'insert' ? '+' : line.kind === 'delete' ? '-' : ' ',
  });
  const code = el('span', { className: 'diff-text history-hit-snippet' });
  if (parts?.length) {
    for (const part of parts) {
      if (part.kind !== 'equal' && part.kind !== line.kind) continue;
      const span = el(part.kind === 'equal' ? 'span' : 'mark', { textContent: part.text });
      code.append(span);
    }
  } else code.textContent = line.text;
  row.append(sign, code);
  return row;
}

function renderDiffLines(lines: DiffLine[], locale: ResolvedLocale) {
  const fragment = document.createDocumentFragment();
  const hunks = collapseDiffHunks(lines);
  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i];
    if (hunk.kind === 'fold') {
      const fold = el('span');
      const count = hunk.lines.length;
      const label = locale === 'en-US'
        ? `Show ${count} unchanged ${count === 1 ? 'line' : 'lines'}` : `展开 ${count} 行未更改的内容`;
      fold.append(btn(label, { onclick: () => {
        const hadFocus = document.activeElement && document.activeElement === fold.firstElementChild;
        fold.replaceChildren(...hunk.lines.map(line => diffRow(line)));
        if (hadFocus) { fold.tabIndex = -1; fold.focus({ preventScroll: true }); }
      } }));
      fragment.append(fold);
      continue;
    }
    const next = hunks[i + 1];
    if (hunk.kind === 'delete' && next?.kind === 'insert' &&
        hunks[i - 1]?.kind !== 'delete' && hunks[i + 2]?.kind !== 'insert') {
      const parts = computeInlineWordDiff(hunk.text, next.text);
      fragment.append(diffRow(hunk, parts), diffRow(next, parts));
      i++;
    } else fragment.append(diffRow(hunk));
  }
  return fragment;
}

// Both history views request full text on selection. Closing the panel or
// selecting a different row retires the previous read, including its errors.
class VersionPreview {
  private request = 0;

  cancel() { this.request++; }

  async load(data: HistoryPanelOptions['data'], id: string, version_id: number,
    show: (version: Version) => void, fail: (error: unknown) => void) {
    const request = ++this.request;
    try {
      const version = await data<Version>({ type: 'get_version', id, version_id });
      if (request === this.request) show(version);
    } catch (error) {
      if (request === this.request) fail(error);
    }
  }
}

/** The host checkpoints the editor before open() and calls close() when dismissing the panel. */
export class HistoryPanelController {
  private generation = 0;
  private preview = new VersionPreview();

  constructor(private readonly root: HTMLElement, private readonly options: HistoryPanelOptions) {}

  close() {
    this.generation++;
    this.preview.cancel();
    this.root.replaceChildren();
  }

  async open({ id, content, revision }: Baseline): Promise<void> {
    const { options } = this;
    this.preview.cancel();
    const generation = ++this.generation;
    const active = () => generation === this.generation;
    const locale = options.locale ?? 'zh-CN';
    const { t } = createI18n(locale);
    const list = el('div', { className: 'version-list', 'aria-label': t('historicalVersions') });
    const status = el('p', { role: 'status', textContent: t('loadingVersions') });
    const view = el('pre', { 'aria-label': t('versionPreview'), className: 'version-preview' });
    const actions = el('div', { className: 'panel-actions' });

    let selected: Version | undefined;
    let mode: 'diff' | 'raw' = 'diff';
    let busy = false;
    const diff = btn(t('diffTab'), { onclick: () => { mode = 'diff'; render(); } });
    const raw = btn(t('rawTab'), { onclick: () => { mode = 'raw'; render(); } });
    const copy = btn(t('copyVersionText'), { onclick: () => void act('copy') });
    const restore = btn(t('restoreToCurrent'), { onclick: () => void act('current') });
    const create = btn(t('restoreAsNew'), { onclick: () => void act('new') });
    actions.append(diff, raw, copy, restore, create);
    this.root.replaceChildren(list, status, view, actions);

    function controls() {
      for (const el of [copy, restore, create, diff, raw]) el.disabled = !selected || busy;
      for (const el of list.querySelectorAll('button')) el.disabled = busy;
      diff.setAttribute('aria-pressed', String(mode === 'diff'));
      raw.setAttribute('aria-pressed', String(mode === 'raw'));
    }

    function render() {
      controls();
      if (!selected) return;
      if (mode === 'raw') {
        view.textContent = selected.content;
        status.textContent = t('versionPreview');
        return;
      }
      const result = computeLineDiff(selected.content, content);
      if (result.truncated) {
        status.textContent = t('diffTruncatedFallback');
        view.textContent = selected.content;
        return;
      }
      status.textContent = `${t('diffRevision', { revision })} · +${result.added} / -${result.removed}`;
      view.replaceChildren(renderDiffLines(result.lines, locale));
    }

    const act = async (action: 'copy' | 'current' | 'new') => {
      if (!active() || busy || !selected) return;
      busy = true;
      controls();
      try {
        if (action === 'copy') {
          if (options.copyText) await options.copyText(selected.content);
          else await navigator.clipboard.writeText(selected.content);
          if (active()) status.textContent = t('copiedVersion');
        } else {
          const version_id = selected.id;
          const note = await options.data<Note>(action === 'current'
            ? { type: 'restore_version', id, version_id, expected_revision: revision }
            : { type: 'restore_version_as_new_note', id, version_id });
          // Retire the action before handing a committed mutation back to the editor.
          selected = undefined;
          await options.onRestored(note, action);
          if (active()) this.close();
        }
      } catch (error) {
        if (active()) status.textContent = String(error);
      } finally {
        busy = false;
        if (active()) controls();
      }
    };

    const select = async (versionId: number, row: HTMLButtonElement) => {
      if (!active() || busy) return;
      selected = undefined;
      view.replaceChildren();
      controls();
      for (const el of list.querySelectorAll('button')) {
        el.setAttribute('aria-pressed', 'false');
        el.setAttribute('aria-busy', String(el === row));
      }
      status.textContent = t('loadingVersion');
      await this.preview.load(request => options.data(request), id, versionId, version => {
        selected = version;
        row.setAttribute('aria-busy', 'false');
        row.setAttribute('aria-pressed', 'true');
        render();
      }, error => {
        row.setAttribute('aria-busy', 'false');
        status.textContent = String(error);
      });
    };

    controls();
    try {
      const versions = await options.data<Version[]>({ type: 'list_versions', id });
      if (!active()) return;
      for (const version of versions) {
        const date = new Date(version.created_at).toLocaleString(locale);
        const row = btn(`${date} · ${plainTitle(version.content, t('untitled'))}`, { onclick: () => void select(version.id, row) });
        row.className = 'version-row';
        row.setAttribute('aria-pressed', 'false');
        list.append(row);
      }
      status.textContent = versions.length ? t('selectVersion') : t('noVersions');
    } catch (error) {
      if (active()) status.textContent = String(error);
    }
  }
}

export class HistoryPanel {
  private preview = new VersionPreview();
  selectedVersion?: Version;
  private historyBaseline?: Baseline;
  private historyDiffMode = false;

  constructor(private actions: NoteActions, private host: ModalHost,
    private updateEditor: (content: string, selection: Selection) => void) {}

  async openHistory() {
    const { actions, host } = this;
    const t = actions.i18n.t;
    await actions.perform(async () => {
      await actions.current!.checkpoint('history');
      const versions = await actions.bridge.data<Version[]>({ type: 'list_versions', id: actions.current!.note.id });
      host.openPanel(
        'history',
        t('historyTitle'),
        `<p class="panel-caption">${t('historyCaption')}</p>
        <div id="version-list" class="version-list" aria-label="${t('historicalVersions')}"></div>
        <div class="history-preview-bar"><label class="preview-label" for="version-preview">${t('versionPreview')}</label><div class="history-tabs"><button id="history-raw-tab" class="filter-chip" type="button" aria-pressed="true">${t('rawView')}</button><button id="history-diff-tab" class="filter-chip" type="button" aria-pressed="false">${t('diffView')}</button></div></div>
        <div id="version-diff" class="diff-view" hidden></div>
        <textarea id="version-preview" class="version-preview" readonly aria-label="${t('versionPreview')}" placeholder="${t('selectVersion')}"></textarea>
        <div class="panel-actions"><span id="version-date"></span><div class="history-action-group"><button id="copy-version" class="secondary" type="button" disabled>${t('copyVersion')}</button><button id="restore-version-new" class="secondary" type="button" disabled><span id="restore-as-new">${t('restoreAsNew')}</span></button><button id="restore-version" class="primary" type="button" disabled><span id="restore">${t('restoreVersion')}</span></button></div></div>`,
      );
      this.selectedVersion = undefined;
      this.historyBaseline = { ...actions.current!.note };
      this.historyDiffMode = false;
      host.onPanelClose(() => {
        this.preview.cancel();
        this.selectedVersion = undefined;
        this.historyBaseline = undefined;
      });
      const list = $('#version-list');
      for (const ver of versions) {
        const row = el('button', { className: 'version-row', 'aria-pressed': 'false' });
        const heading = el('strong', { textContent: actions.i18n.formatDate(ver.created_at) });
        const caption = el('span', {
          textContent: `${reasonLabel(t, ver.reason)} · ${plainTitle(ver.content, t('untitled'))}`,
        });
        row.append(heading, caption);
        row.onclick = () => void this.previewVersion(ver.id, row);
        list.append(row);
      }
      $('#history-raw-tab').onclick = () => { this.historyDiffMode = false; this.renderSelectedVersion(); };
      $('#history-diff-tab').onclick = () => { this.historyDiffMode = true; this.renderSelectedVersion(); };
      $('#copy-version').onclick = () => {
        if (!this.selectedVersion) return;
        void navigator.clipboard.writeText(this.selectedVersion.content)
          .then(() => actions.notice(t('copiedVersion')))
          .catch(e => actions.notice(String(e)));
      };
      $('#restore-version-new').onclick = () => {
        if (!this.selectedVersion) return;
        void this.restoreVersionAsNew(this.selectedVersion.note_id, this.selectedVersion.id);
      };
      $('#restore-version').onclick = () => void this.restoreVersion();
      if (!versions.length) list.textContent = t('noVersions');
    });
  }

  private renderSelectedVersion() {
    const p = this.host.panel;
    const rawTab = $<HTMLButtonElement>('#history-raw-tab', p);
    const diffTab = $<HTMLButtonElement>('#history-diff-tab', p);
    const preview = $<HTMLTextAreaElement>('#version-preview', p);
    const diffEl = $('#version-diff', p);
    if (!rawTab || !diffTab || !preview || !diffEl) return;
    rawTab.setAttribute('aria-pressed', String(!this.historyDiffMode));
    diffTab.setAttribute('aria-pressed', String(this.historyDiffMode));
    preview.hidden = this.historyDiffMode;
    diffEl.hidden = !this.historyDiffMode;
    preview.value = this.selectedVersion?.content ?? '';
    diffEl.replaceChildren();
    if (!this.historyDiffMode) return;
    const t = this.actions.i18n.t;
    if (!this.selectedVersion || !this.historyBaseline) {
      diffEl.textContent = t('selectVersion');
      return;
    }
    const diff = computeLineDiff(this.selectedVersion.content, this.historyBaseline.content);
    if (diff.truncated) {
      diffEl.append(
        el('p', { className: 'diff-fallback-note', textContent: t('diffTruncatedFallback') }),
        el('details', undefined,
          el('summary', { textContent: t('diffRevision', { revision: this.historyBaseline.revision }) }),
          el('pre', { textContent: this.historyBaseline.content })),
      );
      preview.hidden = false;
      return;
    }
    diffEl.append(
      el('p', { className: 'diff-stats', textContent: `+${diff.added} / -${diff.removed}` }),
      renderDiffLines(diff.lines, this.actions.i18n.getLocale()),
    );
  }

  private async previewVersion(version_id: number, row: HTMLElement) {
    const scope = typeof this.host.panel?.querySelectorAll === 'function' ? this.host.panel : document;
    const buttons = scope.querySelectorAll<HTMLButtonElement>('#restore-version, #restore-version-new, #copy-version');
    const rows = scope.querySelectorAll('.version-row');
    for (const button of buttons) button.disabled = true;
    this.selectedVersion = undefined;
    for (const el of rows) {
      el.setAttribute('aria-pressed', 'false');
      el.removeAttribute('aria-busy');
    }
    row.setAttribute('aria-busy', 'true');
    $('#version-date', this.host.panel).textContent = '';
    this.renderSelectedVersion();
    await this.preview.load(this.actions.bridge.data, this.historyBaseline!.id, version_id, version => {
      row.removeAttribute('aria-busy');
      this.selectedVersion = version;
      for (const el of scope.querySelectorAll('.version-row')) el.setAttribute('aria-pressed', String(el === row));
      $('#version-date', this.host.panel).textContent = this.actions.i18n.formatDate(version.created_at);
      this.renderSelectedVersion();
      for (const button of buttons) button.disabled = false;
    }, error => {
      row.removeAttribute('aria-busy');
      this.actions.notice(String(error));
    });
  }

  async restoreVersion() {
    const { actions } = this;
    const baseline = this.historyBaseline;
    if (!this.selectedVersion || !baseline) return;
    const ver = this.selectedVersion;
    await actions.perform(async () => {
      const session = actions.current!;
      const expectedId = session.note.id;
      if (baseline.id !== expectedId || ver.note_id !== expectedId) return;
      await session.flush();
      if (ver !== this.selectedVersion || this.historyBaseline !== baseline) return;
      if (session.note.revision !== baseline.revision) {
        this.historyBaseline = { ...session.note };
        this.historyDiffMode = true;
        this.renderSelectedVersion();
        actions.notice(actions.i18n.t('reviewRestore'));
        return;
      }
      const note = await actions.bridge.data<Note>({
        type: 'restore_version',
        id: expectedId,
        version_id: ver.id,
        expected_revision: baseline.revision,
      });
      if (actions.current?.note.id !== expectedId) {
        actions.sessions.get(expectedId)?.acceptRestored(note);
        return;
      }
      actions.current.acceptRestored(note);
      this.updateEditor(note.content, actions.current.selection);
      this.host.closePanel();
      actions.notice(actions.i18n.t('versionRestored'));
    });
  }

  async restoreVersionAsNew(noteId: string, versionId: number) {
    const { actions } = this;
    await actions.perform(async () => {
      await checkpointOrSaveSelection(actions.current!, 'switch');
      const note = await actions.bridge.data<Note>({ type: 'restore_version_as_new_note', id: noteId, version_id: versionId });
      this.host.closePanel();
      actions.activate(note);
      actions.notice(actions.i18n.t('restoredAsNew'));
    });
  }
}
