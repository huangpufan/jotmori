import { expect, test, type Locator, type Page } from '@playwright/test';

import { buildPathologicalInput, pathological } from './fixtures/markdown-bench/pathological';

const paragraphs = Array.from({ length: 70 }, (_, i) => `第 ${i} 段，保留原文。`);
const target = '开头 **加粗文字** [链接](https://example.org) 后半段落点';
const source = [...paragraphs.slice(0, 52), target, ...paragraphs.slice(52)].join('\n\n');

async function open(page: Page, raw: string) {
  await page.request.post('/__test/control', { data: { control: 'reset' } });
  await page.goto('/tests/ui.html');
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const editor = page.locator('#editor');
  await editor.fill(raw);
  await editor.press('Escape');
  return editor;
}

async function clickBefore(page: Page, leaf: Locator, word: string) {
  await leaf.scrollIntoViewIfNeeded();
  const point = await leaf.evaluate((el, word) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const at = node.textContent!.indexOf(word);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 1);
      const doc = el.closest('.markdown-document')!;
      const bounds = doc.getBoundingClientRect();
      const line = range.getBoundingClientRect();
      if (line.top < bounds.top || line.bottom > bounds.bottom) doc.scrollTop += line.top - bounds.top - bounds.height / 2;
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width * .15, y: rect.top + rect.height / 2 };
    }
    throw new Error(`Missing text ${word}`);
  }, word);
  await page.mouse.click(point.x, point.y);
}

async function saved(page: Page, expected: string) {
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const result = await (await page.request.post('/__test/data', { data: { type: 'bootstrap' } })).json();
  expect(result.value.active.content).toBe(expected);
}

