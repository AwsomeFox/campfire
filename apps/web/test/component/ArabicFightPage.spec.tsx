/** The page of one fight, read in Arabic by a player and by the DM. Much of it used to stay English. */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { CheckRequest, ConditionInstance, DEFAULT_GENERIC_REST_OPTIONS, DEFAULT_STARFINDER_REST_OPTIONS, EncounterEvent, defaultCombatantStatblock } from '@campfire/schema';
import i18n from '../../src/i18n';
import { localeController } from '../../src/i18n/locale';
import { CheckRequestPrompts } from '../../src/features/encounters/CheckRequests';
import { formatCombatLogAnnouncement, formatCombatLogChainSummary, formatCombatLogEventSummary, groupCombatLogEvents } from '../../src/features/encounters/combatLogAccessibility';
import { serverFightText, targetResultText, turnSlotHelp } from '../../src/features/encounters/serverFightText';
import { attackSpec, installBrowserStubs, renderInApp, stubServer, turnWorkspace } from './support/fight';
import { aria, fight, goblin, openFight, orc } from './support/fightPage';

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));
// The map and the page after the fight are subjects of their own.
vi.mock('../../src/features/encounters/EncounterAftermathPanel', () => ({ EncounterAftermathPanel: () => null }));
vi.mock('../../src/features/encounters/map/BattleMap', async (original) => ({
  ...(await original<typeof import('../../src/features/encounters/map/BattleMap')>()),
  BattleMap: () => null,
}));

vi.setConfig({ testTimeout: 30_000 });
const speak = async (language: 'ar' | 'en') => { localeController.setPreference(language); await i18n.changeLanguage(language); };
beforeAll(installBrowserStubs);
beforeEach(async () => { localStorage.clear(); await speak('ar'); });
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await speak('en');
});

/**
 * Every text, hint and name on the page that still holds an English word. Names of things, which stand
 * between the marks U+2068 and U+2069, the short names of abilities and the skills of the rule system
 * are not words.
 */
function englishTexts(): string[] {
  const texts = [...document.body.querySelectorAll('*:not([data-testid^="check-roll-skill"], [data-testid^="check-roll-skill"] *)')].flatMap((el) => [
    ...[...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? ''),
    ...['aria-label', 'placeholder', 'title', 'alt'].map((name) => el.getAttribute(name) ?? ''),
  ]);
  const names = /\u2068[^\u2069]*\u2069|Aria|Goblin|Orc|Ambush|Test campaign|Go to another campaign|Go to the other fight|Back to the first fight|Melee Weapon Attack|Campfire|Markdown|Ctrl|Shift|Alt|^(?:GO|AR|OR)$|\b(?:STR|DEX|CON|INT|WIS|CHA)\b|\d*d\d+\w*/g;
  return [...new Set(texts.filter((text) => /[A-Za-z]{2,}/.test(text.replace(names, ''))))];
}

const at = '2026-01-01T00:00:00.000Z';
const event = (id: number, detail: string, over: object = {}) =>
  EncounterEvent.parse({ id, encounterId: 1, round: 2, type: 'damage', target: 'Goblin', targetId: 101, detail, createdAt: at, ...over });
const poisoned = ConditionInstance.parse({
  id: 'c1', name: 'Poisoned', source: '1', sourceCombatantId: 102, durationRounds: 3, roundsRemaining: 2,
  timing: 'end-of-turn', saveTiming: 'end-of-turn', saveDc: 13, isConcentration: true, stacks: 2, notes: '1',
});
const slot = (key: string, label: string, help: string, kind: string) => ({ key, label, help, kind, max: 1, used: 0, resetsAt: 'turn' });
const prompt = (id: string, timing: string, message: string) => ({ id, kind: 'death-save', timing, combatantId: 11, combatantName: 'Aria', message });
const busyTurn = (over: object = {}) => turnWorkspace({
  actionEconomy: [
    slot('action', 'Action', 'Attack, Cast a Spell, Dash, Dodge, Disengage, Help, Hide, Ready, Search, or Use an Object.', 'action'),
    slot('bonus', 'Bonus Action', 'Only when a feature, spell, or item specifically grants one this turn.', 'action'),
    slot('reaction', 'Reaction', 'One per round, e.g. an opportunity attack or a readied trigger. Refreshes at the start of your turn.', 'reaction'),
  ],
  movement: { maxFt: 30, usedFt: 10 },
  next: { combatantId: 102, name: 'Orc', kind: 'monster', characterId: null },
  suggestedActions: [{ actionIndex: 0, name: '1', source: 'action', resolvable: true, spec: attackSpec() }],
  startPrompts: [prompt('s', 'start', 'Down at 0 HP — roll a death saving throw.')],
  endPrompts: [prompt('e', 'end', 'Action not yet used (1 of 1 remaining).')],
  spellSlots: { 1: { max: 4, used: 1 } },
  ...over,
});
const routes = {
  'GET /encounters/1/turn': () => busyTurn(),
  'GET /encounters/1/events': () => [
    event(1, 'Combat started', { type: 'turn', target: null, targetId: null }),
    event(2, 'took 7 damage'),
    event(3, 'gained Poisoned', { type: 'condition' }),
  ],
};
const crowd = (over: object = {}) => fight({
  combatants: [
    { ...goblin, conditions: ['Poisoned'], conditionInstances: [poisoned], statblock: { ...defaultCombatantStatblock(), notes: '1' }, legendaryActionsMax: 3 },
    { ...aria, hpCurrent: 0, deathState: 'dying', deathSaveSuccesses: 1, hpTemp: 3 },
    { ...orc, turnState: { ...orc.turnState, readied: '1', concentration: '2', delaying: true } },
  ],
  ...over,
});
const press = (name: string | RegExp, scope: HTMLElement = document.body) =>
  fireEvent.click(within(scope).getAllByRole('button', { name, hidden: true })[0]!);

