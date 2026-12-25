/**
 * The resource tracker of a fight: spell slots, features and rests of everybody in it
 * (issue #1902). Rendered with the same two queries the fight screen feeds it from, and a fake
 * server that answers each write only when the test says so.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { Campaign, Character, Combatant, EncounterWithCombatants, defaultCombatantStatblock } from '@campfire/schema';
import '../../src/i18n';

type Write = { path: string; body: Record<string, unknown>; resolve: (value: unknown) => void; reject: (error: unknown) => void };
const fake = vi.hoisted(() => ({ get: null as unknown as (path: string) => Promise<unknown>, writes: [] as unknown[] }));

vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      get: (path: string) => fake.get(path),
      post: (path: string, body: unknown) =>
        new Promise((resolve, reject) => {
          fake.writes.push({ path, body, resolve, reject });
        }),
    },
  };
});

import { API, api, ApiAmbiguousMutationError, ApiError } from '../../src/lib/api';
import { queryKeys } from '../../src/lib/query';
import { CampaignProvider } from '../../src/app/CampaignContext';
import { ResourceTrackerPanel } from '../../src/features/encounters/ResourceTrackerPanel';

const NOW = '2026-01-01T00:00:00.000Z';
const lostAnswer = () => new ApiAmbiguousMutationError();

let ruleSystem = 'dnd5e';
let characters: Character[] = [];
let combatants: Combatant[] = [];
/** Reads that do not work right now. */
let broken: Set<'encounter' | 'characters' | 'campaigns'> = new Set();
let reads: string[] = [];

fake.get = async (path) => {
  reads.push(path);
  const kind = path.endsWith('/campaigns') ? 'campaigns' : path.endsWith('/characters') ? 'characters' : 'encounter';
  if (broken.has(kind)) throw new ApiError(503, 'not now');
  if (kind === 'campaigns') return [Campaign.parse({ id: 7, name: 'Stormreach', ruleSystem, createdAt: NOW, updatedAt: NOW })];
  if (kind === 'characters') return structuredClone(characters);
  return EncounterWithCombatants.parse({ id: 1, campaignId: 7, name: 'Fight', combatants, createdAt: NOW, updatedAt: NOW });
};

const character = (id: number, name: string, extra: Partial<Character> = {}) =>
  Character.parse({ id, campaignId: 7, name, createdAt: NOW, updatedAt: NOW, ...extra });
const inFight = (id: number, name: string, extra: Partial<Combatant>) =>
  Combatant.parse({ id, encounterId: 1, kind: 'monster', name, ...extra });

type PanelProps = Partial<Parameters<typeof ResourceTrackerPanel>[0]>;
function LivePanel(props: PanelProps) {
  const encounter = useQuery({ queryKey: queryKeys.encounter(1), queryFn: () => api.get<EncounterWithCombatants>(`${API}/encounters/1`) });
  const sheets = useQuery({ queryKey: queryKeys.campaignCharacters(7), queryFn: () => api.get<Character[]>(`${API}/campaigns/7/characters`) });
  if (!encounter.data || !sheets.data) return null;
  return (
    <ResourceTrackerPanel
      campaignId={7}
      encounterId={1}
      characters={sheets.data}
      combatants={encounter.data.combatants}
      canDmWrite
      canPlayerWrite
      ownedCharacterIds={new Set()}
      encounterWritable
      {...props}
    />
  );
}

/** Where the app itself has gone. A plain link, which loads the app again, does not change this. */
function Address() {
  return <p>Now at {useLocation().pathname}</p>;
}

async function openPanel(props: PanelProps = {}) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <CampaignProvider>
          <LivePanel {...props} />
          <Address />
        </CampaignProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText('Resource Tracker');
}

const writes = () => fake.writes as Write[];
const answer = (write: Write, how: { ok: unknown } | { error: unknown }) =>
  act(async () => {
    if ('ok' in how) write.resolve(how.ok);
    else write.reject(how.error);
  });

/** The line of one resource or slot level inside one combatant's row. */
function line(owner: string, label: string) {
  const ownerRow = screen.getByText(owner).parentElement!.parentElement!;
  return within(within(ownerRow).getByText(label).parentElement!);
}
const pips = (owner: string, label: string) => line(owner, label).getAllByRole('button') as HTMLButtonElement[];
const blocked = (owner: string, label: string) => pips(owner, label).every((pip) => pip.disabled);
const used = (owner: string, label: string) => pips(owner, label).filter((pip) => pip.textContent === '●').length;

const MIRA_SLOTS = ['Mira the Bold', 'Level 1'] as const;
const MIRA_LUCK = ['Mira the Bold', 'Luck'] as const;
const LICH_SLOTS = ['Lich', 'Level 1'] as const;

