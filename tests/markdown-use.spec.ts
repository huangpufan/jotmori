import { chromium, expect, test as base, type Page } from '@playwright/test';

const nativePort = process.env.JOTMORI_QA_WEBVIEW_PORT;
const test = base.extend({
  page: async ({ page }, use) => {
    if (!nativePort) { await use(page); return; }
    if (!/^\d+$/.test(nativePort)) throw Error('Expected a loopback QA WebView2 port');
    const connection = await chromium.connectOverCDP('http://127.0.0.1:' + nativePort);
    try {
      const desktop = connection.contexts()[0].pages().find(p => p.url() === 'http://tauri.localhost/');
      if (!desktop) throw Error('QA WebView2 not found');
      const dataPath = await desktop.evaluate(async () => (await (window as any).__TAURI_INTERNALS__.invoke('desktop_info')).data_path);
      if (!/[\\/]app\.jotmori\.qa\.[a-z0-9-]+[\\/]notes\.db$/i.test(dataPath)) throw Error('Expected an isolated QA database');
      await use(desktop);
    } finally { await connection.close(); }
  },
});

async function open(page: Page, source: string) {
  if (nativePort) {
    await page.locator('#new').click();
    await expect(page.locator('#editor')).toHaveValue('');
  } else {
    await page.request.post('/__test/control', {data:{control:'reset'}});
    await page.goto('/tests/ui.html');
  }
  await expect(page.locator('#save-label')).toHaveText('已保存');
  await page.locator('#editor').fill(source);
  await page.keyboard.press('Escape');
}

async function stored(page: Page) {
  if (nativePort) return page.evaluate(async () => (await (window as any).__TAURI_INTERNALS__.invoke('data', {request:{type:'bootstrap'}})).active.content as string);
  const r = await page.request.post('/__test/data',{data:{type:'bootstrap'}});
  return (await r.json()).value.active.content as string;
}

// Locate a visible character, independently of the editor's source map.
async function clickText(page: Page, text: string, at = 0) {
  const point = await page.locator('.markdown-document').evaluate((doc,{text,at}) => {
    const walker = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (node.parentElement?.closest('textarea,button,[hidden]')) continue;
      const start = node.data.indexOf(text);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node,start+at); range.setEnd(node,start+at+1);
      let box = range.getBoundingClientRect();
      const viewport = doc.getBoundingClientRect();
      if (box.top < viewport.top+2 || box.bottom > viewport.bottom-2) {
        doc.scrollTop += box.top - viewport.top - viewport.height/2;
        box = range.getBoundingClientRect();
      }
      return {x:box.left+box.width*.15,y:box.top+box.height/2};
    }
    throw Error('Missing rendered text ' + text);
  },{text,at});
  await page.mouse.click(point.x,point.y);
}

const plain = '# 标题\n\n第一行甲乙\n\n第二行丙丁\n\n第三行戊己';

test('type immediately after undoing a local newline', async ({ page }) => {
  await open(page,plain);
  await clickText(page,'第二行丙丁',3);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Control+z');
  await page.keyboard.type('X');
  await expect.poll(()=>stored(page)).toBe(plain.replace('丙丁','X丙丁'));
});

test('paste plain text in a local paragraph and continue typing and splitting', async ({page,context}) => {
  test.skip(!!nativePort, 'The resident desktop owns the Windows clipboard');
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await open(page,plain);
  await clickText(page,'第二行丙丁',3);
  await page.evaluate(()=>navigator.clipboard.writeText('粘贴'));
  await page.keyboard.press('Control+v');
  await expect.poll(()=>stored(page)).toBe(plain.replace('丙丁','粘贴丙丁'));
  await page.keyboard.press('Enter');
  await page.keyboard.type('X');
  await expect.poll(()=>stored(page)).toBe(plain.replace('丙丁','粘贴\nX丙丁'));
});

