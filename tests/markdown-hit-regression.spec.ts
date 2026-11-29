import { test, expect } from '@playwright/test';
const source = '# 点击检查\n\n开头段落。\n\n1. 第一项正文。\n2. 第二项正文。\n3. 第三项正文。\n\n> 引用正文。\n\n## 小标题\n\n末尾段落。';
test.beforeEach(async ({ page }) => {
  await page.request.post('/__test/control', { data: { control: 'reset' } });
  await page.goto('/tests/ui.html'); await expect(page.locator('#save-label')).toHaveText('已保存');
  await page.locator('#editor').fill(source); await page.locator('#editor').press('Escape');
});
for (const hit of ['marker','list-padding','item-padding','heading-margin','space']) test(`reading -> ${hit} click does not expand a whole block or create blank space`, async ({ page }) => {
  const doc=page.locator('.markdown-document'); const editor=page.locator('#editor');
  const height=await doc.evaluate(el=>el.scrollHeight);
  const anchor=page.locator('p.markdown-leaf').filter({hasText:'末尾段落。'});
  const before=(await anchor.boundingBox())!;
  const list=page.locator('.markdown-block').filter({has:page.locator('ol')});
  let point:{x:number,y:number};
  if(hit==='marker'||hit==='item-padding') {
    const box=(await page.locator('li').nth(1).boundingBox())!;
    point={x:box.x-(hit==='marker'?12:0),y:box.y+10};
  } else if(hit==='list-padding') {
    const box=(await list.boundingBox())!;point={x:box.x+2,y:box.y+40};
  } else if(hit==='heading-margin') {
    const box=(await page.locator('.markdown-block').filter({has:page.locator('h2')}).boundingBox())!;
    point={x:box.x+2,y:box.y+box.height-2};
  } else {
    const box=(await list.locator('xpath=following-sibling::*[1]').boundingBox())!;point={x:box.x+5,y:box.y+2};
  }
  await page.mouse.click(point.x,point.y);
  await expect(page.locator('li')).toHaveCount(3);
  expect(Math.abs((await doc.evaluate(el=>el.scrollHeight))-height)).toBeLessThan(2);
  expect(Math.abs((await anchor.boundingBox())!.y-before.y)).toBeLessThan(2);
  if(await editor.isVisible()) { expect(await editor.inputValue()).not.toContain('\n'); await editor.press('Escape'); }
});

test('modified active item, neighboring marker, whitespace, lock and composition transitions preserve the correct source', async ({ page })=>{
  const editor=page.locator('#editor'), doc=page.locator('.markdown-document');
  await page.locator('ol li .markdown-leaf').first().click(); await editor.fill('修改后的较长项目正文。');
  const marker=async(n:number)=>{const r=(await page.locator('ol li').nth(n).boundingBox())!;await page.mouse.click(r.x-8,r.y+8);};
  await marker(0); await expect(editor).toHaveValue('修改后的较长项目正文。');
  await marker(1); await expect(editor).toHaveValue('第二项正文。');
  await editor.evaluate((el:HTMLTextAreaElement)=>{el.readOnly=true;});
  const oldMode=await doc.getAttribute('data-mode');const oldValue=await editor.inputValue();
  await marker(2);await expect(editor).toHaveValue(oldValue);await expect(doc).toHaveAttribute('data-mode',oldMode!);
  await editor.evaluate((el:HTMLTextAreaElement)=>{el.readOnly=false;el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));el.value='第二项zhong';el.dispatchEvent(new InputEvent('input',{bubbles:true,isComposing:true,inputType:'insertCompositionText'}));});
  await marker(2);await expect(editor).toHaveValue('第二项zhong');await expect(page.locator('#save-label')).toHaveText('正在输入');
  await editor.evaluate((el:HTMLTextAreaElement)=>{el.value='第二项中文';el.setSelectionRange(5,5);el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'中文'}));});
  await marker(2);await expect(editor).toHaveValue('第三项正文。');
  await editor.press('Escape');await expect(doc).toHaveAttribute('data-mode','reading');
  const boot=await(await page.request.post('/__test/data',{data:{type:'bootstrap'}})).json();
  expect(boot.value.active.content).toBe(source.replace('第一项正文。','修改后的较长项目正文。').replace('第二项正文。','第二项中文'));
});

test('a list containing nested code never mistakes code text for a list-item source range',async({page})=>{
  const raw='1. 父项\n\n   ```txt\n   - 这不是列表项\n   ```\n\n2. 真正第二项\n\n末尾。';
  const editor=page.locator('#editor');await editor.press('Control+a');await editor.fill(raw);await editor.press('Escape');
  await expect(page.locator('pre code')).toHaveText('- 这不是列表项');
  const item=page.locator('ol > li').nth(1), r=(await item.boundingBox())!;
  await page.mouse.click(r.x-8,r.y+8);await expect(editor).toHaveValue('真正第二项');
  await editor.fill('修改第二项');await editor.press('Escape');
  const boot=await(await page.request.post('/__test/data',{data:{type:'bootstrap'}})).json();
  expect(boot.value.active.content).toBe(raw.replace('真正第二项','修改第二项'));
  await expect(page.locator('pre code')).toHaveText('- 这不是列表项');
});
