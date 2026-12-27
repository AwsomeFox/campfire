/**
 * What only the fight page decides: which of its parts is blocked when, which request a click
 * sends, and what a live event refreshes. The parts themselves have their own specs.
 */
import { focusManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { ActionSpec, type ActionResolveResult, type EncounterEvent } from '@campfire/schema';
import i18n from '../../src/i18n';
import { queryKeys } from '../../src/lib/query';
import { attackSpec, campaign, installBrowserStubs, refusal, refusesClicks, turnWorkspace } from './support/fight';
import { aria, fight, goblin, openFight, orc } from './support/fightPage';
import { liveStream } from './support/liveStream';

type ApplyDamage = (amount: number, label: string, diceTotal: number | undefined) => void;
const damageRoll = vi.hoisted(() => ({ apply: undefined as ApplyDamage | undefined }));

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));
vi.mock('../../src/components/RollResultToastContext', async (original) => ({
  ...(await original<typeof import('../../src/components/RollResultToastContext')>()),
  useRollApplyDamageBridge: (handler: ApplyDamage | undefined) => { damageRoll.apply = handler; },
}));

vi.setConfig({ testTimeout: 20_000 });
beforeAll(installBrowserStubs);
beforeEach(() => localStorage.clear());
afterEach(async () => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await act(async () => { await i18n.changeLanguage('en'); });
});

const longsword = { actionIndex: 0, name: 'Longsword', source: 'action', resolvable: true, spec: attackSpec() };

const nextTurn = () => screen.getByTestId('encounter-header-next-turn');
const workspace = () => within(document.getElementById('turn-workspace')!);
async function openLongsword() {
  await workspace().findByText('Longsword');
  fireEvent.click(workspace().getByTestId('suggested-action-use'));
  return within(await screen.findByTestId('action-use-panel'));
}
const button = (name: string) => screen.getByRole('button', { name, hidden: true });
const more = () => button('More for this fight');

type Page = Awaited<ReturnType<typeof openFight>>;
/** Waits until the page has nothing more to send or to read. */
const settled = ({ client }: Page['view']) =>
  waitFor(() => expect(client.isFetching() + client.isMutating()).toBe(0));
/**
 * The page also reads everything again every few seconds, except in a background tab. As one, it
 * reads only what it was told to read.
 */
async function settledInBackground(view: Page['view']) {
  focusManager.setFocused(false);
  await settled(view);
}
/** Makes a route wait with its answer until the returned function is called. */
function hold(server: Page['server'], route: string, answer: () => unknown) {
  let release = () => {};
  const released = new Promise<void>((done) => { release = done; });
  server.routes[route] = async () => { await released; return answer(); };
  return () => act(async () => release());
}

