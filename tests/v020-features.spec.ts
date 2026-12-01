import { test, expect, type Page } from '@playwright/test';

const control = async (page: Page, control: string) => {
  const result = await page.request.post('/__test/control', { data: { control } });
  expect(result.ok()).toBeTruthy();
};

const saved = (page: Page) => expect(page.locator('#save-status')).toHaveAttribute('data-save-state', 'saved');

const menu = async (page: Page, id: string) => {
  await page.locator('#more').click();
  await page.locator(`#menu ${id}`).click();
};

test.beforeEach(async ({ page }) => {
  await control(page, 'reset');
  await page.goto('/tests/ui.html');
  await expect(page.locator('#editor')).toBeEnabled();
  await saved(page);
});

test('GFM task toggle in reading view and Ctrl+H Find & Replace with single-step undo', async ({ page }) => {
  const editor = page.locator('#editor');
  const initial = '# 清单\n\n- [ ] 核对发票\n- [x] 已归档\n\n```ts\nconst x = 1;\n```';
  await editor.fill(initial);
  await saved(page);
  // Switch into rendered reading mode if currently in source mode
  if (await editor.isVisible()) {
    await page.locator('#mode-toggle').click();
  }
  await expect(page.locator('#mode-toggle')).toHaveText('阅读');
  // Click the unchecked GFM checkbox in reading view
  const checkbox = page.locator('.markdown-document input[type="checkbox"]').first();
  await expect(checkbox).not.toBeChecked();
  const rect = (await checkbox.boundingBox())!;
  await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await expect(editor).toHaveValue(initial.replace('- [ ] 核对发票', '- [x] 核对发票'));
  await saved(page);
  // Single-step undo reverts checkbox toggle cleanly
  await page.keyboard.press('Control+z');
  await expect(editor).toHaveValue(initial);
  await saved(page);

  // Open Find & Replace via Ctrl+H and replace 发票 -> 单据
  await page.keyboard.press('Control+h');
  const findBar = page.locator('.jot-find-bar');
  await expect(findBar).toBeVisible();
  await findBar.getByLabel('查找', { exact: true }).fill('发票');
  await findBar.getByLabel('替换为', { exact: true }).fill('单据');
  await expect(findBar.locator('output')).toHaveText('1 / 1');
  await findBar.getByRole('button', { name: '替换', exact: true }).click();
  await expect(editor).toHaveValue(initial.replace('发票', '单据'));
  await saved(page);
  // Close find bar and undo replacement in one step
  await page.keyboard.press('Escape');
  await expect(findBar).toBeHidden();
  await page.keyboard.press('Control+z');
  await expect(editor).toHaveValue(initial);
  await saved(page);
});

test('Star, #tag filtering, Ctrl+P exact snippet jump, and Find Deleted Sentence recovery', async ({ page }) => {
  const editor = page.locator('#editor');
  const original = '# 项目交接 #工作\n\n旧合同编号9988已作废，请改用新条款。\n\n普通正文内容。';
  await editor.fill(original);
  await saved(page);
  // Star this note
  await page.locator('#star').click();
  await expect(page.locator('#star')).toHaveAttribute('aria-pressed', 'true');

  // Switch to a new note so the original gets a 'switch' snapshot preserving the sentence
  await page.locator('#new').click();
  await expect(editor).toHaveValue('');
  await editor.fill('# 杂记 #生活\n\n周末采购清单。');
  await saved(page);

  // Open Ctrl+P, filter by #工作 and starred, then jump back to original
  await page.keyboard.press('Control+p');
  await expect(page.locator('#panel')).toBeVisible();
  await page.locator('#filter-starred').click();
  await expect(page.locator('.note-row')).toHaveCount(1);
  await expect(page.locator('.note-row').first()).toContainText('项目交接');
  await page.locator('#filter-starred').click();
  await page.locator('#tag-strip button').filter({ hasText: '#工作' }).click();
  await expect(page.locator('.note-row')).toHaveCount(1);
  await page.locator('#search').fill('新条款');
  await expect(page.locator('.note-row')).toHaveCount(1);
  await page.locator('#search').press('Enter');
  await expect(page.locator('#panel')).toBeHidden();
  await expect(editor).toHaveValue(original);

  // Switch to Source mode to rewrite the body (removing the distinctive sentence)
  if (!(await editor.isVisible())) {
    await page.locator('#mode-toggle').click();
  }
  const edited = '# 项目交接 #工作\n\n请改用新条款。\n\n普通正文内容。';
  await editor.fill(edited);
  await saved(page);
  await page.locator('#new').click();
  await expect(editor).toHaveValue('');

  // Search for the deleted sentence -> 0 live hits -> click "Search history versions"
  await page.keyboard.press('Control+p');
  await page.locator('#search').fill('旧合同编号9988');
  await expect(page.locator('#note-list')).toContainText('到版本历史中查找');
  await page.locator('#note-list button').filter({ hasText: '到版本历史中查找' }).click();
  await expect(page.locator('.history-hit')).toHaveCount(1);
  await expect(page.locator('.history-hit').first()).toContainText('旧合同编号9988');
  // Restore deleted sentence's version as a new note
  await page.locator('.history-hit button').filter({ hasText: '恢复为新便签' }).click();
  await expect(page.locator('#panel')).toBeHidden();
  await expect(editor).toHaveValue(original);
  await saved(page);
});

