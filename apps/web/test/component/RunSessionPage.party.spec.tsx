/**
 * What the fight page does for its Party tab: what each person may do in a row, what a row sends,
 * and what the page still knows after a short visit to another fight. The row itself has its own
 * specs, so most of these look at what the page hands to it.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Combatant } from '@campfire/schema';
import '../../src/i18n';
import { CombatantRow, type CombatantRowProps } from '../../src/features/encounters/combat/CombatantRow';
import { attackSpec, installBrowserStubs, refusal, type Route } from './support/fight';
import { aria, fight, goblin, openFight, orc } from './support/fightPage';
import { liveStream } from './support/liveStream';
import { watchRenders } from './support/watchRenders';

const toast = vi.hoisted(() => ({ beginRollAnimation: vi.fn(), cancelRollAnimation: vi.fn(), showRoll: vi.fn(), setApplyDamageHandler: vi.fn() }));

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));
vi.mock('../../src/components/RollResultToastContext', async (original) => ({
  ...(await original<typeof import('../../src/components/RollResultToastContext')>()),
  useRollResultToast: () => toast,
  useRollApplyDamageBridge: () => {},
}));

vi.setConfig({ testTimeout: 20_000 });

let rendered: ReturnType<typeof watchRenders<CombatantRowProps>>;
const given = (id: number) => rendered.lastProps((props) => props.combatant.id === id);
/** Does something in the row of one combatant and lets the page finish with it. */
const inRow = (id: number, doIt: (row: CombatantRowProps) => unknown) => act(async () => { await doIt(given(id)); });

