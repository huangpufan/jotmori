import { expect, test, type Page } from '@playwright/test';
import type { MarkdownEditor } from '../src/markdown';
import type { createFindBar } from '../src/editor/find-replace';
import type { Note } from '../src/types';

declare global {
  interface Window {
    w2a: { editor: MarkdownEditor; bar: ReturnType<typeof createFindBar>; urls: string[]; events: string[] };
  }
}

async function stored(page: Page): Promise<Note> {
  const reply = await page.request.post('/__test/data', { data: { type: 'bootstrap' } });
  return (await reply.json()).value.active;
}
async function openNote(page: Page, content: string) {
  await page.request.post('/__test/control', { data: { control: 'reset' } });
  const { id, revision } = await stored(page);
  const reply = await page.request.post('/__test/data', { data: {
    type: 'save_note', id, revision: revision + 1, content, selection_start: 0, selection_end: 0,
  } });
  expect((await reply.json()).value.committed).toBe(true);
  await page.goto('/tests/ui.html');
  await expect(page.locator('.markdown-document')).toBeFocused();
  return revision + 1;
}
async function persisted(page: Page, content: string, revision: number) {
  await expect.poll(async () => {
    const note = await stored(page);
    return [note.content, note.revision];
  }).toEqual([content, revision]);
}

// Mount the exported integration surface directly while App wiring belongs to the coordinator.
async function component(page: Page, text: string) {
  await page.goto('/tests/markdown-harness.html');
  await page.evaluate(async text => {
    const { MarkdownEditor } = await import('/src/markdown.ts');
    const { createFindBar } = await import('/src/editor/find-replace.ts');
    const host = document.createElement('section'); host.className = 'writing';
    const field = document.createElement('textarea'); field.id = 'editor';
    host.append(field); document.body.replaceChildren(host);
    const urls: string[] = [], events: string[] = [];
    const editor = new MarkdownEditor(field, { onOpenExternalUrl: (url: string) => urls.push(url) });
    const bar = createFindBar(host, editor.find, { onClose: () => editor.focus(editor.getSelection()) });
    editor.set(text, { start: 0, end: 0, direction: 'none' });
    for (const type of ['beforeinput', 'input']) field.addEventListener(type, e => events.push(e.type));
    window.w2a = { editor, bar, urls, events };
  }, text);
}
async function select(page: Page, start: number, end = start) {
  await page.locator('#editor').evaluate((e: HTMLTextAreaElement, range) => e.setSelectionRange(...range), [start, end] as [number, number]);
}

test('task hit changes only the clicked nested CRLF task, stays in reading and undoes in one revision', async ({ page }) => {
  const text = '# tasks\r\n\r\n1. [ ] same\r\n   * [X] same\r\n\r\n2. [ ] same';
  const revision = await openNote(page, text);
  const clicked = page.locator('li input[type=checkbox]').nth(1);
  await expect(clicked).toBeDisabled();
  const rect = (await clicked.boundingBox())!;
  await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await expect(clicked).not.toBeChecked();
  await expect(page.locator('.markdown-document')).toBeFocused();
  await expect(page.locator('.markdown-document')).toHaveAttribute('data-mode', 'reading');
  await persisted(page, text.replace('[X]', '[ ]'), revision + 1);
  await page.keyboard.press('Control+z');
  await persisted(page, text, revision + 2);
  await expect(clicked).toBeChecked();
  const first = (await page.locator('li input[type=checkbox]').first().boundingBox())!;
  await page.mouse.click(first.x + 2, first.y + 2);
  await persisted(page, text.replace('[ ]', '[x]'), revision + 3);
});

