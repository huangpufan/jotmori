import { test, expect, type Page, type TestInfo } from '@playwright/test';
const screenshotPath = (info: TestInfo, name: string) =>
  info.config.metadata.updatePublicScreenshots ? `artifacts/${name}` : info.outputPath(name);

const control = async (page: Page, control: string) => {
  const result = await page.request.post('/__test/control', { data: { control } }); expect(result.ok()).toBeTruthy();
};
const saved = (page: Page) => expect(page.locator('#save-label')).toHaveText('已保存');
const emit = (page: Page, event: string, payload?: unknown) => page.evaluate(({ event, payload }) => (window as any).__test.emit(event, payload), { event, payload });
const menu = async (page: Page, item: string) => { await page.getByRole('button', { name: '更多', exact: true }).click(); await page.locator('#menu').getByRole('menuitem', { name: item, exact: true }).click(); };
test.beforeEach(async ({ page }) => {
  await control(page, 'reset'); await page.goto('/tests/ui.html'); await expect(page.getByRole('textbox', { name: '便签正文', exact: true })).toBeEnabled(); await saved(page);
});

test('Chinese paste, independent undo, switch, hide, cursor, and restart', async ({ page, context }) => {
  const editor = page.getByRole('textbox', { name: '便签正文', exact: true });
  await editor.fill('周三的想法\n把复杂的事情写简单。'); await saved(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText('\n中文粘贴：买花、散步、早点休息。'));
  await editor.press('Control+End'); await editor.press('Control+v');
  const text = '周三的想法\n把复杂的事情写简单。\n中文粘贴：买花、散步、早点休息。'; await expect(editor).toHaveValue(text); await saved(page);
  await page.getByRole('button', { name: '新建便签', exact: true }).click(); await expect(editor).toHaveValue(''); await editor.fill('另一篇便签'); await saved(page);
  await editor.press('Control+p'); await page.getByRole('searchbox').fill('复杂'); await page.locator('.note-row').first().click();
  await expect(editor).toHaveValue(text);
  await editor.press('Control+z'); await expect(editor).toHaveValue('周三的想法\n把复杂的事情写简单。');
  await editor.press('Control+Shift+z'); await expect(editor).toHaveValue(text); await saved(page);
  await page.getByRole('button', { name: '隐藏到托盘' }).click(); await expect.poll(() => page.evaluate(() => (window as any).__test.hidden)).toBe(true);
  await emit(page, 'focus-editor'); await expect(editor).toBeFocused(); await editor.press('Control+z'); await expect(editor).toHaveValue('周三的想法\n把复杂的事情写简单。');
  await editor.press('Control+y'); await expect(editor).toHaveValue(text); await saved(page);
  await editor.evaluate((el: HTMLTextAreaElement) => { el.setSelectionRange(2, 5); el.dispatchEvent(new Event('select')); });
  await menu(page, '退出 Jotmori'); await expect.poll(() => page.evaluate(() => (window as any).__test.quit)).toBe(true);
  await control(page, 'restart'); await page.reload(); await expect(editor).toHaveValue(text); await saved(page);
  await expect.poll(() => editor.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([2, 5]);
});

test('delete to recycle bin, restore, preview history, and restore as an undoable revision', async ({ page }, testInfo) => {
  const editor = page.locator('#editor');
  await editor.fill('第一版\n最初的想法'); await saved(page);
  await expect.poll(() => page.evaluate(() => (window as any).__test.requests.filter((r: any) => r.type === 'snapshot' && r.reason === 'idle').length)).toBe(1);
  await editor.fill('第二版\n补充后的想法'); await saved(page);
  await menu(page, '版本历史');
  await page.locator('.version-row').filter({ hasText: '第一版' }).click(); await expect(page.getByRole('textbox', { name: '版本预览', exact: true })).toHaveValue('第一版\n最初的想法');
  await page.screenshot({ path: screenshotPath(testInfo, 'history.png') });
  await page.getByRole('button', { name: '恢复这个版本', exact: true }).click(); await expect(editor).toHaveValue('第一版\n最初的想法'); await saved(page);
  await editor.press('Control+z'); await expect(editor).toHaveValue('第二版\n补充后的想法'); await saved(page);
  await menu(page, '删除这篇便签'); await expect(editor).toHaveValue('');
  await menu(page, '回收站'); await page.locator('.note-row').filter({ hasText: '第二版' }).click(); await expect(editor).toHaveValue('第二版\n补充后的想法');
  await menu(page, '版本历史'); await expect(page.locator('.version-row').filter({ hasText: '第一版' }).first()).toBeVisible();
});

test('a real SQLite write failure stays visible, preserves text, blocks switching and exit, and retries', async ({ page }) => {
  const editor = page.locator('#editor'); await editor.fill('已保存的正文'); await saved(page);
  await control(page, 'fail_content'); await editor.fill('仍在编辑器里的中文');
  await expect(page.locator('#save-label')).toHaveText('未保存 · 重试');
  await page.getByRole('button', { name: '隐藏到托盘' }).click(); await expect(page.locator('#notice')).toContainText('无法隐藏');
  expect(await page.evaluate(() => (window as any).__test.hidden)).toBe(false);
  await page.getByRole('button', { name: '新建便签', exact: true }).click(); await expect(editor).toHaveValue('仍在编辑器里的中文');
  await emit(page, 'lifecycle-request', 'quit'); await expect(page.locator('#notice')).toContainText('无法退出');
  expect(await page.evaluate(() => (window as any).__test.quit)).toBe(false);
  await control(page, 'recover'); await page.locator('#save-status').click(); await saved(page); await expect(editor).toHaveValue('仍在编辑器里的中文');
  await menu(page, '退出 Jotmori'); await expect.poll(() => page.evaluate(() => (window as any).__test.quit)).toBe(true);
  await control(page, 'restart'); await page.reload(); await expect(editor).toHaveValue('仍在编辑器里的中文');
});

test('snapshot failure blocks closing even when the current body was committed', async ({ page }) => {
  await control(page, 'fail_versions'); await page.locator('#editor').fill('正文已落盘，版本暂时不能写'); await saved(page);
  await page.getByRole('button', { name: '隐藏到托盘' }).click();
  await expect(page.locator('#save-label')).toHaveText('版本未保存 · 重试'); expect(await page.evaluate(() => (window as any).__test.hidden)).toBe(false);
  await control(page, 'recover'); await page.locator('#save-status').click(); await saved(page);
  await page.getByRole('button', { name: '隐藏到托盘' }).click(); await expect.poll(() => page.evaluate(() => (window as any).__test.hidden)).toBe(true);
});

test('composition events produce one undo step and do not save unfinished IME text', async ({ page }) => {
  const editor = page.locator('#editor'); await editor.fill('前文'); await saved(page);
  await editor.evaluate((el: HTMLTextAreaElement) => {
    el.setSelectionRange(2, 2); el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.value = '前文zhong'; el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', isComposing: true }));
  });
  await expect(page.locator('#save-label')).toHaveText('正在输入');
  expect(await page.evaluate(() => (window as any).__test.requests.some((r: any) => r.type === 'save_note' && r.content.includes('zhong')))).toBe(false);
  await editor.evaluate((el: HTMLTextAreaElement) => {
    el.value = '前文中文'; el.setSelectionRange(4, 4); el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' }));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '中文' }));
  });
  await saved(page); await expect(editor).toHaveValue('前文中文');
  await editor.press('Control+z'); await expect(editor).toHaveValue('前文');
  await editor.press('Control+y'); await expect(editor).toHaveValue('前文中文');
});

test('rapid typing reaches the database and save acknowledgements do not move the caret', async ({ page }) => {
  const editor = page.locator('#editor');
  await editor.pressSequentially('abcdefghijklmnopqrstuvwxyz0123456789'); await saved(page);
  await editor.evaluate((el: HTMLTextAreaElement) => { el.setSelectionRange(5, 8); el.dispatchEvent(new Event('select')); });
  await expect.poll(() => editor.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([5, 8]);
  const boot = await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json();
  expect(boot.value.active.content).toBe('abcdefghijklmnopqrstuvwxyz0123456789');
});

test('light, dark, system appearance, keyboard navigation, and minimum window size', async ({ page }, testInfo) => {
  const editor = page.locator('#editor'); await editor.fill('留一点空白\n\n今天只记三件事：\n把想法写下来。\n出门走一走。\n给明天留一点期待。'); await saved(page);
  await page.getByRole('button', { name: '置顶', exact: true }).click(); await expect(page.locator('#pin')).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: screenshotPath(testInfo, 'light.png') });
  await menu(page, '设置'); await page.getByLabel('深色', { exact: true }).check();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark'); await page.screenshot({ path: screenshotPath(testInfo, 'settings-dark.png') });
  await page.getByRole('button', { name: '返回便签' }).click(); await page.screenshot({ path: screenshotPath(testInfo, 'dark.png') });
  await menu(page, '设置'); await page.getByLabel('跟随系统', { exact: true }).check(); await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light'); await page.emulateMedia({ colorScheme: 'dark' }); await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(page.getByText('登录 Windows 后随手记留在托盘，不打开窗口。')).toBeVisible();
  await expect(page.getByLabel('开机时自动启动', { exact: true })).not.toBeChecked();
  await page.getByLabel('开机时自动启动', { exact: true }).check();
  await expect.poll(() => page.evaluate(() => (window as any).__test.autostart)).toBe(true);
  await page.getByLabel('全局呼出快捷键', { exact: true }).fill('Ctrl+Alt+X'); await page.getByRole('button', { name: '应用', exact: true }).click(); await expect(page.locator('#shortcut-result')).toContainText('原有快捷键仍然保留');
  await page.getByLabel('全局呼出快捷键', { exact: true }).fill('Ctrl+Shift+J'); await page.getByRole('button', { name: '应用', exact: true }).click(); await expect(page.locator('#shortcut-result')).toHaveText('已启用 Ctrl+Shift+J');
  await page.keyboard.press('Escape'); await expect(editor).toBeFocused();
  await page.setViewportSize({ width: 300, height: 320 }); await editor.press('Control+p');
  await expect(page.getByRole('searchbox')).toBeFocused(); await page.keyboard.press('Escape'); await expect(editor).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: screenshotPath(testInfo, 'minimum-size.png') });
});

