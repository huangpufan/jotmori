import { test, expect } from '@playwright/test';
const source = '# 换行检查\n\nhttps://example.com/'+'a'.repeat(250)+'\n\n'+'连续字符'.repeat(80)+'\n\n```txt\n'+'code_without_spaces_'.repeat(35)+'\n```\n\n| 一 | 二 | 三 | 四 | 五 | 六 | 七 | 八 |\n|---|---|---|---|---|---|---|---|\n|' +Array.from({length:8},()=> '超长表格单元格'.repeat(8)).join('|')+'|\n\n结束。';
test.beforeEach(async ({ page }) => {
  await page.request.post('/__test/control', { data: { control:'reset' } });
  await page.goto('/tests/ui.html'); await expect(page.locator('#save-label')).toHaveText('已保存');
});
for (const width of [300,440,980]) test(`width ${width}: reading, local code edit, resizing, source edit and Escape have no horizontal overflow`, async ({ page }) => {
  await page.setViewportSize({width,height:700});
  const editor=page.locator('#editor'); await editor.fill(source); await editor.press('Escape');
  const overflow=async()=>page.locator('.markdown-document').evaluate(el=>[el,...el.querySelectorAll<HTMLElement>('.markdown-block,pre,code,table,th,td,#editor')].filter(e=>getComputedStyle(e).display!=='none').filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>({tag:e.tagName,scroll:e.scrollWidth,client:e.clientWidth})));
  expect(await overflow()).toEqual([]);
  await page.locator('pre code').click(); await expect(editor).toBeFocused();expect(await overflow()).toEqual([]);
  const before=await editor.inputValue();
  let narrowHeight=0;
  for(const size of [300,980,440]) { await page.setViewportSize({width:size,height:700}); await expect.poll(overflow).toEqual([]); await expect(editor).toHaveValue(before); const h=(await editor.boundingBox())!.height; if(size===300)narrowHeight=h; if(size===980)expect(h).toBeLessThan(narrowHeight/2); }
  await editor.press('Escape'); expect(await overflow()).toEqual([]);
  await page.locator('.markdown-document').focus();await page.keyboard.press('Control+a');await expect(editor).toHaveValue(source);expect(await overflow()).toEqual([]);
  await editor.press('Escape'); expect(await overflow()).toEqual([]);
  const boot=await(await page.request.post('/__test/data',{data:{type:'bootstrap'}})).json();expect(boot.value.active.content).toBe(source);
});