test('Version History Diff view and Restore as New Note preserve original', async ({ page }) => {
  const editor = page.locator('#editor');
  await editor.fill('第一行保留\n第二行旧内容\n第三行保留');
  await saved(page);
  // Switch away and back to guarantee a clean snapshot
  await page.locator('#new').click();
  await expect(editor).toHaveValue('');
  await page.keyboard.press('Control+p');
  await page.locator('.note-row').filter({ hasText: '第一行保留' }).click();
  await expect(editor).toHaveValue('第一行保留\n第二行旧内容\n第三行保留');

  await editor.fill('第一行保留\n第二行新内容\n第三行保留\n第四行新增');
  await saved(page);
  await menu(page, '#history');
  await expect(page.locator('.version-row').nth(1)).toBeVisible();
  // Select the older snapshot (index 1, after the just-created history snapshot at index 0)
  await page.locator('.version-row').nth(1).click();
  await expect(page.locator('#version-preview')).toHaveValue('第一行保留\n第二行旧内容\n第三行保留');
  await page.locator('#history-diff-tab').click();
  await expect(page.locator('#version-diff')).toBeVisible();
  await expect(page.locator('#version-diff .diff-line.delete')).toContainText('第二行旧内容');
  await expect(page.locator('#version-diff .diff-line.insert').first()).toContainText('第二行新内容');

  // Restore as new note
  await page.locator('#restore-version-new').click();
  await expect(page.locator('#panel')).toBeHidden();
  await expect(editor).toHaveValue('第一行保留\n第二行旧内容\n第三行保留');
});

test('Command Palette, Bilingual zh-CN/en-US toggle, Font Zoom, and safe Trash Purge', async ({ page }) => {
  const editor = page.locator('#editor');
  await editor.fill('测试命令面板与国际化');
  await saved(page);

  // Command palette via Ctrl+Shift+P
  await page.keyboard.press('Control+Shift+P');
  const palette = page.locator('dialog.panel[open]').filter({ hasText: '命令面板' });
  await expect(palette).toBeVisible();
  await palette.locator('input').fill('settings');
  await palette.locator('button').filter({ hasText: '打开设置' }).first().click();
  await expect(page.locator('#panel')).toBeVisible();

  // Switch locale to en-US and verify UI updates immediately and persists across reload
  await page.locator('input[name="locale"][value="en-US"]').check();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
  await expect(page.locator('#new')).toHaveAttribute('aria-label', 'New note');
  await page.locator('#panel-close').click();
  await expect(page.locator('#save-label')).toHaveText('Saved');

  // Font zoom via Ctrl+= and Ctrl+0
  await page.keyboard.press('Control+=');
  await expect.poll(() =>
    page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--editor-font-size').trim())
  ).toBe('17px');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
  await expect.poll(() =>
    page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--editor-font-size').trim())
  ).toBe('17px');
  await page.keyboard.press('Control+0');
  await expect.poll(() =>
    page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--editor-font-size').trim())
  ).toBe('16px');

  // Switch back to zh-CN
  await menu(page, '#settings');
  await page.locator('input[name="locale"][value="zh-CN"]').check();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await page.locator('#panel-close').click();

  // Delete note to Trash, then verify Empty Trash cancel preserves and confirm permanently purges
  await menu(page, '#delete');
  await saved(page);
  await menu(page, '#trash');
  await expect(page.locator('.note-row')).toHaveCount(1);
  await page.locator('#empty-trash').click();
  await expect(page.locator('#panel-notice')).toBeVisible();
  await page.locator('#panel-notice button').filter({ hasText: '取消' }).click();
  await expect(page.locator('.note-row')).toHaveCount(1);
  await page.locator('#empty-trash').click();
  await page.locator('#panel-notice button.danger').click();
  await expect(page.locator('.note-row')).toHaveCount(0);
});