test('a quit request arriving during a note switch runs after that switch finishes', async ({ page }) => {
  await page.locator('#editor').fill('切换前必须保存'); await saved(page);
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  await page.route('**/__test/data', async route => {
    if (first && route.request().postDataJSON()?.type === 'save_selection') { first = false; entered(); await gate; }
    await route.continue();
  });
  await page.getByRole('button', { name: '新建便签', exact: true }).click(); await waiting;
  await emit(page, 'lifecycle-request', 'quit'); release();
  await expect.poll(() => page.evaluate(() => (window as any).__test.quit)).toBe(true);
  const boot = await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json();
  expect(boot.value.active.content).toBe(''); expect(boot.value.notes.some((note: any) => note.title === '切换前必须保存')).toBe(true);
});

test('chrome and buttons drag the window; the editor and a still click do not', async ({ page }) => {
  const actions = () => page.evaluate(() => (window as any).__test.actions as string[]);
  const reset = () => page.evaluate(() => { (window as any).__test.actions = []; });
  const drag = async (locator: ReturnType<typeof page.locator>, distance = 16) => {
    const box = await locator.boundingBox();
    expect(box).toBeTruthy();
    const x = box!.x + Math.min(12, box!.width / 2);
    const y = box!.y + Math.min(12, box!.height / 2);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + distance, y);
    await page.mouse.up();
  };

  await reset();
  await drag(page.locator('#drag'));
  await expect.poll(async () => (await actions()).includes('drag')).toBe(true);

  await reset();
  await page.getByRole('button', { name: '置顶', exact: true }).click();
  await expect(page.locator('#pin')).toHaveAttribute('aria-pressed', 'true');
  expect(await actions()).not.toContain('drag');

  await reset();
  await drag(page.locator('#pin'));
  await expect.poll(async () => (await actions()).includes('drag')).toBe(true);
  await expect(page.locator('#pin')).toHaveAttribute('aria-pressed', 'true');

  await reset();
  await drag(page.locator('#count'));
  await expect.poll(async () => (await actions()).includes('drag')).toBe(true);

  await reset();
  await drag(page.locator('#editor'), 40);
  expect(await actions()).not.toContain('drag');

  // Windows can take ownership of pointerup once start_dragging enters its move loop.
  await page.locator('#pin').evaluate(button => {
    for (const [type, clientX] of [['pointerdown', 0], ['pointermove', 18]] as const) {
      button.dispatchEvent(new PointerEvent(type, { bubbles: true, buttons: 1, clientX }));
    }
  });
  await page.locator('#pin').click();
  await expect(page.locator('#pin')).toHaveAttribute('aria-pressed', 'false');
});

