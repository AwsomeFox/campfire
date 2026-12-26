/** The 13th Age escalation die in the fight's Table tab, on the whole page: what the DM types there, and what is sent. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { ARCHMAGE_ADAPTER_ID, type EncounterWithCombatants } from '@campfire/schema';
import { campaign, installBrowserStubs } from './support/fight';
import { fight, openFight } from './support/fightPage';
import { liveStream } from './support/liveStream';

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

const ESCALATION = '/encounters/1/escalation';
const card = () => within(screen.getByTestId('archmage-escalation-panel'));
const field = () => card().getByLabelText<HTMLInputElement>('Escalation die override');
const press = (name: string) => fireEvent.click(card().getByText(name));
const type = (value: string) => fireEvent.change(field(), { target: { value } });

/** Opens a running 13th Age fight. `save` changes what the server answers from then on. */
async function openEscalationFight(first: Record<string, unknown> = {}, role: 'dm' | 'player' = 'dm') {
  let encounter: EncounterWithCombatants = fight(first);
  const { server } = await openFight({
    role,
    routes: {
      'GET /campaigns': () => [campaign({ ruleSystem: ARCHMAGE_ADAPTER_ID })],
      'GET /encounters/1': () => encounter,
    },
  });
  await screen.findByTestId('archmage-escalation-panel');
  const save = async (next: Record<string, unknown>) => {
    encounter = fight(next);
    await liveStream.send({ type: 'encounter.updated', encounterId: 1 });
  };
  return { server, save };
}

test('the DM holds the die, overrides it and clears the override', async () => {
  const { server } = await openEscalationFight({ escalationDie: 3, escalationDieOverride: 3 });
  const sent = () => server.to('POST', ESCALATION).map((request) => request.body);
  expect(field().value).toBe('3');
  press('Hold');
  await waitFor(() => expect(sent()).toEqual([{ held: true }]));
  type('5');
  await waitFor(() => expect(card().getByText<HTMLButtonElement>('Override').disabled).toBe(false));
  press('Override');
  await waitFor(() => expect(sent()).toEqual([{ held: true }, { override: 5 }]));
  await waitFor(() => expect(card().getByText<HTMLButtonElement>('Clear').disabled).toBe(false));
  press('Clear');
  await waitFor(() => expect(sent()).toEqual([{ held: true }, { override: 5 }, { override: null }]));
});

test('a number the die does not have is refused before it is sent', async () => {
  const { server } = await openEscalationFight();
  type('7');
  press('Override');
  expect((await screen.findByTestId('error-note')).textContent).toContain('whole number from 0 to 6');
  expect(server.to('POST', ESCALATION)).toEqual([]);
});

test('a typed number stays when the card goes away and comes back', async () => {
  const { save } = await openEscalationFight();
  type('4');
  await save({ status: 'ended', updatedAt: '2026-01-01T00:00:01.000Z' });
  await waitFor(() => expect(screen.queryByTestId('archmage-escalation-panel')).toBeNull());
  await save({ updatedAt: '2026-01-01T00:00:02.000Z' });
  await screen.findByTestId('archmage-escalation-panel');
  expect(field().value).toBe('4');
});

test("another DM's override replaces a typed number", async () => {
  const { save } = await openEscalationFight();
  type('4');
  await save({ escalationDie: 2, escalationDieOverride: 2, updatedAt: '2026-01-01T00:00:01.000Z' });
  await waitFor(() => expect(field().value).toBe('2'));
});

test('a player sees the die and cannot change it', async () => {
  await openEscalationFight({ escalationDie: 2 }, 'player');
  expect(card().getByLabelText('Escalation die plus 2')).toBeTruthy();
  expect(card().queryByText('Hold')).toBeNull();
  expect(card().queryByLabelText('Escalation die override')).toBeNull();
});
