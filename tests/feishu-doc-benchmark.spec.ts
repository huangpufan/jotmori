import { expect, test, type Locator, type Page } from '@playwright/test';
import type { Note } from '../src/types';

declare const process: { env: Record<string, string | undefined> };
const seeds = (process.env.JOTMORI_FEISHU_SEEDS ?? '1709,4211,8077').split(',').map(Number);
const doc = (page: Page) => page.locator('.markdown-document');
const field = (page: Page) => page.locator('#editor');
const status = (page: Page) => page.locator('#save-status');
const press = (page: Page, key: string) => page.keyboard.press(key);
const note = (body: string) => '# 前文\n\n' + body + '\n\n后文';
test.use({ permissions: ['clipboard-read', 'clipboard-write'], actionTimeout: 2500 });
const check = expect.configure({ timeout: 1800 });

async function stored(page: Page): Promise<Note> {
  const reply = await page.request.post('/__test/data', { data: { type: 'bootstrap' } });
  const result = await reply.json();
  expect(result.ok).toBe(true);
  return result.value.active;
}

async function openNote(page: Page, content: string, selection = 0) {
  const reset = await page.request.post('/__test/control', { data: { control: 'reset' } });
  expect((await reset.json()).ok).toBe(true);
  const { id, revision } = await stored(page);
  const saved = await page.request.post('/__test/data', { data: {
    type: 'save_note', id, revision: revision + 1, content, selection_start: selection, selection_end: selection,
  } });
  expect((await saved.json()).value.committed).toBe(true);
  await page.goto('/tests/ui.html');
  await expect(doc(page)).toBeFocused();
  await expect(doc(page)).toHaveAttribute('data-mode', 'reading');
  return revision + 1;
}

async function saved(page: Page, expected: string, revision?: number) {
  await check(status(page)).toHaveAttribute('data-save-state', 'saved');
  const actual = await stored(page);
  expect(actual.content).toBe(expected);
  if (revision !== undefined) expect(actual.revision).toBe(revision);
}

async function local(page: Page, target: Locator) {
  await target.click();
  await check(doc(page)).toHaveAttribute('data-mode', 'local');
  await check(field(page)).toBeFocused();
}

async function selectText(page: Page, part: string, select = false) {
  await field(page).evaluate((el: HTMLTextAreaElement, { part, select }) => {
    const at = el.value.indexOf(part);
    if (at < 0) throw Error('Missing selection target ' + part);
    el.setSelectionRange(at, select ? at + part.length : at);
  }, { part, select });
}

async function paste(page: Page, text: string) {
  await page.evaluate(text => navigator.clipboard.writeText(text), text);
  await press(page, 'Control+v');
}

async function undo(page: Page, expected: string) {
  await press(page, 'Control+z');
  await saved(page, expected);
}

const formats = [['Control+b', '**'], ['Control+i', '*'], ['Control+e', '`'], ['Control+Shift+x', '~~']];

