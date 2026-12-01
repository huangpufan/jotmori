// @vitest-environment jsdom
import bridge from '../src/bridge.ts?raw';
import memoryScript from '../src-tauri/src/windows_memory.js?raw';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

const rustModules = import.meta.glob<string>('../src-tauri/src/*.rs', { query: '?raw', import: 'default' });

it('registers a command in its defining Rust module for every bridge invoke', async () => {
  const file = ts.createSourceFile('bridge.ts', bridge, ts.ScriptTarget.Latest, true);
  const imports = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || statement.moduleSpecifier.text !== '@tauri-apps/api/core') continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const name of bindings.elements) {
        if ((name.propertyName ?? name.name).text === 'invoke') imports.add(name.name.text);
      }
    }
  }
  const calls = new Set<string>();
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && imports.has(node.expression.getText(file))) {
      const name = node.arguments[0];
      if (!name || !ts.isStringLiteralLike(name)) throw new Error('Bridge command needs a statically verifiable name');
      calls.add(name.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  expect(calls.size).toBeGreaterThan(0);

  // Rust command declarations and the live handler must agree on the module as well as the name.
  const source = async (module: string) => (await rustModules['../src-tauri/src/' + module + '.rs']()).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$|\s+\/\/.*$/gm, '');
  const handler = (await source('lib')).match(/\.invoke_handler\s*\(\s*tauri::generate_handler!\s*\[([\s\S]*?)\]\s*\)/)?.[1];
  expect(handler).toBeDefined();
  const paths = [...handler!.replace(/#\[[^\]]+\]/g, '').matchAll(/\b(\w+)::(\w+)\b/g)];
  for (const name of calls) {
    const matches = paths.filter(([, , command]) => command === name);
    expect(matches, name).toHaveLength(1);
    const declarations = (await source(matches[0][1])).matchAll(/#\[tauri::command(?:\([^\]]*\))?\]\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\(/g);
    expect(Array.from(declarations, match => match[1]), matches[0][0]).toContain(name);
  }
});

function host(initial = { focused: true, hidden: false }, invoke = vi.fn(async (_cmd: string, _arg: { idle: boolean }) => {})) {
  vi.useFakeTimers();
  // Each script installation gets a fresh event target and document, plus the same virtual clock as its timers.
  const frame = document.body.appendChild(document.createElement('iframe'));
  const win = frame.contentWindow!;
  const doc = win.document;
  let { focused, hidden } = initial;
  Object.defineProperty(doc, 'hidden', { get: () => hidden });
  Object.defineProperty(doc, 'hasFocus', { value: () => focused });
  Object.defineProperty(win, '__TAURI_INTERNALS__', { value: { invoke } });
  new Function('window', 'document', 'performance', 'setTimeout', 'clearTimeout', memoryScript)(
    win, doc, performance, setTimeout, clearTimeout,
  );
  return {
    event(type: string) { win.dispatchEvent(new Event(type)); },
    focus(value: boolean) {
      focused = value;
      win.dispatchEvent(new Event(value ? 'focus' : 'blur'));
    },
    visibility(value: boolean) {
      hidden = value;
      doc.dispatchEvent(new Event('visibilitychange'));
    },
    expectHints(...hints: boolean[]) {
      expect(invoke.mock.calls).toEqual(hints.map(idle => ['set_memory_idle', { idle }]));
    },
  };
}

const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('Windows memory hints', () => {
  it('waits 2000 ms from the last activity and sends each transition once', async () => {
    const page = host();
    await advance(1999);
    page.expectHints(false);
    page.event('keydown');
    page.event('beforeinput');
    await advance(1999);
    page.expectHints(false);
    await advance(1);
    page.expectHints(false, true);
    page.event('wheel');
    page.event('scroll');
    await advance(4000);
    page.expectHints(false, true, false, true);
  });

  it('holds the active hint during composition and restarts the full quiet period on end', async () => {
    const page = host();
    await advance(1900);
    page.event('compositionstart');
    page.event('beforeinput');
    await advance(8000);
    page.expectHints(false);
    page.event('compositionend');
    await advance(1999);
    page.expectHints(false);
    await advance(1);
    page.expectHints(false, true);
  });

  it('requires visibility and focus on show and cancels the timer when hidden', async () => {
    const page = host({ focused: false, hidden: true });
    await advance();
    page.visibility(false);
    await advance();
    page.expectHints(true);
    page.focus(true);
    await advance(1500);
    page.expectHints(true, false);
    page.visibility(true);
    await advance(2400);
    page.expectHints(true, false, true);
    page.visibility(false);
    await advance();
    page.expectHints(true, false, true, false);
    page.focus(false);
    await advance(2000);
    page.expectHints(true, false, true, false, true);
  });

  it('coalesces a blur/focus burst while a native request is in flight', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const invoke = vi.fn(async (_cmd: string, _arg: { idle: boolean }) => { await pending; });
    const page = host(undefined, invoke);
    await advance();
    page.focus(false);
    page.focus(true);
    await advance();
    page.expectHints(false);
    release();
    await advance();
    page.expectHints(false);
    await advance(2000);
    page.expectHints(false, true);
  });
});