test('a character click in a scrolled formatted paragraph retains its exact source caret and viewport', async ({ page }) => {
  const editor = await open(page, source);
  const leaf = page.locator('p').filter({ hasText: '后半段落点' });
  await leaf.scrollIntoViewIfNeeded();
  const doc = page.locator('.markdown-document');
  const before = await doc.evaluate(el => el.scrollTop);
  await clickBefore(page, leaf, '落点');
  await expect(editor).toBeFocused();
  expect(await editor.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(target.indexOf('落点'));
  await page.keyboard.insertText('中');
  expect(Math.abs(await doc.evaluate(el => el.scrollTop) - before)).toBeLessThan(2);
  await saved(page, source.replace('落点', '中落点'));
});

test('Enter and Shift+Enter inside local editing insert actual newlines, preserve the caret and survive reopening', async ({ page }) => {
  const raw = '# 前文\n\n甲乙丙丁\n\n末尾';
  const editor = await open(page, raw);
  await clickBefore(page, page.locator('p').filter({ hasText: '甲乙丙丁' }), '丙');
  await page.keyboard.press('Enter');
  await expect(editor).toHaveValue('甲乙\n丙丁', {timeout: 1000});
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.insertText('新行');
  await expect(editor).toHaveValue('甲乙\n\n新行丙丁');
  await saved(page, raw.replace('甲乙丙丁', '甲乙\n\n新行丙丁'));
  await page.reload();
  await expect(page.locator('p').filter({ hasText: '新行丙丁' })).toHaveText('新行丙丁');
});

test('editing then clicking a later paragraph keeps scroll and caret on the destination', async ({ page }) => {
  const editor = await open(page, source);
  const first = page.locator('p').filter({ hasText: '第 60 段' });
  const next = page.locator('p').filter({ hasText: '第 61 段' });
  await clickBefore(page, first, '保留');
  await page.keyboard.insertText('新增');
  const doc = page.locator('.markdown-document');
  const before = await doc.evaluate(el => el.scrollTop);
  await clickBefore(page, next, '原文');
  await expect(editor).toHaveValue(paragraphs[61]);
  expect(await editor.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(paragraphs[61].indexOf('原文'));
  expect(Math.abs(await doc.evaluate(el => el.scrollTop) - before)).toBeLessThan(2);
  await page.keyboard.insertText('后');
  await saved(page, source.replace(paragraphs[60], paragraphs[60].replace('保留', '新增保留')).replace(paragraphs[61], paragraphs[61].replace('原文','后原文')));
});

test('typing and pressing Enter near the end of one tall block keep the edited line in view', async ({ page }) => {
  const lines = Array.from({length: 100}, (_, i) => `第${i}行文本`);
  const body = lines.join('\n');
  const editor = await open(page, '# 标题\n\n' + body);
  await clickBefore(page, page.locator('p.markdown-leaf'), '第90行');
  await expect(editor).toBeFocused();
  expect(await editor.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(body.indexOf('第90行'));
  const doc = page.locator('.markdown-document');
  const previous = await doc.evaluate(el => el.scrollTop);
  expect(previous).toBeGreaterThan(1500);
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('留在这里');
  const after = await doc.evaluate(el => el.scrollTop);
  expect(Math.abs(previous - after)).toBeLessThan(45);
  await saved(page, '# 标题\n\n' + body.replace('第90行', '\n留在这里第90行'));
});

test('clicking the first character inside formatting inserts inside the markers', async ({ page }) => {
  const raw = '标题\n====\n\n**加粗文字**结束';
  const editor = await open(page, raw);
  await clickBefore(page, page.locator('p.markdown-leaf'), '加粗');
  expect(await editor.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(2);
  await page.keyboard.insertText('首');
  await saved(page, raw.replace('加粗', '首加粗'));
});

test('Enter after switching from a paragraph to its blank line continues on that line', async ({ page }) => {
  const editor = await open(page, source);
  const leaf = page.locator('p').filter({ hasText: '第 60 段' });
  await clickBefore(page, leaf, '原文');
  const gap = page.locator('.markdown-block:has(#editor) + .markdown-block');
  await gap.click();
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('新行');
  await expect(editor).toHaveValue('\n新行');
  await saved(page, source.replace(paragraphs[60] + '\n\n', paragraphs[60] + '\n\n新行\n'));
});

test('Escape followed by Enter resumes editing at the previous exact position', async ({ page }) => {
  const editor = await open(page, source);
  await clickBefore(page, page.locator('p').filter({ hasText: '第 60 段' }), '原文');
  await editor.press('Escape');
  await page.keyboard.press('Enter');
  await expect(editor).toHaveValue(paragraphs[60]);
  expect(await editor.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(paragraphs[60].indexOf('原文'));
});

const inlineCases = [
  {name: 'link destination repeats the following text', inline: '[go](https://repeat.test/repeat)repeat', word: 'repeat', at: (s: string) => s.lastIndexOf('repeat')},
  {name: 'nested emphasis', inline: '**外层 _内层斜体_ 结尾**', word: '内层', at: (s: string) => s.indexOf('内层')},
  {name: 'escaped punctuation', inline: '起点\\*星号', word: '*星', at: (s: string) => s.indexOf('\\')},
  {name: 'code span', inline: '开头 `code word` 末尾', word: 'code', at: (s: string) => s.indexOf('code')},
  {name: 'entity and surrogate pair', inline: '苹果&#x1F34E;结尾', word: '结尾', at: (s: string) => s.indexOf('结尾')},
  {name: 'reference link', inline: '[标签][ref]ref', word: 'ref', at: (s: string) => s.lastIndexOf('ref')},
  {name: 'hard break', inline: '前半  \n后半', word: '后半', at: (s: string) => s.indexOf('后半')},
];

for (const entry of inlineCases) test(`inline source caret / ${entry.name}`, async ({page}) => {
  const raw = '# 标题\n\n' + entry.inline + '\n\n[ref]: https://example.org';
  const editor = await open(page, raw);
  await clickBefore(page, page.locator('p.markdown-leaf').first(), entry.word);
  const at = entry.at(entry.inline);
  expect(await editor.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(at);
  await page.keyboard.insertText('改');
  await saved(page, raw.replace(entry.inline, entry.inline.slice(0, at) + '改' + entry.inline.slice(at)));
  if (entry.name === 'escaped punctuation') {
    await editor.press('Escape');
    await expect(page.locator('p.markdown-leaf')).toHaveText('起点改*星号');
  }
});

test('an extra blank line between paragraphs remains visible after returning to reading and reloading', async ({page}) => {
  const raw = '# 标题\n\n甲段\n\n乙段';
  const editor = await open(page, raw);
  const tail = page.locator('p').filter({hasText:'乙段'});
  const before = (await tail.boundingBox())!.y;
  await clickBefore(page, page.locator('p').filter({hasText:'甲段'}), '段');
  await editor.press('End');
  await editor.press('Enter');
  await editor.press('Escape');
  await saved(page, raw.replace('甲段', '甲段\n'));
  expect((await tail.boundingBox())!.y - before).toBeGreaterThan(20);
  await page.reload();
  await expect(tail).toBeVisible();
  expect((await tail.boundingBox())!.y - before).toBeGreaterThan(20);
});

test('empty middle table cells keep the later cell mapped to its own source', async ({page}) => {
  const raw = '| A | B | C |\n|---|---|---|\n| 左 |  | 右侧 |';
  const editor = await open(page, raw);
  await page.locator('td').nth(1).click();
  await expect(editor).toHaveValue('', {timeout:1000});
  await page.keyboard.insertText('中间');
  await clickBefore(page, page.locator('td').nth(2), '侧');
  await page.keyboard.insertText('尾');
  await saved(page, raw.replace('|  | 右侧', '| 中间 | 右尾侧'));
});

for (const entry of [
  {name:'heading', part:'## 甲乙', selector:'h2'},
  {name:'nested list', part:'1. 外层\n   - 甲乙\n2. 邻项', selector:'ul .markdown-leaf', key:'Shift+Enter'},
  {name:'quote', part:'> 甲乙', selector:'blockquote .markdown-leaf', key:'Shift+Enter'},
  {name:'fenced code', part:'```txt\n甲乙\n```', selector:'pre code'},
  {name:'table cell', part:'|一|二|\n|---|---|\n|左|甲乙|', selector:'td:nth-child(2)'},
]) test(`${entry.key ?? 'Enter'} inside ${entry.name} writes the literal newline and is undoable after rendering`, async ({page}) => {
  const original = '# 前文\n\n' + entry.part + '\n\n末尾邻段';
  const editor = await open(page, original);
  await clickBefore(page,page.locator(entry.selector),'乙');
  await page.keyboard.press(entry.key ?? 'Enter');
  await expect(editor).toHaveValue('甲\n乙');
  await editor.press('Escape');
  const next = original.replace('甲乙','甲\n乙');
  await saved(page,next);
  await page.keyboard.press('Control+z');
  await saved(page,original);
  await page.keyboard.press('Control+y');
  await saved(page,next);
  await page.reload();
  await expect(page.getByText('末尾邻段', {exact:true})).toBeVisible();
  await page.keyboard.press('Control+a');
  await expect(editor).toHaveValue(next);
});

test('a final Enter remains visible on reload and keyboard editing resumes on that empty line', async ({page}) => {
  const raw = '# 标题\n\n末段甲乙';
  const editor = await open(page,raw);
  const append = page.getByRole('button',{name:'在文末输入'});
  const before = (await append.boundingBox())!.y;
  await clickBefore(page,page.locator('p.markdown-leaf'),'乙');
  await editor.press('End');
  await editor.press('Enter');
  await editor.press('Escape');
  await saved(page,raw+'\n');
  expect((await append.boundingBox())!.y - before).toBeGreaterThan(20);
  await page.reload();
  await expect(append).toBeVisible();
  expect((await append.boundingBox())!.y - before).toBeGreaterThan(20);
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('下一行');
  await saved(page,raw+'\n下一行');
});

test('pastes a deeply nested list, edits its literal preview and reopens the saved note', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const spec = pathological.classes.find(c => c.kind === 'stepped-list')!;
  const text = buildPathologicalInput(spec, spec.large_n);
  const input = await open(page, 'prior');
  await page.locator('.markdown-leaf').first().click();
  await input.press('Control+a');
  await page.evaluate(md => navigator.clipboard.writeText(md), text);
  await input.press('Control+v');
  await input.press('Escape');
  const literal = page.locator('pre.markdown-leaf');
  await expect(literal).toHaveCount(1);
  expect(await literal.textContent()).toBe(text);
  await literal.click({ position: { x: 4, y: 4 } });
  await input.press('Control+Home');
  await page.keyboard.insertText('!');
  await saved(page, '!' + text);
  await page.reload();
  expect(await literal.textContent()).toBe('!' + text);
});
