// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app';
import { enUS } from '../src/i18n/en-US';
import { zhCN } from '../src/i18n/zh-CN';
import type { Bridge, Data, Request } from '../src/types';
const { readFileSync } = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
const css = (path: string) => readFileSync('src/' + path + '.css', 'utf8');
const base = css('style');
const tokens = css('styles/tokens');
const themes = css('styles/themes');
const chrome = css('styles/editor-chrome');
const panels = css('styles/panels');
const diff = css('styles/history-diff');
const additions = css('styles/v2-additions');

function declarations(css: string, selector: string) {
  const rule = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(match => match[1].trim() === selector);
  if (!rule) throw Error('Missing CSS selector ' + selector);
  return rule[2];
}

function properties(rule: string) {
  return Object.fromEntries([...rule.matchAll(/([\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value]));
}

function rgb(value: string, dark: boolean): number[] {
  const pair = /^light-dark\((#[\da-f]+),\s*(#[\da-f]+)\)$/.exec(value);
  const hex = pair ? pair[dark ? 2 : 1] : value;
  if (!/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(hex)) throw Error('Unknown contrast color ' + hex);
  const digits = hex.length === 4 ? hex.slice(1).replace(/./g, '$&$&') : hex.slice(1);
  return digits.match(/../g)!.map(channel => parseInt(channel, 16) / 255);
}

function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const defaults = properties(declarations(tokens, ':root'));
const darkTokens = properties(declarations(tokens, ':root[data-theme="dark"]'));
const tintMix = properties(declarations(themes, ':root:is([data-paper="warm"], [data-paper="sage"], [data-paper="slate"])'));

describe('WCAG AA for enabled text', () => {
  it('uses the same dark tokens when following the system', () => {
    expect(properties(declarations(tokens, ':root:not([data-theme="light"])'))).toEqual(darkTokens);
  });

  for (const dark of [false, true]) for (const paper of ['default', 'warm', 'sage', 'slate']) {
    it(`${dark ? 'dark' : 'light'} / ${paper}`, () => {
      const theme = { ...defaults, ...(dark && darkTokens) };
      if (paper !== 'default') Object.assign(theme, properties(declarations(themes, `:root[data-paper="${paper}"]`)), tintMix);
      const color = (name: string): number[] => {
        const value = theme['--' + name];
        const mix = /^color-mix\(in srgb, var\(--(\w+)\) (\d+)%, var\(--(\w+)\)\)$/.exec(value);
        if (!mix) return rgb(value, dark);
        const weight = Number(mix[2]) / 100;
        const backdrop = color(mix[3]);
        return color(mix[1]).map((channel, i) => channel * weight + backdrop[i] * (1 - weight));
      };
      const aa = (fg: number[], bg: number[], description: string) => {
        const [lo, hi] = [luminance(fg), luminance(bg)].sort((a, b) => a - b);
        expect((hi + .05) / (lo + .05), description).toBeGreaterThanOrEqual(4.5);
      };
      for (const bg of ['paper', 'surface', 'hover', 'tint']) {
        for (const fg of ['ink', 'muted', 'blue-text', 'danger']) aa(color(fg), color(bg), fg + ' on ' + bg);
      }
      for (const [fg, bg] of [['surface', 'blue'], ['surface', 'danger'], ['on-select', 'select'],
        ['find-text', 'find-match'], ['find-text', 'find-current']]) aa(color(fg), color(bg), fg + ' on ' + bg);
      const star = properties(declarations(chrome, '#star[aria-pressed="true"]'));
      aa(rgb(star.color, dark), rgb(star.background, dark), 'pressed star');
      for (const kind of ['insert', 'delete']) {
        const bg = rgb(properties(declarations(diff, '.diff-line.' + kind)).background, dark);
        for (const fg of ['ink', 'muted']) aa(color(fg), bg, fg + ' on diff ' + kind);
      }
    });
  }
});

it('assigns readable accent text, secondary menu hints and a high-contrast pressed star', () => {
  for (const selector of ['.secondary', '#shortcut-result', '.markdown-block a',
    '.version-row[aria-pressed="true"]', '.theme-options label:has(input:checked)']) {
    expect(properties(declarations(base, selector)).color).toBe('var(--blue-text)');
  }
  expect(panels).toMatch(/\.filter-chip\[aria-pressed="true"\][^{]*\{[^}]*color: var\(--blue-text\)/);
  expect(base).not.toMatch(/\.more-menu button span\s*\{/);
  expect(properties(declarations(base, '.more-menu button .menu-key')).color).toBe('var(--muted)');
  expect(properties(declarations(base, '.more-menu button'))['font-size']).toBe('13px');
  expect(declarations(chrome, '#star[aria-pressed="true"] svg')).toContain('fill: currentColor');
  expect(additions.split('@media (forced-colors: active)')[1]).toMatch(/#star\[aria-pressed="true"\][^{]*\{[^}]*outline:[^;]*Highlight/);
});

const get = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const press = (key: string, modifiers?: KeyboardEventInit) => document.activeElement!.dispatchEvent(
  new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers }));
let app: App | undefined;
afterEach(() => { app?.destroy(); app = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each(['zh-CN', 'en-US'] as const)('%s opens the localized reference through the palette, F1 and More', async locale => {
  const [primary, other] = locale === 'zh-CN' ? [zhCN, enUS] : [enUS, zhCN];
  document.body.innerHTML = '<div id="app"></div>';
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  // jsdom lacks native dialog methods. Reproduce the browser close event after cancel.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; this.querySelector('button')?.focus(); };
  HTMLDialogElement.prototype.close = function () {
    if (this.open) { this.open = false; queueMicrotask(() => this.dispatchEvent(new Event('close'))); }
  };
  const bridge: Bridge = {
    data: (async (r: Request) => r.type === 'bootstrap' ? {
      active: { id: 'n', revision: 1, content: '', updated_at: 0, deleted_at: null, selection_start: 0, selection_end: 0 },
      settings: { locale, theme: 'system', shortcut: 'Ctrl+Alt+J' },
    } : []) as Data,
    info: async () => ({ pinned: false, data_path: '', shortcut: 'Ctrl+Alt+J', shortcut_error: null, autostart_error: null }),
    listen: async () => () => {}, window: async () => {}, pin: async v => v, shortcut: async v => v, autostart: async v => v,
  };
  app = new App(bridge);
  const editor = get<HTMLTextAreaElement>('#editor');
  await vi.waitFor(() => expect(editor.disabled).toBe(false));
  editor.focus();
  press('p', { ctrlKey: true, shiftKey: true });
  const input = get<HTMLInputElement>('dialog[open] [role="combobox"]');
  const rows = input.closest('dialog')!.querySelector('[role="grid"]')!;
  expect(rows.querySelector('small')).toBeNull();
  for (const [query, subtitle] of [[primary.shortcuts, null], ['F1', null], ['app.shortcuts', null], [other.shortcuts, other.shortcuts],
    [locale === 'en-US' ? '帮助' : 'help', other.shortcuts]]) {
    input.value = query!;
    input.dispatchEvent(new Event('input'));
    expect(rows.querySelector('button')?.textContent).toContain(primary.shortcuts);
    expect(rows.querySelector('small')?.textContent ?? null).toBe(subtitle);
  }
  press('Enter');
  const panel = get<HTMLDialogElement>('#panel');
  const close = async () => {
    // Escape's native dialog default action emits a cancel event.
    panel.dispatchEvent(new Event('cancel', { cancelable: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(editor));
    expect(panel.open).toBe(false);
  };
  expect(panel.open).toBe(true);
  expect(get('#panel-title').textContent).toBe(primary.shortcuts);
  expect([...panel.querySelectorAll('h2')].map(h => h.textContent)).toEqual([
    primary.recallGroup, primary.writingGroup, primary.navGroup, primary.viewGroup,
  ]);
  expect(panel.querySelector('kbd')?.textContent).toBe('Ctrl+Alt+J');
  expect(get('.shortcut-sheet').tabIndex).toBe(0);
  await close();
  press('F1', { shiftKey: true });
  expect(panel.open).toBe(false);
  press('F1');
  expect(panel.open).toBe(true);
  await close();
  get('#more').click();
  get('#shortcuts').click();
  expect(panel.open).toBe(true);
  expect(get<HTMLDialogElement>('#menu').open).toBe(false);
  await close();
});