describe('during a safety pause', () => {
  const held = { 'GET /campaigns/1/safety': () => ({ active: true }) };

  test.each([
    ['the button in the header', () => fireEvent.click(nextTurn())],
    ['the keyboard', () => fireEvent.keyDown(document.body, { key: '.', ctrlKey: true })],
    ['the lair action', () => fireEvent.click(within(screen.getByTestId('lair-action-slot')).getByRole('button', { hidden: true }))],
  ])('the turn does not move with %s, and moves again after it', async (_way, press) => {
    const { server } = await openFight({
      encounter: fight({ turnPhase: 'lair', currentCombatantId: null }),
      routes: {
        ...held,
        'GET /encounters/1/turn': () => turnWorkspace({ current: null, isYourTurn: false }),
        'POST /encounters/1/next-turn': () => fight(),
      },
    });
    await waitFor(() => expect(refusesClicks(nextTurn())).toBe(true));
    press();
    expect(server.to('POST', '/encounters/1/next-turn')).toHaveLength(0);

    server.routes['GET /campaigns/1/safety'] = () => ({ active: false });
    await liveStream.send({ type: 'safety.hold', active: false });
    await waitFor(() => expect(refusesClicks(nextTurn())).toBe(false));
    press();
    await waitFor(() => expect(server.to('POST', '/encounters/1/next-turn')).toHaveLength(1));
  });

  test('an action can be previewed but not applied', async () => {
    const preview: ActionResolveResult = {
      resolution: {
        actorCombatantId: 11, actorName: 'Aria', actionName: 'Longsword', mode: 'attack',
        playerSummary: 'Aria attacks.', dmSummary: '', targets: [], costSlot: 'action', costCount: 1,
        usesSpent: 0, spellLevelSpent: 0, startsConcentration: false,
      },
      applied: false, canApply: true, policy: 'automatic', undoToken: null, chainId: 'chain-1', systemMathSupported: true, mathProfile: null,
    };
    await openFight({
      routes: {
        ...held,
        'GET /encounters/1/turn': () => turnWorkspace({ suggestedActions: [longsword] }),
        'POST /encounters/1/actions/resolve': () => preview,
      },
    });
    await waitFor(() => expect(refusesClicks(nextTurn())).toBe(true));
    const panel = await openLongsword();
    fireEvent.click(panel.getByRole('button', { name: /Goblin/ }));
    fireEvent.click(panel.getByTestId('action-use-preview'));
    const apply = await panel.findByTestId('action-use-apply');
    expect(refusesClicks(apply)).toBe(true);
    expect(panel.getAllByText(/table has called a safety pause/).length).toBeGreaterThan(0);
  });
});

describe('during an outage', () => {
  test('a player may go on with the own character, but not end the turn', async () => {
    await openFight({ role: 'player' });
    const use = () => workspace().getByRole('button', { name: 'Use' });
    await waitFor(() => expect(refusesClicks(use())).toBe(false));
    await liveStream.status('reconnecting');
    expect(refusesClicks(use())).toBe(true);

    fireEvent.click(screen.getByTestId('encounter-sync-own-override-confirm'));
    expect(refusesClicks(use())).toBe(false);
    expect(refusesClicks(screen.getByTestId('workspace-end-turn'))).toBe(true);
  });

  test('rolled damage cannot be applied', async () => {
    await openFight();
    act(() => damageRoll.apply!(7, 'Axe', 5));
    const target = () => within(screen.getByTestId('apply-damage-bar')).getByRole('button', { name: /Goblin/ });
    expect(refusesClicks(target())).toBe(false);
    await liveStream.status('reconnecting');
    expect(refusesClicks(target())).toBe(true);
  });

  test('the turn timer cannot be set', async () => {
    const { server } = await openFight();
    fireEvent.click(more());
    const oneMinute = () => screen.getByText('60s').closest('button')!;
    await liveStream.status('reconnecting');
    expect(refusesClicks(oneMinute())).toBe(true);
    await liveStream.status('connected');
    await waitFor(() => expect(refusesClicks(oneMinute())).toBe(false));
    fireEvent.click(oneMinute());
    await waitFor(() => expect(server.to('PATCH', '/encounters/1')[0]?.body).toMatchObject({ turnTimerSeconds: 60 }));
  });
});

test('a new damage roll does not inherit the choices made for the last one', async () => {
  await openFight();
  const save = () => within(screen.getByTestId('apply-damage-bar')).getByLabelText('Save outcome') as HTMLSelectElement;
  act(() => damageRoll.apply!(7, 'Axe', 5));
  fireEvent.change(save(), { target: { value: 'half' } });
  act(() => damageRoll.apply!(9, 'Axe', 6));
  expect(save().value).toBe('full');
});