test('create multiple empty lines, edit another paragraph, then click the authored empty line and type', async ({page}) => {
  await open(page,plain);
  await clickText(page,'第一行甲乙',3);
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await clickText(page,'第三行戊己',3);
  const cover=page.locator('.markdown-block').filter({has:page.getByText('第一行甲乙',{exact:true})});
  const gap=cover.locator('xpath=following-sibling::*[1]');
  const box=(await gap.boundingBox())!;
  await page.mouse.click(box.x+8,box.y+12);
  await page.keyboard.type('X');
  await expect.poll(()=>stored(page)).toBe(plain.replace('甲乙\n\n','甲乙\nX\n\n\n'));
});

test('backspace at the start of a paragraph after splitting and switching away', async ({page}) => {
  await open(page,plain);
  await clickText(page,'第二行丙丁',3);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await clickText(page,'第三行戊己');
  await clickText(page,'丙丁');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('X');
  await expect.poll(()=>stored(page)).toBe(plain.replace('丙丁','\nX丙丁'));
});

test('click the writing area below the last paragraph and continue on a new line', async ({page}) => {
  await open(page,plain);
  await page.getByRole('button',{name:'在文末输入'}).click();
  await page.keyboard.type('A');
  await page.keyboard.press('Enter');
  await page.keyboard.type('B');
  await expect.poll(()=>stored(page)).toBe(plain+'\nA\nB');
});

test('click through consecutive quote lines including a lazy continuation and change the clicked text', async ({page}) => {
  const text='# 标题\n\n> 引用开头\n接着这一行\n> 引用末行\n\n末段';
  await open(page,text);
  await expect(page.locator('blockquote')).toContainText('接着这一行',{timeout:600});
  await clickText(page,'接着这一行',2);
  await page.keyboard.press('Enter');
  await page.keyboard.type('X');
  await expect.poll(()=>stored(page)).toBe(text.replace('这一行','\nX这一行'));
});

const documents = [
  { name:'paragraphs', text:'# 会议\n\n甲方锚甲提出建议\n\n乙方锚乙负责确认\n\n下周锚丙再复查' },
  { name:'structured', text:'# 项目锚甲进展\n\n- 第一项\n- 任务锚乙记录\n\n> 备注锚丙待定' },
  { name:'mixed', text:'# 阅读笔记\n\n段落 **重点锚甲** 后文\n\n```txt\n代码锚乙一行\n```\n\n| 一 | 二 |\n|---|---|\n| 左 | 右锚丙 |' },
  { name:'scrolled', text:'# 长便签\n\n' + ['锚甲','锚乙','锚丙'].map((tag,i) =>
    Array.from({length:10},(_,j)=>`记录 ${i*10+j}，保留这段。`).join('\n\n') + '\n\n定位'+tag+'行尾').join('\n\n') },
];

function route(seed: number) {
  let state=seed;
  const next=(n:number)=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return (state>>>8)%n;};
  let lane=next(3);
  const operations=['write','erase','history','select','reopen','reverse'];
  return Array.from({length:12},(_,step)=>{
    lane=(lane+1+next(2))%3;
    return {tag:['锚甲','锚乙','锚丙'][lane], breaks:next(4), operation:operations[(step + seed) % operations.length], char:String.fromCharCode(65+step)};
  });
}