beforeAll(installBrowserStubs);
beforeEach(() => {
  localStorage.clear();
  rendered = watchRenders<CombatantRowProps>(CombatantRow);
});
afterEach(() => {
  rendered.stop();
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const button = (name: string | RegExp) => screen.getByRole('button', { name, hidden: true });
const bodies = (page: Awaited<ReturnType<typeof openFight>>, method: string, path: string) =>
  page.server.to(method, path).map((request) => request.body);

/**
 * Goes to fight 2, which is not in memory: until it is loaded, the page shows no fight at all.
 * Then goes back to fight 1 without having seen fight 2.
 */
async function visitAFightThatStillLoads() {
  fireEvent.click(screen.getByText('Go to the other fight'));
  await waitFor(() => expect(screen.queryByTestId('combatant-row-101')).toBeNull());
  fireEvent.click(screen.getByText('Back to the first fight'));
  await screen.findByTestId('combatant-row-101');
}
const stillLoading: Record<string, Route> = { 'GET /encounters/2': () => new Promise(() => {}) };

describe('the question whether to show the stats of a creature that fell', () => {
  const fallen = fight({ combatants: [{ ...goblin, hpCurrent: 0 }, aria, { ...orc, hpCurrent: 0 }] });
  const asked = () => screen.queryAllByTestId(/^kill-prompt-/).map((prompt) => prompt.dataset.testid);

  test.each([
    ['Dismiss', 0],
    ['Reveal', 1],
  ])('"%s" answers it for that creature, also after a visit to a fight that still loads', async (answer, sent) => {
    const page = await openFight({ encounter: fallen, routes: stillLoading });
    expect(asked()).toEqual(['kill-prompt-101', 'kill-prompt-102']);

    fireEvent.click(within(screen.getByTestId('kill-prompt-101')).getByText(answer));
    await waitFor(() => expect(asked()).toEqual(['kill-prompt-102']));
    expect(bodies(page, 'PATCH', '/encounters/1/combatants/101')).toEqual(Array(sent).fill({ statblockRevealed: true }));

    await visitAFightThatStillLoads();
    expect(asked()).toEqual(['kill-prompt-102']);
  });

  test('is not put to a player', async () => {
    await openFight({ role: 'player', encounter: fallen });
    expect(asked()).toEqual([]);
  });
});

test('a removal whose answer was lost is repeated under the same key, also after a visit to a fight that still loads', async () => {
  const REMOVAL = '/encounters/1/combatants/101';
  const page = await openFight({ routes: { ...stillLoading, [`DELETE ${REMOVAL}`]: () => refusal(503) } });
  const remove = async () => {
    const before = page.server.to('DELETE', REMOVAL).length;
    const dialog = within(await screen.findByRole('dialog', { name: /Remove this combatant/ }));
    fireEvent.click(dialog.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(page.server.to('DELETE', REMOVAL).length).toBeGreaterThan(before));
    await waitFor(() => expect(given(101).busy).toBe(false));
  };
  fireEvent.click(button('Remove Goblin'));
  await remove();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

  await visitAFightThatStillLoads();
  fireEvent.click(button('Remove Goblin'));
  await remove();
  const keys = bodies(page, 'DELETE', REMOVAL).map((body) => (body as { idempotencyKey: string }).idempotencyKey);
  expect(keys.length).toBeGreaterThan(1);
  expect(new Set(keys)).toEqual(new Set([expect.any(String)]));
});

describe('what the page allows in a row', () => {
  const nothingSet = (value: unknown) => value === undefined || value === null || value === false;
  const rights = [
    'canEditPermission', 'syncBlocked', 'turnTopologyBlocked', 'canEditIdentity', 'canRemove', 'canAwardSpecialResource',
    'canViewCreatureChecks', 'canRollCreatureChecks', 'canSetInitiative', 'character', 'openCardByDefault', 'openCardOnActiveTurn',
    'campaignId', 'statblock', 'reorder', 'onDuplicate', 'onUseAction', 'onUseMonsterAction', 'onUseGroupAction',
    'onSetControllerUserId', 'onPatchSourceTurnState', 'onUseLegendary', 'onReleaseLegendary',
  ] as const satisfies readonly (keyof CombatantRowProps)[];
  const allowed = (id: number) => rights.filter((name) => !nothingSet(given(id)[name]));

  const dragon: Combatant = { ...goblin, ruleEntryId: 5, legendaryActions: { max: 3, used: 1 } as Combatant['legendaryActions'] };
  const encounter = (status: 'running' | 'ended') => fight({ status, combatants: [dragon, aria, orc] });
  const DM_ALWAYS = ['canRemove', 'canAwardSpecialResource', 'canViewCreatureChecks'];
  const DM_IN_A_FIGHT = ['canEditPermission', 'canEditIdentity', ...DM_ALWAYS, 'canRollCreatureChecks', 'canSetInitiative'];

  test.each([
    ['the DM of a running fight', 'dm', 'running',
      [...DM_IN_A_FIGHT, 'statblock', 'reorder', 'onDuplicate', 'onUseMonsterAction', 'onUseGroupAction', 'onSetControllerUserId', 'onPatchSourceTurnState', 'onUseLegendary', 'onReleaseLegendary', 'campaignId'],
      [...DM_IN_A_FIGHT, 'character', 'openCardByDefault', 'openCardOnActiveTurn', 'campaignId', 'reorder', 'onUseAction', 'onSetControllerUserId', 'onPatchSourceTurnState']],
    ['the DM after the fight', 'dm', 'ended',
      [...DM_ALWAYS, 'statblock', 'onSetControllerUserId', 'onPatchSourceTurnState', 'onUseLegendary', 'onReleaseLegendary'],
      [...DM_ALWAYS, 'character', 'onSetControllerUserId', 'onPatchSourceTurnState']],
    ['a player on their turn', 'player', 'running',
      [],
      ['canEditPermission', 'character', 'openCardByDefault', 'openCardOnActiveTurn', 'campaignId', 'onUseAction', 'onPatchSourceTurnState']],
    ['a viewer', 'viewer', 'running', [], ['onPatchSourceTurnState']],
  ] as const)('%s', async (_who, role, status, monster, character) => {
    await openFight({ role, encounter: encounter(status) });
    expect(new Set(allowed(101))).toEqual(new Set(monster));
    expect(new Set(allowed(11))).toEqual(new Set(character));
    expect([given(101).running, given(11).isCurrentTurn, given(101).isCurrentTurn]).toEqual([status === 'running', status === 'running', false]);
  });

  test('a player sees the stats of a creature once the DM has shown them, and cannot roll on the turn of another', async () => {
    await openFight({ role: 'player', encounter: fight({ currentCombatantId: 101, combatants: [{ ...dragon, statblockRevealed: true }, aria, orc] }) });
    expect(allowed(101)).toEqual(['statblock', 'onPatchSourceTurnState']);
    expect(allowed(11)).toEqual(['canEditPermission', 'character']);
  });

  test('during an outage a player may go on with the own row only, and changes nobody\'s turn', async () => {
    await openFight({ role: 'player' });
    const blocked = () => [11, 101].map((id) => [given(id).syncBlocked, given(id).turnTopologyBlocked]);
    expect(blocked()).toEqual([[false, false], [false, false]]);
    await liveStream.status('reconnecting');
    expect(blocked()).toEqual([[true, true], [true, true]]);
    expect(given(11)).toMatchObject({ canEditPermission: true, campaignId: undefined, onUseAction: undefined });
    fireEvent.click(screen.getByTestId('encounter-sync-own-override-confirm'));
    expect(blocked()).toEqual([[false, true], [true, true]]);
  });

  test('a condition may come from anybody for the DM, and only from the own character for a player', async () => {
    const sources = (id: number) => given(id).conditionSourceOptions.map((source) => source.name);
    await openFight();
    expect(sources(101)).toEqual(['Goblin', 'Aria', 'Orc']);
    expect(given(101).defaultConditionSourceCombatantId).toBe(11);
    cleanup();
    await openFight({ role: 'player' });
    expect(sources(11)).toEqual(['Aria']);
  });
});

describe('what a row sends', () => {
  const GOBLIN = '/encounters/1/combatants/101';

  // It is Aria's turn (11), so the log names her where hit points change.
  test.each<[string, (row: CombatantRowProps) => unknown, Record<string, unknown>]>([
    ['temporary hit points', (row) => row.onSetTempHp(5), { hpTemp: 5, actorId: 11 }],
    ['the most hit points', (row) => row.onSetHpMax(9), { hpMax: 9 }],
    ['marks of a death save', (row) => row.onSetDeathSaves({ deathSaveFailures: 1 }), { deathSaveFailures: 1 }],
    ['initiative', (row) => row.onSetInitiative(14), { initiative: 14 }],
    ['no initiative', (row) => row.onClearInitiative(), { initiative: null }],
    ['a new condition', (row) => row.onAddCondition('Prone'), { addConditions: ['Prone'] }],
    ['a condition less', (row) => row.onRemoveCondition('Prone'), { removeConditions: ['Prone'] }],
    ['a name', (row) => row.onRename('Boss'), { name: 'Boss' }],
    ['a size', (row) => row.onSetTokenSize('large'), { tokenSize: 'large' }],
    ['who plays it', (row) => row.onSetControllerUserId!(2), { controllerUserId: 2 }],
    ['other changes of the row', (row) => row.onPatchCombatant!({ statblockRevealed: true }, 1), { statblockRevealed: true }],
  ])('%s', async (_what, change, sent) => {
    const page = await openFight();
    await inRow(101, change);
    expect(bodies(page, 'PATCH', GOBLIN)).toEqual([sent]);
  });

  test('hit points, with a key, and no actor for the one whose turn it is', async () => {
    const page = await openFight();
    await inRow(101, (row) => row.onHpDelta(-3));
    await inRow(11, (row) => row.onHpDelta(-2));
    expect(bodies(page, 'PATCH', GOBLIN)).toEqual([{ hpDelta: -3, actorId: 11, idempotencyKey: expect.any(String) }]);
    expect(bodies(page, 'PATCH', '/encounters/1/combatants/11')).toEqual([{ hpDelta: -2, idempotencyKey: expect.any(String) }]);
  });

  test('legendary actions and effects of others, as turn changes', async () => {
    const dragon = { ...goblin, legendaryActions: { max: 3, used: 1 } as Combatant['legendaryActions'] };
    const page = await openFight({ encounter: fight({ combatants: [dragon, aria, orc] }) });
    await inRow(101, (row) => row.onUseLegendary!());
    await inRow(101, (row) => row.onReleaseLegendary!());
    await inRow(101, (row) => row.onPatchSourceTurnState!(102, { concentration: null }));
    expect(bodies(page, 'POST', `${GOBLIN}/turn-state`)).toEqual([{ useSlot: 'legendary' }, { releaseSlot: 'legendary' }]);
    expect(bodies(page, 'POST', '/encounters/1/combatants/102/turn-state')).toEqual([{ concentration: null }]);
  });

  test('a refusal is shown, tells the row that nothing was saved, and frees it', async () => {
    let answer = () => {};
    await openFight({ routes: { [`PATCH ${GOBLIN}`]: async () => {
      await new Promise<void>((done) => { answer = done; });
      return refusal(422, { message: 'The server said no' });
    } } });
    let saved: unknown;
    act(() => { void Promise.resolve(given(101).onPatchCombatant!({ name: 'Boss' }, 1)).then((result) => { saved = result; }); });
    await waitFor(() => expect([given(101).busy, given(102).busy]).toEqual([true, false]));
    await act(async () => answer());
    await waitFor(() => expect(saved).toEqual({ ok: false }));
    await waitFor(() => expect(given(101).busy).toBe(false));
    expect(screen.getAllByText(/The server said no/).length).toBeGreaterThan(0);
  });

  test('damage rolled on a card is logged for that combatant, not for the one whose turn it is', async () => {
    const page = await openFight();
    await inRow(102, (row) => row.onApplyDamage(6, 'Greataxe', 6));
    fireEvent.click(await screen.findByTestId('apply-damage-target-101'));
    await waitFor(() => expect(bodies(page, 'PATCH', GOBLIN)).toEqual([expect.objectContaining({ hpDelta: -6, actorId: 102 })]));
  });

  test('an action of a creature opens the choice of targets for that creature, alone or as a group', async () => {
    const page = await openFight();
    await inRow(101, (row) => row.onUseMonsterAction!(0, 'Scimitar', attackSpec()));
    expect(screen.getByTestId('action-use-panel').textContent).toContain('Goblin');
    await inRow(11, (row) => row.targeting!.onToggle());
    expect([11, 101].map((id) => given(id).targeting)).toEqual([
      expect.objectContaining({ legal: true, selected: true, atCapacity: true, declared: false }),
      expect.objectContaining({ legal: false, selected: false, atCapacity: true, declared: false }),
    ]);

    await inRow(102, (row) => row.onUseGroupAction!(0, 'Greataxe', attackSpec(), { name: 'Greataxe', toHit: '+5', damage: '1d12' } as never));
    expect(screen.queryByTestId('action-use-panel')).toBeNull();
    expect(screen.getByTestId('group-action-runner').textContent).toContain('Greataxe');
    expect(given(11).targeting).toBeNull();
    expect(page.server.to('POST', '/encounters/1/actions/apply')).toEqual([]);
  });
});

describe('initiative rolled for one combatant', () => {
  const ROLL = '/encounters/1/combatants/102/roll-initiative';
  const encounter = fight({ combatants: [goblin, aria, { ...orc, initiative: null }] });

  test('of a hidden fight is shown to the one who rolled, although the shared list has no such roll', async () => {
    const breakdown = { die: 20, roll: 12, modifier: -1, total: 11 };
    await openFight({ encounter, routes: { [`POST ${ROLL}`]: () => ({ combatant: { ...orc, initiativeBreakdown: breakdown }, roll: null }) } });
    await inRow(102, (row) => row.onRollInitiative());
    expect(toast.beginRollAnimation).toHaveBeenCalledWith('1d20');
    await waitFor(() => expect(toast.showRoll).toHaveBeenCalledWith(
      expect.objectContaining({ id: -102, expr: '1d20-1', rolls: [12], total: 11, label: 'Orc · Initiative', rollerName: 'user-1', rollerUserId: '1' }),
      { applyDisabled: true },
    ));
  });

  test('stops the dice when there is no number to show, and when the server refuses', async () => {
    let answer: unknown = { combatant: { ...orc, initiativeBreakdown: null }, roll: null };
    await openFight({ encounter, routes: { [`POST ${ROLL}`]: () => answer } });
    await inRow(102, (row) => row.onRollInitiative());
    await waitFor(() => expect(toast.cancelRollAnimation).toHaveBeenCalledTimes(1));
    answer = refusal(422, { message: 'The server said no' });
    await inRow(102, (row) => row.onRollInitiative());
    await waitFor(() => expect(toast.cancelRollAnimation).toHaveBeenCalledTimes(2));
    expect(toast.showRoll).not.toHaveBeenCalled();
    expect(screen.getAllByText(/The server said no/).length).toBeGreaterThan(0);
    await waitFor(() => expect(given(102).busy).toBe(false));
  });
});

describe('around the list', () => {
  const party = () => screen.getByTestId('combatant-row-101').closest('.card')!.parentElement!;

  test.each([
    ['dm', 'running', true, false],
    ['dm', 'ended', false, true],
    ['player', 'running', false, false],
    ['player', 'ended', false, true],
  ] as const)('a %s in a fight that is %s: adding is offered %s, a summary %s', async (role, status, adds, summary) => {
    await openFight({ role, encounter: fight({ status }) });
    expect(within(party()).queryByTestId('add-combatant-dropzone') !== null).toBe(adds);
    expect(within(party()).queryByTestId('encounter-ended-summary') !== null).toBe(summary);
  });

  test.each([
    ['dm', 'Add the party from the Party tab, then enemies.'],
    ['player', 'Waiting on the DM.'],
  ] as const)('an empty fight tells a %s what comes next', async (role, hint) => {
    await openFight({ role, encounter: fight({ status: 'preparing', currentCombatantId: null, combatants: [] }) });
    expect(screen.getByText('No combatants yet').parentElement!.textContent).toContain(hint);
  });
});