test.describe('D1 块边界与结构化排版', () => {
  for (const [name, marker, continuation] of [
    ['bullet', '- ', '- '], ['ordered', '1. ', '2. '], ['task', '- [x] ', '- [ ] '], ['quote', '> ', '> '],
  ]) {
    test('split ' + name + ' mid-line', async ({ page }) => {
      const original = note(marker + 'foo bar');
      await openNote(page, original);
      await local(page, doc(page).getByText('foo bar', { exact: true }));
      await selectText(page, 'ar');
      await press(page, 'Enter');
      await check(field(page)).toBeFocused();
      await page.keyboard.insertText('中');
      await saved(page, note(marker + 'foo b\n' + continuation + '中ar'));
      await press(page, 'Escape');
      if (name === 'quote') await check(doc(page).locator('blockquote')).toContainText('中ar');
      else await check(doc(page).locator('li')).toHaveCount(2);
    });
  }
  for (const [name, marker] of [['bullet', '- '], ['task', '- [x] '], ['heading', '## '], ['quote', '> ']]) {
    test('backspace unwraps first ' + name, async ({ page }) => {
      const original = note(marker + '正文');
      await openNote(page, original);
      await local(page, doc(page).getByText('正文', { exact: true }));
      await press(page, 'Home');
      await press(page, 'Backspace');
      await check(field(page)).toBeFocused();
      await saved(page, note('正文'));
      await page.keyboard.insertText('首');
      await saved(page, note('首正文'));
    });
  }

  for (const [name, parent, prefix] of [
    ['bullet', '- 上项', '- '], ['ordered', '1. 上项', '2. '],
    ['nested', '- 父项\n  - 上项', '  - '], ['task', '- [ ] 上项', '- [x] '],
  ]) {
    test('indent and outdent ' + name + ' with live caret', async ({ page }) => {
      const original = note(parent + '\n' + prefix + '甲乙');
      await openNote(page, original);
      await local(page, doc(page).getByText('甲乙', { exact: true }));
      await selectText(page, '乙');
      await press(page, 'Tab');
      await check(field(page)).toBeFocused();
      await page.keyboard.insertText('中');
      await check(status(page)).toHaveAttribute('data-save-state', 'saved');
      const indented = (await stored(page)).content;
      const targetLine = indented.split('\n').find(line => line.includes('甲中乙')) ?? '';
      if (name === 'ordered') expect(targetLine).toBe('   1. 甲中乙');
      else expect(targetLine.trimStart()).toBe(prefix.trimStart() + '甲中乙');
      const indentation = targetLine.length - targetLine.trimStart().length;
      expect(indentation).toBeGreaterThan(prefix.length - prefix.trimStart().length);
      expect(indented).toBe(note(parent + '\n' + targetLine));
      await press(page, 'Escape');
      const nested = doc(page).getByText('上项', { exact: true }).locator('xpath=ancestor::li[1]')
        .locator(name === 'ordered' ? ':scope > ol > li' : ':scope > ul > li').filter({ hasText: '甲中乙' });
      await check(nested).toBeVisible();
      await local(page, doc(page).getByText('甲中乙', { exact: true }));
      await selectText(page, '乙');
      await press(page, 'Shift+Tab');
      await check(field(page)).toBeFocused();
      await page.keyboard.insertText('回');
      await saved(page, original.replace('甲乙', '甲中回乙'));
    });
  }

  for (const [key, marker] of formats) {
    test(key + ' toggles selection in local prose', async ({ page }) => {
      const original = note('甲中文😀乙');
      await openNote(page, original);
      await local(page, doc(page).getByText('甲中文😀乙'));
      await selectText(page, '中文😀', true);
      await press(page, key);
      await saved(page, original.replace('中文😀', marker + '中文😀' + marker));
      await press(page, key);
      await saved(page, original);
      await check(field(page)).toBeFocused();
      await page.keyboard.insertText('改');
      await saved(page, note('甲改乙'));
    });
  }
  test('nested emphasis and link destination', async ({ page }) => {
    const original = note('左 中文😀 右');
    await openNote(page, original);
    await local(page, doc(page).getByText('左 中文😀 右'));
    await selectText(page, '中文😀', true);
    await press(page, 'Control+b');
    await press(page, 'Control+i');
    await saved(page, note('左 ***中文😀*** 右'));
    await press(page, 'Escape');
    await check(doc(page).locator('em strong,strong em')).toHaveText('中文😀');
    await local(page, doc(page).getByText('中文😀', { exact: true }));
    await selectText(page, '中文😀', true);
    await press(page, 'Control+k');
    await page.keyboard.insertText('https://example.org/');
    await saved(page, note('左 ***[中文😀](https://example.org/)*** 右'));
    await press(page, 'Escape');
    await check(doc(page).getByRole('link', { name: '中文😀' })).toHaveAttribute('href', 'https://example.org/');
  });
  for (const [key, neighbor] of [['ArrowUp', '前文'], ['ArrowDown', '后文']]) {
    test(key + ' traverses local block boundary', async ({ page }) => {
      const original = note('正文');
      await openNote(page, original);
      await local(page, doc(page).getByText('正文'));
      await press(page, key === 'ArrowUp' ? 'Home' : 'End');
      await press(page, key);
      await page.keyboard.insertText('X');
      await check(status(page)).toHaveAttribute('data-save-state', 'saved');
      const rows = (await stored(page)).content.split('\n');
      expect(rows[0]).toMatch(/^# /);
      const row = rows[key === 'ArrowUp' ? 0 : 4];
      expect(row).toContain('X');
      expect(row.replace('X', '')).toBe((key === 'ArrowUp' ? '# ' : '') + neighbor);
      expect(rows.join('\n').replace('X', '')).toBe(original);
    });
  }
});

const blocks = '\n\n## 粘贴标题\n\n- 粘贴条目\n\n```txt\ncode A\n```\n\n| 甲 | 乙 |\n|---|---|\n| 左 | 右 |\n\n';

test.describe('D2 剪贴板与外部粘贴韧性', () => {
  for (const mode of ['paragraph', 'list', 'reading']) {
    test('multi-block paste at ' + mode + ' caret and single undo', async ({ page }) => {
      const original = note((mode === 'list' ? '- ' : '') + '左界右界');
      const at = original.indexOf('右界');
      await openNote(page, original, at);
      if (mode !== 'reading') {
        await local(page, doc(page).getByText('左界右界'));
        await selectText(page, '右界');
      }
      await paste(page, blocks);
      await saved(page, original.slice(0, at) + blocks + original.slice(at));
      await frames(page);
      const rendered = await doc(page).evaluate(el => {
        const texts = (selector: string) => [...el.querySelectorAll<HTMLElement>(selector)]
          .filter(node => node.getClientRects().length).map(node => node.innerText.trim());
        return { headings: texts('h2'), items: texts('li'), code: texts('pre code'), cells: texts('td') };
      });
      expect.soft(rendered.headings).toContain('粘贴标题');
      expect.soft(rendered.items).toContain('粘贴条目');
      expect.soft(rendered.code).toEqual(['code A']);
      expect.soft(rendered.cells).toEqual(['左', '右']);
      await undo(page, original);
      await check(doc(page).locator('table')).toHaveCount(0);
    });
  }
  const edges = [
    ['mixed endings', '甲\r\n乙\r丙\n丁'],
    ['unfinished fence', '```ts\n甲😀\n末行'],
    ['invisible and graphemes', '零\u200b宽😀👨‍👩‍👧‍👦中'],
    ['large note', Array.from({ length: 512 }, (_, i) => '段' + i + ' 中文😀'.repeat(12)).join('\n\n')],
    ['HTML sanitization', '<img alt="图" onerror="">\n\n<script type="application/json">{}</script>\n\n[x](javascript:)'],
  ];
  for (const [name, payload] of edges) {
    test('external paste ' + name + ' round trip', async ({ page }) => {
      const original = note('在此');
      await openNote(page, original);
      await local(page, doc(page).getByText('在此'));
      await press(page, 'End');
      await paste(page, '\n\n' + payload);
      const expected = original.replace('在此', '在此\n\n' + payload.replace(/\r\n?/g, '\n'));
      await saved(page, expected);
      await press(page, 'Escape');
      if (name === 'HTML sanitization') {
        await check(doc(page).getByText('x', { exact: true })).toBeVisible();
        await check(doc(page).locator('script,[onerror],a[href^="javascript:" i]')).toHaveCount(0);
      }
      if (name === 'unfinished fence') await check(doc(page).locator('pre code')).toContainText('末行');
      if (name === 'large note') await check(doc(page).locator('p').filter({ hasText: /^段511 / })).toHaveCount(1);
      await undo(page, original);
    });
  }
  test('two clipboard formats preserve plain fallback', async ({ page }) => {
    const original = note('甲乙');
    await openNote(page, original);
    await local(page, doc(page).getByText('甲乙'));
    await selectText(page, '乙');
    await page.evaluate(() => navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob(['<p><b>外部</b>😀</p>'], { type: 'text/html' }),
      'text/plain': new Blob(['外部😀'], { type: 'text/plain' }),
    })]));
    await press(page, 'Control+v');
    await saved(page, note('甲外部😀乙'));
    await undo(page, original);
  });
  test('cross-block copy and paste preserves visible lines', async ({ page }) => {
    const original = '# 复制\n\n**第一行**\n\n*第二行*\n\n落点';
    await openNote(page, original);
    await doc(page).evaluate(el => {
      const first = el.querySelector('strong')!.firstChild!, last = el.querySelector('em')!.firstChild!;
      getSelection()!.setBaseAndExtent(first, 0, last, last.textContent!.length);
    });
    const selected = await page.evaluate(() => getSelection()!.toString());
    await press(page, 'Control+c');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(selected);
    expect(copied).toMatch(/^第一行\n+第二行$/);
    await local(page, doc(page).getByText('落点'));
    await press(page, 'End');
    await press(page, 'Control+v');
    await saved(page, original + copied);
    await page.reload();
    await check(doc(page)).toBeFocused();
    await press(page, 'Control+a');
    await check(field(page)).toHaveValue(original + copied);
  });
});

