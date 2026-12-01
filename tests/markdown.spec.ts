import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.request.post('/__test/control', { data: { control: 'reset' } });
  await page.goto('/tests/ui.html');
  await expect(page.locator('#save-label')).toHaveText('已保存');
});

const source = '# 今日计划\n\n第一段 **重要** 内容。\n\n- 买花\n- 散步\n\n> 留一点空白\n\n```ts\nconst x = 1;\n```\n';

test('paste renders Markdown; editing one block preserves neighbors and exact saved source', async ({ page, context }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(text => navigator.clipboard.writeText(text), source);
  await page.locator('#editor').press('Control+v');
  await expect(page.locator('.markdown-block h1')).toHaveText('今日计划');
  await expect(page.locator('.markdown-block strong')).toHaveText('重要');
  await expect(page.locator('.markdown-block li')).toHaveCount(2);
  await expect(page.locator('.markdown-block blockquote')).toContainText('留一点空白');
  await expect(page.locator('.markdown-block pre')).toContainText('const x = 1;');
  await expect(page.locator('#editor')).toBeHidden();
  await page.locator('.markdown-block').filter({ hasText: '第一段' }).click();
  await expect(page.locator('#editor')).toHaveValue('第一段 **重要** 内容。');
  await expect(page.locator('.markdown-block h1')).toBeVisible();
  await page.locator('#editor').fill('第一段 **修改后的较长段落** 内容。');
  await page.locator('.markdown-block li').first().click();
  await expect(page.locator('#editor')).toHaveValue('买花');
  await page.locator('.markdown-block h1').click();
  await expect(page.locator('#editor')).toHaveValue('今日计划');
  await expect(page.locator('.markdown-block strong')).toHaveText('修改后的较长段落');
  await page.locator('#editor').press('Escape');
  await expect(page.locator('#editor')).toBeHidden();
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const boot = await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json();
  expect(boot.value.active.content).toBe(source.replace('重要', '修改后的较长段落'));
  await page.keyboard.press('Control+z');
  await expect(page.locator('.markdown-block strong')).toHaveText('重要');
  await page.keyboard.press('Control+y');
  await expect(page.locator('.markdown-block strong')).toHaveText('修改后的较长段落');
  await page.reload();
  await expect(page.locator('.markdown-block strong')).toHaveText('修改后的较长段落');
  const path = testInfo.config.metadata.updatePublicScreenshots
    ? 'artifacts/markdown-preview.png'
    : testInfo.outputPath('markdown-preview.png');
  await page.screenshot({ path });
});

test('whole-document selection, paste replacement and unsafe HTML', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.locator('#editor').fill(source);
  await page.locator('#editor').press('Escape');
  await page.keyboard.press('Control+a');
  await expect(page.locator('#editor')).toHaveValue(source);
  expect(await page.locator('#editor').evaluate((el: HTMLTextAreaElement) => el.selectionEnd - el.selectionStart)).toBe(source.length);
  await page.evaluate(() => navigator.clipboard.writeText('# 安全\n\n<script>window.__unsafe = true</script>\n\n[危险](javascript:alert(1))'));
  await page.keyboard.press('Control+v');
  await expect(page.locator('.markdown-block h1')).toHaveText('安全');
  await expect(page.locator('.markdown-block script')).toHaveCount(0);
  await expect(page.locator('.markdown-block a[href^="javascript:"]')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__unsafe)).toBeUndefined();
});

test('local Chinese composition keeps surrounding source and is one undo step', async ({ page }) => {
  const editor = page.locator('#editor');
  await editor.fill(source); await editor.press('Escape');
  await page.locator('.markdown-block').filter({ hasText: '第一段' }).click();
  await editor.evaluate((el: HTMLTextAreaElement) => {
    el.setSelectionRange(0, 0);
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.value = 'zhong' + el.value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', isComposing: true }));
  });
  await expect(page.locator('#save-label')).toHaveText('正在输入');
  await expect(page.locator('.markdown-block h1')).toBeVisible();
  await editor.evaluate((el: HTMLTextAreaElement) => {
    el.value = el.value.replace('zhong', '中文'); el.setSelectionRange(2, 2);
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' }));
  });
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const boot = await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json();
  expect(boot.value.active.content).toBe(source.replace('第一段', '中文第一段'));
  await editor.press('Control+z');
  await expect.poll(async () => (await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json()).value.active.content).toBe(source);
  await page.keyboard.press('Escape');
  await expect(page.locator('.markdown-block').filter({ hasText: '第一段' })).not.toContainText('中文');
});

