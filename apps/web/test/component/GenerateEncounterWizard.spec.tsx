/**
 * What the generate-encounter wizard shows and sends. The browser spec
 * `generate-encounter-wizard.spec.ts` covers the way from the encounter list to the new fight.
 */
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { EncounterPreview } from '@campfire/schema';
import i18n from '../../src/i18n';
import { GenerateEncounterWizard } from '../../src/features/encounters/GenerateEncounterWizard';
import { refusal, renderInApp, stubServer } from './support/fight';

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

const thresholds = { easy: 100, medium: 200, hard: 300, deadly: 400 };
const plan = [{ slotId: 'a', ruleEntryId: 40, count: 2, pinned: false, seed: 9 }];

function preview(overrides: Record<string, unknown> = {}): EncounterPreview {
  return EncounterPreview.parse({
    roster: [
      {
        ...plan[0],
        name: 'Ghoul',
        cr: 1,
        xp: 200,
        hpMax: 22,
        inspection: {
          hasStatblock: true,
          armorClass: 12,
          hitPointsMax: 22,
          xp: 200,
          savingThrows: [{ name: 'Con', value: '+2' }],
          traits: [{ name: 'Stench', text: 'Smells bad.' }],
          actions: [{ name: 'Claws', text: 'One target.' }],
        },
      },
    ],
    plan,
    targetBand: 'medium',
    difficulty: {
      status: 'ok',
      label: 'Medium',
      band: 'medium',
      thresholds,
      partySize: 4,
      partyLevels: [3, 3, 3, 3],
      monsterCount: 2,
      totalMonsterXp: 400,
      multiplier: 1.5,
      adjustedXp: 600,
      monstersMissingRating: 0,
      warnings: [],
      assumptions: [],
    },
    explanation: {
      status: 'ok',
      band: 'medium',
      label: 'Medium',
      headline: 'A fair fight for four heroes.',
      detail: ['600 adjusted XP is above the medium threshold.'],
      thresholds,
      adjustedXp: 600,
      multiplier: 1.5,
      monsterCount: 2,
      partySize: 4,
    },
    totalXp: 400,
    shape: 'pair',
    seed: 77,
    matchedBand: true,
    party: [3, 3, 3, 3],
    warnings: [{ code: 'role-duplication', severity: 'warn', message: 'Two of the same creature.' }],
    fallbacks: ['Install a rule pack for more creatures.'],
    difficultySupport: 'supported',
    ...overrides,
  });
}

