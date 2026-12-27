import { expect, request, test, type Locator } from '@playwright/test';
import { sheetText } from '../lib/sheetText';
import { assertAxeClean, createAxeBuilder } from '../lib/axe';
import { CREDS } from '../global-setup';
import {
  hpDeltaLabel,
  hpFullHealLabel,
  saveProficiencyLabel,
  skillProficiencyLabel,
} from '../../src/features/characters/characterSheetA11y';
import { seed, stateFor } from './seed';

/**
 * Issue #448 — name every skill, save, XP, and HP control on the character sheet.
 *
 * Edit mode (owner/DM): unique proficiency names + pressed state, labeled XP
 * award with help/error, contextual HP buttons. Non-owners must not receive a
 * full sheet at all, including its controls.
 */

test.describe('character sheet accessibility (issue #448)', () => {
  test.describe('edit mode', () => {
    test.use({ storageState: stateFor('player') });

    let characterId = 0;
    const name = `448 A11y PC ${Date.now()}`;

    test.beforeAll(async ({ baseURL }) => {
      const ctx = await request.newContext({ baseURL: baseURL! });
      await ctx.post('/api/v1/auth/login', { data: CREDS.player });
      try {
        const me = await (await ctx.get('/api/v1/me')).json();
        const playerUserId = String(me.user.id);
        const res = await ctx.post(`/api/v1/campaigns/${seed().campaignId}/characters`, {
          data: {
            name,
            className: 'Rogue',
            level: 3,
            ownerUserId: playerUserId,
            ac: 14,
            hpCurrent: 18,
            hpMax: 24,
            xp: 900,
            stats: { STR: 10, DEX: 16, CON: 12, INT: 12, WIS: 14, CHA: 10 },
            saveProficiencies: ['DEX'],
            skills: { Stealth: 'proficient', Perception: 'expertise' },
          },
        });
        if (!res.ok()) throw new Error(`create character -> ${res.status()}: ${await res.text()}`);
        characterId = ((await res.json()) as { id: number }).id;
      } finally {
        await ctx.dispose();
      }
    });

    test.afterAll(async ({ baseURL }) => {
      if (!characterId) return;
      const ctx = await request.newContext({ baseURL: baseURL! });
      await ctx.post('/api/v1/auth/login', { data: CREDS.dm });
      try {
        await ctx.delete(`/api/v1/characters/${characterId}`);
      } finally {
        await ctx.dispose();
      }
    });

    test('names save/skill/XP/HP controls, announces XP errors, and is axe-clean', async ({ page }) => {
      const { campaignId } = seed();
      await page.goto(`/c/${campaignId}/characters/${characterId}`);
      await expect(page.getByRole('heading', { name })).toBeVisible();

      const saves = page.locator('section', { hasText: 'Saving throws' }).first();
      const dexSaveProf = saves.getByRole('button', { name: saveProficiencyLabel(sheetText, 'DEX', true) });
      await expect(dexSaveProf).toBeVisible();
      await expect(dexSaveProf).toHaveAttribute('aria-pressed', 'true');
      const strSaveProf = saves.getByRole('button', { name: saveProficiencyLabel(sheetText, 'STR', false) });
      await expect(strSaveProf).toBeVisible();
      await expect(strSaveProf).toHaveAttribute('aria-pressed', 'false');
      // Glyph-only names must not be the accessible name.
      await expect(saves.getByRole('button', { name: '○', exact: true })).toHaveCount(0);

      const skills = page.locator('section', { hasText: 'Skills' }).first();
      await expect(
        skills.getByRole('button', { name: skillProficiencyLabel(sheetText, 'Stealth', 'proficient') }),
      ).toHaveAttribute('aria-pressed', 'true');
      await expect(
        skills.getByRole('button', { name: skillProficiencyLabel(sheetText, 'Perception', 'expertise') }),
      ).toBeVisible();
      await expect(
        skills.getByRole('button', { name: skillProficiencyLabel(sheetText, 'Athletics', 'none') }),
      ).toHaveAttribute('aria-pressed', 'false');

      await page.getByRole('tab', { name: /Build & profile/ }).click();

      const xp = page.getByRole('textbox', { name: sheetText('characterSheet.xp.amount') });
      await expect(xp).toBeVisible();
      await expect(xp).toHaveAccessibleDescription(sheetText('characterSheet.xp.amountHelp'));
      await xp.fill('0');
      await page.getByRole('button', { name: '+ Award XP' }).click();
      await expect(page.getByRole('alert').filter({ hasText: /other than 0/i })).toBeVisible();
      await expect(xp).toHaveAttribute('aria-invalid', 'true');
      await expect(xp).toHaveAccessibleDescription(/other than 0/i);

      await page.getByRole('tab', { name: /^Play/ }).click();

      const hpGroup = page.getByRole('group', { name: `${name} hit points` });
      await expect(
        hpGroup.getByRole('button', { name: hpDeltaLabel(sheetText, name, -1, 18, 24) }),
      ).toBeVisible();
      await expect(
        hpGroup.getByRole('button', { name: hpFullHealLabel(sheetText, name, 24) }),
      ).toBeVisible();

      // Logical focus: labeled HP controls remain focusable by name.
      await hpGroup.getByRole('button', { name: hpDeltaLabel(sheetText, name, 1, 18, 24) }).focus();
      await expect(hpGroup.getByRole('button', { name: hpDeltaLabel(sheetText, name, 1, 18, 24) })).toBeFocused();

      // Scope to the controls this issue names (theme-wide slate contrast is out of scope).
      for (const testId of [
        'character-saving-throws',
        'character-skills',
        'character-xp',
        'character-hp-editor',
      ]) {
        const scan = await createAxeBuilder(page)
          .include(`[data-testid="${testId}"]`)
          .disableRules(['color-contrast'])
          .analyze();
        assertAxeClean(scan);
      }
    });

    test('quick key presses reach the rank one sees, keep the focus, and keep what the DM saved', async ({ page, baseURL }) => {
      await page.goto(`/c/${seed().campaignId}/characters/${characterId}`);
      const medicine = page.getByTestId('character-skills').getByRole('button', { name: /^Medicine proficiency/ });
      await expect(medicine).toHaveAccessibleName(skillProficiencyLabel(sheetText, 'Medicine', 'none'));

      const dm = await request.newContext({ baseURL: baseURL! });
      try {
        await dm.post('/api/v1/auth/login', { data: CREDS.dm });
        // The page does not know of this one.
        await dm.patch(`/api/v1/characters/${characterId}`, { data: { skills: { Stealth: 'proficient', Arcana: 'expertise' } } });
        await medicine.focus();
        await page.keyboard.press('Enter');
        await page.keyboard.press('Enter');
        await expect(medicine).toBeFocused();
        await expect(medicine).toHaveAccessibleName(skillProficiencyLabel(sheetText, 'Medicine', 'expertise'));
        await expect
          .poll(async () => (await (await dm.get(`/api/v1/characters/${characterId}`)).json()).skills)
          .toEqual({ Stealth: 'proficient', Arcana: 'expertise', Medicine: 'expertise' });
        await expect(medicine).toBeFocused();
      } finally {
        await dm.dispose();
      }
    });

    test('saving an action again after the answer got lost does it once', async ({ page }) => {
      const url = `/api/v1/characters/${characterId}`;
      const actions = async () => ((await (await page.request.get(url)).json()).actions as { name: string }[]).map((action) => action.name);
      // Twice on the same button: the server stores the first, but its answer never arrives.
      const pressTwice = async (button: Locator, wanted: string[]) => {
        await page.route(`**${url}`, async (route) => {
          if (route.request().method() !== 'PATCH') return route.abort();
          await route.fetch();
          return route.abort();
        });
        await button.click();
        await expect(page.getByText(/^Couldn't (add|save|remove) the action\.$/)).toBeVisible();
        expect(await actions()).toEqual(wanted);
        await page.unroute(`**${url}`);
        await button.click();
        await expect(page.getByText(/^Couldn't (add|save|remove) the action\.$/)).toHaveCount(0);
        await expect(button).toHaveCount(0);
        expect(await actions()).toEqual(wanted);
      };

      await page.goto(`/c/${seed().campaignId}/characters/${characterId}`);
      await page.getByRole('button', { name: '+ Add', exact: true }).click();
      await page.getByLabel(/^Action name/).fill('Bow');
      await page.getByLabel(/^To hit/).fill('+5');
      await page.getByLabel(/^Damage/).fill('1d8+3 piercing');
      await pressTwice(page.getByRole('button', { name: 'Add action', exact: true }), ['Bow']);
      await page.getByRole('button', { name: 'Edit Bow', exact: true }).click();
      await page.getByLabel(/^Action name/).fill('Longbow');
      await pressTwice(page.getByTestId('character-action-edit').getByRole('button', { name: 'Save', exact: true }), ['Longbow']);
      await pressTwice(page.getByRole('button', { name: 'Remove Longbow', exact: true }), []);
    });
  });

  test.describe('non-owner access', () => {
    test.use({ storageState: stateFor('viewer') });

    test('does not expose another player\'s sheet or its roll controls', async ({ page }) => {
      const { campaignId, navigation } = seed();
      const response = page.waitForResponse(
        (res) => res.url().includes(`/api/v1/characters/${navigation.characterId}`) && res.request().method() === 'GET',
      );
      await page.goto(`/c/${campaignId}/characters/${navigation.characterId}`);
      expect((await response).status()).toBe(403);

      // A forbidden sheet cannot leak even read-only character controls.
      await expect(page.getByRole('button', { name: '○', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /Roll STR save/i })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /Roll Athletics/i })).toHaveCount(0);
      await expect(page.getByRole('textbox', { name: sheetText('characterSheet.xp.amount') })).toHaveCount(0);
    });
  });
});
