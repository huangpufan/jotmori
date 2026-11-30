import { test, expect, type Page } from '@playwright/test';

const control = async (page: Page, control: string) => {
  const result = await page.request.post('/__test/control', { data: { control } });
  expect(result.ok()).toBeTruthy();
};

const saved = (page: Page) => expect(page.locator('#save-status')).toHaveAttribute('data-save-state', 'saved');

test('stale search-hit read returning after switching to another note cannot cross-write or hijack focus', async ({ page }) => {
  await control(page, 'reset');
  await page.goto('/tests/ui.html');
  const editor = page.locator('#editor');
  await expect(editor).toBeEnabled();
  await saved(page);

  // Create three distinct notes: A (initial), B (search target), C (second switch target).
  await editor.fill('Alpha note body');
  await saved(page);
  await page.getByRole('button', { name: '新建便签', exact: true }).click();
  await editor.fill('Beta search target needle');
  await saved(page);
  await page.getByRole('button', { name: '新建便签', exact: true }).click();
  await editor.fill('Gamma destination');
  await saved(page);

  // Reload to clear in-memory session cache so switching to B and C must issue real get_note RPCs.
  await page.reload();
  await expect(editor).toBeEnabled();
  await saved(page);

  // Switch back to Alpha so neither Beta nor Gamma is in the session cache, then reload on Alpha.
  await editor.press('Control+p');
  await page.locator('.note-row', { hasText: 'Alpha note body' }).click();
  await expect(editor).toHaveValue('Alpha note body');
  await saved(page);
  await page.reload();
  await expect(editor).toHaveValue('Alpha note body');
  await saved(page);

  // Fetch note IDs directly from backend for precise route interception.
  const listResp = await (await page.request.post('/__test/data', { data: { type: 'list_notes', query: '', deleted: false } })).json();
  const beta = listResp.value.find((n: any) => n.title.includes('Beta'));
  const gamma = listResp.value.find((n: any) => n.title.includes('Gamma'));
  expect(beta?.id).toBeTruthy();
  expect(gamma?.id).toBeTruthy();

  let betaGetStarted!: () => void;
  let releaseBetaGet!: () => void;
  const betaStarted = new Promise<void>(resolve => { betaGetStarted = resolve; });
  const betaGate = new Promise<void>(resolve => { releaseBetaGet = resolve; });

  await page.route('**/__test/data', async route => {
    const payload = route.request().postDataJSON();
    if (payload?.type === 'get_note' && payload.id === beta.id) {
      betaGetStarted();
      await betaGate;
    }
    await route.continue();
  });

  // Open search, find Beta, click it (starts delayed get_note for Beta).
  await editor.press('Control+p');
  const search = page.getByRole('searchbox');
  await search.fill('needle');
  await page.locator('.note-row', { hasText: 'Beta search target needle' }).click();
  await betaStarted;

  // Before Beta's get_note returns, clear search and switch to Gamma!
  await search.fill('Gamma');
  await page.locator('.note-row', { hasText: 'Gamma destination' }).click();
  await expect(editor).toHaveValue('Gamma destination');
  await expect(editor).toBeFocused();

  // Type a character into Gamma while Beta's stale read is still pending.
  await editor.press('End');
  await page.keyboard.type('!');
  await expect(editor).toHaveValue('Gamma destination!');
  await saved(page);

  // Release Beta's stale get_note response and verify zero cross-write and zero focus hijack.
  releaseBetaGet();
  await page.waitForTimeout(150);
  await expect(editor).toHaveValue('Gamma destination!');
  await expect(editor).toBeFocused();

  // Type one more char after stale callback settled to prove focus stayed on Gamma.
  await page.keyboard.type('?');
  await expect(editor).toHaveValue('Gamma destination!?');
  await saved(page);

  // Restart backend and reload UI: verify both notes persisted with exact isolated contents.
  await page.unroute('**/__test/data');
  await control(page, 'restart');
  await page.reload();
  await expect(editor).toHaveValue('Gamma destination!?');
  await saved(page);

  const betaAfter = await (await page.request.post('/__test/data', { data: { type: 'get_note', id: beta.id } })).json();
  const gammaAfter = await (await page.request.post('/__test/data', { data: { type: 'get_note', id: gamma.id } })).json();
  expect(betaAfter.value.content).toBe('Beta search target needle');
  expect(gammaAfter.value.content).toBe('Gamma destination!?');
});
