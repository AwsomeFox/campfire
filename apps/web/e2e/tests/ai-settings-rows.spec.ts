import { expect, test, type Page } from '@playwright/test';
import { seed, stateFor } from './seed';

/**
 * Issue #2325 — a campaign's AI settings show three rows and fold the rest away: every setting is
 * still there, a link to one opens its fold, and closing a fold keeps what was typed.
 */
test.use({ storageState: stateFor('dm') });

const openFolds = (page: Page) => page.locator('#ai-dm details[open]');

/** Answers the readiness read with this connection; the seeded server has no provider. */
async function withConnection(page: Page, connection: { ready: boolean; source: 'server' | 'campaign' }) {
  await page.route(`**/api/v1/campaigns/${seed().campaignId}/ai-dm/readiness`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        provider: { configured: true, providerType: 'openai', model: 'a-model', source: connection.source, credentialSource: 'stored', ready: connection.ready },
        checks: body.checks.map((check: { key: string }) => ['serverFlag', 'provider', 'model', 'driverTools'].includes(check.key)
          ? { ...check, ok: connection.ready || check.key === 'serverFlag', status: connection.ready || check.key === 'serverFlag' ? 'ok' : 'blocked' }
          : check),
      },
    });
  });
}

test('the three rows are open, and a link to a folded setting opens its fold', async ({ page }) => {
  const settings = `/c/${seed().campaignId}/settings`;
  await page.goto(`${settings}#ai-dm`);
  await expect(page.locator('#ai-dm-mode')).toBeVisible();
  await expect(page.locator('#ai-dm-connection')).toBeVisible();
  await expect(page.locator('#ai-dm-budget')).toBeVisible();
  await expect(page.locator('#ai-dm details')).toHaveCount(4);
  await expect(openFolds(page)).toHaveCount(0);

  for (const id of [
    'ai-dm-instructions',
    'ai-dm-style',
    'ai-dm-comprehension',
    'ai-dm-narration-language',
    'ai-provider-privacy',
    'ai-dm-provider',
  ]) {
    await page.goto('about:blank');
    await page.goto(`${settings}#${id}`);
    await expect(page.locator(`#${id}`)).toBeInViewport();
    await expect(openFolds(page), id).toHaveCount(1);
  }
  // The old list of setup steps is gone; its address opens the card.
  await page.goto(`${settings}#ai-dm-readiness`);
  await expect(page.locator('#ai-dm')).toBeFocused();
});

test('closing a fold keeps text that is not saved', async ({ page }) => {
  await page.goto(`/c/${seed().campaignId}/settings#ai-dm-instructions`);
  const instructions = page.locator('#ai-dm-instructions-input');
  const summary = page.locator('#ai-dm-instructions > summary');
  await instructions.fill('Not saved yet');
  await summary.click();
  await expect(instructions).toBeHidden();
  await summary.click();
  await expect(instructions).toHaveValue('Not saved yet');
});

test('a connection that does not work shows one next step, which opens the provider', async ({ page }) => {
  await withConnection(page, { ready: false, source: 'server' });
  await page.goto(`/c/${seed().campaignId}/settings#ai-dm`);
  const connection = page.locator('#ai-dm-connection');
  await expect(connection.getByRole('link')).toHaveCount(1);
  await expect(connection.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
  await connection.getByRole('link', { name: /Set up a provider/ }).click();
  await expect(page.locator('#ai-dm-provider')).toBeFocused();
  await expect(page.getByTestId('ai-provider-form-campaign')).toBeVisible();
});

test("a working connection is tested at the campaign's own address", async ({ page }) => {
  await withConnection(page, { ready: true, source: 'campaign' });
  const provider = `**/api/v1/campaigns/${seed().campaignId}/ai-provider`;
  await page.route(provider, (route) => route.fulfill({
    json: { configured: true, providerType: 'openai', model: 'a-model', baseUrl: 'https://own.example/v1', keyLast4: '1234', credentialSource: 'stored', ready: true },
  }));
  let sent: unknown;
  let answer = { ok: true, actions: 'ok', error: null as string | null };
  await page.route(`${provider}/test`, async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: answer });
  });

  await page.goto(`/c/${seed().campaignId}/settings#ai-dm`);
  const connection = page.locator('#ai-dm-connection');
  await expect(connection).toContainText("Ready: openai / a-model, this campaign's own.");
  await connection.getByRole('button', { name: 'Test connection' }).click();
  await expect(connection.getByRole('status')).toHaveText('The connection works.');
  expect(sent).toEqual({ providerType: 'openai', model: 'a-model', baseUrl: 'https://own.example/v1' });

  answer = { ok: false, actions: 'not_tested', error: 'HTTP 401' };
  await connection.getByRole('button', { name: 'Test connection' }).click();
  await expect(connection.getByRole('status')).toHaveText('The test failed. HTTP 401');
});
