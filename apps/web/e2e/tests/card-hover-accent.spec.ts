/**
 * Every card that leads somewhere shows it in the same colour under the pointer: the accent colour
 * of the reader's theme (#644). Replaced a check of the source text (#2327); that no other hover
 * colour is written into a page is in card-hover-accent.unit.spec.ts.
 */
import { expect, test, type APIRequestContext, type Locator } from '@playwright/test';
import { stateFor } from './seed';

async function create(api: APIRequestContext, path: string, data: object): Promise<number> {
  const answer = await api.post(`/api/v1/${path}`, { data });
  expect(answer.ok(), `${path}: ${answer.status()}`).toBe(true);
  return ((await answer.json()) as { id: number }).id;
}

async function expectAccentUnderPointer(link: Locator): Promise<void> {
  const card = link.locator('xpath=(self::*|descendant::*|ancestor::*)[contains(concat(" ", @class, " "), " cf-card ") or contains(concat(" ", @class, " "), " cf-inset ")]').last();
  await link.page().mouse.move(0, 0);
  const accent = await card.evaluate((el) => {
    const probe = el.appendChild(document.createElement('i'));
    probe.style.border = '1px solid var(--cf-accent-hover)';
    const colour = getComputedStyle(probe).borderTopColor;
    probe.remove();
    return colour;
  });
  await expect(card).not.toHaveCSS('border-top-color', accent);
  await link.hover();
  await expect.soft(card).toHaveCSS('border-top-color', accent, { timeout: 2000 });
}

test.use({ storageState: stateFor('dm') });

test('the cards of the lists, the search and the pages of a world', async ({ page }) => {
  const api = page.request;
  const campaign = await create(api, 'campaigns', { name: 'Hover 644' });
  try {
    const world = `campaigns/${campaign}`;
    const harbour = await create(api, `${world}/locations`, { name: 'Hover Harbour', status: 'explored' });
    await create(api, `${world}/locations`, { name: 'Hover Cellar', status: 'explored', parentId: harbour });
    const guild = await create(api, `${world}/factions`, { name: 'Hover Guild' });
    const keeper = await create(api, `${world}/npcs`, { name: 'Hover Keeper', locationId: harbour, factionId: guild });
    await create(api, `${world}/quests`, { title: 'Hover Errand', giverNpcId: keeper });
    await create(api, `${world}/characters`, { name: 'Hover Hero' });

    const cards: [path: string, names: RegExp[]][] = [
      ['npcs', [/Hover Keeper/]],
      [`npcs/${keeper}`, [/Hover Errand/]],
      ['locations', [/Hover Harbour/]],
      [`locations/${harbour}`, [/Hover Keeper/, /Hover Errand/, /Hover Cellar/]],
      ['factions', [/Hover Guild/]],
      [`factions/${guild}`, [/Hover Keeper/]],
      ['party', [/Hover Hero/]],
      ['search?q=Hover%20Harbour', [/Hover Harbour/]],
    ];
    for (const [path, names] of cards) {
      await page.goto(`/c/${campaign}/${path}`);
      for (const name of names) {
        await test.step(`${path}: ${name.source}`, () => expectAccentUnderPointer(page.getByRole('main').getByRole('link', { name }).last()));
      }
    }
  } finally {
    await api.delete(`/api/v1/campaigns/${campaign}`);
  }
});

test.describe('for the administrator', () => {
  test.use({ storageState: stateFor('admin') });
  test('the cards that lead to the administration pages', async ({ page }) => {
    await page.goto('/admin');
    await expectAccentUnderPointer(page.getByRole('main').locator('a[href="/admin/ai"], a[href="/admin/auth"]').first());
  });
});