test('modified links call the web callback once or stay inert, and normal clicks still edit', async ({ page }) => {
  await component(page, '[site](https://example.org/page) [relative](/docs) [mail](mailto:reader@example.org) [unsafe](javascript:example)');
  const original = page.url(), doc = page.locator('.markdown-document');
  const site = doc.getByText('site', { exact: true });
  await site.hover();
  await expect(doc).toHaveAttribute('data-ctrl-hint', /Ctrl/);
  await site.click({ modifiers: ['Control'] });
  await site.click({ modifiers: ['Meta'] });
  for (const label of ['relative', 'mail', 'unsafe']) await doc.getByText(label, { exact: true }).click({ modifiers: ['Control'] });
  expect(await page.evaluate(() => window.w2a.urls)).toEqual(['https://example.org/page', 'https://example.org/page']);
  expect(page.url()).toBe(original);
  expect(page.context().pages()).toHaveLength(1);
  await expect(doc).toHaveAttribute('data-mode', 'reading');
  await site.click(); await expect(page.locator('#editor')).toBeFocused();
});

test('local smart Enter writes one continuation, retains focus, and undoes without changing its neighbor', async ({ page }) => {
  const text = '# keep\r\n\r\n- [x] done';
  const revision = await openNote(page, text);
  await page.locator('li .markdown-leaf').click();
  await page.keyboard.press('End'); await page.keyboard.press('Enter');
  await expect(page.locator('#editor')).toBeFocused();
  await expect(page.getByRole('heading', { name: 'keep' })).toBeVisible();
  await persisted(page, text + '\r\n- [ ] ', revision + 1);
  await page.keyboard.press('Control+z');
  await persisted(page, text, revision + 2);
});

test('vertical arrows stay in a wrapped paragraph until its visual boundary', async ({ page }) => {
  const body = '同一段落正文'.repeat(80);
  await component(page, '# 前文\n\n' + body + '\n\n后文');
  const field = page.locator('#editor');
  await page.getByText(body, { exact: true }).click();
  const middle = Math.floor(body.length / 2);
  for (const key of ['ArrowUp', 'ArrowDown']) {
    await select(page, middle);
    await field.press(key);
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(body);
    const at = await field.evaluate((el: HTMLTextAreaElement) => el.selectionStart);
    expect(key === 'ArrowUp' ? at < middle : at > middle).toBe(true);
  }
  await select(page, 1);
  await field.press('ArrowUp');
  await expect(field).toHaveValue('前文');
  expect(await field.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(1);
  await field.press('ArrowDown');
  await expect(field).toHaveValue(body);
  expect(await field.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(1);
  await select(page, body.length - 1);
  await field.press('ArrowDown');
  await expect(field).toHaveValue('后文');
  expect(await field.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(2);
});

for (const marker of ['10) ', '- [x] ']) {
  test('local mid-line Enter and unwrap each undo in one revision for ' + marker, async ({ page }) => {
    const original = '# 前文\r\n\r\n' + marker + '左右';
    const revision = await openNote(page, original);
    const field = page.locator('#editor');
    await page.getByText('左右', { exact: true }).click();
    await select(page, 1);
    await field.press('Enter');
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('右');
    expect(await field.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(0);
    await persisted(page, original.replace('左右', '左\r\n' + (marker === '10) ' ? '11) ' : '- [ ] ') + '右'), revision + 1);
    await field.press('Control+z');
    await persisted(page, original, revision + 2);
    await field.press('Home');
    await field.press('Backspace');
    await persisted(page, original.replace(marker, ''), revision + 3);
    await expect(field).toHaveValue('左右');
    await field.press('Control+z');
    await persisted(page, original, revision + 4);
  });
}

test('native formatting, URL paste, indent and dedent use one event pair each', async ({ page, context }) => {
  const text = '- first\n- last';
  await component(page, text);
  const field = page.locator('#editor');
  await page.locator('.markdown-document').focus(); await page.keyboard.press('Control+a');
  const result = () => page.evaluate(() => ({ text: window.w2a.editor.text, events: window.w2a.events.splice(0) }));
  for (const [key, marker] of [['Control+b', '**'], ['Control+i', '*'], ['Control+e', '`'], ['Control+Shift+x', '~~'], ['Control+Shift+s', '~~']]) {
    await select(page, 2, 7);
    await page.keyboard.press(key);
    expect(await result()).toEqual({ text: '- ' + marker + 'first' + marker + '\n- last', events: ['beforeinput', 'input'] });
    await page.keyboard.press(key);
    expect(await result()).toEqual({ text, events: ['beforeinput', 'input'] });
  }
  await select(page, 0, text.length); await page.keyboard.press('Tab');
  expect(await result()).toEqual({ text: '  - first\n  - last', events: ['beforeinput', 'input'] });
  await page.keyboard.press('Shift+Tab');
  expect(await result()).toEqual({ text, events: ['beforeinput', 'input'] });
  await select(page, 2, 7); await page.keyboard.press('Control+k');
  expect(await result()).toEqual({ text: '- [first](https://)\n- last', events: ['beforeinput', 'input'] });
  expect(await field.evaluate((e: HTMLTextAreaElement) => e.value.slice(e.selectionStart, e.selectionEnd))).toBe('https://');
  await select(page, 22, 26); await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText('https://e.test/p')); await page.keyboard.press('Control+v');
  expect(await result()).toEqual({ text: '- [first](https://)\n- [last](https://e.test/p)', events: ['beforeinput', 'input'] });
  await expect(field).toBeFocused();
});

test('composing text keeps its owner and a cancelled edit has no input event', async ({ page, context }) => {
  await component(page, '- alpha'); await page.locator('li .markdown-leaf').click();
  const field = page.locator('#editor');
  const ime = await context.newCDPSession(page);
  await ime.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
  const guarded = await page.evaluate(() => {
    const before = window.w2a.editor.text;
    const allowed = document.querySelector('#editor')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }));
    return [allowed, window.w2a.editor.replaceRange(0, 1, 'other'), window.w2a.editor.text === before];
  });
  expect(guarded).toEqual([true, false, true]); await expect(field).toBeFocused();
  await ime.send('Input.insertText', { text: '中' });
  expect(await page.evaluate(() => {
    const { editor, events } = window.w2a; events.length = 0;
    const text = editor.text;
    document.querySelector('#editor')!.addEventListener('beforeinput', e => e.preventDefault(), { once: true });
    return [editor.replaceRange(0, 1, 'other'), editor.text === text, events];
  })).toEqual([false, true, ['beforeinput']]);
});