const geometryTargets = [
  ...Array.from({ length: 6 }, (_, i) => ['h' + (i + 1), '#'.repeat(i + 1) + ' 标题' + (i + 1)]),
  ['p', '普通段落'], ['ul > li', '- 无序项'], ['ol > li', '1. 有序项'],
  ['ul ul > li', '- 父项\n  - 子项'], ['li:has(input)', '- [x] 任务'],
  ['blockquote', '> 引用'], ['pre code', '```js\nconst a = 1\n```'],
  ['table td', '| 左 | 右 |\n|---|---|\n| 单元 | 值 |'],
];
const targetText = ['标题1', '标题2', '标题3', '标题4', '标题5', '标题6', '普通段落', '无序项',
  '有序项', '子项', '任务', '引用', 'const a = 1', '单元'];
const frames = (page: Page) => page.evaluate(() => new Promise<void>(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

async function geometry(page: Page) {
  await frames(page);
  return doc(page).evaluate(el => {
    const viewport = el.getBoundingClientRect();
    const textarea = el.querySelector('textarea')!.getBoundingClientRect();
    return { scroll: el.scrollTop, overflow: el.scrollWidth - el.clientWidth,
      fieldInside: textarea.top >= viewport.top - 1 && textarea.bottom <= viewport.bottom + 1 &&
        textarea.left >= viewport.left - 1 && textarea.right <= viewport.right + 1 };
  });
}

async function structure(page: Page, label: string) {
  // Keep every structural element, including siblings inside the same list/table.
  // Mask the edited leaf only: its displayed text becomes a textarea.
  return doc(page).evaluate((el, label) => {
    const blocks = [...el.querySelectorAll('.markdown-block')].map(block => {
      const clone = block.cloneNode(true) as HTMLElement;
      for (const leaf of clone.querySelectorAll('.markdown-leaf')) {
        if (leaf.querySelector('textarea') || leaf.textContent?.trim() === label) leaf.textContent = 'EDIT';
      }
      return [...clone.querySelectorAll('h1,h2,h3,h4,h5,h6,p,ul,ol,li,blockquote,pre,table,tr,th,td,input')]
        .map(node => [node.tagName, node.textContent?.trim(), node instanceof HTMLInputElement ? node.checked : null]);
    });
    return blocks;
  }, label);
}

test.describe('D3 零跳动排版与几何稳定性', () => {
  for (const width of [320, 440, 960]) {
    test('all block transitions at ' + width + 'px', async ({ page }) => {
      await page.setViewportSize({ width, height: 560 });
      // Paragraph separators keep neighboring Markdown lists independent.
      const source = ('序言\n\n').repeat(18) + geometryTargets.map(([, md]) => md).join('\n\n隔段\n\n')
        + ('\n\n附录').repeat(18);
      const revision = await openNote(page, source);
      for (const [index, [selector]] of geometryTargets.entries()) {
        const label = targetText[index];
        await test.step(label, async () => {
          const target = doc(page).getByText(label, { exact: true });
          expect(await target.evaluate((el, selector) => !!el.closest(selector), selector)).toBe(true);
          await target.evaluate(el => el.scrollIntoView({ block: 'center' }));
          const before = await geometry(page);
          const tree = await structure(page, label);
          await local(page, target);
          const during = await geometry(page);
          expect.soft(during.fieldInside, label + ' textarea inside viewport').toBe(true);
          expect.soft(await structure(page, label), label + ' local siblings').toEqual(tree);
          await press(page, 'Escape');
          await check(doc(page)).toHaveAttribute('data-mode', 'reading');
          const after = await geometry(page);
          expect.soft(Math.max(before.overflow, during.overflow, after.overflow), label + ' overflow').toBeLessThanOrEqual(1);
          expect.soft(Math.max(Math.abs(during.scroll - before.scroll), Math.abs(after.scroll - during.scroll),
            Math.abs(after.scroll - before.scroll)), label + ' scroll jump').toBeLessThanOrEqual(4);
          expect.soft(await structure(page, label), label + ' reading siblings').toEqual(tree);
        });
      }
      await saved(page, source, revision);
    });
  }
});

const imeCases = [
  ['paragraph', '甲乙'], ['list', '- 甲乙'], ['quote', '> 甲乙'],
  ['code', '```txt\n甲乙\n```'], ['cell', '| 栏 |\n|---|\n| 甲乙 |'],
];
const preedit = (ime: import('@playwright/test').CDPSession, text: string) =>
  ime.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });

