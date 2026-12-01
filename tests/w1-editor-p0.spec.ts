import { test, expect, type Page } from '@playwright/test';
import type { Note } from '../src/types';

async function stored(page: Page): Promise<Note> {
  const result = await page.request.post('/__test/data', { data: { type: 'bootstrap' } });
  return (await result.json()).value.active;
}

async function reopen(page: Page, content: string, start = 0, end = start) {
  const { id, revision } = await stored(page);
  const result = await page.request.post('/__test/data', { data: {
    type: 'save_note', id, revision: revision + 1, content, selection_start: start, selection_end: end,
  } });
  expect((await result.json()).value.committed).toBe(true);
  expect(await stored(page)).toMatchObject({ content, revision: revision + 1, selection_start: start, selection_end: end });
  await page.goto('/tests/ui.html');
  await expect(page.locator('#save-status')).toHaveAttribute('data-save-state', 'saved');
  await expect(page.locator('.markdown-document')).toBeFocused();
  return revision + 1;
}

async function saved(page: Page, content: string, revision: number) {
  await expect(page.locator('#save-status')).toHaveAttribute('data-save-state', 'saved');
  expect(await stored(page)).toMatchObject({ content, revision });
}

test.beforeEach(async ({ page }) => {
  await page.request.post('/__test/control', { data: { control: 'reset' } });
});

for (const mode of ['reading', 'local', 'source']) {
  test(`pasting an image preserves selected prose in ${mode} mode`, async ({ page, context }) => {
    const content = '# Title\n\nKeep this prose';
    const revision = await reopen(page, content);
    const doc = page.locator('.markdown-document'), field = page.locator('#editor');
    if (mode === 'reading') {
      await page.locator('p.markdown-leaf').evaluate(el => {
        window.getSelection()!.setBaseAndExtent(el.firstChild!, 0, el.firstChild!, 4);
      });
    } else {
      if (mode === 'source') await page.keyboard.press('Control+a');
      else await page.locator('p.markdown-leaf').click();
      await field.evaluate((el: HTMLTextAreaElement) => {
        const start = el.value.indexOf('Keep');
        el.setSelectionRange(start, start + 4);
      });
    }
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const png = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!)));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      document.addEventListener('paste', event => {
        document.body.dataset.pasted = JSON.stringify({ types: Array.from(event.clipboardData!.types), prevented: event.defaultPrevented });
      }, { once: true });
    });
    await page.keyboard.press('Control+v');
    const paste = JSON.parse((await page.locator('body').getAttribute('data-pasted'))!);
    expect(paste.types).toContain('Files');
    expect(paste.types).not.toContain('text/plain');
    expect(paste.prevented).toBe(mode !== 'reading');
    await expect(doc).toHaveAttribute('data-mode', mode);
    if (mode === 'reading') expect(await page.evaluate(() => getSelection()!.toString())).toBe('Keep');
    else expect(await field.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe('Keep');
    await saved(page, content, revision);
  });
}

for (const target of ['append', 'fence']) {
  test(`IME cancellation and subsequent commit in ${target} preserve revision and undo`, async ({ page, context }) => {
    const content = target === 'append' ? '# Title' : '```\r\n```';
    const expected = target === 'append' ? '# Title\n中' : '```\r\n中\r\n```';
    const revision = await reopen(page, content);
    await page.locator(target === 'append' ? '.markdown-append' : 'pre code').click();
    const ime = await context.newCDPSession(page);
    const field = page.locator('#editor');
    await expect(field).toBeFocused();
    const preedit = () => ime.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await preedit();
    await expect(field).toHaveValue('zhong');
    await expect(page.locator('#save-status')).toHaveAttribute('data-save-state', 'composing');
    await ime.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    await expect(field).toHaveValue('');
    await saved(page, content, revision);
    await preedit();
    await ime.send('Input.insertText', { text: '中' });
    await saved(page, expected, revision + 1);
    await page.keyboard.press('Control+z');
    await saved(page, content, revision + 2);
  });
}

const recall = '# Header\r\n\r\nabc😀def';
for (const { name, key, start, end, expected } of [
  { name: 'printable key', key: 'x', start: recall.indexOf('b'), expected: recall.replace('abc', 'axbc') },
  { name: 'persisted range', key: 'x', start: recall.indexOf('b'), end: recall.indexOf('def'), expected: recall.replace('bc😀', 'x') },
  { name: 'backspace at leaf start', key: 'Backspace', start: recall.indexOf('abc'), expected: recall.replace('\r\n\r\n', '\r\n') },
  { name: 'delete at leaf end', key: 'Delete', start: recall.indexOf('\r'), expected: recall.replace('\r\n\r\n', '\r\n') },
  { name: 'delete emoji', key: 'Delete', start: recall.indexOf('😀'), expected: recall.replace('😀', '') },
]) {
  test(`reopened Markdown applies first ${name} once at stored selection and supports undo`, async ({ page }) => {
    const revision = await reopen(page, recall, start, end);
    await page.keyboard.press(key);
    await expect(page.locator('#editor')).toBeFocused();
    await saved(page, expected, revision + 1);
    await page.keyboard.press('Control+z');
    await saved(page, recall, revision + 2);
    expect(await stored(page)).toMatchObject({ selection_start: start, selection_end: end ?? start });
  });
}

for (const selector of ['p.markdown-leaf', '.markdown-block:has(p)']) {
  test(`first key respects keyboard focus on ${selector}`, async ({ page }) => {
    const revision = await reopen(page, recall, 0);
    await page.locator(selector).focus();
    await page.keyboard.press('x');
    await expect(page.locator('#editor')).toHaveValue('xabc😀def');
    await saved(page, recall.replace('abc', 'xabc'), revision + 1);
  });
}

