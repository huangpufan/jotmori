import { test, expect } from '@playwright/test';
const raw = '# 总标题\n\n开头段落。\n\n1. 第一项正文。\n2. 第二项正文。\n3. 第三项正文。\n\n- 外层项目\n  - 内层项目\n\n> 引用正文。\n\n## 小标题\n\n```txt\nconst x = 1;\n```\n\n| 名称 | 状态 |\n|---|---|\n| 项目 | 完成 |\n\n---\n\n结尾锚点。';
for(const zoom of [1,1.25,1.75]) test.describe(`device scale ${zoom}`,()=> {
 test.use({deviceScaleFactor:zoom});
 for(const width of [300,440,980]) test(`transition matrix at width ${width}, zoom ${zoom}`, async({page},testInfo)=>{
  await page.setViewportSize({width,height:900});
  await page.request.post('/__test/control',{data:{control:'reset'}}); await page.goto('/tests/ui.html');
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const doc=page.locator('.markdown-document'), editor=page.locator('#editor');
  await editor.fill(raw); await editor.press('Escape');
  const evidence:{hit:string;from:string;to:string}[]=[];
  const hits=[
    {name:'paragraph-start',selector:'p.markdown-leaf',nth:0,side:'left'},
    {name:'paragraph-end',selector:'p.markdown-leaf',nth:0,side:'right'},
    {name:'ordered-marker',selector:'ol > li',nth:1,side:'marker'},
    {name:'ordered-gutter',selector:'.markdown-block:has(ol)',nth:0,side:'gutter'},
    {name:'nested-marker',selector:'ul ul li',nth:0,side:'marker'},
    {name:'quote-border',selector:'blockquote',nth:0,side:'left'},
    {name:'heading-margin',selector:'.markdown-block:has(h2)',nth:0,side:'bottom'},
    {name:'code-padding',selector:'pre',nth:0,side:'left'},
    {name:'table-border',selector:'td',nth:1,side:'left'},
    {name:'blank-space',selector:'.markdown-block:has(ol) + .markdown-block',nth:0,side:'left'},
    {name:'rule',selector:'hr',nth:0,side:'left'},
  ];
  const geometry=async()=>{
    const scroll=await doc.evaluate(el=>el.scrollTop);
    const height=await doc.evaluate(el=>el.scrollHeight);
    const anchor=(await page.locator('p.markdown-leaf').filter({hasText:'结尾锚点。'}).boundingBox())!;
    const counts=await page.locator('li').count();
    return {scroll,height,anchor:anchor.y,counts};
  };
  const click=async(hit:typeof hits[number])=>{
    const element=page.locator(hit.selector).nth(hit.nth); await element.scrollIntoViewIfNeeded();
    const r=(await element.boundingBox())!;
    const before=await geometry();
    const x=hit.side==='marker'?r.x-8:hit.side==='right'?r.x+r.width-2:r.x+2;
    const y=hit.side==='bottom'?r.y+r.height-1:r.y+Math.min(10,r.height/2);
    const from=(await doc.getAttribute('data-mode'))!;
    await page.mouse.click(x,y);
    await page.waitForTimeout(5); // Let deferred blur/ResizeObserver transitions settle before observation.
    const after=await geometry();
    const to=(await doc.getAttribute('data-mode'))!;
    evidence.push({hit:hit.name,from,to});
    expect(to).not.toBe('source');
    expect(after.counts).toBe(before.counts);
    expect(Math.abs(after.height-before.height)).toBeLessThan(2);
    expect(Math.abs(after.anchor-before.anchor)).toBeLessThan(2);
    expect(Math.abs(after.scroll-before.scroll)).toBeLessThan(2);
    if(hit.name==='blank-space') expect(to).toBe('local');
    if(to==='local' && hit.name!=='rule') await expect(editor, `${hit.name}: ${from} -> ${to}`).toBeFocused();
  };
  for(const hit of hits){
    await doc.focus(); await page.keyboard.press('Escape'); // Already-reading Escape is intentionally a no-op.
    if(await editor.isVisible()) await editor.press('Escape');
    await click(hit); // R -> local / inert.
    await click(hit); // Repeated hit, including E -> same E and R -> same R.
    if(await editor.isVisible()) await editor.press('Escape');
    await page.locator('ol li .markdown-leaf').first().click();
    await click(hit); // E(list) -> local / inert.
    if(await editor.isVisible()) await editor.press('Escape');
  }
  // Enter on the focusable document must not invoke the removed whole-source fallback.
  await doc.focus(); await page.keyboard.press('Enter'); await expect(doc).toHaveAttribute('data-mode','local');
  await editor.press('Escape');await doc.focus();await page.keyboard.press('Control+a');
  await expect(doc).toHaveAttribute('data-mode','source');await expect(editor).toHaveValue(raw);
  await editor.press('Escape'); await click(hits[2]);
  await expect(page.locator('#save-label')).toHaveText('已保存');
  const boot=await(await page.request.post('/__test/data',{data:{type:'bootstrap'}})).json();expect(boot.value.active.content).toBe(raw);
  await testInfo.attach('transition-evidence',{body:JSON.stringify({width,zoom,evidence},null,2),contentType:'application/json'});
});

});