describe('what each stage of the fight shows', () => {
  const activeStep = () => screen.getByTestId('encounter-lifecycle-checklist').querySelector('[aria-current="step"]')!.textContent;

  test('preparing: the DM is told what comes next, a player to wait', async () => {
    const encounter = fight({ status: 'preparing', round: 0, currentCombatantId: null, combatants: [aria] });
    await openFight({ encounter });
    expect(screen.getByTestId('encounter-preparing-guidance').textContent).toMatch(/active party was added automatically.*Add enemies/s);
    expect(activeStep()).toMatch(/Preparing/);
    cleanup();

    await openFight({ role: 'player', encounter });
    expect(screen.getByTestId('encounter-status-guidance-lead').textContent).toBe('Waiting for the DM to start.');
  });

  test('ended: a summary of who fell, and no turn timer', async () => {
    await openFight({
      encounter: fight({ status: 'ended', currentCombatantId: null, combatants: [{ ...goblin, hpCurrent: 0 }, { ...aria, hpCurrent: 0 }, orc] }),
    });
    expect(screen.getByTestId('encounter-ended-summary-tallies').textContent)
      .toBe('Rounds: 2Dead: 1 (Goblin)Downed: 1 (Aria)Survivors: 1 (Orc)');
    expect(activeStep()).toMatch(/Ended/);
    fireEvent.click(more());
    expect(screen.getByText('Print / Save PDF')).toBeTruthy();
    expect(screen.queryByText('60s')).toBeNull();
  });

  test('running but hidden: the DM can show it to the players', async () => {
    const { server } = await openFight({ encounter: fight({ hidden: true }) });
    fireEvent.click(within(screen.getByTestId('hidden-from-players-bar')).getByText('Reveal now'));
    await waitFor(() => expect(server.to('PATCH', '/encounters/1')[0]?.body).toMatchObject({ hidden: false }));
  });
});

describe('what the page keeps folded away', () => {
  const menu = () => screen.queryByTestId('fight-more-menu');

  test('for a DM: the timer setting, Refresh and Print, but never the running time', async () => {
    await openFight({ encounter: fight({ turnStartedAt: new Date().toISOString(), turnTimerSeconds: 90 }) });
    expect(screen.getByTestId('turn-elapsed-chip').getAttribute('aria-label')).toMatch(/of 1:30/);
    for (const name of ['↻ Refresh', 'Print / Save PDF', '90s']) expect(screen.queryByText(name)).toBeNull();
    expect(button('← Undo turn')).toBeTruthy();
    expect(nextTurn()).toBeTruthy();

    fireEvent.click(more());
    expect(more().getAttribute('aria-expanded')).toBe('true');
    for (const name of ['↻ Refresh', 'Print / Save PDF']) expect(within(menu()!).getByText(name)).toBeTruthy();
    expect(within(menu()!).getByText('90s').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('turn-elapsed-chip')).toBeTruthy();
  });

  test('More closes on a second press and on Escape, which gives the focus back', async () => {
    await openFight();
    fireEvent.click(more());
    fireEvent.click(more());
    expect(menu()).toBeNull();
    // The focus is still on More right after it opened, and in the row after a Tab.
    for (const focused of [more, () => within(menu()!).getByText('90s')]) {
      fireEvent.click(more());
      fireEvent.keyDown(focused(), { key: 'Escape' });
      expect(menu()).toBeNull();
      expect(document.activeElement).toBe(more());
    }
  });

  test('More closes once Print was pressed, and gives the focus back', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    await openFight();
    fireEvent.click(more());
    fireEvent.click(button('Print / Save PDF'));
    expect(print).toHaveBeenCalledTimes(1);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(more());
  });

  test('a player has Refresh at hand, and no More', async () => {
    await openFight({ role: 'player' });
    expect(button('↻ Refresh')).toBeTruthy();
    expect(screen.queryByText('More')).toBeNull();
  });

  test('the steps of a fight are in view until it starts; then a DM may open them', async () => {
    let encounter = fight({ status: 'preparing', round: 0, currentCombatantId: null });
    await openFight({ encounter, routes: { 'GET /encounters/1': () => encounter } });
    const steps = () => screen.getByTestId('encounter-lifecycle-checklist').closest('details')!;
    expect(steps()).toBeNull();
    encounter = fight();
    await liveStream.send({ type: 'encounter.updated', encounterId: 1 });
    await waitFor(() => expect(steps()?.open).toBe(false));

    steps().open = true;
    encounter = fight({ round: 3 });
    await liveStream.send({ type: 'encounter.updated', encounterId: 1 });
    await screen.findByText('Round 3');
    expect(steps().open).toBe(true);
  });
});