test('find bar highlights visible UTF-16 ranges, cycles, scrolls, replaces literal text, and clears on close', async ({ page }) => {
  const text = '# 😀 **Needle**\n\n' + 'filler\n\n'.repeat(30) + 'second needle';
  await component(page, text);
  await page.evaluate(() => window.w2a.bar.open(true));
  const query = page.getByRole('textbox', { name: '查找' });
  await query.fill('needle'); await expect(query).toBeFocused();
  const active = () => page.evaluate(() => [...CSS.highlights.get('jot-find-current')!].map(r => r.toString()));
  expect(await active()).toEqual(['Needle']);
  await page.getByRole('button', { name: '下一个' }).click();
  expect(await active()).toEqual(['needle']);
  expect(await page.locator('.markdown-document').evaluate(e => e.scrollTop)).toBeGreaterThan(0);
  await page.getByRole('button', { name: '下一个' }).click(); expect(await active()).toEqual(['Needle']);
  await page.getByRole('button', { name: '上一个' }).click(); expect(await active()).toEqual(['needle']);
  await page.getByRole('textbox', { name: '替换为' }).fill('$&');
  await page.getByRole('button', { name: '替换', exact: true }).click();
  expect(await page.evaluate(() => window.w2a.editor.text)).toBe(text.replace('second needle', () => 'second $&'));
  await page.getByRole('button', { name: '全部替换' }).click();
  expect(await page.evaluate(() => window.w2a.events)).toEqual(['beforeinput', 'input', 'beforeinput', 'input']);
  await page.getByRole('button', { name: '关闭' }).click();
  await expect(page.locator('.jot-find-bar')).toBeHidden();
  await expect(page.locator('.markdown-document')).toBeFocused();
});

