import type { EditorState } from '../history';
import { createI18n, type I18n } from '../i18n';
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

export const editorLabels = (t: I18n['t']): MarkdownEditorLabels => ({
  externalLinkTooltip: t('externalLinkTooltip'),
  markdownBody: t('markdownBody'),
  copyCode: t('copyCode'),
  copiedCode: t('copiedCode'),
  copyFailed: t('copyFailed'),
  editParagraph: t('editParagraph'),
  appendText: t('appendText'),
});

export const defaultEditorLabels: MarkdownEditorLabels = editorLabels(createI18n('zh-CN').t);
