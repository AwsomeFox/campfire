/**
 * Links from the setup guide, from bookmarks and from notices jump to a part of the AI settings by
 * its id, so every id on the card must be there once. The browser spec `ai-dm-budget-ids` follows
 * such a link to the budget.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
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

test('one choice says who runs the game, saves it in one request, and asks before the AI plays alone', async () => {
  let seat = AiDmSeat.parse({ campaignId: 1, createdAt: AT, updatedAt: AT });
  const saved: unknown[] = [];
  serve({
    'GET /campaigns/1/ai-dm': () => seat,
    'PUT /campaigns/1/ai-dm': ({ body }) => {
      saved.push(body);
      const change = body as Partial<AiDmSeat>;
      seat = { ...seat, ...change, enabled: change.mode !== 'off' };
      return seat;
    },
    'GET /campaigns/1/ai-provider/effective': () => null,
    'GET /campaigns/1/ai-dm/readiness': () => null,
  });
  const campaign = Campaign.parse({ id: 1, name: 'Emberfall', createdAt: AT, updatedAt: AT });
  renderAs('dm', <AiDmCard campaignId={1} campaign={campaign} onCampaignSaved={() => {}} />);

  const question = await screen.findByRole('heading', { name: 'Who runs the game?' });
  const radios = within(question.parentElement!).getAllByRole('radio') as HTMLInputElement[];
  expect(radios.map((radio) => radio.labels![0]!.textContent)).toEqual([
    'Me, with AI help', 'The AI, and I approve every change', 'The AI alone', 'Me, without AI',
  ]);
  const [help, approve, alone, none] = radios;
  const chosen = (radio: HTMLInputElement) => waitFor(() => expect(radios.filter((r) => r.checked)).toEqual([radio]));
  await chosen(none);

  fireEvent.click(approve);
  await chosen(approve);
  expect(saved.splice(0)).toEqual([{ mode: 'driver', approveChanges: true }]);

  // Cancelled: nothing is saved.
  fireEvent.click(alone);
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  await chosen(approve);
  expect(saved).toEqual([]);

  fireEvent.click(alone);
  const dialog = screen.getByRole('dialog', { name: 'Let the AI run the game alone?' });
  expect(dialog.textContent).toContain('without asking you');
  expect(dialog.textContent).toContain('This still waits for you');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Let the AI run it alone' }));
  await chosen(alone);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(saved.splice(0)).toEqual([{ mode: 'driver', approveChanges: false }]);

  // The other answers are saved at once, and say nothing about approval.
  fireEvent.click(help);
  await chosen(help);
  fireEvent.click(none);
  await chosen(none);
  expect(saved).toEqual([{ mode: 'co_dm' }, { mode: 'off' }]);
});

test('an open page shows it when approval was switched off elsewhere, and keeps what is being typed', async () => {
  let seat = AiDmSeat.parse({ campaignId: 1, mode: 'driver', enabled: true, createdAt: AT, updatedAt: AT });
  serve({
    'GET /campaigns/1/ai-dm': () => seat,
    'GET /campaigns/1/ai-provider/effective': () => null,
    'GET /campaigns/1/ai-dm/readiness': () => null,
  });
  const campaign = Campaign.parse({ id: 1, name: 'Emberfall', createdAt: AT, updatedAt: AT });
  renderAs('dm', <AiDmCard campaignId={1} campaign={campaign} onCampaignSaved={() => {}} />);
  await screen.findByRole('heading', { name: 'Who runs the game?' });
  const chosen = () => document.querySelector<HTMLInputElement>('input[name="ai-dm-mode"]:checked')?.id;
  expect(chosen()).toBe('ai-dm-mode-driver');
  const budget = document.getElementById('ai-dm-budget-input') as HTMLInputElement;
  fireEvent.change(budget, { target: { value: '1234' } });

  seat = { ...seat, approveChanges: false, tokenBudget: 9000 };
  act(() => { window.dispatchEvent(new Event('visibilitychange')); });
  await waitFor(() => expect(chosen()).toBe('ai-dm-mode-alone'));
  expect(budget.value).toBe('1234');
});
