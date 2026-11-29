import { test, expect } from '@playwright/test';
test.beforeEach(async({page,context})=>{
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await page.request.post('/__test/control',{data:{control:'reset'}});await page.goto('/tests/ui.html');
  await expect(page.locator('#save-label')).toHaveText('已保存');
});
const raw='# 复制\n\n```js\nconst a = 1;\nconsole.log(a);\n```\n\n```txt\n中文代码内容\n```\n\n1. 嵌套代码\n\n   ```txt\n   - 不是列表项\n   ```\n\n```\n```';
test('each code block copies only its own payload, including nested and empty code',async({page})=>{
  await page.locator('#editor').fill(raw);await page.locator('#editor').press('Escape');
  await expect(page.locator('.toolbar .code-copy')).toHaveCount(0);
  const buttons=page.locator('.code-copy');await expect(buttons).toHaveCount(4);
  await page.screenshot({path:'artifacts/markdown-code-copy-current.png'});
  const payloads=['const a = 1;\nconsole.log(a);','中文代码内容','- 不是列表项',''];
  for(let i=0;i<payloads.length;i++) {
    await buttons.nth(i).click();
    await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe(payloads[i]);
    await expect(buttons.nth(i)).toHaveAttribute('aria-label','已复制代码');
    await expect(page.locator('#editor')).toBeHidden();
  }
  const boot=await(await page.request.post('/__test/data',{data:{type:'bootstrap'}})).json();expect(boot.value.active.content).toBe(raw);
});
test('copy current unsaved code via keyboard; failure permits retry without entering edit mode',async({page})=>{
  const editor=page.locator('#editor');await editor.fill(raw);await editor.press('Escape');
  await page.locator('pre code').first().click();await editor.fill('const updated = true;');
  const button=page.locator('.code-copy').first();await button.focus();await button.press('Enter');
  await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe('const updated = true;');
  await expect(button).toHaveAttribute('aria-label','已复制代码');
  await editor.press('Escape');
  await page.evaluate(()=>{ const write=navigator.clipboard.writeText.bind(navigator.clipboard); (window as any).restoreCopy=()=>Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:write});Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:async()=>{throw new DOMException('blocked','NotAllowedError');}}); });
  await page.locator('.code-copy').nth(1).click();await expect(page.locator('.code-copy').nth(1)).toHaveAttribute('aria-label','复制失败，点击重试');
  await expect(editor).toBeHidden();await page.evaluate(()=>(window as any).restoreCopy());await page.locator('.code-copy').nth(1).click();
  await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe('中文代码内容');
});
test('empty code and empty headings can enter and leave local edit without changing source',async({page})=>{
  const source='#\n\n```\n```\n\n结尾。';const editor=page.locator('#editor');await editor.fill(source);await editor.press('Escape');
  await page.locator('pre code').click();await expect(editor).toHaveValue('');await editor.press('Escape');
  await page.locator('.markdown-block h1').click();await expect(editor).toHaveValue('');await editor.press('Escape');
  const boot=await(await page.request.post('/__test/data',{data:{type:'bootstrap'}})).json();expect(boot.value.active.content).toBe(source);
});