const seedList = process.env.JOTMORI_USE_SEEDS ?? '1709,4211,8077';
if (!/^\d+(,\d+)*$/.test(seedList)) throw Error('Expected comma-separated integer seeds');
const seeds: number[] = [...new Set(seedList.split(',').map(Number))];
if (seeds.some(seed => !Number.isSafeInteger(seed) || seed > 0xffffffff)) throw Error('Expected 32-bit unsigned seeds');
for(const doc of documents) for(const seed of seeds) {
  test(`continuous use / ${doc.name} / seed ${seed}`,async({page},info)=>{
    test.setTimeout(60000);
    let model=doc.text;
    await open(page,model);
    const actions=route(seed);
    const witnessed: string[]=[];
    try {
      for(const [i,action] of actions.entries()){
        await test.step(`${i+1}. click ${action.tag}, ${action.breaks} enters, ${action.operation}`,async()=>{
          await clickText(page,action.tag);
          const at=model.indexOf(action.tag);
          const before=model.slice(0,at), after=model.slice(at);
          let inserted='';
          for(let n=0;n<action.breaks;n++){
            const key=n%2?'Shift+Enter':'Enter';
            const line=(before+inserted).split('\n').pop()!;
            const marker=key==='Enter' ? line.match(/^(?:- |> )/)?.[0] ?? '' : '';
            await page.keyboard.press(key);
            inserted+='\n'+marker;
          }
          await page.keyboard.type(action.char);
          inserted+=action.char;
          await expect.poll(()=>stored(page),{timeout:1200}).toBe(before+inserted+after);
          if(action.operation==='erase'){
            await page.keyboard.press('Backspace');
            inserted=inserted.slice(0,-1);
            await page.keyboard.type('!');
            inserted+='!';
          } else if(action.operation==='select' || action.operation==='reverse'){
            // Both directions must select exactly the character just written.
            if(action.operation==='select') {
              await page.keyboard.press('ArrowLeft');
              await page.keyboard.press('Shift+ArrowRight');
            } else {
              await page.keyboard.press('Shift+ArrowLeft');
            }
            await page.keyboard.type('z');
            inserted=inserted.slice(0,-1)+'z';
          } else if(action.operation==='history'){
            await page.keyboard.press('Control+z');
            await expect.poll(()=>stored(page),{timeout:1200}).toBe(before+inserted.slice(0,-1)+after);
            await page.keyboard.press('Control+y');
            await page.keyboard.type('?');
            inserted+='?';
          }
          model=before+inserted+after;
          await expect.poll(()=>stored(page),{timeout:1200}).toBe(model);
          if(action.operation==='reopen'){
            await page.reload();
            await expect(page.locator('#save-label')).toHaveText('已保存');
            await expect(page.locator('.markdown-document')).toContainText(action.tag);
          }
          witnessed.push(action.tag);
        });
      }
      await page.keyboard.press('Control+a');
      await expect(page.locator('#editor')).toHaveValue(model);
    } finally {
      await info.attach('continuous-use.json',{body:JSON.stringify({seed,initial:doc.text,actions,witnessed}),contentType:'application/json'});
    }
  });
}

test('click each newly inserted row before leaving the active textarea', async ({page}) => {
  await open(page,plain);
  await clickText(page,'第二行丙丁',3);
  for(let i=0;i<3;i++) await page.keyboard.press('Enter');
  const editor=page.locator('#editor');
  const box=(await editor.boundingBox())!;
  const height=await editor.evaluate(el=>parseFloat(getComputedStyle(el).lineHeight));
  await page.mouse.click(box.x+2,box.y+height*1.5);
  await page.keyboard.type('A');
  await page.mouse.click(box.x+2,box.y+height*2.5);
  await page.keyboard.type('B');
  await clickText(page,'第三行戊己');
  await expect.poll(()=>stored(page)).toBe(plain.replace('丙丁','\nA\nB\n丙丁'));
});

test('undoing a selected replacement lets typing replace the restored selection', async ({page}) => {
  await open(page,plain);
  await clickText(page,'第二行丙丁',2);
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.type('X');
  await page.keyboard.press('Control+z');
  await page.keyboard.type('Y');
  await expect.poll(()=>stored(page)).toBe(plain.replace('行丙','Y'));
});

test('type in an empty fenced block, revisit it, and keep the closing fence and following paragraph',async({page})=>{
  const body='# 代码\n\n```js\n```\n\n后面';
  await open(page,body);
  await page.locator('pre code').click();
  await page.keyboard.type('a');
  await page.keyboard.press('Enter');
  await page.keyboard.type('b');
  await clickText(page,'后面');
  const expected=body.replace('js\n','js\na\nb\n');
  await expect.poll(()=>stored(page)).toBe(expected);
  await page.reload();
  await expect(page.locator('pre code')).toHaveText('a\nb');
  await expect(page.getByText('后面',{exact:true})).toBeVisible();
});

