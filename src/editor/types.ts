import type { Token } from 'marked';

export type Mark = (element: HTMLElement, start: number, end: number) => void;
export type EditMode = 'reading' | 'local' | 'source' | 'insertion';
export type SourceRange = { start: number; end: number; source: string };

export type RenderBlock = { token: Token; html: string; block: HTMLElement; mark: Mark; start: number; end: number };