test('list deletion keeps current note, supports restore and last-note deletion', async ({ page }) => {
  const editor = page.locator('#editor');
  await editor.fill('旧便签'); await saved(page);
  await page.getByRole('button', { name: '新建便签', exact: true }).click();
  await editor.fill('当前便签'); await saved(page);
  await editor.press('Control+p');
  await page.getByRole('button', { name: '删除便签：旧便签', exact: true }).click();
  await expect(page.locator('.note-row')).toHaveCount(1);
  await expect(editor).toHaveValue('当前便签');
  await expect(page.locator('#panel-notice')).toContainText('回收站');
  await page.getByRole('button', { name: '返回便签', exact: true }).click();
  await menu(page, '回收站');
  await page.locator('.note-row').filter({ hasText: '旧便签' }).click();
  await expect(editor).toHaveValue('旧便签');
  await editor.press('Control+p');
  await page.getByRole('searchbox').fill('旧便签');
  await page.getByRole('button', { name: '删除便签：旧便签', exact: true }).click();
  await expect(page.locator('.note-row')).toHaveCount(0);
  await page.getByRole('searchbox').fill('');
  await page.getByRole('button', { name: '删除便签：当前便签', exact: true }).click();
  await expect(page.locator('.note-row')).toHaveCount(1);
  await expect(page.locator('.note-row')).toContainText('未命名');
  await expect(editor).toHaveValue('');
});
