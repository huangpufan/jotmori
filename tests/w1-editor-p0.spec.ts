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