for (const mode of ['reading', 'local', 'source', 'insertion']) {
  test('Replace All in ' + mode + ' records a single App undo and redo across blocks', async ({ page }) => {
    const text = '# CAT\r\n\r\n*cat*\r\n\r\ncat';
    // Expose the App instance from the test-only bootstrap while exercising its real
    // editor, EditHistory, NoteSession and SQLite bridge together.
    await page.route('**/tests/ui-adapter.ts*', async route => {
      const response = await route.fetch();
      const source = await response.text();
      expect(source).toContain('new App(bridge);');
      await route.fulfill({ response, body: source.replace('new App(bridge);', 'window.w2a = { editor: new App(bridge).markdown };') });
    });
    const revision = await openNote(page, text);
    const doc = page.locator('.markdown-document');
    if (mode === 'local') await page.locator('p.markdown-leaf').last().click();
    if (mode === 'source') await page.keyboard.press('Control+a');
    if (mode === 'insertion') await page.locator('.markdown-append').click();
    await expect(doc).toHaveAttribute('data-mode', mode);
    expect(await page.evaluate(() => {
      const editor = window.w2a.editor;
      return [editor.findMatches('cat').length, editor.replaceAllMatches('cat', 'literal$1')];
    })).toEqual([3, 3]);
    await persisted(page, text.replace(/cat/gi, 'literal$1'), revision + 1);
    await page.keyboard.press('Control+z'); await persisted(page, text, revision + 2);
    await page.keyboard.press('Control+y'); await persisted(page, text.replace(/cat/gi, 'literal$1'), revision + 3);
  });
}

test('fenced language and copy control share the first code row without a blank header', async ({ page }) => {
  await component(page, '```ts\nlet a = 1;\n```\n\n```\nplain\n```');
  const pre = page.locator('pre').first(), copy = pre.locator('button.code-copy');
  await expect(copy).toHaveAttribute('data-lang', 'ts'); await expect(copy).toHaveAccessibleName('复制代码');
  expect(await page.locator('pre').last().locator('button').getAttribute('data-lang')).toBeNull();
  const shell = (await pre.boundingBox())!, code = (await pre.locator('code').boundingBox())!, button = (await copy.boundingBox())!;
  expect(code.y - shell.y).toBeLessThan(12); expect(button.y).toBe(code.y);
  expect(code.x + code.width).toBeLessThanOrEqual(button.x);
});

test('find reveals a hidden destination in source and leaves focus with the query', async ({ page }) => {
  const text = '# start\r\n\r\n[display](https://example.org/hidden-destination)';
  await component(page, text);
  await page.evaluate(() => window.w2a.bar.open());
  const query = page.getByRole('textbox', { name: '查找' });
  await query.fill('hidden-destination');
  await expect(query).toBeFocused();
  await expect(page.locator('.markdown-document')).toHaveAttribute('data-mode', 'source');
  expect(await page.evaluate(() => {
    const editor = window.w2a.editor, { start, end } = editor.getSelection();
    return editor.text.slice(start, end);
  })).toBe('hidden-destination');
});

test('fallback search rectangles leave reading DOM and caret offsets intact', async ({ page }) => {
  await component(page, '# before\n\n**demo** demo');
  const geometry = await page.evaluate(() => {
    Object.defineProperty(window, 'Highlight', { value: undefined, configurable: true });
    const root = document.querySelector('.markdown-document')!;
    const before = root.innerHTML;
    window.w2a.editor.findMatches('demo');
    const marks = [...document.querySelectorAll('.jot-find-overlay i')];
    return [before === root.innerHTML, marks.length, marks.every(mark => mark.getBoundingClientRect().width > 0)];
  });
  expect(geometry[0]).toBe(true); expect(geometry[1]).toBeGreaterThanOrEqual(2); expect(geometry[2]).toBe(true);
});

test('pasting a URL onto selected reading text keeps keyboard undo available', async ({ page, context }) => {
  const text = '# note\r\n\r\nselected words';
  const revision = await openNote(page, text);
  const leaf = page.locator('p.markdown-leaf');
  await leaf.focus();
  await leaf.evaluate(el => getSelection()!.setBaseAndExtent(el.firstChild!, 0, el.firstChild!, 8));
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText('https://example.org/doc'));
  await page.keyboard.press('Control+v');
  await persisted(page, text.replace('selected', '[selected](https://example.org/doc)'), revision + 1);
  await expect(page.locator('.markdown-document')).toBeFocused();
  await page.keyboard.press('Control+z');
  await persisted(page, text, revision + 2);
  const note = await stored(page);
  expect([note.selection_start, note.selection_end]).toEqual([text.indexOf('selected'), text.indexOf(' words')]);
});

