/** The DM writes to one player from the fight: from a character's row, or from the whisper box. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Character, type Role } from '@campfire/schema';
import '../../src/i18n';
import { installBrowserStubs, refusal } from './support/fight';
import { openFight } from './support/fightPage';

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));

vi.setConfig({ testTimeout: 20_000 });
beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The DM is user 1; Aria (combatant 11) belongs to `owner`. The Goblin (101) belongs to nobody. */
async function open(role: Role, owner = '2') {
  const sheet = Character.parse({ id: 7, campaignId: 1, name: 'Aria', ownerUserId: owner, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
  const { server, view } = await openFight({
    role,
    routes: {
      'GET /campaigns/1/characters': () => [sheet],
      'GET /campaigns/1/members': () => [
        { userId: '1', displayName: 'Dana', username: 'dana', role: 'dm' },
        { userId: '2', displayName: 'Bob', username: 'bob', role: 'player' },
        { userId: '3', displayName: '', username: 'charlie', role: 'player' },
      ],
    },
  });
  await waitFor(() => expect(view.client.isFetching()).toBe(0));
  return { server, notes: () => server.to('POST', '/campaigns/1/notes').map(({ body }) => body) };
}
const row = (id: number) => within(screen.getByTestId(`combatant-row-${id}`));

test.each([
  ['the DM can write to the player of a character', 'dm', '2', ['Whisper to Aria']],
  ['the DM has no such button on their own character', 'dm', '1', []],
  ['a player has none for another one', 'player', '3', []],
] as const)('from a row, %s', async (_who, role, owner, names) => {
  await open(role, owner);
  const offered = screen.queryAllByRole('button', { name: /^Whisper to/, hidden: true });
  expect(offered.map((button) => button.getAttribute('aria-label'))).toEqual(names);
});

test('a whisper from a row goes to that player only, and stays in the box when it was refused', async () => {
  const { server, notes } = await open('dm');
  fireEvent.click(await row(11).findByRole('button', { name: 'Whisper to Aria' }));
  const text = () => row(11).queryByTestId<HTMLTextAreaElement>('encounter-whisper-textarea');
  server.routes['POST /campaigns/1/notes'] = () => refusal(500);
  fireEvent.change(text()!, { target: { value: ' You hear a voice. ' } });
  fireEvent.click(row(11).getByRole('button', { name: 'Send whisper' }));
  await row(11).findByText("Couldn't send whisper.");
  expect(text()!.value).toBe(' You hear a voice. ');

  server.routes['POST /campaigns/1/notes'] = () => ({ id: 1 });
  fireEvent.click(row(11).getByRole('button', { name: 'Send whisper' }));
  await waitFor(() => expect(text()).toBeNull());
  expect(notes().at(-1)).toEqual({ body: 'You hear a voice.', visibility: 'whisper', recipientUserId: '2' });
});

test('the whisper box offers everybody except the DM, and says who got it', async () => {
  const { notes } = await open('dm');
  const box = within(screen.getByTestId('encounter-quick-whisper-panel'));
  await box.findByRole('option', { name: 'Bob', hidden: true });
  expect(box.getAllByRole('option', { hidden: true }).slice(1).map((option) => option.textContent)).toEqual(['Bob', 'charlie']);
  const send = box.getByTestId<HTMLButtonElement>('encounter-quick-whisper-submit');
  fireEvent.change(box.getByTestId('encounter-quick-whisper-textarea'), { target: { value: 'Run.' } });
  expect(send.disabled).toBe(true);
  fireEvent.change(box.getByTestId('encounter-whisper-recipient-select'), { target: { value: '3' } });
  fireEvent.click(send);
  expect((await box.findByTestId('encounter-quick-whisper-success')).textContent).toContain('charlie');
  expect(notes()).toEqual([{ body: 'Run.', visibility: 'whisper', recipientUserId: '3' }]);
});