test.describe('D4 中文输入法与多字节字符无损', () => {
  for (const [kind, body] of imeCases) {
    test(kind + ' composition cancel, guarded keys, commit and undo', async ({ page, context }) => {
      const original = note(body);
      const rev = await openNote(page, original);
      await local(page, doc(page).getByText('甲乙', { exact: true }));
      await selectText(page, '乙');
      const ime = await context.newCDPSession(page);
      await preedit(ime, 'zhong');
      await check(status(page)).toHaveAttribute('data-save-state', 'composing');
      await check(field(page)).toHaveValue('甲zhong乙');
      expect(await stored(page)).toMatchObject({ content: original, revision: rev });
      await preedit(ime, '');
      await saved(page, original, rev);
      await check(field(page)).toHaveValue('甲乙');
      await preedit(ime, 'zhong');
      // The OS owns candidate-window defaults. Probe app handlers separately on
      // a genuine CDP composition, including events that lack isComposing.
      for (const key of ['b', 'Enter', 'Tab', 'Escape']) {
        const allowed = await field(page).evaluate((el, key) => el.dispatchEvent(new KeyboardEvent('keydown', {
          key, ctrlKey: key === 'b', bubbles: true, cancelable: true,
        })), key);
        expect(allowed, key).toBe(true);
        await check(field(page)).toBeFocused();
        await check(field(page)).toHaveValue('甲zhong乙');
      }
      await ime.send('Input.insertText', { text: '中😀' });
      await saved(page, original.replace('甲乙', '甲中😀乙'), rev + 1);
      await undo(page, original);
      expect((await stored(page)).revision).toBe(rev + 2);
    });
  }
  test('click another block during live preedit keeps committed text and history', async ({ page, context }) => {
    const original = note('甲乙');
    const rev = await openNote(page, original);
    await local(page, doc(page).getByText('甲乙'));
    await press(page, 'End');
    const ime = await context.newCDPSession(page);
    await preedit(ime, 'yi');
    await ime.send('Input.insertText', { text: '已' });
    const committed = note('甲乙已');
    await saved(page, committed, rev + 1);
    await preedit(ime, '拟');
    await doc(page).getByText('后文', { exact: true }).click();
    await check(status(page)).toHaveAttribute('data-save-state', 'saved');
    const afterBlur = await stored(page);
    const acceptedPreedit = afterBlur.content === note('甲乙已拟');
    expect([committed, note('甲乙已拟')]).toContain(afterBlur.content);
    expect(afterBlur.revision).toBe(rev + (acceptedPreedit ? 2 : 1));
    await check(field(page)).toBeFocused();
    await check(field(page)).toHaveValue('后文');
    await press(page, 'End');
    await page.keyboard.insertText('续');
    await saved(page, afterBlur.content + '续');
    await undo(page, afterBlur.content);
    if (acceptedPreedit) await undo(page, committed);
    await undo(page, original);
  });

  for (const key of ['Backspace', 'Delete']) {
    test(key + ' treats emoji sequence as one grapheme', async ({ page }) => {
      const family = '👨‍👩‍👧‍👦';
      const original = note('甲😀' + family + '乙');
      await openNote(page, original);
      // Click the left edge of the glyph immediately after the intended caret.
      const target = doc(page).getByText('甲😀' + family + '乙', { exact: true });
      const point = await target.evaluate((el, key) => {
        const text = el.firstChild!;
        const at = key === 'Backspace' ? text.textContent!.indexOf('乙') : '甲😀'.length;
        const range = new Range();
        range.setStart(text, at);
        range.setEnd(text, key === 'Backspace' ? at + 1 : text.textContent!.indexOf('乙'));
        const box = range.getBoundingClientRect();
        return { x: box.left + 0.25, y: box.top + box.height / 2 };
      }, key);
      await page.mouse.click(point.x, point.y);
      await check(field(page)).toBeFocused();
      await press(page, key);
      await saved(page, note('甲😀乙'));
      await undo(page, original);
      await press(page, 'Control+y');
      await saved(page, note('甲😀乙'));
      await press(page, 'Escape');
      await local(page, doc(page).getByText('甲😀乙'));
      await selectText(page, '甲😀', true);
      await press(page, 'Control+b');
      await saved(page, note('**甲😀**乙'));
    });
  }
});