test('reopening asks which hit points to keep, and sends the answer', async () => {
  const slice = { hpMax: 20, hpTemp: 0, deathState: 'none', deathSaveSuccesses: 0, deathSaveFailures: 0 };
  const conflict = (combatantId: number, name: string) => ({
    combatantId, characterId: combatantId, name,
    combatant: { ...slice, hpCurrent: 4 },
    sheet: { ...slice, hpCurrent: 20, updatedAt: '2026-01-02T00:00:00.000Z' },
  });
  const { server } = await openFight({
    encounter: fight({ status: 'ended', currentCombatantId: null, hpSyncConflicts: [conflict(11, 'Aria'), conflict(12, 'Borin')] }),
  });
  fireEvent.click(button('Reopen'));
  const borin = within(within(screen.getByRole('dialog')).getByRole('group', { name: 'Borin' }));
  fireEvent.click(borin.getByRole('radio', { name: /Keep combat snapshot/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Reopen encounter' }));
  await waitFor(() => expect(server.to('POST', '/encounters/1/reopen')[0]?.body).toEqual({
    hpResync: [{ combatantId: 11, direction: 'pull_sheet' }, { combatantId: 12, direction: 'keep_combatant' }],
  }));
});

test('a failed action stays on screen through live updates, until Refresh or Dismiss', async () => {
  const { server } = await openFight({
    routes: { 'POST /encounters/1/next-turn': () => refusal(403, { statusCode: 403, message: 'The fight is archived.' }) },
  });
  const fail = async () => {
    await waitFor(() => expect(refusesClicks(nextTurn())).toBe(false));
    fireEvent.click(nextTurn());
    await screen.findByTestId('error-note');
  };
  await fail();
  const reads = server.to('GET', '/encounters/1').length;
  await liveStream.send({ type: 'encounter.updated', encounterId: 1 });
  await waitFor(() => expect(server.to('GET', '/encounters/1').length).toBeGreaterThan(reads));
  expect(screen.getByTestId('error-note')).toBeTruthy();
  fireEvent.click(more());
  fireEvent.click(button('↻ Refresh'));
  expect(screen.queryByTestId('error-note')).toBeNull();
  expect(screen.queryByTestId('fight-more-menu')).toBeNull();

  await fail();
  fireEvent.click(within(screen.getByTestId('error-note')).getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByTestId('error-note')).toBeNull();
});

describe('live updates', () => {
  const FIGHT = '/encounters/1';
  const TURN = '/encounters/1/turn';
  const SHEETS = '/campaigns/1/characters';
  const ACTIONS = '/encounters/1/combatants/11/actions';
  const CAMPAIGNS = '/campaigns';

  test.each<[string, () => Promise<void>, string[]]>([
    ['a changed sheet', () => liveStream.send({ type: 'character.updated', characterId: 7 }), [SHEETS, TURN, ACTIONS]],
    ['a changed campaign', () => liveStream.send({ type: 'campaign.updated' }), [CAMPAIGNS]],
    ['a restored connection', () => liveStream.reconnect(), [FIGHT, SHEETS, TURN, ACTIONS, CAMPAIGNS]],
    ['a recovered stream', () => liveStream.recover(), [FIGHT, SHEETS, TURN, ACTIONS, CAMPAIGNS]],
  ])('after %s, what it may have changed is read again', async (_name, happen, paths) => {
    const { server, view } = await openFight();
    await waitFor(() => { for (const path of paths) expect(server.to('GET', path), path).not.toHaveLength(0); });
    await settledInBackground(view);
    const reads = () => paths.map((path) => server.to('GET', path).length);
    const before = reads();
    await happen();
    await waitFor(() => reads().forEach((count, i) => expect(count, paths[i]).toBeGreaterThan(before[i])));
  });

  test('a ping is announced in the language of the reader, also without a sender', async () => {
    await openFight();
    await act(async () => { await i18n.changeLanguage('ar'); });
    await liveStream.send({ type: 'encounter.ping', encounterId: 1, ping: { x: 1, y: 2, senderName: 'Mira', label: 'X' } });
    expect(await screen.findByText(/أشار Mira إلى: X/)).toBeTruthy();
    await liveStream.send({ type: 'encounter.ping', encounterId: 1, ping: { x: 1, y: 2, senderName: null } });
    expect(await screen.findByText(/أشار شخص ما إلى الخريطة/)).toBeTruthy();
  });
});

describe('a death save', () => {
  const ROLL = '/encounters/1/combatants/11/death-save';
  const dying = { ...aria, hpCurrent: 0, deathState: 'dying' as const };
  const encounter = fight({ combatants: [goblin, dying, orc] });
  const rolled = { combatant: dying, roll: { id: 9, campaignId: 1, expr: '1d20', rolls: [15], total: 15 } };
  const ownButton = () => within(screen.getByTestId('player-vitals-dying-strip')).getByRole('button', { name: 'Roll a death save' });

  test('a player cannot roll during an outage, until they choose to go on', async () => {
    const { server } = await openFight({ role: 'player', encounter, routes: { [`POST ${ROLL}`]: () => rolled } });
    expect(refusesClicks(ownButton())).toBe(false);
    await liveStream.status('reconnecting');
    expect(refusesClicks(ownButton())).toBe(true);

    fireEvent.click(screen.getByTestId('encounter-sync-own-override-confirm'));
    expect(refusesClicks(ownButton())).toBe(false);
    fireEvent.click(ownButton());
    await waitFor(() => expect(server.to('POST', ROLL)).toHaveLength(1));
  });

  test('a player cannot roll again while the roll is running, or while its result is unclear', async () => {
    const { server, view } = await openFight({ role: 'player', encounter });
    const answer = hold(server, `POST ${ROLL}`, () => refusal(503));
    fireEvent.click(ownButton());
    await waitFor(() => expect(server.to('POST', ROLL)).toHaveLength(1));
    expect(refusesClicks(ownButton())).toBe(true);
    fireEvent.click(ownButton());

    // The server may have made the roll all the same, so the page first reads the fight again.
    const read = hold(server, 'GET /encounters/1', () => encounter);
    await answer();
    await waitFor(() => expect(view.client.isMutating()).toBe(0));
    expect(refusesClicks(ownButton())).toBe(true);
    await read();
    await waitFor(() => expect(refusesClicks(ownButton())).toBe(false));
    // The page asks a second time by itself. The key tells the server that it is the same roll.
    const keys = server.to('POST', ROLL).map((r) => (r.body as { idempotencyKey: string }).idempotencyKey);
    expect(new Set(keys).size).toBe(1);
  });

  test('its result is shown on the row of the combatant who rolled, and on no other', async () => {
    const borin = { ...dying, id: 12, characterId: 8, name: 'Borin' };
    await openFight({
      encounter: fight({ combatants: [goblin, dying, borin] }),
      routes: { [`POST ${ROLL}`]: () => rolled },
    });
    const row = (id: number) => within(screen.getByTestId(`combatant-row-${id}`));
    expect(row(12).getByTestId('death-save-tracker')).toBeTruthy();
    fireEvent.click(row(11).getByRole('button', { name: 'Roll a death save' }));
    expect((await row(11).findByTestId('death-save-outcome')).getAttribute('data-outcome-kind')).toBe('success');
    expect(row(12).queryByTestId('death-save-outcome')).toBeNull();
  });
});

describe('the note about a death save', () => {
  const save = (id: number, targetId: number, target: string, natural: number): EncounterEvent => ({
    id, encounterId: 1, round: 2, type: 'roll', actor: target, target, actorId: targetId, targetId,
    detail: `death save d20 roll ${natural}: Success (1/3)`, createdAt: '2026-01-01T00:00:00.000Z',
  } as EncounterEvent);
  const note = () => screen.queryByTestId('death-save-spectator-toast');
  const dying = { ...aria, hpCurrent: 0, deathState: 'dying' as const };

  test('appears for a new roll, not for old ones, and not for the own roll', async () => {
    const history = save(1, 12, 'Borin', 3);
    const { server, view } = await openFight({
      role: 'player',
      encounter: fight({ combatants: [goblin, dying, orc] }),
      routes: {
        'GET /encounters/1/events': () => [history],
        'POST /encounters/1/combatants/11/death-save': () => ({ combatant: dying, roll: { id: 9, campaignId: 1, expr: '1d20', rolls: [15], total: 15 } }),
      },
    });
    await waitFor(() => expect(document.querySelector('.cf-combat-log-death-save')).not.toBeNull());
    expect(note()).toBeNull();

    fireEvent.click((await screen.findAllByRole('button', { name: 'Roll a death save' }))[0]);
    await waitFor(() => expect(server.to('POST', '/encounters/1/combatants/11/death-save')).toHaveLength(1));
    // The page also reads the log after the own roll. From here on only the live event can do that.
    await settledInBackground(view);
    server.routes['GET /encounters/1/events'] = () => [history, save(2, 12, 'Borin', 14), save(3, 11, 'Aria', 15)];
    await liveStream.send({ type: 'encounter.updated', encounterId: 1 });
    await waitFor(() => expect(note()?.textContent).toBe('Borin death save: success (rolled 14)'));
  });
});

test('an action is used by the combatant on screen, also while the fight is read again', async () => {
  const { server } = await openFight({
    encounter: fight({ currentCombatantId: 101 }),
    routes: {
      'GET /encounters/1/turn': () => turnWorkspace({ isYourTurn: false, suggestedActions: [longsword] }),
      'POST /encounters/1/actions/resolve': () => refusal(409),
    },
  });
  const panel = await openLongsword();
  fireEvent.click(panel.getByRole('button', { name: /Goblin/ }));
  fireEvent.click(panel.getByTestId('action-use-preview'));
  await waitFor(() => expect(server.to('POST', '/encounters/1/actions/resolve')[0]?.body).toMatchObject({ actorCombatantId: 11 }));
});

describe('casting from the turn panel', () => {
  const SLOTS = '/characters/7/spell-slots';
  const TURN_STATE = '/encounters/1/combatants/11/turn-state';
  /** A spell with nothing for the server to roll. */
  const bless = {
    name: 'Bless', level: 1, castingSlot: 'bonus', concentration: true, actionIndex: 0, resolvable: false,
    spec: ActionSpec.parse({ mode: 'none', cost: { slot: 'bonus', count: 1 } }),
  };

  /** The turn on screen is Aria's, although the fight itself was already read as the Goblin's. */
  async function castBless(routes: Record<string, () => unknown> = {}) {
    const { server } = await openFight({
      encounter: fight({ currentCombatantId: 101 }),
      routes: {
        'GET /encounters/1/turn': () => turnWorkspace({ isYourTurn: false, spells: [bless], spellSlots: { '1': { max: 2, used: 0 } } }),
        ...routes,
      },
    });
    fireEvent.click(await screen.findByTestId('toggle-spellbook-btn'));
    fireEvent.click(screen.getByTestId(/^cast-spell-/));
    return server;
  }
  const writes = (server: Awaited<ReturnType<typeof castBless>>) =>
    server.sent.filter((r) => r.path === SLOTS || r.path === TURN_STATE).map((r) => [r.path, r.body]);

  test('spends the slot of the character on screen, then marks the turn', async () => {
    const server = await castBless();
    await waitFor(() => expect(writes(server)).toEqual([
      [SLOTS, { level: 1, delta: 1 }],
      [TURN_STATE, { useSlot: 'bonus', concentration: 'Bless' }],
    ]));
  });

  test('gives the slot back when the turn cannot be marked', async () => {
    const server = await castBless({ [`POST ${TURN_STATE}`]: () => refusal(409) });
    await waitFor(() => expect(writes(server).at(-1)).toEqual([SLOTS, { level: 1, delta: -1 }]));
  });

  test('does not mark the turn when there is no slot', async () => {
    const server = await castBless({ [`POST ${SLOTS}`]: () => refusal(409) });
    await screen.findByTestId('error-note');
    expect(writes(server).map(([path]) => path)).toEqual([SLOTS]);
  });

  test('is not possible in a paused campaign, not even for the DM', async () => {
    const server = await castBless({ 'GET /campaigns': () => [campaign({ status: 'paused' })] });
    expect(screen.queryByTestId('encounter-header-next-turn')).toBeNull();
    await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
    expect(writes(server)).toEqual([]);
  });
});

describe('changing the turn order', () => {
  const REORDER = '/encounters/1/combatants/102/reorder';
  const menu = () => screen.getByTestId('reorder-menu-trigger-Orc') as HTMLButtonElement;
  const moveOrcUp = () => {
    fireEvent.click(menu());
    fireEvent.click(screen.getByTestId('reorder-move-up-Orc'));
  };
  const handle = () => screen.queryByTestId('initiative-strip-drag-handle-102');

  /** Drags Orc's handle over the first half of the Goblin's tile in the strip, or of its row in the list. */
  function dragOrcToTheTop(grip = handle()!) {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const isGoblin = ['initiative-strip-tile-101', 'combatant-row-101'].includes(this.dataset.testid ?? '');
      return { left: isGoblin ? 0 : 900, right: isGoblin ? 100 : 999, top: 0, bottom: 40, width: 100, height: 40 } as DOMRect;
    });
    const at = (clientX: number) => ({ pointerId: 1, isPrimary: true, clientX, clientY: 20 });
    fireEvent.pointerDown(grip, at(950));
    fireEvent.pointerMove(grip, at(10));
    return () => fireEvent.pointerUp(grip, at(10));
  }

  test('a finger can scroll the strip; only the small handle takes hold of a combatant', async () => {
    await openFight();
    expect(handle()!.style.touchAction).toBe('none');
    for (let el = handle()!.parentElement!; el.dataset.testid !== 'encounter-vtt-turn-bar'; el = el.parentElement!) {
      expect(el.style.touchAction || 'auto').toBe('auto');
    }
  });

  test('dragging sends the new place, for the turn the DM saw', async () => {
    const { server } = await openFight();
    dragOrcToTheTop()();
    await waitFor(() => expect(server.to('POST', REORDER)[0]?.body).toEqual({ afterCombatantId: 'top', expectedTurnVersion: 5 }));
  });

  test('is refused while the page is not live, also for a drag that had begun', async () => {
    const { server } = await openFight();
    const drop = dragOrcToTheTop();
    expect(screen.getByTestId('initiative-strip-tile-102').style.opacity).toBe('0.5');
    await liveStream.status('reconnecting');
    await act(async () => drop());
    expect(server.to('POST', REORDER)).toHaveLength(0);
    expect(handle()).toBeNull();
    expect(menu().disabled).toBe(true);

    await liveStream.status('connected');
    await waitFor(() => expect(menu().disabled).toBe(false));
  });

  // Each of these begins something that blocks moves, and returns what ends it.
  test.each<[string, (server: Page['server']) => Promise<() => Promise<void>>]>([
    ['an outage', async () => {
      await liveStream.status('reconnecting');
      return () => liveStream.status('connected');
    }],
    ['reading the fight again after another move', async (server) => {
      const read = hold(server, 'GET /encounters/1', () => fight());
      moveOrcUp();
      return read;
    }],
    ['a change of turn with an unclear result', async (server) => {
      const read = hold(server, 'GET /encounters/1', () => fight());
      fireEvent.click(nextTurn());
      return read;
    }],
  ])('in the list, %s ends a drag that had begun, and the DM can drag again after it', async (_name, interrupt) => {
    const { server, view } = await openFight({
      routes: { [`POST ${REORDER}`]: () => orc, 'POST /encounters/1/next-turn': () => refusal(503) },
    });
    await settled(view);
    const grip = () => screen.getByTestId('reorder-drag-handle-102');
    const isOverGoblin = () => screen.getByTestId('reorder-drag-handle-101').style.outline !== '';
    const drop = dragOrcToTheTop(grip());
    expect(isOverGoblin()).toBe(true);
    const resume = await interrupt(server);
    await waitFor(() => expect(isOverGoblin()).toBe(false));
    drop();
    await waitFor(() => expect(menu().disabled).toBe(true));
    const moves = server.to('POST', REORDER).length;
    await resume();
    await waitFor(() => expect(menu().disabled).toBe(false));

    dragOrcToTheTop(grip())();
    await waitFor(() => expect(server.to('POST', REORDER)).toHaveLength(moves + 1));
    expect(server.to('POST', REORDER).at(-1)?.body).toMatchObject({ afterCombatantId: 'top' });
  });

  test.each([
    ['moved', () => orc],
    ['refused', () => refusal(409)],
  ])('after a combatant was %s, the next move waits for the server to be read again', async (_outcome, answer) => {
    let settle = () => {};
    const { server, view } = await openFight({
      routes: { [`POST ${REORDER}`]: async () => { await new Promise<void>((done) => { settle = done; }); return answer(); } },
    });
    moveOrcUp();
    await waitFor(() => expect(server.to('POST', REORDER)).toHaveLength(1));
    expect(menu().disabled).toBe(true);

    let read = () => {};
    const guess = fight({ name: 'Guess' });
    server.routes['GET /encounters/1'] = async () => { await new Promise<void>((done) => { read = done; }); return guess; };
    const reads = server.to('GET', '/encounters/1').length;
    await act(async () => settle());
    await waitFor(() => expect(server.to('GET', '/encounters/1').length).toBeGreaterThan(reads));
    expect(menu().disabled).toBe(true);
    expect(handle()).toBeNull();
    // A local guess about the fight is not the server's answer.
    await act(async () => { view.client.setQueryData(queryKeys.encounter(1), guess); });
    expect(menu().disabled).toBe(true);

    // The answer may be exactly what the page already had.
    await act(async () => read());
    await waitFor(() => expect(menu().disabled).toBe(false));
  });

  test('a move that ends after the DM went to another fight concerns only the fight it was made in', async () => {
    let settle = () => {};
    const { server, view } = await openFight({
      routes: {
        [`POST ${REORDER}`]: async () => { await new Promise<void>((done) => { settle = done; }); return orc; },
        'GET /encounters/2': () => ({ ...fight({ id: 2 }), name: 'Second fight' }),
        'GET /encounters/2/turn': () => turnWorkspace(),
        'GET /encounters/2/difficulty': () => refusal(404),
        'POST /encounters/2/presence': () => ({ members: [] }),
      },
    });
    moveOrcUp();
    await waitFor(() => expect(server.to('POST', REORDER)).toHaveLength(1));
    fireEvent.click(screen.getByText('Go to the other fight'));
    await screen.findAllByText('Second fight');
    await waitFor(() => expect(menu().disabled).toBe(false));

    await act(async () => settle());
    await waitFor(() => expect(view.client.getQueryState(queryKeys.encounter(1))?.isInvalidated).toBe(true));
    expect(menu().disabled).toBe(false);
    expect(server.sent.filter((r) => r.path.endsWith('/reorder')).map((r) => r.path)).toEqual([REORDER]);
  });
});

describe('undo of a turn', () => {
  test.each([
    ['is refused in round 1 when nothing came before', 1, false],
    ['is offered in round 1 when a lair action came before', 1, true],
    ['is refused in a later round when the server knows no way back', 2, false],
  ])('%s', async (_what, round, canUndoTurn) => {
    const { view } = await openFight({
      encounter: fight({ round, combatants: [aria] }),
      routes: { 'GET /encounters/1/turn': () => turnWorkspace({ round, canUndoTurn, nextIsLair: true }) },
    });
    await settled(view);
    expect(workspace().getByText('Next: lair action')).toBeTruthy();
    expect(refusesClicks(button('← Undo turn'))).toBe(!canUndoTurn);
  });
});
