/**
 * Links from the setup guide, from bookmarks and from notices jump to a part of the AI settings by
 * its id, so every id on the card must be there once. The browser spec `ai-dm-budget-ids` follows
 * such a link to the budget.
 */
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { AI_DM_COMPREHENSION_PROFILE_AXES, AiDmSeat, Campaign } from '@campfire/schema';
import '../../src/i18n';
import AiDmCard from '../../src/features/settings/AiDmCard';
import { settingsSectionForHash } from '../../src/features/settings/settingsNavigation';
import { AT, renderAs, serve } from './support/appServer';
import { installBrowserStubs } from './support/browserStubs';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('the reading help section can be linked to, and each of its choices has its own label', async () => {
  serve({
    'GET /campaigns/1/ai-dm': () => AiDmSeat.parse({ campaignId: 1, createdAt: AT, updatedAt: AT }),
    'GET /campaigns/1/ai-provider/effective': () => null,
    'GET /campaigns/1/ai-dm/readiness': () => null,
  });
  const campaign = Campaign.parse({ id: 1, name: 'Emberfall', createdAt: AT, updatedAt: AT });
  renderAs('dm', <AiDmCard campaignId={1} campaign={campaign} onCampaignSaved={() => {}} />);

  await screen.findAllByRole('combobox', { hidden: true });
  const section = document.getElementById('ai-dm-comprehension')!;
  expect(settingsSectionForHash('#ai-dm-comprehension')).toBe('ai');
  const choices = within(section).getAllByRole('combobox', { hidden: true }) as HTMLSelectElement[];
  expect(choices).toHaveLength(AI_DM_COMPREHENSION_PROFILE_AXES.length);
  const names = choices.map((choice) => choice.labels[0]?.textContent);
  expect(names.every(Boolean)).toBe(true);
  expect(new Set(names).size).toBe(choices.length);

  const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
  expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
});