test.describe('D5 表格与代码块深度编辑', () => {
  test('write empty cell, clear neighbor, reload intact grid', async ({ page }) => {
    const head = '|A|B|C|\n|---|---|---|\n';
    const original = note(head + '|左||旧值|');
    await openNote(page, original);
    const cells = doc(page).locator('td .markdown-leaf');
    await local(page, cells.nth(1));
    await check(field(page)).toHaveValue('');
    await page.keyboard.insertText('中文😀');
    await saved(page, note(head + '|左|中文😀|旧值|'));
    await local(page, cells.nth(2));
    await selectText(page, '旧值', true);
    await press(page, 'Backspace');
    const expected = note(head + '|左|中文😀||');
    await saved(page, expected);
    await press(page, 'Escape');
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await check(doc(page).locator('tr')).toHaveCount(2);
      await check(doc(page).locator('th')).toHaveText(['A', 'B', 'C']);
      await check(doc(page).locator('td')).toHaveText(['左', '中文😀', '']);
      await saved(page, expected);
    }
  });

  test('empty language fence, multiline edit, literal backticks and copy', async ({ page }) => {
    const original = note('```ts\n```');
    await openNote(page, original);
    const code = doc(page).locator('pre code'), copy = doc(page).locator('pre button.code-copy');
    async function copied(expected: string) {
      await page.evaluate(() => navigator.clipboard.writeText('old clipboard'));
      await check(copy).toHaveAttribute('data-lang', 'ts');
      await copy.click();
      await check.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
    }
    await copied('');
    await local(page, code);
    await page.keyboard.insertText('const x = `中`;');
    await press(page, 'Enter');
    await paste(page, '// ``` stays literal\nuse(x)');
    const body = 'const x = `中`;\n// ``` stays literal\nuse(x)';
    const expected = note('```ts\n' + body + '\n```');
    await saved(page, expected);
    await press(page, 'Escape');
    await copied(body);
    await page.reload();
    await copied(body);
    await saved(page, expected);
  });
});