test('quote heading, multiline emphasis, and lazy lines survive multiple click/render cycles',async({page})=>{
  const body='# 笔记\n\n> ## 这是标题\n>\n> **引用开头\n接着这一行**\n> 引用末行\n\n结尾';
  await open(page,body);
  await expect(page.locator('blockquote strong').filter({hasText:'接着这一行'})).toContainText('接着这一行',{timeout:800});
  await clickText(page,'接着这一行',2);
  await page.keyboard.type('X');
  await clickText(page,'结尾');
  await expect.poll(()=>stored(page)).toBe(body.replace('这一行','X这一行'));
  await expect(page.locator('blockquote strong').filter({hasText:'X这一行'})).toContainText('X这一行');
});

test('forward delete rejoins a split paragraph after clicking away and back',async({page})=>{
  await open(page,plain);
  await clickText(page,'第二行丙丁',3);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await clickText(page,'第三行戊己');
  await clickText(page,'第二行');
  await page.keyboard.press('End');
  await page.keyboard.press('Delete');
  await page.keyboard.type('X');
  await expect.poll(()=>stored(page)).toBe(plain.replace('丙丁','X\n丙丁'));
});

test('after a full Markdown paste, keep the rendered preview and accept the next Enter at the paste endpoint', async({page,context})=>{
  test.skip(!!nativePort, 'The resident desktop owns the Windows clipboard');
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await open(page,plain);
  await page.keyboard.press('Control+a');
  await page.evaluate(()=>navigator.clipboard.writeText('# 粘贴\n\n末段'));
  await page.keyboard.press('Control+v');
  await expect(page.getByRole('heading',{name:'粘贴'})).toBeVisible();
  await page.keyboard.press('Enter');
  await page.keyboard.type('X');
  await expect.poll(()=>stored(page)).toBe('# 粘贴\n\n末段\nX');
});

test('reflowing a long link into source keeps the clicked last line and its caret in view', async ({page}) => {
  const url = 'https://example.test/' + 'long-route/'.repeat(210);
  const body = '# 笔记\n\n先看[说明](' + url + ')，再看尾字\n\n下段';
  await open(page, body);
  await clickText(page, '尾字', 1);
  const visibleCaret = () => page.locator('#editor').evaluate(editor => {
    const viewport = editor.closest('.markdown-document')!.getBoundingClientRect();
    const lastLine = editor.getBoundingClientRect().bottom - parseFloat(getComputedStyle(editor).lineHeight) / 2;
    return lastLine >= viewport.top && lastLine <= viewport.bottom;
  });
  await expect.poll(visibleCaret, {timeout:800}).toBe(true);
  await page.keyboard.press('Enter');
  await page.keyboard.type('Z');
  await expect.poll(() => stored(page)).toBe(body.replace('尾字','尾\nZ字'));
});

test('repeated click and Enter keep spaces at the end of a paragraph with the editable text', async ({page}) => {
  const body = '# 空格\n\n保留行尾  \n\n第二段';
  await open(page, body);
  await clickText(page, '保留行尾');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('X');
  await clickText(page, '第二段');
  await expect.poll(() => stored(page)).toBe(body.replace('行尾  ', '行尾  \nX'));
});

test('on a fresh paste, the first printable key follows the last pasted character', async ({page,context})=>{
  test.skip(!!nativePort, 'The resident desktop owns the Windows clipboard');
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await open(page, plain);
  await page.keyboard.press('Control+a');
  await page.evaluate(()=>navigator.clipboard.writeText('# 新笔记\n\n末段'));
  await page.keyboard.press('Control+v');
  await expect(page.getByRole('heading',{name:'新笔记'})).toBeVisible();
  await page.keyboard.type('XY');
  await expect.poll(()=>stored(page)).toBe('# 新笔记\n\n末段XY');
});

