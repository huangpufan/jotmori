import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.request.post('/__test/control', { data: { control: 'reset' } });
  await page.goto('/tests/ui.html'); await expect(page.locator('#save-label')).toHaveText('已保存');
});

const cases = [
  { name: 'plain', source: '普通段落正文。', selector: 'p', value: '普通段落正文。' },
  { name: 'ordered', source: '1. 第一项\n2. 第二项\n3. 第三项', selector: 'li:nth-child(2) .markdown-leaf', value: '第二项' },
  { name: 'bullet', source: '- 第一项\n- 第二项', selector: 'li:nth-child(2) .markdown-leaf', value: '第二项' },
  { name: 'nested', source: '1. 父项\n   - 子项甲\n   - 子项乙\n2. 另一父项', selector: 'ul li:nth-child(2) .markdown-leaf', value: '子项乙' },
  { name: 'loose', source: '1. 第一项\n\n2. 第二项\n\n3. 第三项', selector: 'li:nth-child(2) p', value: '第二项' },
  { name: 'multiline quote', source: '> 引用第一行\n> 引用第二行', selector: 'blockquote .markdown-leaf', value: '引用第一行' },
  { name: 'list continuation', source: '1. 第一行\n   第二行\n2. 下一项', selector: 'li .markdown-line', value: '第二行' },
  { name: 'list paragraphs', source: '1. 第一段\n\n   第二段\n\n2. 下一项', selector: 'li p .markdown-leaf, li p.markdown-leaf', value: '第二段' },
  { name: 'heading', source: '## 二级标题', selector: 'h2', value: '二级标题' },
  { name: 'quote', source: '> 引用正文。', selector: 'blockquote .markdown-leaf', value: '引用正文。' },
  { name: 'code', source: '```ts\nconst a = 1;\nconst b = 2;\n```', selector: 'pre code', value: 'const a = 1;\nconst b = 2;' },
  { name: 'table', source: '| 名称 | 状态 |\n| --- | --- |\n| 项目 | 完成 |', selector: 'td:nth-child(2) .markdown-leaf', value: '完成' },
  { name: 'wrapped list', source: '1. ' + '这是一段很长的列表正文。'.repeat(12) + '\n2. 下一项', selector: 'li:first-child .markdown-leaf', value: '这是一段很长的列表正文。'.repeat(12) },
];
for (const item of cases) test(`reading -> local ${item.name} -> Escape -> reload preserves structure, geometry and source`, async ({ page }) => {
  const text = '# 状态机检查\n\n' + item.source + '\n\n末尾锚点。';
  const editor = page.locator('#editor'); await editor.fill(text); await editor.press('Escape');
  // Select by the block's actual content rather than relying on blank-space token indices.
  const leaf = page.locator(item.selector).filter({ hasText: item.name === 'table' ? '完成' : item.value.split('\n')[0] }).first();
  await expect(leaf).toBeVisible();
  await leaf.scrollIntoViewIfNeeded();
  const before = (await leaf.boundingBox())!;
  const tail = page.locator('.markdown-block p').filter({ hasText: '末尾锚点。' });
  const tailBefore = (await tail.boundingBox())!;
  await leaf.click({ position: { x: Math.min(25, before.width / 2), y: 8 } });
  await expect(editor).toBeFocused(); await expect(editor).toHaveValue(item.value);
  const active = (await editor.boundingBox())!;
  expect(Math.abs(active.x - before.x)).toBeLessThan(1);
  expect(Math.abs(active.width - before.width)).toBeLessThan(1);
  const tailActive = (await tail.boundingBox())!;
  expect(Math.abs(tailActive.y - tailBefore.y)).toBeLessThan(1);
  await editor.press('Escape');
  const restored = (await leaf.boundingBox())!;
  expect(Math.abs(restored.x - before.x)).toBeLessThan(1);
  expect(Math.abs(restored.y - before.y)).toBeLessThan(1);
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const boot = await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json();
  expect(boot.value.active.content).toBe(text);
  await page.reload(); await expect(leaf).toBeVisible();
});

test('ordered item -> longer edit -> paragraph -> heading -> Escape -> undo -> redo -> cold reopen', async ({ page }) => {
  const original = '# 标题\n\n1. 项目甲\n2. 项目乙\n\n普通段落。';
  const editor = page.locator('#editor'); await editor.fill(original); await editor.press('Escape');
  await page.locator('li .markdown-leaf').nth(1).click();
  await editor.fill('较长的修改内容乙');
  await page.locator('p.markdown-leaf').filter({ hasText: '普通段落。' }).click();
  await expect(editor).toHaveValue('普通段落。');
  await editor.fill('普通段落修改。');
  await page.locator('.markdown-block h1').click(); await expect(editor).toHaveValue('标题');
  await editor.press('Escape');
  await page.keyboard.press('Control+z');
  await expect(page.locator('p.markdown-leaf')).toHaveText('普通段落。');
  await page.keyboard.press('Control+y');
  await expect(page.locator('p.markdown-leaf')).toHaveText('普通段落修改。');
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const expected = original.replace('项目乙', '较长的修改内容乙').replace('普通段落。', '普通段落修改。');
  const boot = await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json();
  expect(boot.value.active.content).toBe(expected);
  await page.reload();
  await expect(page.locator('li .markdown-leaf').nth(1)).toHaveText('较长的修改内容乙');
  await expect(page.locator('p.markdown-leaf')).toHaveText('普通段落修改。');
});

test('list IME -> commit -> switch -> paste -> undo preserves structural source', async ({ page, context }) => {
  const original = '1. 项目甲\n2. 项目乙\n\n普通段落。';
  const editor = page.locator('#editor'); await editor.fill(original); await editor.press('Escape');
  await page.locator('li .markdown-leaf').nth(1).click();
  await editor.evaluate((el: HTMLTextAreaElement) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.value = '项目乙zhong';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', isComposing: true }));
  });
  await expect(page.locator('li')).toHaveCount(2);
  await expect(page.locator('#save-label')).toHaveText('正在输入');
  await editor.evaluate((el: HTMLTextAreaElement) => {
    el.value = '项目乙中文'; el.setSelectionRange(5, 5);
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' }));
  });
  await page.locator('p.markdown-leaf').click();
  await expect(editor).toHaveValue('普通段落。');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText('新段落')); await editor.press('Control+a'); await editor.press('Control+v');
  // Ctrl+A explicitly selects the whole source; undo must recover the committed local IME edit.
  await page.keyboard.press('Control+z');
  await expect(page.locator('li .markdown-leaf').nth(1)).toHaveText('项目乙中文');
  await expect(page.locator('p.markdown-leaf')).toHaveText('普通段落。');
});

test('keyboard activation, read-only UI operations, note switch and reload keep the correct session', async ({ page }) => {
  const editor = page.locator('#editor'); await editor.fill('1. 甲\n2. 乙'); await editor.press('Escape');
  const item = page.locator('li .markdown-leaf').nth(1); await item.focus(); await item.press('Enter');
  await expect(editor).toHaveValue('乙'); await editor.fill('乙修改');
  await page.getByRole('button', { name: '新建便签', exact: true }).click();
  await expect(editor).toHaveValue(''); await editor.fill('另一篇');
  await editor.press('Control+p'); await page.getByRole('searchbox').fill('乙修改');
  await page.locator('.note-row').first().click();
  await expect(page.locator('li .markdown-leaf').nth(1)).toHaveText('乙修改');
  await page.reload(); await expect(page.locator('li .markdown-leaf').nth(1)).toHaveText('乙修改');
});
