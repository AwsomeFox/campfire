import { expect, test } from '@playwright/test';
import { PNG_16_9, seed, stateFor } from './seed';

/** What is left of a 375x667 phone screen between the browser's own bars. */
test.use({ storageState: stateFor('dm'), viewport: { width: 375, height: 553 } });

test('on a small phone, the DM sees why a handout was not saved or revealed', async ({ page }) => {
  const { campaignId } = seed();
  const upload = await page.request.post(`/api/v1/campaigns/${campaignId}/attachments`, {
    multipart: { kind: 'image', title: 'Torn letter', file: { name: 'torn-letter.png', mimeType: 'image/png', buffer: PNG_16_9 } },
  });
  expect(upload.ok()).toBeTruthy();
  const handout = await upload.json();
  try {
    await page.goto(`/c/${campaignId}`);
    const row = page.getByTestId('dashboard-handouts').locator('.cf-inset').filter({ has: page.getByText('Torn letter', { exact: true }) });
    await row.getByRole('button', { name: 'Edit details' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit handout details' });
    await editor.getByRole('textbox', { name: 'Caption' }).fill('mine');

    const elsewhere = await page.request.patch(`/api/v1/attachments/${handout.id}/metadata`, {
      data: { caption: 'theirs', updatedAt: handout.updatedAt },
    });
    expect(elsewhere.ok()).toBeTruthy();
    await editor.getByRole('button', { name: 'Save details' }).click();
    await expect(editor.getByText(/save again to replace the other version/)).toBeInViewport({ ratio: 1 });
    await expect(editor.getByRole('button', { name: 'Dismiss' })).toBeInViewport({ ratio: 1 });
    await expect(editor.getByRole('button', { name: 'Save details' })).toBeInViewport({ ratio: 1 });
    await editor.getByRole('button', { name: 'Cancel' }).click();

    await row.getByRole('button', { name: 'Reveal' }).click();
    const reveal = page.getByRole('dialog', { name: 'Reveal raw handout?' });
    expect((await page.request.delete(`/api/v1/attachments/${handout.id}`)).ok()).toBeTruthy();
    await reveal.getByRole('button', { name: 'Reveal raw file' }).click();
    await expect(reveal.getByText(/not found/)).toBeInViewport({ ratio: 1 });
  } finally {
    await page.request.delete(`/api/v1/attachments/${handout.id}`);
  }
});