test('a player on the own turn', async () => {
  await openFight({
    role: 'player',
    encounter: crowd(),
    routes: {
      ...routes,
    },
  });
  await waitFor(() => expect(document.body.textContent).toContain('ارمِ رمية موت'));
  expect(englishTexts()).toEqual([]);
});

test('hit points and English rule text keep their order', async () => {
  const actions = [{ actionIndex: 0, name: '1', source: 'action', resolvable: true, spec: attackSpec(), summary: '6 fire · Three rays of fire.' }];
  await openFight({ role: 'player', encounter: crowd(), routes: { ...routes, 'GET /encounters/1/turn': () => busyTurn({ suggestedActions: actions }) } });
  expect((await screen.findByText('6 fire · Three rays of fire.')).dir).toBe('auto');
  const strip = screen.getByTestId('initiative-strip-tile-11');
  expect(within(strip).getByText('0 / 20').dir).toBe('ltr');
});

test('a check that the DM asks for, and its result', async () => {
  const request = CheckRequest.parse({
    id: 1, campaignId: 1, characterId: 7, characterName: 'Aria', encounterId: 1, checkId: 'x', checkLabel: '1', mode: 'normal', dc: 12,
    consequence: '1', status: 'pending', requestedByUserId: '1', requestedByName: '', rollId: null, createdAt: at, resolvedAt: null, groupId: null,
  });
  stubServer({
    'GET /campaigns/1/check-requests': () => [request],
    'POST /check-requests/1/roll': () => ({ request, result: { check: { label: '1' }, degree: 'criticalSuccess', roll: { total: 22, dc: 12, success: true } } }),
  });
  renderInApp(<CheckRequestPrompts campaignId={1} />);
  expect(await screen.findByText('يطلب سيد اللعبة رمية')).toBeTruthy();
  expect(englishTexts()).toEqual([]);
  press('ارمِ \u20681\u2069 لأجل \u2068Aria\u2069');
  expect((await screen.findAllByText(/نجاح حرج/)).length).toBeGreaterThan(0);
  expect(englishTexts()).toEqual([]);
});

test('the DM edits a combatant, adds one and asks for a check', async () => {
  await openFight({ encounter: crowd(), routes });
  await waitFor(() => expect(screen.getAllByText(/تلقّى ضررًا مقداره 7/).length).toBeGreaterThan(0));
  document.querySelectorAll('details').forEach((el) => { el.open = true; });
  press('تغيير اسم \u2068Goblin\u2069 أو الحد الأقصى لنقاط حياته');
  press('تعديل \u2068مسموم\u2069');
  fireEvent.click(screen.getByTestId('add-condition-toggle-102'));
  for (const tab of ['الموسوعة', 'المكتبة', 'المجموعة', 'شخصية غير لاعبة', 'يدوي']) {
    fireEvent.click(screen.getAllByRole('tab', { name: tab, hidden: true })[0]!);
  }
  expect(englishTexts()).toEqual([]);
});

test('a fight that is being prepared, and the question before it is thrown away', async () => {
  await openFight({ encounter: fight({ status: 'preparing', round: 0, currentCombatantId: null }), routes });
  expect(await screen.findByText('المراحل: التحضير ← المبادرة ← القتال ← النهاية.')).toBeTruthy();
  press('إلغاء');
  expect(await screen.findByRole('dialog', { name: 'هل تريد إلغاء هذا التحضير؟' })).toBeTruthy();
  expect(englishTexts()).toEqual([]);
});

test('a fight that is over', async () => {
  await openFight({ encounter: crowd({ status: 'ended' }), routes });
  expect(englishTexts()).toEqual([]);
});

