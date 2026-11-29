import { expect, test, type Page } from '@playwright/test';

const top = '上方起点甲乙丙';
const bottom = '下方终点戊己庚';
const raw = `# 标题\n\n${top}\n\n中间 **加粗** 和 [链接](https://example.org)\n\n${bottom}\n\n尾声`;
const selected = '甲乙丙\n\n中间 加粗 和 链接\n\n下方终点';
type Point = {x: number; y: number};

async function open(page: Page, body: string) {
  await page.request.post('/__test/control', { data: { control: 'reset' } });
  await page.goto('/tests/ui.html');
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const editor = page.locator('#editor');
  await editor.fill(body);
  await editor.press('Escape');
  await expect(page.locator('#save-label')).toHaveText('已保存');
}

async function point(page: Page, text: string, offset: number): Promise<Point> {
  const leaf = page.getByText(text, {exact: true}).first();
  return leaf.evaluate((el, offset) => {
    const range = document.createRange();
    range.setStart(el.firstChild!, offset);
    range.setEnd(el.firstChild!, offset + 1);
    const r = range.getBoundingClientRect();
    return {x: r.left + r.width * .1, y: r.top + r.height / 2};
  }, offset);
}

async function drag(page: Page, start: Point, end: Point) {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, {steps: 18});
  await page.mouse.up();
}

async function clipboard(page: Page, expected: string) {
  await page.evaluate(() => navigator.clipboard.writeText('等待本次复制'));
  await page.keyboard.press('Control+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), {timeout: 1000}).toBe(expected);
}

for (const direction of ['backward', 'forward'] as const) {
  for (const active of ['reading', 'start', 'middle', 'end', 'local', 'leaf'] as const) {
    test(`drag/copy ${direction} from ${active}`, async ({ page, context }) => {
      await context.grantPermissions(['clipboard-read','clipboard-write']);
      await open(page, raw);
      await page.evaluate(() => navigator.clipboard.writeText('旧剪贴板'));
      const single = active === 'local' || active === 'leaf';
      const lo = await point(page, top, single ? 1 : 4);
      const hi = single ? await point(page, top, 5) : await point(page, bottom, 4);
      const [start, end] = direction === 'backward' ? [hi, lo] : [lo, hi];
      if (active === 'middle') await page.getByText('加粗', {exact:true}).click();
      else if (active !== 'reading' && active !== 'leaf') {
        const focus = active === 'end' ? end : start;
        await page.mouse.click(focus.x, focus.y);
        await expect(page.locator('#editor')).toBeFocused();
      }
      await drag(page, start, end);
      const expected = single ? top.slice(1, 5) : selected;
      await clipboard(page, expected);
      await clipboard(page, expected);
      expect(await page.evaluate(() => (window as any).__test.actions)).not.toContain('drag');
      const boot = await (await page.request.post('/__test/data', {data:{type:'bootstrap'}})).json();
      expect(boot.value.active.content).toBe(raw);
    });
  }
}

test('reverse drag across an unsaved length change, copy, replace, undo and reload', async ({page, context}) => {
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await open(page, raw);
  await page.getByText('加粗', {exact:true}).click();
  await page.locator('#editor').fill('中间 **刚修改的加粗文字**');
  const hi = await point(page, bottom, 4), lo = await point(page, top, 4);
  await drag(page, hi, lo);
  await clipboard(page, '甲乙丙\n\n中间 刚修改的加粗文字\n\n下方终点');
  expect(await page.evaluate(() => window.getSelection()?.direction)).toBe('backward');
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('保留');
  const stored = async () => (await (await page.request.post('/__test/data', {data:{type:'bootstrap'}})).json()).value.active.content;
  await expect.poll(stored).toBe('# 标题\n\n上方起点\n保留戊己庚\n\n尾声');
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  const edited = raw.replace('中间 **加粗** 和 [链接](https://example.org)', '中间 **刚修改的加粗文字**');
  await expect.poll(stored).toBe(edited);
  await page.reload();
  await expect(page.getByText('刚修改的加粗文字', {exact:true})).toBeVisible();
});

for (const direction of ['backward','forward'] as const) test(`cross-viewport ${direction} drag keeps its anchor while edge scrolling`, async ({page,context}) => {
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  const rows = Array.from({length:45}, (_,i) => `行${String(i).padStart(2,'0')} 甲乙丙丁`);
  await open(page, '# 标题\n\n' + rows.join('\n\n'));
  const from = direction === 'backward' ? 25 : 12;
  const to = direction === 'backward' ? 12 : 25;
  const doc = page.locator('.markdown-document');
  await page.getByText(rows[from], {exact:true}).scrollIntoViewIfNeeded();
  const start = await point(page, rows[from], 4);
  await page.mouse.click(start.x, start.y);
  await page.mouse.down();
  const box = (await doc.boundingBox())!;
  // Hold the pointer inside the edge until the destination comes into view.
  await page.mouse.move(start.x, direction === 'backward' ? box.y + 2 : box.y + box.height - 2, {steps:12});
  await page.waitForFunction(({body, top, bottom}) => {
    const el = [...document.querySelectorAll('.markdown-leaf')].find(el => el.textContent === body);
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.top > top && rect.bottom < bottom;
  }, {body: rows[to], top:box.y+18,bottom:box.y+box.height-18}, {timeout:3000});
  // Move away from the scrolling edge before measuring a character's screen coordinate.
  await page.mouse.move(start.x, box.y + box.height / 2);
  const end = await point(page, rows[to], 4);
  await page.mouse.move(end.x,end.y);
  await page.mouse.up();
  await clipboard(page, [rows[12].slice(4), ...rows.slice(13,25), rows[25].slice(0,4)].join('\n\n'));
});

test('reverse drag from a link across list and code copies the selected displayed characters', async ({page, context}) => {
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  const body = '# 标题\n\n- 甲乙丙丁\n\n```js\ncode();\n```\n\n[下方终点](https://example.org)';
  await open(page,body);
  const start = await point(page,'下方终点',3), end = await point(page,'甲乙丙丁',2);
  await drag(page, start,end);
  await page.evaluate(() => navigator.clipboard.writeText('等待本次复制'));
  await page.keyboard.press('Control+c');
  const actual = await page.evaluate(() => navigator.clipboard.readText());
  expect(actual.split(/\n+/)).toEqual(['丙丁','code();','下方终']);
  expect(page.url()).toMatch(/\/tests\/ui\.html$/);
  const boot = await (await page.request.post('/__test/data',{data:{type:'bootstrap'}})).json();
  expect(boot.value.active.content).toBe(body);
});

test('after copying a backward selection, clicking its endpoint places a caret and the very next Enter inserts a newline', async ({page,context}) => {
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await open(page,raw);
  const start = await point(page,bottom,4), end = await point(page,top,4);
  await page.mouse.click(start.x,start.y);
  await drag(page,start,end);
  await clipboard(page,selected);
  await page.mouse.click(end.x,end.y);
  const editor = page.locator('#editor');
  await expect(editor).toBeFocused({timeout:1000});
  expect(await editor.evaluate(el=>(el as HTMLTextAreaElement).selectionStart)).toBe(4);
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('换行');
  const expected = raw.replace(top,top.slice(0,4)+'\n换行'+top.slice(4));
  await expect.poll(async()=>(await (await page.request.post('/__test/data',{data:{type:'bootstrap'}})).json()).value.active.content).toBe(expected);
  await page.reload();
  await expect(page.getByText('上方起点\n换行甲乙丙',{exact:true})).toBeVisible();
});
