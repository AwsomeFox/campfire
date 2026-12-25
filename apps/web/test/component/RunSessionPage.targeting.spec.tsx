/**
 * Choosing who an action hits: on the map, in the list of combatants, or in the action's own
 * panel. All three show the same choice.
 */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { RuleEntry, type ActionResolveResult, type Role } from '@campfire/schema';
import '../../src/i18n';
import { installBrowserStubs } from './support/browserStubs';
import { attackSpec, refusal, turnWorkspace, type Route } from './support/fight';
import { aria, fight, goblin, openFight, orc } from './support/fightPage';

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));

vi.setConfig({ testTimeout: 20_000 });
// Every element is 1000 x 600 px, so 1% of the map is 10 px wide.
beforeAll(installBrowserStubs);
beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const preview: ActionResolveResult = {
  resolution: {
    actorCombatantId: 11, actorName: 'Aria', actionName: 'Longsword', mode: 'attack',
    playerSummary: 'Aria attacks.', dmSummary: '', targets: [], costSlot: 'action', costCount: 1,
    usesSpent: 0, spellLevelSpent: 0, startsConcentration: false,
  },
  applied: false, canApply: true, policy: 'automatic', undoToken: null, chainId: 'chain-1', systemMathSupported: true, mathProfile: null,
};

const goblinEntry = RuleEntry.parse({
  id: 42, packId: 1, slug: 'goblin', name: 'Goblin', type: 'monster', dataJson: '{"armor_class":15,"hit_points":7}',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});

/** Aria (user 2) attacks with an action for one target; Goblin and Orc are the enemies. */
async function openAttack(role: Role, resolve: Route = () => preview) {
  const longsword = { actionIndex: 0, name: 'Longsword', source: 'action', resolvable: true, spec: attackSpec() };
  const page = await openFight({
    role,
    encounter: fight({
      mapAttachmentId: 42,
      gridSize: 10,
      combatants: [{ ...goblin, ruleEntryId: 42, tokenX: 50, tokenY: 50 }, { ...aria, tokenX: 20, tokenY: 50 }, { ...orc, tokenX: 80, tokenY: 50 }],
    }),
    routes: {
      'GET /encounters/1/map/derivatives': () => refusal(404),
      'GET /rules/entries/42': () => goblinEntry,
      'GET /encounters/1/turn': () => turnWorkspace({ isYourTurn: role !== 'dm', suggestedActions: [longsword] }),
      'POST /encounters/1/actions/resolve': resolve,
    },
  });
  const map = screen.getByAltText('Battle map');
  Object.defineProperties(map, { naturalWidth: { value: 1000 }, naturalHeight: { value: 600 } });
  fireEvent.load(map);
  const workspace = within(document.getElementById('turn-workspace')!);
  await workspace.findByText('Longsword');
  fireEvent.click(workspace.getByTestId('suggested-action-use'));
  await screen.findByTestId('action-use-panel');
  return page;
}

const token = (id: number) => screen.getByTestId(`map-token-${id}`);
const row = (id: number) => screen.getByTestId(`combatant-row-${id}`);
const rowButton = (id: number) => screen.getByTestId(`combatant-target-toggle-${id}`) as HTMLButtonElement;
/** Who is chosen. The map and the list must agree. */
function chosen() {
  const onMap = [101, 102].filter((id) => token(id).getAttribute('aria-pressed') === 'true');
  expect([101, 102].filter((id) => rowButton(id).textContent === 'Targeted')).toEqual(onMap);
  return onMap;
}
const at = (clientX: number) => ({ pointerId: 1, isPrimary: true, clientX, clientY: 300 });
/** A press on a token, as the browser sends it: the click follows the release, also after a drag. */
function press(id: number, from: number, to = from) {
  const surface = screen.getByTestId('battle-map-surface');
  fireEvent.pointerDown(token(id), at(from));
  if (to !== from) fireEvent.pointerMove(surface, at(to));
  fireEvent.pointerUp(surface, at(to));
  fireEvent.click(token(id), at(to));
}