test('reference definitions and tables retain their exact source when another block changes', async ({ page }) => {
  const text = '# 链接\n\n[站点][site]\n\n[site]: https://example.com\n\n| 项目 | 状态 |\n| --- | --- |\n| 粘贴 | 完成 |\n\n最后一段。';
  await page.locator('#editor').fill(text); await page.locator('#editor').press('Escape');
  await expect(page.locator('.markdown-block a')).toHaveAttribute('href', 'https://example.com');
  await expect(page.locator('.markdown-block td')).toHaveCount(2);
  await page.locator('.markdown-block').filter({ hasText: '最后一段' }).click();
  await expect(page.locator('#editor')).toHaveValue('最后一段。');
  await page.locator('#editor').fill('更新最后一段。');
  await page.locator('#editor').press('Escape');
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const boot = await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json();
  expect(boot.value.active.content).toBe(text.replace('最后一段。', '更新最后一段。'));
});

test('clicking rendered text enters at clicked position without dragging or a tall editor box', async ({ page }) => {
  const editor = page.locator('#editor');
  await editor.fill('# 标题\n\n这是一段可以直接点击编辑的文字。');
  await editor.press('Escape');
  const paragraph = page.locator('.markdown-block p');
  const box = (await paragraph.boundingBox())!;
  await page.evaluate(() => { (window as any).__test.actions = []; });
  await paragraph.click({ position: { x: box.width - 2, y: box.height / 2 } });
  expect(await page.evaluate(() => (window as any).__test.actions)).not.toContain('drag');
  await expect(editor).toBeFocused();
  expect(await editor.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBeGreaterThan(5);
  expect((await editor.boundingBox())!.height).toBeLessThan(45);
});

test('editing and Escape preserve horizontal layout and scroll without a visible append prompt', async ({ page }) => {
  const editor = page.locator('#editor');
  await editor.fill('# 标题\n\n' + Array.from({ length: 35 }, (_, i) => `段落${i}：这是用于检查切换位置的正文。`).join('\n\n'));
  await editor.press('Escape');
  await expect(page.getByText('继续书写…', { exact: true })).toHaveCount(0);
  const target = page.locator('.markdown-block p').nth(15);
  await target.scrollIntoViewIfNeeded();
  const before = (await target.boundingBox())!;
  const scroll = await page.locator('.markdown-document').evaluate(el => el.scrollTop);
  await target.click({ position: { x: 100, y: 10 } });
  const editing = (await editor.boundingBox())!;
  expect(editing.x).toBeCloseTo(before.x, 0);
  expect(editing.width).toBeCloseTo(before.width, 0);
  expect(await page.locator('.markdown-document').evaluate(el => el.scrollTop)).toBeCloseTo(scroll, 0);
  await editor.press('Escape');
  const after = (await target.boundingBox())!;
  expect(after.x).toBeCloseTo(before.x, 0);
  expect(after.width).toBeCloseTo(before.width, 0);
  expect(await page.locator('.markdown-document').evaluate(el => el.scrollTop)).toBeCloseTo(scroll, 0);
});

test('ordered list item editing preserves list structure and every untouched paragraph', async ({ page }) => {
  const editor = page.locator('#editor');
  await editor.fill('开头段落。\n\n1. 第一项内容。\n2. 第二项内容。\n3. 第三项内容。\n\n末尾段落。');
  await editor.press('Escape');
  const rows = page.locator('.markdown-block li');
  const before = await rows.evaluateAll(els => els.map(el => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }));
  await rows.nth(1).click();
  await expect(rows).toHaveCount(3);
  await expect(editor).toHaveValue('第二项内容。');
  expect(await rows.evaluateAll(els => els.map(el => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }))).toEqual(before);
  await editor.press('Escape');
  expect(await rows.evaluateAll(els => els.map(el => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }))).toEqual(before);
});