const rich = [
  '# 会记', '甲段😀', '乙段中文', '- 父项\n  - 同级\n  - 子项', '- [ ] 待办',
  '> 引用内容', '```txt\n代码行\n```', '|A|B|\n|---|---|\n|单元|保留|', '查找词', '尾段',
].join('\n\n');

function randomFor(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % limit;
  };
}

test.describe('D6 端到端状态机', () => {
  for (const seed of seeds) {
    test('seed ' + seed, async ({ page, context }) => {
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', line => { if (line.type() === 'error') errors.push(line.text()); });
      // Like w2a's adapter route, use the real App. Expose only a read-only
      // snapshot, so every step can observe full text without moving the caret.
      await page.route('**/tests/ui-adapter.ts*', async route => {
        const response = await route.fetch();
        const source = await response.text(), entry = 'new App(bridge);';
        expect(source.split(entry)).toHaveLength(2);
        await route.fulfill({ response, body: source.replace(entry,
          'const benchApp = new App(bridge); Object.defineProperty(window, "feishuText", {get: () => benchApp.markdown.text});') });
      });
      await openNote(page, rich);
      const initial = await stored(page);
      const text = () => page.evaluate(() => (window as Window & { feishuText?: string }).feishuText);
      let current = rich;
      const ime = await context.newCDPSession(page);
      const random = randomFor(seed);
      let count = 0;
      async function verify() {
        const view = await text();
        expect(view).toBe(current);
        await check(doc(page)).toHaveAttribute('data-mode', /^(reading|local|source)$/);
        expect(await doc(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        await check(status(page)).toHaveAttribute('data-save-state', 'saved');
        expect(await stored(page)).toMatchObject({ id: initial.id, content: current });
        expect(errors).toEqual([]);
      }
      async function step(name: string, run: () => Promise<unknown>, expected = current) {
        await test.step(++count + ' ' + name, async () => {
          await run();
          current = expected;
          await verify();
        });
      }
      await verify();
      const key = (name: string, expected = current) => step(name, () => press(page, name), expected);
      async function click(label: string) {
        if (await doc(page).getAttribute('data-mode') !== 'reading') await key('Escape');
        await step('click ' + label, () => local(page, doc(page).locator('.markdown-leaf').filter({ hasText: label }).last()));
      }
      const add = (s: string) => step('type ' + s, () => page.keyboard.insertText(s), current.replace(anchor, anchor + s));
      // The anchor survives edits to its right. Vary the structure receiving
      // edits as well as packet order. History and SQLite persist across packets.
      const anchor = ['甲段😀', '乙段中文', '子项', '引用内容', '代码行', '单元'][random(6)];
      async function caret() {
        await click(anchor);
        await step('caret after ' + anchor, () => field(page).evaluate((el: HTMLTextAreaElement, label) => {
          const at = el.value.indexOf(label);
          if (at < 0) throw Error('Missing caret target ' + label);
          el.setSelectionRange(at + label.length, at + label.length);
        }, anchor));
      }
      const packets: [string, () => Promise<void>][] = [
        ['type and erase', async () => {
          await caret();
          const token = ['Q', '文', '😀'][random(3)];
          await add(token);
          await key('Backspace', current.replace(anchor + token, anchor));
          await key('Home');
          // Delete a known character without losing the persistent anchor.
          await step('type prefix', () => page.keyboard.insertText('Z'), current.replace(anchor, 'Z' + anchor));
          await key('ArrowLeft');
          await key('Delete', current.replace('Z' + anchor, anchor));
        }],
        ['composition', async () => {
          await caret();
          for (const commit of [false, true]) {
            await test.step(++count + ' preedit', async () => {
              await preedit(ime, 'pin');
              await check(status(page)).toHaveAttribute('data-save-state', 'composing');
              expect(await text()).toBe(current.replace(anchor, anchor + 'pin'));
              expect(await stored(page)).toMatchObject({ id: initial.id, content: current });
              await check(doc(page)).toHaveAttribute('data-mode', 'local');
              expect(await doc(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
              expect(errors).toEqual([]);
            });
            if (commit) await step('commit', () => ime.send('Input.insertText', { text: '拼😀' }), current.replace(anchor, anchor + '拼😀'));
            else await step('cancel', () => preedit(ime, ''));
          }
        }],
        ['paragraph breaks', async () => {
          await click('尾段');
          await key('End');
          await key('Enter', current + '\n');
          await key('Shift+Enter', current + '\n');
          await step('type after breaks', () => page.keyboard.insertText('续'), current + '续');
        }],
        ['indent', async () => {
          // A plain bullet has a two-space content column.
          await click('子项');
          await key('Tab', current.replace('  - 子项', '    - 子项'));
          await key('Shift+Tab', current.replace('    - 子项', '  - 子项'));
        }],
        ['format', async () => {
          await click('保留');
          await step('select cell text', () => selectText(page, '保留', true));
          const first = random(3);
          for (let i = 0; i < 3; i++) {
            const [hotkey, marker] = formats[(first + i) % 3];
            await key(hotkey, current.replace('保留', marker + '保留' + marker));
            await key(hotkey, current.replace(marker + '保留' + marker, '保留'));
          }
        }],
        ['toggle', async () => {
          if (await doc(page).getAttribute('data-mode') !== 'reading') await key('Escape');
          const box = doc(page).locator('input[type=checkbox]');
          await box.scrollIntoViewIfNeeded();
          const rect = (await box.boundingBox())!;
          await step('toggle task', () => page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2),
            current.replace('[ ] 待办', '[x] 待办'));
        }],
        ['find and replace', async () => {
          await key('Control+f');
          const query = page.getByRole('textbox', { name: '查找', exact: true });
          await step('find', async () => {
            await query.fill('查找词');
            await check(page.locator('.jot-find-bar output')).toHaveText('1 / 1');
          });
          await key('Escape');
          await key('Control+h');
          await step('replace query', () => query.fill('查找词'));
          await step('replacement', () => page.getByRole('textbox', { name: '替换为' }).fill('新词'));
          await step('replace once', () => page.getByRole('button', { name: '替换', exact: true }).click(),
            current.replace('查找词', '新词'));
          await key('Escape');
        }],
        ['paste and history', async () => {
          await caret();
          const before = current, after = current.replace(anchor, anchor + '贴😀');
          await step('paste', () => paste(page, '贴😀'), after);
          await key('Control+z', before);
          await key('Control+y', after);
        }],
        ['viewport', async () => {
          await step('resize', async () => {
            await page.setViewportSize({ width: [320, 440, 960][random(3)], height: 520 });
            await frames(page);
          });
        }],
        ['reload', async () => {
          await step('reopen saved note', async () => { await page.reload(); await check(doc(page)).toBeFocused(); });
        }],
      ];
      for (let i = packets.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [packets[i], packets[j]] = [packets[j], packets[i]];
      }
      for (const [name, run] of packets) await test.step(name, run);
      await caret();
      const before = current;
      await step('final paste', () => paste(page, '终'), current.replace(anchor, anchor + '终'));
      await key('Control+z', before);
      await step('reload after undo', async () => { await page.reload(); await check(doc(page)).toBeFocused(); });
    });
  }
});
