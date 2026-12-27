import { expect, test, type Page } from '@playwright/test';
import { startFakeOpen5e } from '../../../server/test/fake-open5e';
import { stateFor } from './seed';

/**
 * Issue #539 — the New Campaign wizard must persist the selected rule pack on
 * POST (atomic create) and must not navigate when that write fails.
 */

const E2E_PACK_NAME = 'E2E Open5e action fixtures';
const E2E_PACK_SLUG = 'e2e-open5e-actions';

async function routeEmptyRulePacks(page: Page) {
  await page.route('**/api/v1/rules/packs', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
}

/** The wizard moves the focus to the step heading one frame after the step opens: wait for it before using keys. */
async function goToRulesetStep(page: Page) {
  await page.getByRole('button', { name: /Next: rule system/ }).click();
  await expect(page.getByRole('heading', { name: 'Rule system', exact: true })).toBeFocused();
}

async function openRulesetStep(page: Page, campaignName: string) {
  await page.goto('/?newCampaign=1');
  await page.getByLabel('Name').fill(campaignName);
  await goToRulesetStep(page);
  await expect(page.getByRole('radio', { name: /None \/ homebrew/ })).toBeVisible();
}

async function openRulesetStepWithEmptyPacks(page: Page, campaignName: string) {
  await routeEmptyRulePacks(page);
  await openRulesetStep(page, campaignName);
}

/** Creates the campaign with the given button and returns what was sent and what came back. */
async function createCampaign(page: Page, button: string) {
  const response = page.waitForResponse(
    (res) => new URL(res.url()).pathname === '/api/v1/campaigns' && res.request().method() === 'POST',
  );
  await page.getByRole('button', { name: button, exact: true }).click();
  const res = await response;
  expect(res.status()).toBe(201);
  return {
    sent: res.request().postDataJSON() as { name: string; ruleSystem?: string },
    campaign: (await res.json()) as { id: number; ruleSystem: string },
  };
}

test.describe('New campaign rule system persistence (#539)', () => {
  test.use({ storageState: stateFor('dm') });

  test('POST includes ruleSystem and settings reflect the installed pack', async ({ page }) => {
    const campaignName = `E2E539 persist ${Date.now()}`;

    await page.goto('/?newCampaign=1');
    await page.getByLabel('Name').fill(campaignName);
    await page.getByRole('button', { name: /Next: rule system/ }).click();
    await page.getByRole('radio', { name: E2E_PACK_NAME }).click();

    const createReq = page.waitForRequest(
      (req) =>
        req.url().includes('/api/v1/campaigns') &&
        req.method() === 'POST' &&
        (req.postDataJSON() as { ruleSystem?: string })?.ruleSystem === E2E_PACK_SLUG,
    );
    const createRes = page.waitForResponse(
      (res) => res.url().includes('/api/v1/campaigns') && res.request().method() === 'POST' && res.status() === 201,
    );

    await page.getByRole('button', { name: 'Create campaign' }).click();
    await createReq;
    const response = await createRes;
    const body = (await response.json()) as { id: number; ruleSystem: string };
    expect(body.ruleSystem).toBe(E2E_PACK_SLUG);

    await expect(page).toHaveURL(new RegExp(`/c/${body.id}$`));

    await page.goto(`/c/${body.id}/settings#rule-system`);
    const ruleCard = page.locator('.card').filter({ hasText: 'Rule system' }).first();
    await expect(ruleCard.getByText(E2E_PACK_NAME, { exact: true })).toBeVisible();
    await expect(ruleCard.getByText('pack installed')).toBeVisible();
    // The pack of this test is no game that Campfire knows.
    await expect(ruleCard).toContainText('Your game now: Campfire counts as in D&D 5e here');

    await page.request.delete(`/api/v1/campaigns/${body.id}`).catch(() => {});
  });

  test('settings say what a switch to another game brings, and offer no pack that is only text (#2492)', async ({ page }) => {
    const created = await page.request.post('/api/v1/campaigns', { data: { name: `E2E2492 ${Date.now()}` } });
    const { id } = (await created.json()) as { id: number };
    await page.route('**/api/v1/rules/packs', async (route) => {
      const installed = (await (await route.fetch()).json()) as Array<Record<string, unknown>>;
      const pack = { ...installed[0], kind: 'base', extendsPackSlug: null };
      await route.fulfill({ json: [
        { ...pack, id: 9001, slug: 'pf2e-srd', name: 'Pathfinder 2e' },
        { ...pack, id: 9002, slug: 'cepheus-srd', name: 'Cepheus Engine SRD' },
      ] });
    });
    try {
      await page.goto(`/c/${id}/settings#rule-system`);
      const ruleCard = page.locator('#rule-system');
      const select = ruleCard.getByLabel('Change rule system');
      await expect(select.locator('option')).toHaveText(['None / homebrew', /^Pathfinder 2e/]);
      await select.selectOption('pf2e-srd');
      await expect(ruleCard).toContainText('You do or check yourself: skills, saving throws');
    } finally {
      await page.request.delete(`/api/v1/campaigns/${id}`);
    }
  });

  test('a failed ruleset create shows an error and keeps the wizard open', async ({ page }) => {
    const failMessage = 'E2E539 simulated ruleSystem write failure';

    await page.route('**/api/v1/campaigns', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const payload = route.request().postDataJSON() as { ruleSystem?: string };
      if (!payload?.ruleSystem) return route.continue();
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ message: failMessage, statusCode: 400 }),
      });
    });

    await page.goto('/?newCampaign=1');
    await page.getByLabel('Name').fill(`E2E539 fail ${Date.now()}`);
    await page.getByRole('button', { name: /Next: rule system/ }).click();
    await page.getByRole('radio', { name: E2E_PACK_NAME }).click();
    await page.getByRole('button', { name: 'Create campaign' }).click();

    await expect(page.getByText(failMessage)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'New campaign' })).toBeVisible();
    await expect(page).not.toHaveURL(/\/c\/\d+$/);
    await expect(page.getByRole('button', { name: 'Create campaign' })).toBeEnabled();
  });

  test('homebrew create says how Campfire counts and omits ruleSystem instead of assigning 5e', async ({ page }) => {
    const campaignName = `E2E508 homebrew ${Date.now()}`;
    await openRulesetStepWithEmptyPacks(page, campaignName);

    await expect(page.getByRole('radio', { name: /None \/ homebrew/ })).toBeVisible();
    await expect(page.getByText('Before you create with None / homebrew')).toBeVisible();
    await expect(page.getByRole('radio', { name: /None \/ homebrew/ })).toContainText('Campfire counts as in D&D 5e here');
    await expect(page.getByText('What a condition does and what a new level brings, you do yourself.', { exact: false })).toBeVisible();
    await expect(page.getByText('D&D Beyond import:', { exact: true })).toBeVisible();
    await expect(page.getByText('Change later in Settings')).toBeVisible();

    const createReq = page.waitForRequest((req) => {
      if (!req.url().includes('/api/v1/campaigns') || req.method() !== 'POST') return false;
      const payload = req.postDataJSON() as { ruleSystem?: string };
      return !Object.prototype.hasOwnProperty.call(payload, 'ruleSystem');
    });
    const createRes = page.waitForResponse(
      (res) => res.url().includes('/api/v1/campaigns') && res.request().method() === 'POST' && res.status() === 201,
    );

    await page.getByRole('button', { name: 'Create campaign' }).click();
    await createReq;
    const response = await createRes;
    const body = (await response.json()) as { id: number; ruleSystem: string };
    expect(body.ruleSystem).toBe('');

    await page.request.delete(`/api/v1/campaigns/${body.id}`).catch(() => {});
  });
});

