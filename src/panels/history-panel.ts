import { createI18n, reasonLabel, type ResolvedLocale } from '../i18n';
import type { Selection } from '../history';
import { checkpointOrSaveSelection, type NoteActions } from '../shell/note-actions';
import { $, plainTitle } from '../ui/dom';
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

function button(text: string, action: () => void): HTMLButtonElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = text;
  el.onclick = action;
  return el;
}

function diffRow(line: DiffLine, parts?: ReturnType<typeof computeInlineWordDiff>) {
  const row = document.createElement('span');
  row.className = `diff-line ${line.kind}`;
  for (const number of [line.oldLine, line.newLine]) {
    const cell = document.createElement('span');
    cell.className = 'diff-number';
    cell.textContent = number?.toString() ?? '';
    row.append(cell);
  }
  const sign = document.createElement('span');
  sign.className = 'diff-sign';
  sign.textContent = line.kind === 'insert' ? '+' : line.kind === 'delete' ? '-' : ' ';
  const code = document.createElement('span');
  code.className = 'diff-text history-hit-snippet';
  if (parts?.length) {
    for (const part of parts) {
      if (part.kind !== 'equal' && part.kind !== line.kind) continue;
      const span = document.createElement(part.kind === 'equal' ? 'span' : 'mark');
      span.textContent = part.text;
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
      const fold = document.createElement('span');
      const count = hunk.lines.length;
      const label = locale === 'en-US'
        ? `Show ${count} unchanged ${count === 1 ? 'line' : 'lines'}` : `展开 ${count} 行未更改的内容`;
      fold.append(button(label, () => {
        const expanded = document.createDocumentFragment();
        for (const line of hunk.lines) expanded.append(diffRow(line));
        fold.replaceChildren(expanded);
      }));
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
    this.preview.cancel();
    const generation = ++this.generation;
    const active = () => generation === this.generation;
    const locale = this.options.locale ?? 'zh-CN';
    const { t } = createI18n(locale);
    const list = document.createElement('div');
    list.className = 'version-list';
    list.setAttribute('aria-label', t('historicalVersions'));
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = t('loadingVersions');
    const view = document.createElement('pre');
    view.setAttribute('aria-label', t('versionPreview'));
    view.className = 'version-preview';
    const actions = document.createElement('div');
    actions.className = 'panel-actions';

    let selected: Version | undefined;
    let mode: 'diff' | 'raw' = 'diff';
    let busy = false;
    const diff = button(t('diffTab'), () => { mode = 'diff'; render(); });
    const raw = button(t('rawTab'), () => { mode = 'raw'; render(); });
    const copy = button(t('copyVersionText'), () => void act('copy'));
    const restore = button(t('restoreToCurrent'), () => void act('current'));
    const create = button(t('restoreAsNew'), () => void act('new'));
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
          if (this.options.copyText) await this.options.copyText(selected.content);
          else await navigator.clipboard.writeText(selected.content);
          if (active()) status.textContent = t('copiedVersion');
        } else {
          const version_id = selected.id;
          const note = await this.options.data<Note>(action === 'current'
            ? { type: 'restore_version', id, version_id, expected_revision: revision }
            : { type: 'restore_version_as_new_note', id, version_id });
          // Retire the action before handing a committed mutation back to the editor.
          selected = undefined;
          await this.options.onRestored(note, action);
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
      for (const el of list.querySelectorAll('button')) el.setAttribute('aria-pressed', String(el === row));
      status.textContent = t('loadingVersion');
      await this.preview.load(request => this.options.data(request), id, versionId, version => {
        selected = version;
        render();
      }, error => { status.textContent = String(error); });
    };

    controls();
    try {
      const versions = await this.options.data<Version[]>({ type: 'list_versions', id });
      if (!active()) return;
      for (const version of versions) {
        const date = new Date(version.created_at).toLocaleString(locale);
        const row = button(`${date} · ${version.content.split('\n', 1)[0] || t('untitled')}`, () => void select(version.id, row));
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
  private historyBaseline?: { content: string; revision: number };
  private historyDiffMode = false;

  constructor(private actions: NoteActions, private host: ModalHost,
    private updateEditor: (content: string, selection: Selection) => void) {}

  async openHistory() {
    const t = this.actions.i18n.t;
    await this.actions.perform(async () => {
      await this.actions.current!.checkpoint('history');
      const versions = await this.actions.bridge.data<Version[]>({ type: 'list_versions', id: this.actions.current!.note.id });
      this.host.openPanel(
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
      this.historyBaseline = { content: this.actions.current!.note.content, revision: this.actions.current!.note.revision };
      this.historyDiffMode = false;
      this.host.onPanelClose(() => {
        this.preview.cancel();
        this.selectedVersion = undefined;
        this.historyBaseline = undefined;
      });
      const list = $('#version-list');
      for (const ver of versions) {
        const row = document.createElement('button');
        row.className = 'version-row';
        row.setAttribute('aria-pressed', 'false');
        const heading = document.createElement('strong');
        heading.textContent = this.actions.i18n.formatDate(ver.created_at);
        const caption = document.createElement('span');
        caption.textContent = `${reasonLabel(t, ver.reason)} · ${plainTitle(ver.content, t('untitled'))}`;
        row.append(heading, caption);
        row.onclick = () => void this.previewVersion(ver.id, row);
        list.append(row);
      }
      $('#history-raw-tab').onclick = () => { this.historyDiffMode = false; this.renderSelectedVersion(); };
      $('#history-diff-tab').onclick = () => { this.historyDiffMode = true; this.renderSelectedVersion(); };
      $('#copy-version').onclick = () => {
        if (!this.selectedVersion) return;
        void navigator.clipboard.writeText(this.selectedVersion.content)
          .then(() => this.actions.notice(t('copiedVersion')))
          .catch(e => this.actions.notice(String(e)));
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
    const rawTab = document.querySelector<HTMLButtonElement>('#history-raw-tab');
    const diffTab = document.querySelector<HTMLButtonElement>('#history-diff-tab');
    const preview = document.querySelector<HTMLTextAreaElement>('#version-preview');
    const diffEl = document.querySelector<HTMLElement>('#version-diff');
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
      const note = document.createElement('p');
      note.className = 'diff-fallback-note';
      note.textContent = t('diffTruncatedFallback');
      diffEl.append(note);
      preview.hidden = false;
      return;
    }
    const fragment = document.createDocumentFragment();
    const stats = document.createElement('p');
    stats.className = 'diff-stats';
    stats.textContent = `+${diff.added} / -${diff.removed}`;
    fragment.append(stats);
    fragment.append(renderDiffLines(diff.lines, this.actions.i18n.getLocale()));
    diffEl.append(fragment);
  }

  private async previewVersion(version_id: number, row: HTMLElement) {
    const buttons = document.querySelectorAll<HTMLButtonElement>('#restore-version, #restore-version-new, #copy-version');
    for (const button of buttons) button.disabled = true;
    this.selectedVersion = undefined;
    this.renderSelectedVersion();
    await this.preview.load(this.actions.bridge.data, this.actions.current!.note.id, version_id, version => {
      this.selectedVersion = version;
      for (const el of document.querySelectorAll('.version-row')) el.setAttribute('aria-pressed', String(el === row));
      $('#version-date').textContent = this.actions.i18n.formatDate(version.created_at);
      this.renderSelectedVersion();
      for (const button of buttons) button.disabled = false;
    }, error => this.actions.notice(String(error)));
  }

  async restoreVersion() {
    if (!this.selectedVersion) return;
    const ver = this.selectedVersion;
    await this.actions.perform(async () => {
      const session = this.actions.current!;
      const expectedId = session.note.id;
      if (ver.note_id !== expectedId) return;
      await session.flush();
      const note = await this.actions.bridge.data<Note>({
        type: 'restore_version',
        id: expectedId,
        version_id: ver.id,
        expected_revision: session.note.revision,
      });
      if (this.actions.current?.note.id !== expectedId) {
        this.actions.sessions.get(expectedId)?.acceptRestored(note);
        return;
      }
      this.actions.current.acceptRestored(note);
      this.updateEditor(note.content, this.actions.current.selection);
      this.host.closePanel();
      this.actions.notice(this.actions.i18n.t('versionRestored'));
    });
  }

  async restoreVersionAsNew(noteId: string, versionId: number) {
    await this.actions.perform(async () => {
      await checkpointOrSaveSelection(this.actions.current!, 'switch');
      const note = await this.actions.bridge.data<Note>({ type: 'restore_version_as_new_note', id: noteId, version_id: versionId });
      this.host.closePanel();
      this.actions.activate(note);
      this.actions.notice(this.actions.i18n.t('restoredAsNew'));
    });
  }
}