for (const entry of [
  { name:'indented code', body:'# 示例\n\n    头部\n    后半锚点\n\n结尾', selector:'pre code' },
  { name:'list inside a quote', body:'# 示例\n\n> 前言\n>\n> - 第一项\n> - 后半锚点\n>\n> 尾注\n\n结尾', selector:'blockquote li' },
  { name:'emphasis across list continuation lines', body:'# 示例\n\n- 项目 **上半\n  后半锚点**\n\n结尾', selector:'li strong' },
]) {
  test('revisit and edit ' + entry.name, async ({page}) => {
    await open(page, entry.body);
    const content = page.locator(entry.selector).filter({hasText:'后半锚点'});
    await expect(content).toBeVisible({timeout:1000});
    await clickText(page,'后半锚点',2);
    await page.keyboard.type('Z');
    await clickText(page,'结尾');
    await expect.poll(() => stored(page), {timeout:1500}).toBe(entry.body.replace('后半锚点','后半Z锚点'));
    await page.reload();
    await expect(page.locator(entry.selector).filter({hasText:'后半Z锚点'})).toBeVisible();
  });
}

test('click the only blank line between two paragraphs and type there', async ({page}) => {
  await open(page, '甲段\n\n乙段');
  const before = (await page.locator('.markdown-document').getByText('甲段', {exact:true}).boundingBox())!;
  const after = (await page.locator('.markdown-document').getByText('乙段', {exact:true}).boundingBox())!;
  const y = (before.y + before.height + after.y) / 2;
  await page.mouse.click(before.x + before.width / 2, y);
  const editor = page.locator('#editor');
  await expect(editor).toBeFocused({timeout:800});
  const field = (await editor.boundingBox())!;
  expect(y).toBeGreaterThanOrEqual(field.y);
  expect(y).toBeLessThan(field.y + field.height);
  await page.keyboard.type('X');
  await expect.poll(() => stored(page)).toBe('甲段\nX\n乙段');
});

for (const example of [
  {name:'heading and list', raw:'## 上文\n\n- 下文', expected:'## 上文\nX\n- 下文'},
  {name:'last of three blank lines', raw:'上文\n\n\n\n下文', expected:'上文\n\n\nX\n下文', fraction:5/6},
  {name:'whitespace-only row', raw:'上文\n \t\n下文', expected:'上文\n \tX\n下文'},
  {name:'loose list items', raw:'- 上文\n\n- 下文', expected:'- 上文\nX\n- 下文'},
  {name:'paragraphs in a list item', raw:'- 上文\n  \n  下文', expected:'- 上文\n  X\n  下文'},
  {name:'quoted paragraphs', raw:'> 上文\n> \n> 下文', expected:'> 上文\n> X\n> 下文'},
  {name:'quote inside list', raw:'- 引子\n\n  > 上文\n  > \n  > 下文', expected:'- 引子\n\n  > 上文\n  > X\n  > 下文'},
  {name:'nested list items', raw:'- 项目\n  - 上文\n\n  - 下文', expected:'- 项目\n  - 上文\nX\n  - 下文'},
  {name:'table and fenced code', raw:'| 标题 |\n|---|\n| 上文 |\n\n```\n下文\n```', expected:'| 标题 |\n|---|\n| 上文 |\nX\n```\n下文\n```', blocks:true},
  {name:'nested quote', raw:'> > 上文\n> > \n> > 下文', expected:'> > 上文\n> > X\n> > 下文'},
  {name:'list inside quote', raw:'> - 上文\n>\n> - 下文', expected:'> - 上文\n>X\n> - 下文'},
]) test('blank-line caret / ' + example.name, async ({page}) => {
  await open(page, example.raw);
  const doc = page.locator('.markdown-document');
  const upperText = doc.getByText('上文', {exact:true}), lowerText = doc.getByText('下文', {exact:true});
  const upper = (await (example.blocks ? upperText.locator('xpath=ancestor::table') : upperText).boundingBox())!;
  const lower = (await (example.blocks ? lowerText.locator('xpath=ancestor::pre') : lowerText).boundingBox())!;
  const top = upper.y + upper.height;
  const y = top + (lower.y - top) * (example.fraction ?? 0.5);
  await page.mouse.click(lower.x + lower.width / 2, y);
  const editor = page.locator('#editor');
  await expect(editor).toBeFocused({timeout:800});
  const box = (await editor.boundingBox())!;
  expect(y).toBeGreaterThanOrEqual(box.y - 1);
  expect(y).toBeLessThan(box.y + box.height + 1);
  await page.keyboard.type('X');
  await expect.poll(() => stored(page)).toBe(example.expected);
});