for (const key of ['Process', 'Unidentified']) {
  test(`IME activation via ${key} focuses the recalled caret for composition`, async ({ page, context }) => {
    const revision = await reopen(page, recall, recall.indexOf('c'));
    const allowed = await page.locator('.markdown-document').evaluate((el, key) =>
      el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: key !== 'Process' })), key);
    expect(allowed).toBe(true);
    await expect(page.locator('#editor')).toBeFocused();
    const ime = await context.newCDPSession(page);
    await ime.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await ime.send('Input.insertText', { text: '中' });
    await saved(page, recall.replace('abc', 'ab中c'), revision + 1);
  });
}

test('typing at offset zero keeps the heading visible until save and reload', async ({ page }) => {
  const revision = await reopen(page, '# Title');
  await page.keyboard.press('x');
  await expect(page.getByRole('heading', { name: 'Title' })).toBeVisible();
  await expect(page.locator('#editor')).toHaveValue('x');
  await saved(page, 'x# Title', revision + 1);
  await page.reload();
  await expect(page.locator('#editor')).toHaveValue('x# Title');
  expect((await stored(page)).content).toBe('x# Title');
});

for (const [container, before, prefix] of [
  ['quote', '', '> '], ['list', '- a\r\n\r\n', '  '],
]) {
  test(`typing in an empty ${container} fence keeps its closing delimiter nested`, async ({ page }) => {
    const opening = before + prefix + '```ts\r\n';
    const closing = prefix + '```';
    const revision = await reopen(page, opening + closing);
    await page.locator('pre code').click();
    await page.keyboard.insertText('x');
    await saved(page, opening + prefix + 'x\r\n' + closing, revision + 1);
    await page.reload();
    await expect(page.locator((container === 'quote' ? 'blockquote' : 'li') + ' pre code')).toHaveText('x');
  });
}

for (const [name, before, prefix] of [
  ['quoted', '', '> '], ['list', '- parent\n\n', '  '], ['indented', '', '  '],
]) {
  test(`${name} fence copies only code before and during local editing`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const content = before + ['```js', 'a', '  b', '```'].map(line => prefix + line).join('\n');
    await reopen(page, content);
    const copy = page.locator('.code-copy');
    await copy.click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('a\n  b');
    await page.locator('pre code').click();
    await page.locator('#editor').evaluate((el: HTMLTextAreaElement) => {
      const afterA = el.value.indexOf('a') + 1;
      el.setSelectionRange(afterA, afterA);
    });
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('x');
    await copy.click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('a\nx\n  b');
    await expect.poll(async () => (await stored(page)).content).toBe(content.replace(prefix + 'a\n', prefix + 'a\n' + prefix + 'x\n'));
  });
}

for (const marker of ['- ', '- [ ] ', '1. ', '> ']) {
  test(`Enter exits the emptied ${marker} item with the surrounding note visible`, async ({ page }) => {
    await reopen(page, '# Keep\n\n' + marker + 'body');
    await page.getByText('body', { exact: true }).click();
    await page.locator('#editor').fill('');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Keep' })).toBeVisible();
    await expect(page.locator('#editor')).toBeFocused();
    await page.keyboard.insertText('next');
    await expect.poll(async () => (await stored(page)).content).toBe('# Keep\n\nnext');
  });
}

for (const key of ['Process', 'Unidentified']) {
  test(`reading selection receives one IME commit via ${key}`, async ({ page, context }) => {
    const original = '# Keep\r\n\r\n甲乙丙丁';
    const revision = await reopen(page, original);
    await page.locator('p').filter({ hasText: '甲乙丙丁' }).evaluate((el, key) => {
      window.getSelection()!.setBaseAndExtent(el.firstChild!, 3, el.firstChild!, 1);
      el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    }, key);
    await expect(page.locator('#editor')).toBeFocused();
    const ime = await context.newCDPSession(page);
    await ime.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await ime.send('Input.insertText', { text: '中' });
    await saved(page, original.replace('乙丙', '中'), revision + 1);
    await page.keyboard.press('Control+z');
    await saved(page, original, revision + 2);
  });
}

for (const newline of ['\n', '\r\n']) {
  test(`vertical arrows preserve the column between multiline leaves with ${JSON.stringify(newline)}`, async ({ page }) => {
    const original = ['```', 'first', 'last', '```', '', 'abcdef', 'tail'].join(newline);
    await reopen(page, original);
    await page.locator('pre code').click();
    const field = page.locator('#editor');
    await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
    await field.press('ArrowDown');
    await expect(field).toHaveValue('abcdef\ntail');
    expect(await field.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(4);
    await field.press('ArrowUp');
    await expect(field).toHaveValue('first\nlast');
    await page.keyboard.insertText('X');
    await expect.poll(async () => (await stored(page)).content).toBe(original.replace('last', 'lastX'));
  });
}

test('composition starting on the reading selection commits through the save boundary', async ({ page }) => {
  const revision = await reopen(page, '# Keep\n\nabcde');
  await page.locator('p').filter({ hasText: 'abcde' }).evaluate(el => {
    window.getSelection()!.setBaseAndExtent(el.firstChild!, 1, el.firstChild!, 4);
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
  });
  await saved(page, '# Keep\n\na中e', revision + 1);
  await page.keyboard.press('Control+z');
  await saved(page, '# Keep\n\nabcde', revision + 2);
});