for (const [header, row, edited] of [
  ['A | B', '| 1 |', '| 1 | done |'],
  ['A | B | C', '| 1 |', '| 1 | | done |'],
  ['A | B | C', '1', '1 | | done'],
]) {
  test('click and edit the last short-row cell in ' + header + ' / ' + row, async ({ page }) => {
    const head = '| ' + header + ' |\r\n| ' + header.replace(/[ABC]/g, '---') + ' |\r\n';
    await component(page, head + row);
    const cell = page.locator('tbody td').last();
    await cell.click();
    await expect(cell.locator('#editor')).toBeFocused();
    expect(await page.evaluate(() => [window.w2a.editor.text, window.w2a.events])).toEqual([head + row, []]);
    await page.keyboard.insertText('done');
    await page.keyboard.press('Escape');
    await expect(cell).toHaveText('done');
    expect(await page.evaluate(() => window.w2a.editor.text)).toBe(head + edited);
  });
}

test('loose tasks align the first line and toggle the correct marker after a local edit', async ({ page }) => {
  const text = '- [ ] alpha\n  continued\n\n- [ ] beta';
  await component(page, text);
  const items = page.locator('li');
  await expect(items.first()).toHaveCSS('list-style-type', 'none');
  const box = items.first().locator('input');
  const firstLine = items.first().getByText('alpha', { exact: true });
  const a = (await box.boundingBox())!, b = (await firstLine.boundingBox())!;
  expect(a.y + a.height / 2).toBeGreaterThanOrEqual(b.y);
  expect(a.y + a.height / 2).toBeLessThan(b.y + b.height);
  await firstLine.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' long');
  await page.evaluate(() => { window.w2a.events.length = 0; });
  const second = items.last().locator('input');
  const rect = (await second.boundingBox())!;
  await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await expect(second).toBeChecked();
  expect(await page.evaluate(() => [window.w2a.editor.text, window.w2a.events]))
    .toEqual([text.replace('alpha', 'alpha long').replace('[ ] beta', '[x] beta'), ['beforeinput', 'input']]);
});

test('find preedit preserves reading mode and updates localized status on commit', async ({ page }) => {
  await component(page, '# 拼音\n\n[text](https://example.org/pinyin)');
  await page.evaluate(() => window.w2a.bar.open());
  const status = page.locator('.jot-find-bar output');
  const query = page.getByRole('textbox', { name: '查找' });
  await expect(status).toHaveText('');
  await query.evaluate((input: HTMLInputElement) => {
    input.dispatchEvent(new CompositionEvent('compositionstart'));
    input.value = 'pinyin';
    input.dispatchEvent(new InputEvent('input', { isComposing: true }));
    input.dispatchEvent(new InputEvent('input'));
  });
  await expect(status).toHaveText('');
  await expect(page.locator('.markdown-document')).toHaveAttribute('data-mode', 'reading');
  await query.evaluate((input: HTMLInputElement) => {
    input.value = '拼音';
    input.dispatchEvent(new CompositionEvent('compositionend'));
  });
  await expect(status).toHaveText('1 / 1');
  await query.fill('absent');
  await expect(status).toHaveText(/匹配/);
  await page.evaluate(() => window.w2a.bar.setLocale('en-US'));
  await expect(status).toHaveText('No matches');
});

test('Tab across the last cell appends one CRLF row, focuses its first cell and undoes once', async ({ page }) => {
  const text = '| A | B |\r\n| --- | --- |\r\n| 1 | 2 |\r\n\r\nkeep';
  const rev = await openNote(page, text);
  await page.locator('td').first().click();
  await page.keyboard.press('Tab');
  await expect(page.locator('td').nth(1).locator('#editor')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('td').nth(2).locator('#editor')).toBeFocused();
  await persisted(page, text.replace('2 |', '2 |\r\n|  |  |'), rev + 1);
  await page.keyboard.press('Control+z');
  await persisted(page, text, rev + 2);
});