test('blank-line caret / edit the gap, switch to the lower paragraph and undo both edits', async ({page}) => {
  const raw = '# 笔记\n\n上文\n\n下文';
  await open(page, raw);
  await clickText(page, '上文', 1);
  await page.keyboard.type('A');
  const upper = (await page.locator('#editor').boundingBox())!;
  const lower = (await page.getByText('下文', {exact:true}).boundingBox())!;
  await page.mouse.click(lower.x + 5, (upper.y + upper.height + lower.y) / 2);
  await page.keyboard.type('B');
  await clickText(page, '下文', 1);
  await page.keyboard.type('C');
  await expect.poll(() => stored(page)).toBe('# 笔记\n\n上A文\nB\n下C文');
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  await expect.poll(() => stored(page)).toBe(raw.replace('上文', '上A文'));
  await page.keyboard.type('D');
  await expect.poll(() => stored(page)).toBe('# 笔记\n\n上A文\nD\n下文');
});

for (const side of ['left','right'] as const) test('blank-line caret / paper ' + side + ' margin', async ({page}) => {
  await open(page, '# 标题\n\n上文\n\n下文');
  const doc = (await page.locator('.markdown-document').boundingBox())!;
  const upper = (await page.getByText('上文',{exact:true}).boundingBox())!;
  const lower = (await page.getByText('下文',{exact:true}).boundingBox())!;
  const x = side === 'left' ? doc.x + 3 : lower.x + lower.width + 3;
  await page.mouse.click(x, (upper.y + upper.height + lower.y) / 2);
  await expect(page.locator('#editor')).toBeFocused();
  await page.keyboard.type('X');
  await expect.poll(() => stored(page)).toBe('# 标题\n\n上文\nX\n下文');
});

test('blank-line caret / leading and trailing rows, then empty paper below the note', async ({page}) => {
  await open(page, '\n\n# 标题\n\n');
  const heading = (await page.getByRole('heading',{name:'标题'}).boundingBox())!;
  const line = await page.locator('.markdown-document').evaluate(el => parseFloat(getComputedStyle(el).lineHeight));
  await page.mouse.click(heading.x + 10, heading.y - line / 2);
  await page.keyboard.type('A');
  await page.keyboard.press('Escape');
  const bottom = (await page.getByRole('heading',{name:'标题'}).boundingBox())!;
  await page.mouse.click(bottom.x + 10, bottom.y + bottom.height + line / 2);
  await page.keyboard.type('B');
  await page.keyboard.press('Escape');
  const doc = (await page.locator('.markdown-document').boundingBox())!;
  await page.mouse.click(doc.x + doc.width / 2, doc.y + doc.height - 5);
  await page.keyboard.type('C');
  await expect.poll(() => stored(page)).toBe('\nA\n# 标题\nB\nC');
});

for (const mode of ['source', 'local'] as const) test('blank-line caret / side margin of a multiline ' + mode + ' editor', async ({page}) => {
  const raw = '# 标题\n\n甲行\n乙行\n丙行';
  await open(page, raw);
  if (mode === 'source') {
    await page.locator('.markdown-document').focus();
    await page.keyboard.press('Control+a');
  } else {
    await clickText(page, '甲行');
  }
  const editor = page.locator('#editor');
  const box = (await editor.boundingBox())!;
  const line = await editor.evaluate(el => parseFloat(getComputedStyle(el).lineHeight));
  const y = box.y + line * (mode === 'source' ? 3.5 : 1.5);
  await page.mouse.click(box.x - 3, y);
  await page.keyboard.type('X');
  await page.mouse.click(box.x + box.width + 3, y);
  await page.keyboard.type('Y');
  await expect.poll(() => stored(page)).toBe(raw.replace('乙行', 'X乙行Y'));
});