beforeEach(() => {
  vi.spyOn(globalThis, 'setInterval');
  fake.writes.length = 0;
  reads = [];
  broken = new Set();
  ruleSystem = 'dnd5e';
  characters = [
    character(11, 'Mira', { spellSlots: { '1': { max: 4, used: 1 } }, resources: { luck: { max: 3, used: 0, name: 'Luck' } } }),
    character(12, 'Tor'),
  ];
  combatants = [
    inFight(1, 'Mira the Bold', { kind: 'character', characterId: 11 }),
    inFight(2, 'Tor', { kind: 'character', characterId: 12 }),
    inFight(3, 'Lich', {
      statblock: { ...defaultCombatantStatblock(), spellSlots: { '1': { max: 4, used: 0 } } } as Combatant['statblock'],
    }),
  ];
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('spending and giving back', () => {
  test('each click on a monster counts on from the answer to the one before', async () => {
    await openPanel();
    // The second click must not depend on a new read of the fight.
    broken.add('encounter');
    fireEvent.click(pips(...LICH_SLOTS)[0]!);
    await waitFor(() => expect(writes()).toHaveLength(1));
    const spent = { ...combatants[2]!, statblock: { ...combatants[2]!.statblock, spellSlots: { '1': { max: 4, used: 1 } } } };
    await answer(writes()[0]!, { ok: spent });
    await waitFor(() => expect(used(...LICH_SLOTS)).toBe(1));
    fireEvent.click(pips(...LICH_SLOTS)[2]!);
    await waitFor(() => expect(writes()).toHaveLength(2));

    expect(writes().map((w) => [w.path, w.body])).toEqual([
      [`${API}/encounters/1/combatants/3/resources`, { spellLevel: 1, delta: 1, expectedUsed: 0 }],
      [`${API}/encounters/1/combatants/3/resources`, { spellLevel: 1, delta: 2, expectedUsed: 1 }],
    ]);
  });

  test('a write to a sheet says which version it saw, and the next one uses the version just saved', async () => {
    await openPanel();
    broken.add('characters');
    fireEvent.click(pips(...MIRA_SLOTS)[1]!);
    await waitFor(() => expect(writes()).toHaveLength(1));
    const saved = { ...characters[0]!, spellSlots: { '1': { max: 4, used: 2 } }, updatedAt: '2026-01-01T00:00:01.000Z' };
    await answer(writes()[0]!, { ok: saved });
    await waitFor(() => expect(blocked(...MIRA_LUCK)).toBe(false));
    fireEvent.click(pips(...MIRA_LUCK)[0]!);
    await waitFor(() => expect(writes()).toHaveLength(2));

    expect(writes().map((w) => [w.path, w.body])).toEqual([
      [`${API}/characters/11/spell-slots`, { level: 1, delta: 1, expectedUpdatedAt: NOW }],
      [`${API}/characters/11/resources`, { key: 'luck', used: 1, expectedUpdatedAt: saved.updatedAt }],
    ]);
  });
});

describe('who may use it', () => {
  test('a player can change only their own character', async () => {
    await openPanel({ canDmWrite: false, ownedCharacterIds: new Set([11]) });
    expect(blocked(...MIRA_SLOTS)).toBe(false);
    expect(blocked(...LICH_SLOTS)).toBe(true);
    expect((await screen.findAllByRole('button', { name: 'Short Rest' })).length).toBe(1);
    expect(screen.queryByTestId('resource-tracker-party-rest-link')).toBeNull();
  });

  test('after the fight the monsters are locked, the sheets are not', async () => {
    await openPanel({ encounterWritable: false });
    expect(blocked(...LICH_SLOTS)).toBe(true);
    expect(blocked(...MIRA_SLOTS)).toBe(false);
  });
});

describe('while a write is open', () => {
  test('it blocks everything of the same character and nothing of the others', async () => {
    await openPanel();
    fireEvent.click(pips(...MIRA_SLOTS)[1]!);
    await waitFor(() => expect(blocked(...MIRA_SLOTS)).toBe(true));
    expect(blocked(...MIRA_LUCK)).toBe(true);
    expect(blocked(...LICH_SLOTS)).toBe(false);
  });

  test('after a lost answer it stays blocked until the real numbers are read', async () => {
    await openPanel();
    fireEvent.click(pips(...MIRA_SLOTS)[1]!);
    await waitFor(() => expect(writes()).toHaveLength(1));
    broken.add('characters');
    await answer(writes()[0]!, { error: lostAnswer() });
    expect(screen.getByRole('alert').textContent).toContain("Couldn't update the spell slot.");
    expect(blocked(...MIRA_SLOTS)).toBe(true);

    // The panel looks again every five seconds; this is that moment, once in vain, once not.
    const lookAgain = () =>
      act(async () => {
        for (const [run, delay] of vi.mocked(setInterval).mock.calls) if (delay === 5000) (run as () => void)();
      });
    await lookAgain();
    expect(blocked(...MIRA_SLOTS)).toBe(true);

    broken.clear();
    characters[0] = { ...characters[0]!, spellSlots: { '1': { max: 4, used: 2 } } };
    await lookAgain();
    await waitFor(() => expect(blocked(...MIRA_SLOTS)).toBe(false));
    expect(used(...MIRA_SLOTS)).toBe(2);
    expect(screen.getByRole('alert').textContent).toContain('the values shown are now up to date');
  });

  test('a monster does not wait for the character sheets', async () => {
    await openPanel();
    fireEvent.click(pips(...LICH_SLOTS)[0]!);
    await waitFor(() => expect(writes()).toHaveLength(1));
    broken.add('characters');
    await answer(writes()[0]!, { error: lostAnswer() });
    await waitFor(() => expect(blocked(...LICH_SLOTS)).toBe(false));
  });

  test('"somebody else was faster" also reads the real numbers before it lets go', async () => {
    await openPanel();
    fireEvent.click(pips(...MIRA_SLOTS)[1]!);
    await waitFor(() => expect(writes()).toHaveLength(1));
    broken.add('characters');
    await answer(writes()[0]!, { error: new ApiError(409, 'Changed meanwhile', [], 'STALE_WRITE') });
    expect(blocked(...MIRA_SLOTS)).toBe(true);
  });
});

test('a message about one target is not wiped by another target that worked', async () => {
  await openPanel();
  fireEvent.click(pips(...MIRA_LUCK)[0]!);
  fireEvent.click(pips(...LICH_SLOTS)[0]!);
  await waitFor(() => expect(writes()).toHaveLength(2));
  const [luck, lich] = writes();
  await answer(luck!, { error: lostAnswer() });
  const message = () => screen.queryByRole('alert')?.textContent ?? '';
  // Read again meanwhile, so it now says the numbers can be trusted; it is still about Mira.
  await waitFor(() => expect(message()).toContain('the values shown are now up to date'));
  await answer(lich!, { ok: combatants[2] });
  expect(message()).toContain('the values shown are now up to date');

  fireEvent.click(pips(...MIRA_LUCK)[0]!);
  await waitFor(() => expect(writes()).toHaveLength(3));
  await answer(writes()[2]!, { ok: characters[0] });
  await waitFor(() => expect(message()).toBe(''));
});

describe('rests', () => {
  test('a rest asks first, then rests that character', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    await openPanel();
    const longRest = (await screen.findAllByRole('button', { name: 'Long Rest' }))[0]!;
    fireEvent.click(longRest);
    expect(confirm).toHaveBeenCalledWith('Long Rest for Mira the Bold?');
    expect(writes()).toHaveLength(0);
    fireEvent.click(longRest);
    await waitFor(() => expect(writes().map((w) => [w.path, w.body])).toEqual([[`${API}/characters/11/rest`, { type: 'long' }]]));
  });

  test('the rests are those of the rule system; a Stamina Rest needs a Resolve Point', async () => {
    ruleSystem = 'starfinder-1e';
    characters[0] = { ...characters[0]!, rpCurrent: 1 };
    await openPanel();
    const stamina = (await screen.findAllByRole('button', { name: /Stamina/ })) as HTMLButtonElement[];
    expect(stamina.map((button) => button.disabled)).toEqual([false, true]);
    expect(screen.queryByRole('button', { name: 'Short Rest' })).toBeNull();
  });

  test('no rest is offered while the rule system is not known', async () => {
    broken.add('campaigns');
    await openPanel();
    await waitFor(() => expect(reads.some((path) => path.endsWith('/campaigns'))).toBe(true));
    expect(screen.queryByRole('button', { name: /Rest$/ })).toBeNull();
  });

  test('a character with nothing to count still has a row to rest from, and the DM a link to the party rest', async () => {
    await openPanel();
    expect((await screen.findAllByRole('button', { name: 'Short Rest' })).length).toBe(2);
    expect(screen.getByText('Tor')).toBeTruthy();
    expect(screen.getByTestId('resource-tracker-party-rest-link').getAttribute('href')).toBe('/c/7/party');
  });

  test('the link to the party rest opens that page without loading the whole app again', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('resource-tracker-party-rest-link'));
    expect(await screen.findByText('Now at /c/7/party')).toBeTruthy();
  });
});
