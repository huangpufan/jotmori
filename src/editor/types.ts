import type { EditorState } from '../history';
import type { Token } from 'marked';

export type Mark = (element: HTMLElement, start: number, end: number) => void;
export type EditMode = 'reading' | 'local' | 'source' | 'insertion';
export type SourceRange = { start: number; end: number; source: string };

export type RenderBlock = { token: Token; html: string; block: HTMLElement; mark: Mark; start: number; end: number };

export type EditorCommand = EditorState & { inputType: string; reparse?: boolean };

export interface MarkdownEditorLabels {
  externalLinkTooltip: string;
  markdownBody: string;
  copyCode: string;
  copiedCode: string;
  copyFailed: string;
  editParagraph: string;
  appendText: string;
}

export const defaultEditorLabels: MarkdownEditorLabels = {
  externalLinkTooltip: 'Ctrl / ⌘ + 点击打开链接',
  markdownBody: 'Markdown 正文，点击段落编辑',
  copyCode: '复制代码',
  copiedCode: '已复制代码',
  copyFailed: '复制失败，点击重试',
  editParagraph: '编辑此段',
  appendText: '在文末输入',
};