test('Zero horizontal overflow at 300x320 minimum viewport across editor, Find/Replace, Search, Command Palette, and Settings', async ({ page }) => {
  await page.setViewportSize({ width: 300, height: 320 });
  const editor = page.locator('#editor');
  await editor.fill('# 紧凑视口测试 #标签\n\n- [ ] 待办任务\n\n```js\nconsole.log("ok");\n```');
  await saved(page);

  const checkNoOverflow = async (label: string) => {
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(metrics.scrollWidth, `${label} horizontal overflow`).toBeLessThanOrEqual(metrics.clientWidth + 1);
  };

  await checkNoOverflow('editor');
  await page.keyboard.press('Control+h');
  await expect(page.locator('.jot-find-bar')).toBeVisible();
  await checkNoOverflow('find-replace');
  await page.keyboard.press('Escape');

  await page.keyboard.press('Control+p');
  await expect(page.locator('#panel')).toBeVisible();
  await checkNoOverflow('search-panel');
  await page.locator('#panel-close').click();

  await page.keyboard.press('Control+Shift+P');
  await expect(page.locator('dialog.panel[open]').filter({ hasText: '命令面板' })).toBeVisible();
  await checkNoOverflow('command-palette');
  await page.keyboard.press('Escape');

  await menu(page, '#settings');
  await expect(page.locator('#panel')).toBeVisible();
  await checkNoOverflow('settings-panel');
});

test('shortcut capture owns its chord, and recall closes the command palette', async ({ page }) => {
  await menu(page, '#settings');
  const record = page.locator('#shortcut-record');
  await record.click();
  await record.click();
  await expect(page.locator('#shortcut-input')).toBeEditable();
  await record.click();
  await page.keyboard.press('Control+Shift+P');
  await expect(page.locator('#shortcut-input')).toHaveValue('Ctrl+Shift+P');
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await page.keyboard.press('Control+n');
  await expect(page.locator('#panel')).toBeVisible();
  await page.locator('#panel-close').click();
  await page.keyboard.press('Control+Shift+P');
  await page.keyboard.press('Control+p');
  await expect(page.getByRole('combobox')).toBeFocused();
  await page.evaluate(() => (window as any).__test.emit('focus-editor', 1));
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.locator('#editor')).toBeFocused();
});

test('emptying filtered Trash confirms and removes the full set', async ({ page }) => {
  for (const title of ['shown', 'other']) {
    await page.locator('#editor').fill(title);
    await saved(page);
    await menu(page, '#delete');
    await expect(page.locator('#editor')).toHaveValue('');
  }
  await menu(page, '#trash');
  await page.locator('#search').fill('shown');
  await expect(page.locator('.note-row')).toHaveCount(1);
  await page.locator('#empty-trash').click();
  await expect(page.locator('#panel-notice')).toContainText('（2）');
  await page.locator('#panel-notice button.danger').click();
  await expect(page.locator('.note-row')).toHaveCount(0);
  await page.locator('#search').fill('');
  await expect(page.locator('#empty-trash')).toBeHidden();
  const trash = await page.request.post('/__test/data', { data: { type: 'list_notes', deleted: true, query: '' } });
  expect((await trash.json()).value).toEqual([]);
});

test('Escape in the editor dismisses Find and keeps the same editing surface and selection', async ({ page }) => {
  const editor = page.locator('#editor');
  await editor.fill('first line\nsecond line');
  await saved(page);
  await editor.press('Control+f');
  await expect(page.locator('.jot-find-bar')).toBeVisible();
  await editor.focus();
  await editor.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(6, 10));
  await page.keyboard.press('Escape');
  await expect(page.locator('.jot-find-bar')).toBeHidden();
  await expect(editor).toBeFocused();
  expect(await editor.evaluate((input: HTMLTextAreaElement) => [input.selectionStart, input.selectionEnd])).toEqual([6, 10]);
});

test('command palette backdrop click returns focus without starting a window drag', async ({ page }) => {
  await page.keyboard.press('Control+Shift+P');
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toHaveCount(1);
  const box = await dialog.boundingBox();
  expect(box!.x).toBeGreaterThan(0);
  await page.mouse.click(box!.x / 2, box!.y + box!.height / 2);
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#editor')).toBeFocused();
  expect(await page.evaluate(() => (window as any).__test.actions)).not.toContain('drag');
});
