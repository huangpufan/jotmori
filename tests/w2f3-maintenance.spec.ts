import { expect, test, type Page } from '@playwright/test';
import { translate, type ResolvedLocale } from '../src/i18n';

async function menu(page: Page, id: string) {
  await page.locator('#more').click();
  await page.locator('#menu #' + id).click();
}

async function saved(page: Page) {
  await expect(page.locator('#save-status')).toHaveAttribute('data-save-state', 'saved');
}

async function importFile(page: Page) {
  const choosing = page.waitForEvent('filechooser');
  await page.locator('#btn-import').click();
  await (await choosing).setFiles('tests/fixtures/README.md');
}

for (const locale of ['zh-CN', 'en-US'] satisfies ResolvedLocale[]) {
  test.describe(locale, () => {
    test.beforeEach(async ({ page }) => {
      expect((await page.request.post('/__test/control', { data: { control: 'reset' } })).ok()).toBeTruthy();
      await page.request.post('/__test/data', { data: { type: 'set_locale', locale } });
      await page.goto('/tests/ui.html');
      await expect(page.locator('#editor')).toBeEnabled();
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
    });

    test('integrity, vacuum, export and restore selected local backup', async ({ page }) => {
      const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
      await page.locator('#editor').fill('local body');
      await saved(page);
      await menu(page, 'settings');
      const status = page.locator('#maintenance-result');
      const feedback = page.locator('#panel-notice');
      const restore = page.getByRole('button', { name: t('restoreBackupBtn') });
      await expect(restore).toBeDisabled();
      await page.locator('#btn-integrity').click();
      await expect(status).toContainText(t('integritySuccess'));
      await expect(status).toContainText('quick_check=ok');
      await page.locator('#btn-vacuum').click();
      await expect(status).toContainText(t('vacuumSuccess'));
      await page.locator('#btn-export-zip').click();
      await expect(feedback).toContainText('exports/notes.zip');
      await page.locator('#btn-backup').click();
      await expect(feedback).toContainText('backups/test-1.db');
      await expect(feedback).toContainText('SHA-256');
      await page.locator('#btn-backup').click();
      await expect(feedback).toContainText('backups/test-2.db');
      await page.getByLabel(t('backupInventory')).selectOption('backups/test-2.db');
      await restore.click();
      await expect(feedback).toHaveText(translate(locale, 'backupRestored', {
        path: 'restored/test/notes.db', count: 1, sha: '0123456789abcdef'.repeat(4),
      }));
      expect(await page.evaluate(() => (window as any).__test.actions)).toContain('restore:backups/test-2.db');
      await page.locator('#panel-close').click();
      await expect(page.locator('#editor')).toHaveValue('local body');
      await page.locator('#more').click();
      await page.getByRole('menuitem', { name: t('exportMarkdown') }).click();
      await expect(page.locator('#notice-text')).toContainText('exports/note.md');
    });

    test('import policy controls duplicate and overwrite outcomes', async ({ page }) => {
      await menu(page, 'settings');
      await expect(page.locator('#import-policy')).toHaveValue('create_new');
      await importFile(page);
      const heading = page.getByRole('heading', { name: 'Markdown conformance fixtures' });
      await expect(heading).toBeVisible();
      await page.locator('#mode-toggle').click();
      await page.locator('#editor').fill('# Markdown conformance fixtures\nlocal change');
      await saved(page);
      await menu(page, 'settings');
      const policy = page.getByLabel(translate(locale, 'importPolicy'));
      await policy.selectOption('skip_duplicate');
      await importFile(page);
      await expect(page.locator('#panel-notice')).toContainText(translate(locale, 'importConflicts', { skipped: 1, overwritten: 0 }));
      await policy.selectOption('overwrite_by_title');
      await importFile(page);
      await expect(heading).toBeVisible();
      await expect(page.locator('.markdown-document')).toContainText('commonmark-0.31.2.json');
      await expect(page.locator('#notice-text')).toContainText(translate(locale, 'importConflicts', { skipped: 0, overwritten: 1 }));
      const list = await page.request.post('/__test/data', { data: { type: 'list_notes', deleted: false, query: 'Markdown conformance fixtures' } });
      expect((await list.json()).value).toHaveLength(1);
    });

    test('preview a trashed note, restore it and jump to the saved scratchpad', async ({ page }) => {
      const editor = page.locator('#editor');
      await editor.fill('Removed note\nbody preview');
      await saved(page);
      await menu(page, 'delete');
      await expect(editor).toHaveValue('');
      await menu(page, 'trash');
      const row = page.locator('#note-list .note-row').filter({ hasText: 'Removed note' });
      await expect(row.locator('.preview')).toContainText('body preview');
      await row.click();
      await expect(editor).toHaveValue('Removed note\nbody preview');
      await expect(page.locator('#notice-text')).toHaveText(translate(locale, 'noteRestored'));

      // A previous run already created a scratchpad; bootstrap supplies its persisted ID.
      const capture = await page.request.post('/__test/data', { data: { type: 'append_scratchpad', text: 'captured text' } });
      expect((await capture.json()).ok).toBeTruthy();
      await page.reload();
      await expect(editor).toBeEnabled();
      await page.keyboard.press('Control+Shift+P');
      const label = translate(locale, 'openScratchpad');
      await page.getByRole('combobox').fill(label);
      await page.getByRole('button', { name: new RegExp(label) }).click();
      await expect(editor).toHaveValue(/captured text/);
    });
  });
}
