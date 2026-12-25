/** The notification choices for each campaign, on the preferences page (#789). */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { NOTIFICATION_CATEGORIES, type NotificationCampaignPreferences } from '@campfire/schema';
import '../../src/i18n';
import PreferencesPage from '../../src/features/preferences/PreferencesPage';
import { refuse, renderAs, serve, type Routes } from './support/appServer';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SAVE = '/notifications/preferences/1';
const saved: NotificationCampaignPreferences = {
  campaignId: 1,
  campaignName: 'Emberfall',
  categories: Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, 'immediate'])) as NotificationCampaignPreferences['categories'],
  quietHours: { enabled: false, startMinute: 1320, endMinute: 420, timezone: 'UTC' },
};

async function open(routes: Routes = {}) {
  const api = serve({
    'GET /notifications/preferences': () => ({ campaigns: [saved] }),
    [`PUT ${SAVE}`]: ({ body }) => ({ ...saved, ...(body as object) }),
    ...routes,
  });
  renderAs('player', <PreferencesPage />);
  const card = within(await screen.findByTestId('notif-campaign-1'));
  return { api, card, save: () => fireEvent.click(card.getByRole('button', { name: 'Save notifications' })) };
}

test('each kind can come at once, in a digest or not at all, except what concerns safety', async () => {
  const { api, card, save } = await open();
  const quests = card.getByRole<HTMLSelectElement>('combobox', { name: 'Quests' });
  expect([...quests.options].map((o) => o.text)).toEqual(['Immediate', 'Digest', 'Muted']);
  for (const name of ['Access & membership', 'Security & recovery']) {
    expect(card.queryByRole('combobox', { name })).toBeNull();
    expect(card.getByText(name).parentElement!.textContent).toContain('Always on');
  }

  fireEvent.change(quests, { target: { value: 'muted' } });
  fireEvent.change(card.getByRole('combobox', { name: 'Notes' }), { target: { value: 'digest' } });
  fireEvent.click(card.getByRole('checkbox', { name: /quiet hours/ }));
  fireEvent.change(card.getByLabelText('From'), { target: { value: '23:30' } });
  fireEvent.change(card.getByLabelText('To'), { target: { value: '06:15' } });
  fireEvent.change(card.getByLabelText('Timezone'), { target: { value: 'Europe/Berlin' } });
  save();
  await waitFor(() => expect(api.to('PUT', SAVE)).toHaveLength(1));
  const body = api.to('PUT', SAVE)[0]!.body as Pick<NotificationCampaignPreferences, 'categories' | 'quietHours'>;
  expect(body.categories).toMatchObject({ quests: 'muted', notes: 'digest', recaps: 'immediate' });
  expect(body.categories).not.toHaveProperty('security');
  expect(body.quietHours).toEqual({ enabled: true, startMinute: 1410, endMinute: 375, timezone: 'Europe/Berlin' });
});

test('saving is reported in the one place the app uses for that, and so is a failure', async () => {
  const answers: unknown[] = [undefined, refuse(500, 'The server is busy.')];
  const { save } = await open({ [`PUT ${SAVE}`]: () => answers.shift() ?? saved });
  const own = screen.getByTestId('notification-preferences');
  expect(own.querySelector('[aria-live]')).toBeNull();
  save();
  const done = await screen.findByText('Notification preferences saved.');
  expect(done.closest('[aria-live="polite"]')).not.toBeNull();
  await waitFor(() => expect(within(own).getByRole<HTMLButtonElement>('button', { name: 'Save notifications' }).disabled).toBe(false));
  save();
  expect((await screen.findByText('The server is busy.')).closest('[role="alert"]')).not.toBeNull();
});