test('formats a backwards reading selection, then restores the original range on undo', async ({ page }) => {
  const text = '# note\r\n\r\nkeep 😀words!';
  const rev = await openNote(page, text);
  const leaf = page.locator('p.markdown-leaf');
  await leaf.focus();
  await leaf.evaluate(el => getSelection()!.setBaseAndExtent(el.firstChild!, 12, el.firstChild!, 5));
  await page.keyboard.press('Control+b');
  await persisted(page, text.replace('😀words', '**😀words**'), rev + 1);
  await page.keyboard.press('Control+z');
  await persisted(page, text, rev + 2);
  const note = await stored(page);
  expect([note.selection_start, note.selection_end]).toEqual([text.indexOf('😀'), text.indexOf('!')]);
});

test('edits a quoted fence language in place and preserves indentation on Enter', async ({ page }) => {
  const text = '> ```ts\r\n>   code\r\n> ```';
  await component(page, text);
  const pre = page.locator('pre');
  await pre.hover();
  await pre.getByRole('button', { name: '编辑代码语言' }).click();
  const info = pre.getByRole('textbox', { name: '编辑代码语言' });
  await info.fill('rust'); await info.press('Enter');
  await expect(pre.locator('.code-copy')).toHaveAttribute('data-lang', 'rust');
  await pre.locator('code').click();
  await page.keyboard.press('End'); await page.keyboard.press('Enter');
  expect(await page.evaluate(() => [window.w2a.editor.text, window.w2a.events]))
    .toEqual([text.replace('ts', 'rust').replace('code', 'code\r\n>   '), ['beforeinput','input','beforeinput','input']]);
});

test('whole-word regex toggles handle invalid input and replace the two complete words once', async ({ page }) => {
  await component(page, '# A\r\n\r\ncat cats dog');
  await page.evaluate(() => { window.w2a.bar.setLocale('en-US'); window.w2a.bar.open(true); });
  const bar = page.getByRole('search');
  await bar.getByRole('button', { name: 'Regular expression' }).click();
  await bar.getByRole('button', { name: 'Whole word' }).click();
  const query = bar.getByRole('textbox').first();
  await query.fill('[');
  await expect(query).toHaveAttribute('aria-invalid', 'true');
  await expect(bar.locator('output')).toHaveText('Invalid regex');
  await query.fill('cat|dog');
  await expect(bar.locator('output')).toHaveText('1 / 2');
  await bar.getByRole('textbox').nth(1).fill('pet');
  await bar.getByRole('button', { name: 'Replace all', exact: true }).click();
  expect(await page.evaluate(() => [window.w2a.editor.text, window.w2a.events]))
    .toEqual(['# A\r\n\r\npet cats pet', ['beforeinput','input']]);
});

test('moving a list item in local mode carries its children and undoes in one saved revision', async ({ page }) => {
  const a = '- first\r\n  - child', b = '- second\r\n  - other';
  const text = a + '\r\n' + b;
  const revision = await openNote(page, text);
  await page.getByText('second', { exact: true }).click();
  await page.keyboard.press('Alt+ArrowUp');
  await persisted(page, b + '\r\n' + a, revision + 1);
  await expect(page.locator('#editor')).toHaveValue('second');
  await page.keyboard.press('Control+z');
  await persisted(page, text, revision + 2);
});

test('typing a fence and Enter in source mode inserts a matched pair in a single saved edit', async ({ page }) => {
  const text = '# note\r\n\r\n> ';
  const rev = await openNote(page, text);
  await page.keyboard.press('Control+a');
  await page.locator('#editor').press('Control+End');
  await page.keyboard.insertText('```ts');
  const opened = text + '```ts';
  await persisted(page, opened, rev + 1);
  await page.keyboard.press('Enter');
  await persisted(page, opened + '\r\n> \r\n> ```', rev + 2);
  const note = await stored(page);
  expect(note.selection_start).toBe(opened.length + 4);
  await page.keyboard.press('Control+z');
  await persisted(page, opened, rev + 3);
});
