import { expect, test, type Page } from '@playwright/test';
import type { AiDmReadiness, AiDmSeat } from '@campfire/schema';
import { seed, stateFor } from './seed';

/**
 * Issue #2325 — a campaign's AI settings show three rows and fold the rest away: every setting is
 * still there, a link to one opens its fold, and closing a fold keeps what was typed.
 */
// The answers stubbed here must also count after a reload, which the service worker would then make.
test.use({ storageState: stateFor('dm'), serviceWorkers: 'block' });

const openFolds = (page: Page) => page.locator('#ai-dm details[open]');

/** Answers the readiness read with this provider; the seeded server has none. */
async function withProvider(page: Page, provider: 'none' | { ready: boolean; source: 'server' | 'campaign' }, campaignId = seed().campaignId) {
  const ready = provider !== 'none' && provider.ready;
  await page.route(`**/api/v1/campaigns/${campaignId}/ai-dm/readiness`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as AiDmReadiness;
    await route.fulfill({
      response,
      json: {
        ...body,
        provider: provider === 'none'
          ? { configured: false, providerType: null, model: null, source: null, credentialSource: 'none', ready: false }
          : { configured: true, providerType: 'openai', model: 'a-model', source: provider.source, credentialSource: ready ? 'stored' : 'none', ready },
        checks: body.checks.map((check) => {
          if (check.key === 'serverFlag') return { ...check, ok: true, status: 'ok' };
          if (!['provider', 'model', 'driverTools'].includes(check.key)) return check;
          return {
            ...check,
            ok: ready,
            status: ready ? 'ok' : 'blocked',
            ...(check.key === 'provider' && !ready
              ? { detailKey: provider === 'none' ? 'provider.unconfigured' : 'provider.noCredential' }
              : {}),
          };
        }),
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
  const summary = page.locator('#ai-dm-instructions');
  await instructions.fill('Not saved yet');
  await summary.click();
  await expect(instructions).toBeHidden();
  await summary.click();
  await expect(instructions).toHaveValue('Not saved yet');
});

test('Tab reaches every fold, and what is in an open one', async ({ page }) => {
  await page.goto(`/c/${seed().campaignId}/settings#ai-dm`);
  await expect(page.locator('#ai-dm')).toBeFocused();
  const folds = page.locator('#ai-dm details > summary');
  await expect(folds).toHaveCount(4);
  await page.getByRole('button', { name: 'Save budget' }).focus();
  // The notes with their links stand between the limit and the first fold.
  await expect(async () => {
    await page.keyboard.press('Tab');
    await expect(folds.first()).toBeFocused({ timeout: 100 });
  }).toPass({ timeout: 5_000, intervals: [0] });
  for (const index of [1, 2, 3]) {
    await page.keyboard.press('Tab');
    await expect(folds.nth(index)).toBeFocused();
  }
  for (let index = 0; index < 3; index += 1) await page.keyboard.press('Shift+Tab');
  await expect(folds.first()).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(page.locator('#ai-dm-instructions-input')).toBeFocused();
});

for (const defaultMode of ['co_dm', 'driver'] as const) test(`a campaign that follows a server default of ${defaultMode} shows the AI as off, and one press switches it on with the limit shown`, async ({ browser, page }) => {
  const adminContext = await browser.newContext({ storageState: stateFor('admin') });
  const admin = adminContext.request;
  const read = async (path: string) => (await admin.get(path)).json();
  const { experimentalAiDm } = await read('/api/v1/settings');
  const defaults = await read('/api/v1/settings/ai-seat-defaults');
  let campaignId: number | undefined;
  try {
    expect((await admin.patch('/api/v1/settings', { data: { experimentalAiDm: true } })).ok()).toBe(true);
    expect((await admin.put('/api/v1/settings/ai-seat-defaults', { data: { ...defaults, mode: defaultMode, tokenBudget: 50_000 } })).ok()).toBe(true);
    campaignId = (await (await page.request.post('/api/v1/campaigns', { data: { name: 'Follows the defaults' } })).json()).id as number;

    // The AI table page says the same, and has the setup steps.
    await page.goto(`/c/${campaignId}/table`);
    await expect(page.getByText('The AI DM is off', { exact: true })).toBeVisible();
    const tools = page.getByRole('listitem').filter({ hasText: 'Tools for running the game' });
    await expect(tools).toContainText('the AI needs a provider that can use tools');
    await expect(tools.getByRole('link')).toHaveCount(0); // The provider step above comes first.

    await page.goto(`/c/${campaignId}/settings#ai-dm`);
    const mode = page.locator('#ai-dm-mode');
    await expect(mode.getByRole('radio', { name: /^Me, without AI/ })).toBeChecked();
    await expect(page.getByLabel('Token budget')).toHaveValue('50000');
    await expect(page.locator('#ai-dm-budget')).toContainText('0 used · 50,000 left');
    await expect(page.getByTestId('ai-budget-empty')).toHaveCount(0);
    await expect(page.getByTestId('ai-dm-inherited-notice')).toContainText('token budget');
    await expect(page.getByTestId('ai-dm-inherited-notice')).not.toContainText('who runs the game');

    // No provider works yet, and still a limit can be saved, more than once.
    for (const limit of ['60000', '50000']) {
      await page.getByLabel('Token budget').fill(limit);
      await page.getByRole('button', { name: 'Save budget' }).click();
      await expect(page.locator('#ai-dm-budget')).toContainText(`${Number(limit).toLocaleString('en-US')} left`);
      await expect(mode.getByRole('radio', { name: /^Me, without AI/ })).toBeChecked();
    }

    const coDm = mode.locator('#ai-dm-mode-co_dm');
    await coDm.click();
    await expect(coDm).toBeChecked();
    const seat = (await (await page.request.get(`/api/v1/campaigns/${campaignId}/ai-dm`)).json()) as AiDmSeat;
    expect(seat).toMatchObject({ enabled: true, mode: 'co_dm', tokenBudget: 50_000, budgetRemaining: 50_000 });
  } finally {
    if (campaignId !== undefined) await page.request.delete(`/api/v1/campaigns/${campaignId}`);
    await admin.put('/api/v1/settings/ai-seat-defaults', { data: defaults });
    await admin.patch('/api/v1/settings', { data: { experimentalAiDm } });
    await adminContext.close();
  }
});

for (const provider of ['none', { ready: false, source: 'server' }] as const) {
  test(`${provider === 'none' ? 'no provider' : "a server provider without a key"}: a DM reads what to ask the server admin for`, async ({ page }) => {
    await withProvider(page, provider);
    await page.goto(`/c/${seed().campaignId}/settings#ai-dm`);
    const connection = page.locator('#ai-dm-connection');
    await expect(connection).toContainText(provider === 'none' ? 'No AI provider is set up' : "The server's AI provider has no key");
    await expect(connection).toContainText('Please set up a working AI provider');
    await expect(connection.getByRole('button', { name: 'Copy request' })).toBeVisible();
    await expect(connection.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
    await expect(connection.getByRole('link')).toHaveCount(1);
    await connection.getByRole('link', { name: 'Or use a provider of your own for this campaign' }).click();
    await expect(page.locator('#ai-dm-provider')).toBeFocused();
    await expect(page.getByTestId('ai-provider-form-campaign')).toBeVisible();
  });
}

test('without a server provider, a DM who is the server admin gets the AI console first', async ({ browser }) => {
  const context = await browser.newContext({ storageState: stateFor('admin') });
  const page = await context.newPage();
  const { id } = await (await context.request.post('/api/v1/campaigns', { data: { name: 'Run by the admin' } })).json();
  try {
    await withProvider(page, 'none', id);
    await page.goto(`/c/${id}/settings#ai-dm`);
    const links = page.locator('#ai-dm-connection').getByRole('link');
    await expect(links).toHaveCount(2);
    await expect(links.first()).toHaveText(/Open AI console/);
    await expect(links.first()).toHaveAttribute('href', '/admin/ai');
    await expect(links.last()).toHaveAttribute('href', `/c/${id}/settings#ai-dm-provider`);
    await expect(page.locator('#ai-dm-connection').getByRole('button', { name: 'Copy request' })).toHaveCount(0);
  } finally {
    await context.request.delete(`/api/v1/campaigns/${id}`);
    await context.close();
  }
});

test('missing table limits and support notes show without opening a fold', async ({ page }) => {
  await page.route(`**/api/v1/campaigns/${seed().campaignId}/ai-dm/readiness`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as AiDmReadiness;
    await route.fulfill({
      response,
      json: {
        ...body,
        checks: body.checks.map((check) => check.key === 'rulesContent'
          ? { ...check, ok: false, status: 'warning', detailKey: 'rulesContent.missing' }
          : check.key === 'supportConsent'
            ? { ...check, ok: false, status: 'warning', detailKey: 'supportConsent.counts', detailParams: { consented: 0, total: 2, tableConsented: 0 } }
            : check),
      },
    });
  });
  await page.goto(`/c/${seed().campaignId}/settings#ai-dm`);
  await expect(openFolds(page)).toHaveCount(0);
  const limits = page.getByTestId('ai-check-rulesContent');
  await expect(limits).toBeVisible();
  await expect(limits.getByRole('link', { name: 'Open session zero' })).toHaveAttribute('href', `/c/${seed().campaignId}/session-zero`);
  const notes = page.getByTestId('ai-check-supportConsent');
  await expect(notes).toContainText('The AI may use 0 of 2 support notes');
  await expect(notes.getByRole('link', { name: 'Open support notes' })).toBeVisible();
});

test("a working connection is tested at the campaign's own address", async ({ page }) => {
  await withProvider(page, { ready: true, source: 'campaign' });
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
  // The row no longer claims to be ready, and leads to the form that repairs it.
  await expect(connection).toContainText("Not ready: openai / a-model, this campaign's own.");
  await expect(connection.getByText(/^Ready/)).toHaveCount(0);
  await connection.getByRole('link', { name: /Change this campaign's provider/ }).click();
  await expect(page.locator('#ai-dm-provider')).toBeFocused();

  answer = { ok: true, actions: 'ok', error: null };
  await connection.getByRole('button', { name: 'Test connection' }).click();
  await expect(connection).toContainText('Ready: openai / a-model');
  await expect(connection.getByRole('link')).toHaveCount(0);
});

test("when the server's provider fails the test, a DM reads what to ask the server admin for", async ({ page }) => {
  await withProvider(page, { ready: true, source: 'server' });
  await page.route(`**/api/v1/campaigns/${seed().campaignId}/ai-provider/test`, (route) =>
    route.fulfill({ status: 201, json: { ok: false, actions: 'not_tested', error: 'HTTP 401' } }));
  await page.goto(`/c/${seed().campaignId}/settings#ai-dm`);
  const connection = page.locator('#ai-dm-connection');
  await connection.getByRole('button', { name: 'Test connection' }).click();
  await expect(connection).toContainText('Not ready: openai / a-model, from the server.');
  await expect(connection.getByRole('button', { name: 'Copy request' })).toBeVisible();
});

test('a provider without tools is ready to help the DM, and not to run the game', async ({ page }) => {
  await withProvider(page, { ready: true, source: 'server' });
  let mode: AiDmSeat['mode'] = 'co_dm';
  await page.route(`**/api/v1/campaigns/${seed().campaignId}/ai-dm`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), mode, enabled: true } });
  });
  await page.route(`**/api/v1/campaigns/${seed().campaignId}/ai-provider/test`, (route) =>
    route.fulfill({ status: 201, json: { ok: true, actions: 'failed', error: null } }));

  const connection = page.locator('#ai-dm-connection');
  await page.goto(`/c/${seed().campaignId}/settings#ai-dm`);
  await connection.getByRole('button', { name: 'Test connection' }).click();
  await expect(connection.getByRole('status')).toContainText('The connection works, so the AI can help you.');
  await expect(connection).toContainText('Ready: openai / a-model, from the server.');
  await expect(connection.getByRole('button', { name: 'Copy request' })).toHaveCount(0);

  mode = 'driver';
  await page.reload();
  await connection.getByRole('button', { name: 'Test connection' }).click();
  await expect(connection.getByRole('status')).toContainText("Connected, but actions don't work");
  await expect(connection).toContainText('Not ready: openai / a-model, from the server.');
  await expect(connection.getByRole('button', { name: 'Copy request' })).toBeVisible();
});

