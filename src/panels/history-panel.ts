import { computeLineDiff } from '../diff';
import type { Note, Request, Version } from '../types';

export type HistoryRequest = Extract<Request, { type: 'get_version' | 'restore_version' }>
  | { type: 'list_versions'; id: string }
  | { type: 'restore_version_as_new_note'; id: string; version_id: number };

export interface HistoryPanelOptions {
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

/** The host checkpoints the editor before open() and calls close() when dismissing the panel. */
export class HistoryPanelController {
  private generation = 0;
  private selection = 0;

  constructor(private readonly root: HTMLElement, private readonly options: HistoryPanelOptions) {}

  close() {
    this.generation++;
    this.root.replaceChildren();
  }

  async open({ id, content, revision }: Baseline): Promise<void> {
    const generation = ++this.generation;
    const active = () => generation === this.generation;
    const list = document.createElement('div');
    list.className = 'version-list';
    list.setAttribute('aria-label', '历史版本');
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = '正在读取版本…';
    const view = document.createElement('pre');
    view.setAttribute('aria-label', '版本预览');
    view.className = 'version-preview';
    const actions = document.createElement('div');
    actions.className = 'panel-actions';

    let selected: Version | undefined;
    let mode: 'diff' | 'raw' = 'diff';
    let busy = false;
    const diff = button('差异', () => { mode = 'diff'; render(); });
    const raw = button('原文', () => { mode = 'raw'; render(); });
    const copy = button('复制版本文字', () => void act('copy'));
    const restore = button('恢复到当前便签', () => void act('current'));
    const create = button('恢复为新便签', () => void act('new'));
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
        status.textContent = '历史版本原文';
        return;
      }
      const result = computeLineDiff(selected.content, content);
      if (result.truncated) {
        status.textContent = result.fallbackReason === 'timeout' ? '比较超时，可切换到原文。' : '差异过大，可切换到原文。';
        view.replaceChildren();
        return;
      }
      status.textContent = `历史版本 → 当前修订 ${revision} · 新增 ${result.added} 行，删除 ${result.removed} 行`;
      const fragment = document.createDocumentFragment();
      const marks = { insert: '+', delete: '−', equal: ' ' };
      for (const line of result.lines) {
        const row = document.createElement('span');
        row.className = `diff-${line.kind}`;
        row.textContent = `${line.oldLine ?? ' '}\t${line.newLine ?? ' '}\t${marks[line.kind]} ${line.text}\n`;
        fragment.append(row);
      }
      view.replaceChildren(fragment);
    }

    const act = async (action: 'copy' | 'current' | 'new') => {
      if (!active() || busy || !selected) return;
      busy = true;
      controls();
      try {
        if (action === 'copy') {
          if (this.options.copyText) await this.options.copyText(selected.content);
          else await navigator.clipboard.writeText(selected.content);
          if (active()) status.textContent = '已复制版本原文';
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
      const selection = ++this.selection;
      const current = () => active() && this.selection === selection;
      selected = undefined;
      view.replaceChildren();
      controls();
      for (const el of list.querySelectorAll('button')) el.setAttribute('aria-pressed', String(el === row));
      status.textContent = '正在读取版本原文…';
      try {
        const version = await this.options.data<Version>({ type: 'get_version', id, version_id: versionId });
        if (!current()) return;
        selected = version;
        render();
      } catch (error) {
        if (current()) status.textContent = String(error);
      }
    };

    controls();
    try {
      const versions = await this.options.data<Version[]>({ type: 'list_versions', id });
      if (!active()) return;
      for (const version of versions) {
        const date = new Date(version.created_at).toLocaleString();
        const row = button(`${date} · ${version.content.split('\n', 1)[0] || '未命名'}`, () => void select(version.id, row));
        row.className = 'version-row';
        row.setAttribute('aria-pressed', 'false');
        list.append(row);
      }
      status.textContent = versions.length ? '选择一个版本以比较正文' : '暂无历史版本';
    } catch (error) {
      if (active()) status.textContent = String(error);
    }
  }
}