async function openPreview(answer: () => EncounterPreview = preview, commit: () => unknown = () => refusal(500)) {
  const server = stubServer({
    'POST /campaigns/1/encounters/preview': answer,
    'POST /campaigns/1/encounters/commit': commit,
    'GET /campaigns/1/quests': () => [{ id: 31, title: 'The crypt' }],
    'GET /campaigns/1/locations': () => [{ id: 21, name: 'Graveyard' }],
    'GET /campaigns/1/sessions': () => [{ id: 11, title: 'Session five' }],
  });
  renderInApp(<GenerateEncounterWizard campaignId={1} onCancel={vi.fn()} presetLocationId={21} presetQuestId={31} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview roster' }));
  await screen.findByRole('button', { name: 'Reroll all' });
  return server;
}

describe('the preview', () => {
  test('explains the difficulty and shows warnings and next steps', async () => {
    await openPreview();
    expect(screen.getByText('Medium — adjusted 600 XP lands between the Medium (200) and Hard (300) thresholds.')).toBeTruthy();
    expect(screen.getByText('Monster XP 400 × 1.5 action-economy multiplier (2 monsters) = adjusted 600 XP.')).toBeTruthy();
    expect(screen.getByText(/^The same statblock fills more than one slot/)).toBeTruthy();
    expect(screen.getByText('Install a rule pack for more creatures.')).toBeTruthy();
  });

  test('a creature opens to its statblock', async () => {
    await openPreview();
    fireEvent.click(screen.getByRole('button', { name: 'Ghoul' }));
    for (const text of ['AC 12', 'HP 22', 'Saves: Con +2', 'Stench.', 'Claws.']) expect(screen.getByText(text)).toBeTruthy();
  });

  test('marks a borrowed difficulty sum and homebrew creatures, also in Arabic', async () => {
    const homebrew = { ...preview().roster[0], source: 'homebrew' };
    await openPreview(() => preview({ difficultySupport: 'heuristic', roster: [homebrew] }));
    expect(screen.getByText('Target band: heuristic')).toBeTruthy();
    expect(screen.getByText('Homebrew')).toBeTruthy();
    await i18n.changeLanguage('ar');
    expect(await screen.findByText('الفئة المستهدفة: تقديرية')).toBeTruthy();
    expect(screen.getByText('محتوى منزلي')).toBeTruthy();
  });

  test('has no such marks for a system with its own sums and pack creatures', async () => {
    await openPreview();
    expect(screen.queryByText('Target band: heuristic')).toBeNull();
    expect(screen.queryByText('Homebrew')).toBeNull();
  });

  test('says what is missing when there is no creature to pick, also in Arabic', async () => {
    const none = { noCreatures: { code: 'no_creatures_for_game', message: 'From the server.' }, roster: [], plan: [] };
    stubServer({ 'POST /campaigns/1/encounters/preview': () => preview(none) });
    renderInApp(<GenerateEncounterWizard campaignId={1} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview roster' }));
    // On the page and in the announcement for screen readers.
    expect(await screen.findAllByText(/creatures from other games are not used/)).toHaveLength(2);
    // Nothing is rated, and there is nothing to save.
    expect(screen.queryByText(/^Medium — adjusted/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create encounter' })).toBeNull();
    await i18n.changeLanguage('ar');
    expect(await screen.findByText(/لا توجد في هذه الحملة مخلوقات من لعبتها/)).toBeTruthy();
  });

  test.each([
    ['the D&D 5e table is the game\'s own', 'supported', { cr: 1, xp: 200 }, 'CR 1 · 200 XP'],
    ['the game has another table', 'heuristic', { cr: 1, xp: 200 }, 'CR 1'],
    ['the points are the creature\'s own', 'heuristic', { cr: 0, xp: 10, ownXp: true }, 'CR 0 · 10 XP'],
    ['only its own points are known', 'heuristic', { cr: null, xp: 15, ownXp: true }, 'CR ? · 15 XP'],
    ['nothing is known', 'heuristic', { cr: null, xp: 0 }, 'CR ?'],
  ])('experience points of a creature when %s', async (_when, difficultySupport, numbers, shown) => {
    const creature = { ...preview().roster[0], ...numbers };
    await openPreview(() => preview({ difficultySupport, roster: [creature] }));
    expect(screen.getByText(/^CR /).textContent).toBe(shown);
  });

  test.each([
    ['Reroll all', { op: 'reroll-all' }],
    ['+ Add creature', { op: 'add-slot' }],
    ['Reroll', { op: 'reroll-slot', slotId: 'a' }],
    ['Pin', { op: 'pin', slotId: 'a', pinned: true }],
    ['Remove Ghoul', { op: 'remove-slot', slotId: 'a' }],
  ])('"%s" changes the previewed roster', async (name, tune) => {
    const server = await openPreview();
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(server.to('POST', '/campaigns/1/encounters/preview')).toHaveLength(2));
    expect(server.to('POST', '/campaigns/1/encounters/preview')[1]?.body).toMatchObject({ roster: plan, seed: 77, tune });
  });

  test('the number of creatures can be changed', async () => {
    const server = await openPreview();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Count of Ghoul' }), { target: { value: '5' } });
    await waitFor(() => expect(server.to('POST', '/campaigns/1/encounters/preview')).toHaveLength(2));
    expect(server.to('POST', '/campaigns/1/encounters/preview')[1]?.body).toMatchObject({
      tune: { op: 'adjust-count', slotId: 'a', count: 5 },
    });
  });
});

describe('creating the encounter', () => {
  test('a second try after a failure cannot create a second fight, and a new roster is a new fight', async () => {
    let count = 2;
    const server = await openPreview(() => preview({ plan: [{ ...plan[0], count }] }));
    const create = screen.getByRole('button', { name: 'Create encounter' });
    const commits = () => server.to('POST', '/campaigns/1/encounters/commit');
    const key = (n: number) => (commits()[n]?.body as { idempotencyKey: string }).idempotencyKey;

    fireEvent.click(create);
    await waitFor(() => expect(commits()).toHaveLength(1));
    await waitFor(() => expect(create.hasAttribute('disabled')).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(commits()).toHaveLength(2));
    await waitFor(() => expect(create.hasAttribute('disabled')).toBe(false));
    expect(key(1)).toBe(key(0));
    expect(commits()[0]?.body).toMatchObject({ roster: plan, targetBand: 'medium', hidden: true });

    count = 3;
    fireEvent.click(screen.getByRole('button', { name: 'Reroll all' }));
    await waitFor(() => expect(server.to('POST', '/campaigns/1/encounters/preview')).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reroll all' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(commits()).toHaveLength(3));
    expect(key(2)).not.toBe(key(0));
  });

  test('links the chosen place, quest and session', async () => {
    const server = await openPreview();
    fireEvent.change(await screen.findByLabelText(/^Session/), { target: { value: '11' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create encounter' }));
    await waitFor(() => expect(server.to('POST', '/campaigns/1/encounters/commit')).toHaveLength(1));
    expect(server.to('POST', '/campaigns/1/encounters/commit')[0]?.body).toMatchObject({ locationId: 21, questId: 31, sessionId: 11 });
  });
});
