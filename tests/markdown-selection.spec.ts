import { test, expect } from '@playwright/test';
test.beforeEach(async ({ page }) => {
  await page.request.post('/__test/control', { data: { control: 'reset' } });
  await page.goto('/tests/ui.html'); await expect(page.locator('#save-label')).toHaveText('已保存');
});
const text = '# 标题\n\n第一段要删除的文字。\n\n1. 列表第一项\n2. 列表第二项\n\n末尾保留。';
for (const key of ['Backspace', 'Delete']) test(`rendered text selection -> ${key} -> undo/redo -> saved reload`, async ({ page }) => {
  await page.locator('#editor').fill(text); await page.locator('#editor').press('Escape');
  const leaf = page.locator('p.markdown-leaf').filter({ hasText: '第一段' });
  await leaf.focus();
  await leaf.evaluate(el => {
    const node = el.firstChild!; const r = document.createRange(); r.setStart(node, 3); r.setEnd(node, 7);
    const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r);
  });
  await page.keyboard.press(key);
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const read = async () => (await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json()).value.active.content;
  await expect.poll(read).toBe(text.replace('要删除的', ''));
  await page.keyboard.press('Control+z'); await expect.poll(read).toBe(text);
  await page.keyboard.press('Control+y'); await expect.poll(read).toBe(text.replace('要删除的', ''));
  await page.reload(); await expect(page.locator('p.markdown-leaf').first()).toHaveText('第一段文字。');
});

test('cross-list selection deletes exact source range and preserves surrounding content', async ({ page }) => {
  await page.locator('#editor').fill(text); await page.locator('#editor').press('Escape');
  await page.locator('li .markdown-leaf').first().focus();
  await page.locator('.markdown-document').evaluate(el => {
    const leaves = el.querySelectorAll('li .markdown-leaf');
    const range = document.createRange(); range.setStart(leaves[0].firstChild!, 2); range.setEnd(leaves[1].firstChild!, 3);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  });
  await page.keyboard.press('Delete');
  const expected = text.slice(0, text.indexOf('列表第一项') + 2) + text.slice(text.indexOf('列表第二项') + 3);
  const read = async () => (await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json()).value.active.content;
  await expect.poll(read).toBe(expected);
  await page.keyboard.press('Control+z'); await expect.poll(read).toBe(text);
});

test('cut, paste and typing replace a rendered selection; native editor selection still deletes', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await page.locator('#editor').fill(text); await page.locator('#editor').press('Escape');
  const select = async () => {
    const leaf = page.locator('p.markdown-leaf').filter({ hasText: '第一段' });
    await leaf.focus(); await leaf.evaluate(el => { const r=document.createRange();r.setStart(el.firstChild!,3);r.setEnd(el.firstChild!,7);const s=window.getSelection()!;s.removeAllRanges();s.addRange(r); });
  };
  const read = async () => (await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json()).value.active.content;
  await select(); await page.keyboard.press('Control+x');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('要删除的');
  await expect.poll(read).toBe(text.replace('要删除的',''));
  await page.keyboard.press('Control+z');
  await select(); await page.evaluate(() => navigator.clipboard.writeText('替换')); await page.keyboard.press('Control+v');
  await expect.poll(read).toBe(text.replace('要删除的','替换'));
  await page.keyboard.press('Control+z');
  await select(); await page.keyboard.press('x'); await expect.poll(read).toBe(text.replace('要删除的','x'));
  await page.locator('#editor').evaluate((el:HTMLTextAreaElement) => el.setSelectionRange(3,4));
  await page.locator('#editor').press('Backspace'); await expect.poll(read).toBe(text.replace('要删除的',''));
});

test('mouse drag from a neighboring rendered leaf while editing retains the selection and deletes', async ({ page }) => {
  await page.locator('#editor').fill(text); await page.locator('#editor').press('Escape');
  await page.locator('p.markdown-leaf').filter({ hasText: '第一段' }).click();
  const item=page.locator('li .markdown-leaf').first(); const box=(await item.boundingBox())!;
  await page.mouse.move(box.x+3,box.y+10); await page.mouse.down();
  await page.mouse.move(box.x+55,box.y+10,{steps:8}); await page.mouse.up();
  expect(await page.evaluate(() => window.getSelection()!.toString().length)).toBeGreaterThan(0);
  await page.keyboard.press('Backspace'); await expect(page.locator('#save-label')).toHaveText('已保存');
  const boot=await (await page.request.post('/__test/data',{data:{type:'bootstrap'}})).json();
  expect(boot.value.active.content).not.toBe(text);
  await page.keyboard.press('Control+z'); await expect(page.locator('li .markdown-leaf').first()).toHaveText('列表第一项');
});

test('deleting an entire rendered paragraph leaves a caret for further typing', async ({ page }) => {
  await page.locator('#editor').fill(text); await page.locator('#editor').press('Escape');
  const leaf=page.locator('p.markdown-leaf').filter({hasText:'第一段'}); await leaf.focus();
  await leaf.evaluate(el => {const r=document.createRange();r.selectNodeContents(el);const s=window.getSelection()!;s.removeAllRanges();s.addRange(r);});
  await page.keyboard.press('Delete'); await expect(page.locator('#editor')).toBeFocused();
  await page.keyboard.type('替代段落');
  const expected=text.replace('第一段要删除的文字。','替代段落');
  await expect.poll(async () => (await (await page.request.post('/__test/data',{data:{type:'bootstrap'}})).json()).value.active.content).toBe(expected);
});