describe('sentences of the server', () => {
  const sentences = [
    'took 7 damage', 'healed 5 HP', 'dropped to 0 HP', 'gained Prone', 'condition expired: Prone', 'ended their turn',
    'spent 1 Level 2 spell slot', 'failed concentration check (DC 12); concentration ended', 'used legendary action (1/3)',
    'death save d20 roll 1: Natural 1! (2 failures) — totals: 0 succ / 2 fail',
    'death save d20 roll 12: Success (rolled 12) — totals: 3 succ / 1 fail (Stabilized)',
    'Repeat CON DC 13 save against Poisoned (save ends).', 'Bonus Action not yet used (1 of 1 remaining).',
    'spent 1 action', 'spent 1 bonus', 'spent 1 reaction', 'spent 2 actions', 'spent 1 legendary', 'spent level-1 spell slot',
    'spent 1 level 3 spell slot (2 remaining)', 'spent 2 level 3 spell slots (1 remaining)', 'restored 1 level 3 spell slot (3 remaining)',
    'restored 2 level 3 spell slots (3 remaining)', 'spent 1 Ki (1 used, 2 max)', 'restored 1 Ki (0 used, 2 max)',
    "'s controller was updated", "'s controller was cleared", 'effect removed: Prone',
    'Turn pointer reset to top of order on reopen (previous current combatant missing)',
    'Turn pointer reset to top of order on reopen (previous current combatant had no initiative)',
    'Granted treasury', 'Granted treasury (+5 gp)', 'Granted item: Axe ×2', 'Increased party item quantity by +2', 'Updated party inventory',
    'limited-use ability uses set by DM', 'death save counters edited: 1 succ / 2 fail', 'escalation die override to +3',
    'escalation die held at +3', 'escalation die round 2 default +1', '3 token placements', '3 token placements undone',
  ];

  test('are the same in English, and translated in Arabic', async () => {
    for (const text of sentences) expect(serverFightText(i18n.t, text), text).not.toMatch(/[A-Za-z]{4,}/);
    await speak('en');
    for (const text of sentences) expect(serverFightText(i18n.t, text)).toBe(text);
  });

  test.each([
    ['note', 'readied an action: 1'], ['note', 'released their readied action'], ['note', 'is delaying their turn'],
    ['note', 'is no longer delaying'], ['note', 'began concentrating on Prone'], ['note', 'passed concentration check (DC 10)'],
    ['note', 'effect applied: Prone'], ['note', 'used 1'], ['correction', 'undid 1'],
  ])('reach the log and the screen reader in Arabic: %s "%s"', async (type, detail) => {
    const line = event(1, detail, { type, actor: '7', actorId: 11, target: null, targetId: null });
    expect(formatCombatLogEventSummary(i18n.t, line)).not.toMatch(/[A-Za-z]/);
    expect(formatCombatLogAnnouncement(i18n.t, line)).not.toMatch(/[A-Za-z]/);
    await speak('en');
    expect(formatCombatLogEventSummary(i18n.t, line)).toBe(`7: ${detail}`);
  });

  test('an action that was taken back reads so, and not as used again', async () => {
    const chain = (phase: 'declare' | 'undo', detail: string) =>
      groupCombatLogEvents([event(1, detail, { type: 'correction', actor: '7', actorId: 11, target: null, targetId: null, chainId: 'c', phase, metadata: { actionName: '1' } })])[0];
    expect(formatCombatLogChainSummary(i18n.t, chain('undo', 'undid 1'))).toContain('تراجع عن');
    await speak('en');
    expect(formatCombatLogChainSummary(i18n.t, chain('undo', 'undid 1'))).toBe('7: undid 1');
    expect(formatCombatLogChainSummary(i18n.t, chain('declare', 'used 1'))).toBe('7: used 1');
  });

  test('about the turn of the lair', async () => {
    const line = event(1, 'Lair action (initiative 20)', { type: 'turn', actor: 'Lair', target: 'Lair', targetId: null });
    expect(formatCombatLogEventSummary(i18n.t, line)).toBe('إجراء الوكر (المبادرة 20)');
    expect(formatCombatLogAnnouncement(i18n.t, line)).not.toMatch(/[A-Za-z]/);
    await speak('en');
    expect(formatCombatLogEventSummary(i18n.t, line)).toBe('Lair action (initiative 20)');
    expect(formatCombatLogAnnouncement(i18n.t, line)).toBe('Round 2. Actor: Lair. Outcome: Lair action (initiative 20).');
  });

  test('that the page does not know, and texts people typed, stay as they are', () => {
    expect(serverFightText(i18n.t, 'The bridge gives way.')).toBe('The bridge gives way.');
    expect(turnSlotHelp(i18n.t, 'My own rule.')).toBe('My own rule.');
    expect(targetResultText(i18n.t, 'hits — 7 damage, Prone')).toBe('أصاب — الضرر 7، ملقى أرضًا');
  });
});

test('rests have their names in both languages', async () => {
  const options = [...DEFAULT_GENERIC_REST_OPTIONS, ...DEFAULT_STARFINDER_REST_OPTIONS];
  for (const { type } of options) expect(i18n.t(`fight.rest.${type}.label`) + i18n.t(`fight.rest.${type}.hint`)).not.toMatch(/[A-Za-z]/);
  await speak('en');
  for (const { type, label, description } of options) {
    expect(i18n.t(`fight.rest.${type}.label`)).toBe(label);
    expect(i18n.t(`fight.rest.${type}.hint`)).toBe(description);
  }
});
