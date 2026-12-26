import { expect, test, type Browser, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { seed, stateFor } from './seed';

const categories = [
  { id: 'campaign', name: 'Campaign' },
  { id: 'gameplay-rules', name: 'Gameplay / Rules' },
  { id: 'ai', name: 'AI' },
  { id: 'data', name: 'Data' },
  { id: 'lifecycle', name: 'Lifecycle' },
] as const;
const categoryNames = categories.map((category) => category.name);

/** This section is on the page, and the other four are mounted but hidden. */
async function expectOnlySection(page: Page, id: string): Promise<void> {
  for (const category of categories) {
    const section = page.locator(`#${category.id}`);
    await expect(section).toHaveCount(1);
    await expect(section).toBeVisible({ visible: category.id === id });
  }
}

function settingsPath(hash = ''): string {
  return `/c/${seed().campaignId}/settings${hash}`;
}

async function openAt(
  browser: Browser,
  viewport: { width: number; height: number },
  hash = '#campaign',
): Promise<{ context: Awaited<ReturnType<Browser['newContext']>>; page: Page }> {
  const context = await browser.newContext({ storageState: stateFor('dm'), viewport });
  const page = await context.newPage();
  await page.goto(settingsPath(hash));
  await expect(page.getByRole('heading', { level: 1, name: 'Campaign settings' })).toBeVisible();
  return { context, page };
}

test.describe('campaign settings section navigation', () => {
  test('desktop side navigation preserves hashes, history, focus, order, and landmarks', async ({ browser }) => {
    const { context, page } = await openAt(browser, { width: 1440, height: 900 });
    const navigation = page.getByRole('navigation', { name: 'Settings sections' });

    await expect(navigation).toBeVisible();
    await expect(page.locator('.settings-compact-nav')).toBeHidden();
    await expect(page.getByRole('main')).toHaveCount(1);
    await expect(navigation.getByRole('link')).toHaveCount(categoryNames.length);
    expect(await navigation.getByRole('link').allTextContents()).toEqual([...categoryNames]);

    for (const { id, name } of categories) {
      const link = navigation.getByRole('link', { name, exact: true });
      await link.click();
      await expect(link).toHaveAttribute('aria-current', 'location');
      await expect(page.getByRole('region', { name, exact: true })).toBeVisible();
      await expectOnlySection(page, id);
      const accessibilityScan = await new AxeBuilder({ page }).include('.settings-page').analyze();
      expect(accessibilityScan.violations, name).toEqual([]);
    }
    expect(await page.locator('.settings-category').evaluateAll((sections) => sections.map((section) => section.id))).toEqual([
      'campaign',
      'gameplay-rules',
      'ai',
      'data',
      'lifecycle',
    ]);
    expect(await page.locator('#lifecycle').evaluate((section) => section.lastElementChild?.id)).toBe('danger-zone');
    await expect(page.locator('#danger-zone')).toHaveCSS('border-left-style', 'solid');

    const gameplay = navigation.getByRole('link', { name: 'Gameplay / Rules' });
    await gameplay.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#gameplay-rules$/);
    await expect(gameplay).toHaveAttribute('aria-current', 'location');
    await expect(page.locator('#gameplay-rules')).toBeFocused();

    const ai = navigation.getByRole('link', { name: 'AI', exact: true });
    await ai.click();
    await expect(page).toHaveURL(/#ai$/);
    await expect(page.locator('#ai')).toBeFocused();
    await expectOnlySection(page, 'ai');

    await page.goBack();
    await expect(page).toHaveURL(/#gameplay-rules$/);
    await expect(gameplay).toHaveAttribute('aria-current', 'location');
    await expect(page.locator('#gameplay-rules')).toBeFocused();
    await expectOnlySection(page, 'gameplay-rules');

    await page.goForward();
    await expect(page).toHaveURL(/#ai$/);
    await expect(ai).toHaveAttribute('aria-current', 'location');
    await expect(page.locator('#ai')).toBeFocused();
    await context.close();
  });

  test('direct card and delayed AI subsection links focus their target and select their category', async ({ browser }) => {
    const { context, page } = await openAt(browser, { width: 1440, height: 900 }, '#status');
    const navigation = page.getByRole('navigation', { name: 'Settings sections' });

    await expect(page.locator('#status')).toBeFocused();
    await expect(navigation.getByRole('link', { name: 'Lifecycle' })).toHaveAttribute('aria-current', 'location');

    await page.goto(settingsPath('#ai-dm-provider'));
    await expect(page.locator('#ai-dm-provider')).toBeFocused();
    await expect(navigation.getByRole('link', { name: 'AI', exact: true })).toHaveAttribute('aria-current', 'location');
    await expect(page.locator('[id="ai-dm-budget"]')).toHaveCount(1);
    await expect(page.getByRole('spinbutton', { name: 'Token budget' })).toHaveAttribute('id', 'ai-dm-budget-input');

    // A link inside the section stays in the section.
    await page.getByRole('link', { name: 'AI privacy notice' }).click();
    await expect(page.getByTestId('ai-provider-privacy-notice')).toBeInViewport();
    await expectOnlySection(page, 'ai');
    await context.close();
  });

  test('an address that names no section opens the first one', async ({ browser }) => {
    const { context, page } = await openAt(browser, { width: 1440, height: 900 }, '#not-a-settings-section');
    await expectOnlySection(page, 'campaign');
    await expect(page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Campaign' }))
      .toHaveAttribute('aria-current', 'location');
    await context.close();
  });

  test('text that is not saved is still there after looking at other sections', async ({ browser }) => {
    const { context, page } = await openAt(browser, { width: 1440, height: 900 });
    const navigation = page.getByRole('navigation', { name: 'Settings sections' });
    const description = page.locator('#settings-desc');
    const copyName = page.locator('#settings-clone-name');

    await description.fill('A draft that is not saved');
    await navigation.getByRole('link', { name: 'Data' }).click();
    await expect(description).toBeHidden();
    await page.locator('#data .settings-fold > summary').click();
    await copyName.fill('An unsaved copy name');
    await navigation.getByRole('link', { name: 'Campaign' }).click();
    await expect(copyName).toBeHidden();
    await expect(description).toBeVisible();
    await expect(description).toHaveValue('A draft that is not saved');
    await page.goBack();
    await expect(copyName).toBeVisible();
    await expect(copyName).toHaveValue('An unsaved copy name');
    await context.close();
  });

  test('links from other pages open the section they name', async ({ browser }) => {
    const { campaignId } = seed();
    const context = await browser.newContext({ storageState: stateFor('dm'), viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    // The archived-campaign banner. Only what this browser reads says "paused"; the shared campaign stays active.
    const campaignUrl = `**/api/v1/campaigns/${campaignId}`;
    const asPaused = (body: unknown) => (body as { id: number }).id === campaignId
      ? { ...(body as object), status: 'paused' }
      : body;
    await page.route('**/api/v1/campaigns', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: ((await response.json()) as unknown[]).map(asPaused) });
    });
    await page.route(campaignUrl, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: asPaused(await response.json()) });
    });
    await page.goto(`/c/${campaignId}/quests`);
    await page.getByRole('link', { name: 'Reactivate in Settings' }).click();
    await expect(page.locator('#status')).toBeFocused();
    await expectOnlySection(page, 'lifecycle');
    await page.unroute('**/api/v1/campaigns');
    await page.unroute(campaignUrl);

    // The scribe panel, when the AI is not set up.
    await page.route(`${campaignUrl}/ai-dm`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), enabled: true, mode: 'co_dm' } });
    });
    await page.route(`${campaignUrl}/scribe/run`, (route) => route.fulfill({
      status: 201,
      json: {
        job: {
          id: 999,
          campaignId,
          trigger: 'manual',
          status: 'no_provider',
          detail: 'No AI provider is configured.',
          createdAt: new Date().toISOString(),
        },
        proposalIds: [],
        dryRun: true,
        preview: null,
      },
    }));
    await page.goto(`/c/${campaignId}/sessions`);
    const scribe = page.locator('.card').filter({ has: page.getByRole('heading', { name: 'AI Scribe' }) });
    await scribe.getByRole('button', { name: 'Show', exact: true }).click();
    await scribe.getByRole('button', { name: 'Preview first' }).click();
    await page.getByRole('button', { name: 'Generate preview' }).click();
    await scribe.getByRole('link', { name: 'Open AI DM settings' }).click();
    await expect(page.locator('#ai-dm')).toBeFocused();
    await expectOnlySection(page, 'ai');
    await context.close();
  });

  test('a phone opens a section or its first card with the section list in view, in Arabic too', async ({ browser }) => {
    for (const { locale, viewport } of [
      { locale: 'en', viewport: { width: 320, height: 640 } },
      { locale: 'ar', viewport: { width: 375, height: 812 } },
    ]) {
      const context = await browser.newContext({ storageState: stateFor('dm'), viewport });
      await context.addInitScript((value) => {
        localStorage.setItem('cf.lang', JSON.stringify({ version: 1, mode: 'language', locale: value }));
      }, locale);
      const page = await context.newPage();
      const firstCards = [
        { id: 'status', section: 'lifecycle' },
        { id: 'rule-system', section: 'gameplay-rules' },
        { id: 'ai-dm', section: 'ai' },
        { id: 'export', section: 'data' },
      ];
      for (const { id, section } of [...categories.map((category) => ({ id: category.id, section: category.id })), ...firstCards]) {
        await page.goto(settingsPath(`#${id}`));
        await expect(page.locator(`#${id}`)).toBeFocused();
        await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
        await expectOnlySection(page, section);
        // The page scrolls to the section more than once while it loads; the last pass is after a second.
        await page.waitForTimeout(1_100);
        const listIsOnTop = await page.locator('.settings-compact-nav summary').evaluate((summary) => {
          const { x, y, width, height } = summary.getBoundingClientRect();
          return summary.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        });
        expect(listIsOnTop, `${locale} ${id}`).toBe(true);
      }
      await context.close();
    }
  });

  test('tablet uses a keyboard-operable compact disclosure', async ({ browser }) => {
    const { context, page } = await openAt(browser, { width: 820, height: 1180 });
    const disclosure = page.locator('.settings-compact-nav');
    const summary = disclosure.locator('summary');

    await expect(page.locator('.settings-side-nav')).toBeHidden();
    await expect(disclosure).toBeVisible();
    await expect(summary).toContainText('Jump to section: Campaign');
    await summary.focus();
    await page.keyboard.press('Enter');
    await expect(disclosure).toHaveAttribute('open', '');

    const compactNavigation = disclosure.getByRole('navigation', { name: 'Campaign settings sections' });
    await page.keyboard.press('Tab');
    await expect(compactNavigation.getByRole('link', { name: 'Campaign', exact: true })).toBeFocused();
    const rulesLink = compactNavigation.getByRole('link', { name: 'Gameplay / Rules' });
    await rulesLink.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#gameplay-rules$/);
    await expect(page.locator('#gameplay-rules')).toBeFocused();
    await expect(disclosure).not.toHaveAttribute('open', '');
    await expect(summary).toContainText('Jump to section: Gameplay / Rules');
    await context.close();
  });

  test('mobile navigation and content reflow with 200% text without horizontal clipping', async ({ browser }) => {
    const { context, page } = await openAt(browser, { width: 375, height: 812 }, '#data');
    const disclosure = page.locator('.settings-compact-nav');

    await expect(disclosure).toBeVisible();
    await expect(disclosure.locator('summary')).toContainText('Jump to section: Data');
    await page.addStyleTag({ content: 'body { font-size: 30px !important; }' });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    await disclosure.locator('summary').click();
    const links = disclosure.getByRole('link');
    for (const link of await links.all()) {
      expect((await link.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    await disclosure.getByRole('link', { name: 'Lifecycle' }).click();
    await expect(page).toHaveURL(/#lifecycle$/);
    await expect(page.locator('#lifecycle')).toBeFocused();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await context.close();
  });

  test('a hashless settings route canonicalizes with replace instead of adding a history stop', async ({ browser }) => {
    const context = await browser.newContext({ storageState: stateFor('dm'), viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`/c/${seed().campaignId}`);
    await page.goto(settingsPath());
    await expect(page).toHaveURL(/\/settings#campaign$/);
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/c/${seed().campaignId}/?$`));
    await context.close();
  });
});