test('a test that does not reach the provider says to try again, and keeps what is known', async ({ page }) => {
  await withProvider(page, { ready: true, source: 'server' });
  const address = `**/api/v1/campaigns/${seed().campaignId}/ai-provider/test`;
  const connection = page.locator('#ai-dm-connection');
  const status = connection.getByRole('status');
  const tryIt = connection.getByRole('button', { name: 'Test connection' });
  await page.goto(`/c/${seed().campaignId}/settings#ai-dm`);

  await page.route(address, (route) => route.abort());
  await tryIt.click();
  await expect(status).toHaveText("The test didn't reach the provider. Try again in a minute.");
  await expect(connection).toContainText('Ready: openai / a-model');
  await expect(connection.getByRole('button', { name: 'Copy request' })).toHaveCount(0);

  await page.unroute(address);
  await page.route(address, (route) => route.fulfill({ status: 429, json: { message: 'ThrottlerException: Too Many Requests' } }));
  await tryIt.click();
  await expect(status).toHaveText("The test didn't reach the provider. Try again in a minute.");
  await expect(connection).toContainText('Ready: openai / a-model');

  // What the server refuses is not repaired by waiting.
  await page.unroute(address);
  await page.route(address, (route) => route.fulfill({ status: 400, json: { message: 'This model is not allowed.' } }));
  await tryIt.click();
  await expect(status).toHaveText('The test failed. This model is not allowed.');
  await expect(connection).toContainText('Not ready: openai / a-model');
});

test('a save that fails after its fold was closed opens it, and the closed fold says it too', async ({ page }) => {
  const campaign = seed().campaignId;
  await page.route(`**/api/v1/campaigns/${campaign}/ai-dm`, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({ status: 500, json: { code: 'internal_error', message: 'The disk is full.' } });
  });
  await page.goto(`/c/${campaign}/settings#ai-dm-instructions`);
  const summary = page.locator('#ai-dm-instructions');
  await page.locator('#ai-dm-instructions-input').fill('Be terse');
  await page.getByRole('button', { name: 'Save instructions' }).click();
  await summary.click();
  await expect(openFolds(page)).toHaveCount(0);

  await expect(page.getByRole('alert').filter({ hasText: 'The disk is full.' })).toBeVisible();
  const note = summary.getByText('Save failed for AI instructions. The disk is full.');
  await expect(note).toBeHidden(); // Not twice while the fold is open.
  await summary.click();
  await expect(note).toBeVisible();
});