describe('on the map', () => {
  test('a player chooses with a click, Enter or Space, and takes the choice back the same way', async () => {
    await openAttack('player');
    expect(chosen()).toEqual([]);
    // jsdom clicks through to a token that a real mouse would miss.
    expect(token(101).style.pointerEvents).toBe('auto');
    press(101, 500);
    expect(chosen()).toEqual([101]);
    expect(token(101).style.pointerEvents).toBe('auto');
    expect(screen.getByTestId('map-target-line-101')).toBeTruthy();
    press(101, 500);
    expect(chosen()).toEqual([]);
    expect(token(102).tabIndex).toBe(0);
    fireEvent.keyDown(token(102), { key: 'Enter' });
    expect(chosen()).toEqual([102]);
    fireEvent.keyDown(token(102), { key: ' ' });
    expect(chosen()).toEqual([]);
  });

  test('the DM can move the tokens too: a tap with a small shake chooses, a drag moves and does not choose', async () => {
    const { server } = await openAttack('dm');
    const moves = () => server.sent.filter(({ method, path }) => method === 'PATCH' && path.startsWith('/encounters/1/combatants/'));
    press(101, 500, 509);
    expect(chosen()).toEqual([101]);
    press(101, 500);
    expect(chosen()).toEqual([]);
    expect(moves()).toHaveLength(0);

    press(101, 500, 700);
    expect(chosen()).toEqual([]);
    await waitFor(() => expect(moves()).toHaveLength(1));
  });
});

test.each(['player', 'dm'] as const)('with all its targets chosen, an action takes no other one (%s)', async (role) => {
  await openAttack(role);
  press(101, 500);
  expect(token(102).getAttribute('aria-disabled')).toBe('true');
  expect(rowButton(102).disabled).toBe(true);
  expect(rowButton(102).getAttribute('aria-label')).toBe('Target limit reached; Orc cannot be selected');
  press(102, 800);
  fireEvent.keyDown(token(102), { key: 'Enter' });
  fireEvent.click(row(102));
  expect(chosen()).toEqual([101]);

  expect(rowButton(101).disabled).toBe(false);
  fireEvent.click(rowButton(101));
  fireEvent.click(rowButton(102));
  expect(chosen()).toEqual([102]);
});

test('in the list, the row itself chooses too, but not what one opens or reads in it', async () => {
  await openAttack('dm');
  const details = [...row(101).querySelectorAll<HTMLElement>('summary, label, [data-combatant-detail]')];
  expect(details.length).toBeGreaterThan(0);
  fireEvent.click(within(row(101)).getByRole('button', { name: 'Statblock' }));
  details.push(await within(row(101)).findByRole('region', { name: 'Creature statblock' }));
  for (const detail of details) {
    fireEvent.click(detail);
    expect(chosen()).toEqual([]);
  }
  fireEvent.click(row(101));
  expect(chosen()).toEqual([101]);
});

describe('once the action is previewed', () => {
  const askForPreview = () => fireEvent.click(screen.getByTestId('action-use-preview'));

  test('the targets are fixed until one goes back', async () => {
    await openAttack('player');
    press(101, 500);
    askForPreview();
    await screen.findByTestId('action-use-apply');
    expect(rowButton(101).disabled).toBe(true);
    press(101, 500);
    fireEvent.click(row(101));
    expect(chosen()).toEqual([101]);

    fireEvent.click(within(screen.getByTestId('action-use-panel')).getByRole('button', { name: 'Back' }));
    press(101, 500);
    expect(chosen()).toEqual([]);
  });

  test('they are fixed while the server is asked, and free again when it refuses', async () => {
    let answer = () => {};
    const asked = new Promise<void>((done) => { answer = done; });
    await openAttack('player', async () => { await asked; return refusal(409); });
    press(101, 500);
    askForPreview();
    await waitFor(() => expect(rowButton(101).disabled).toBe(true));
    answer();
    await waitFor(() => expect(rowButton(101).disabled).toBe(false));
    press(101, 500);
    expect(chosen()).toEqual([]);
  });

  test('who was hit lights up on the map for a moment', async () => {
    const { server } = await openAttack('player');
    server.routes['POST /encounters/1/actions/apply'] = () => ({ undoToken: { chainId: 'chain-1' } });
    press(101, 500);
    askForPreview();
    fireEvent.click(await screen.findByTestId('action-use-apply'));
    expect(await screen.findByTestId('map-target-impact-101')).toBeTruthy();
    expect(screen.queryByTestId('map-target-impact-102')).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('map-target-impact-101')).toBeNull());
  });
});