test.describe('Installing the rules in the wizard (#2322)', () => {
  test.describe('server admin', () => {
    test.use({ storageState: stateFor('admin') });

    test('D&D 5e is the default; a failed download can be repeated and the campaign then uses the rules', async ({ page }) => {
      const source = await startFakeOpen5e();
      const campaignName = `E2E2322 install ${Date.now()}`;
      // The real install route and importer, but with a local source instead of the internet.
      // Nothing listens on port 1, so the first attempt fails.
      let url = 'http://127.0.0.1:1/v2';
      await page.route('**/api/v1/rules/packs/install', (route) =>
        route.continue({ postData: { ...(route.request().postDataJSON() as object), url } }),
      );
      let campaignId: number | null = null;
      try {
        await openRulesetStep(page, campaignName);
        const game = page.getByRole('radio', { name: 'D&D 5e SRD' });
        await expect(game).toBeChecked();
        await expect(page.getByText('Rules not installed yet').first()).toBeVisible();
        await expect(page.getByRole('radio', { name: /Pathfinder 1e|Starfinder 1e|13th Age \(|OSR|Cepheus/ })).toHaveCount(0);
        await expect(page.getByText('bring your own book', { exact: false })).toBeVisible();

        const install = page.getByRole('button', { name: 'Install the rules' });
        await install.press('Enter');
        await expect(page.getByRole('alert').getByText('The rules could not be installed.', { exact: false })).toBeVisible();
        await expect(install).toBeFocused();

        await page.getByRole('button', { name: '← Back' }).click();
        await expect(page.getByLabel('Name')).toHaveValue(campaignName);
        await goToRulesetStep(page);

        url = source.baseUrl;
        await install.press('Enter');
        await expect(page.getByRole('radio', { name: 'Open5e SRD' })).toBeChecked();
        await expect(page.getByRole('radio', { name: 'Open5e SRD' })).toBeFocused();
        await expect(install).toHaveCount(0);

        const { sent, campaign } = await createCampaign(page, 'Create campaign');
        campaignId = campaign.id;
        expect(sent.name).toBe(campaignName);
        expect(campaign.ruleSystem).toBe('open5e-srd');
      } finally {
        await source.close();
        if (campaignId !== null) await page.request.delete(`/api/v1/campaigns/${campaignId}`);
        const packs = (await (await page.request.get('/api/v1/rules/packs')).json()) as Array<{ id: number; slug: string }>;
        const installed = packs.find((pack) => pack.slug === 'open5e-srd');
        if (installed) await page.request.delete(`/api/v1/rules/packs/${installed.id}`);
      }
    });

    test('the campaign can be created without the rules', async ({ page }) => {
      await openRulesetStepWithEmptyPacks(page, `E2E2322 without ${Date.now()}`);
      await page.getByRole('radio', { name: 'Pathfinder 2e' }).click();
      const { sent, campaign } = await createCampaign(page, 'Create without the rules');
      expect(sent).not.toHaveProperty('ruleSystem');
      expect(campaign.ruleSystem).toBe('');
      await page.request.delete(`/api/v1/campaigns/${campaign.id}`);
    });
  });

  test.describe('somebody who may not install rules', () => {
    test.use({ storageState: stateFor('dm') });

    test('sees who can, is offered no install, and keeps the typed text over a reload until Cancel', async ({ page }) => {
      const campaignName = `E2E2322 dm ${Date.now()}`;
      await openRulesetStepWithEmptyPacks(page, campaignName);
      await expect(page.getByText('Only a server admin can install rules', { exact: false })).toBeVisible();
      await expect(page.getByRole('radio')).toHaveCount(1);
      await expect(page.getByRole('radio', { name: /None \/ homebrew/ })).toBeChecked();
      await expect(page.getByRole('button', { name: 'Install the rules' })).toHaveCount(0);
      await expect(page.locator('a[href^="/admin"]')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Create campaign' })).toBeEnabled();

      await page.reload();
      await expect(page.getByLabel('Name')).toHaveValue(campaignName);
      await page.getByRole('button', { name: 'Cancel' }).click();
      await page.goto('/?newCampaign=1');
      await expect(page.getByLabel('Name')).toHaveValue('');
    });
  });
});
