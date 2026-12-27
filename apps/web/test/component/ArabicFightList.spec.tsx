/** The list of fights, the fight generator and the page after a fight, read in Arabic. Much of it used to stay English. */
import type { ReactElement } from 'react';
import { Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  Encounter, EncounterAftermath, EncounterPreview, EncounterWarningCode, computeDnd5eEncounterDifficulty, unsupportedEncounterDifficulty,
} from '@campfire/schema';
import i18n from '../../src/i18n';
import { EncounterAftermathPanel } from '../../src/features/encounters/EncounterAftermathPanel';
import { DifficultyBadge } from '../../src/features/encounters/EncounterFacts';
import EncounterListPage from '../../src/features/encounters/EncounterListPage';
import { GenerateEncounterWizard } from '../../src/features/encounters/GenerateEncounterWizard';
import { AsMember, campaign, installBrowserStubs, refusal, renderInApp, stubServer, type Route as ServerRoute } from './support/fight';

beforeAll(installBrowserStubs);
beforeEach(async () => { await i18n.changeLanguage('ar'); });
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

/** Every text, hint and name that still holds an English word. Names that people or packs gave are none. */
function englishTexts(): string[] {
  const texts = [...document.body.querySelectorAll('*')].flatMap((el) => [
    ...[...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? ''),
    ...['aria-label', 'placeholder', 'title', 'alt'].map((name) => el.getAttribute(name) ?? ''),
  ]);
  // The creature filters are compared with English rule packs, so the examples stay English words.
  const names = /\u2068[^\u2069]*\u2069|Ogre|Swords & Wizardry|undead|dragon|forest|crypt|D&D 5e/g;
  return [...new Set(texts.filter((text) => /[A-Za-z]{2,}/.test(text.replace(names, ''))))];
}

const at = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const fights = [
  Encounter.parse({ id: 1, campaignId: 1, name: 'Ogre', status: 'running', round: 3, hidden: true, ...at }),
  Encounter.parse({ id: 2, campaignId: 1, name: 'Ogre', status: 'ended', ...at }),
];

function open(page: ReactElement, routes: Record<string, ServerRoute> = {}, role: 'dm' | 'player' = 'dm') {
  const server = stubServer({ 'GET /campaigns': () => [campaign({ name: 'Ogre' })], ...routes });
  renderInApp(
    <AsMember role={role}><Routes><Route path="/c/:campaignId/encounters" element={page} /></Routes></AsMember>,
    '/c/1/encounters',
  );
  return server;
}

describe('the list of fights', () => {
  test('the cards, the counter and the form for a new fight', async () => {
    const server = open(<EncounterListPage />, {
      'GET /campaigns/1/encounters': () => fights,
      'GET /campaigns/1/sessions': () => [{ id: 11, number: 4 }],
      'POST /campaigns/1/encounters': () => refusal(500, {}),
    });
    expect(await screen.findByText('الجولة 3')).toBeTruthy();
    expect(screen.getByText('مخفي')).toBeTruthy();
    expect(screen.getByText('عدد المواجهات: 2')).toBeTruthy();
    fireEvent.click(screen.getByTestId('new-encounter-button'));
    expect(await screen.findByRole('option', { name: 'الجلسة 4' })).toBeTruthy();
    expect(englishTexts()).toEqual([]);

    // The suggested name is in the reader's language, and that is what is saved. It has no invisible
    // characters, or a search for the name as it is shown would not find it.
    fireEvent.click(screen.getByRole('button', { name: 'إنشاء' }));
    await waitFor(() => expect(server.to('POST', '/campaigns/1/encounters')).toHaveLength(1));
    expect(server.to('POST', '/campaigns/1/encounters')[0]?.body).toMatchObject({ name: expect.stringMatching(/^\d{4}-\d\d-\d\d - مواجهة بلا اسم$/) });
  });

  test('the form for a new fight keeps its English heading', async () => {
    await i18n.changeLanguage('en');
    open(<EncounterListPage />, { 'GET /campaigns/1/encounters': () => fights });
    fireEvent.click(await screen.findByTestId('new-encounter-button'));
    expect(await screen.findByRole('heading', { name: 'New encounter' })).toBeTruthy();
  });

  test.each(['dm', 'player'] as const)('the empty list of a %s', async (role) => {
    open(<EncounterListPage />, {}, role);
    expect(await screen.findAllByText('لا توجد مواجهات بعد')).not.toHaveLength(0);
    expect(englishTexts()).toEqual([]);
  });
});

const plan = [{ slotId: 'a', ruleEntryId: 40, count: 2, pinned: true, seed: 9 }];
const rated = computeDnd5eEncounterDifficulty({ partyLevels: [3, 3, 3], monsterChallengeRatings: [1, 1, null] });
function preview(overrides: Record<string, unknown> = {}): EncounterPreview {
  const difficulty = (overrides.difficulty ?? rated) as typeof rated;
  return EncounterPreview.parse({
    roster: [{
      ...plan[0], name: 'Ogre', cr: null, xp: 200, hpMax: 22, source: 'homebrew',
      inspection: { hasStatblock: false, armorClass: 12, hitPointsMax: 22, xp: 200, speed: '30', savingThrows: [{ name: 'Ogre', value: '+2' }], traits: [], actions: [] },
    }],
    plan, targetBand: 'deadly', totalXp: 400, shape: 'pair', seed: 77, matchedBand: false, party: [3, 3, 3], difficultySupport: 'supported',
    explanation: {
      status: difficulty.status, band: difficulty.band, label: 'English', headline: 'English', detail: ['English'], thresholds: difficulty.thresholds,
      adjustedXp: difficulty.adjustedXp, multiplier: difficulty.multiplier, monsterCount: difficulty.monsterCount, partySize: difficulty.partySize,
    },
    warnings: EncounterWarningCode.options.filter((code) => code !== 'no-candidates').flatMap((code) =>
      (['info', 'warn'] as const).map((severity) => ({ code, severity, message: 'English' }))),
    fallbacks: [],
    difficulty,
    ...overrides,
  });
}

async function generate(answer: EncounterPreview) {
  const server = open(<GenerateEncounterWizard campaignId={1} onCancel={vi.fn()} />, {
    'POST /campaigns/1/encounters/preview': () => answer,
    'POST /campaigns/1/encounters/commit': () => refusal(500, {}),
  });
  expect(englishTexts()).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'معاينة المخلوقات' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Ogre' }));
  return server;
}

describe('the fight generator', () => {
  test('the preview, its warnings and an opened creature; the fight is saved under the name that is shown', async () => {
    const server = await generate(preview());
    expect(englishTexts()).toEqual([]);
    const name = 'مواجهة مولّدة (قاتل)';
    expect(screen.getByPlaceholderText(name)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'إنشاء المواجهة' }));
    await waitFor(() => expect(server.to('POST', '/campaigns/1/encounters/commit')).toHaveLength(1));
    expect(server.to('POST', '/campaigns/1/encounters/commit')[0]?.body).toMatchObject({ name });
  });

  test('a game without sums of its own is called by its name', async () => {
    await generate(preview({
      difficulty: unsupportedEncounterDifficulty('Swords & Wizardry', { partyLevels: [], monsterChallengeRatings: [1, 1] }),
      difficultySupport: 'heuristic',
      party: [],
      fallbacks: [
        "Swords & Wizardry has no built-in XP/CR encounter budget, so difficulty can't be estimated. The roster is still valid.",
        'No active party members were found, so difficulty is measured against an empty party.',
      ],
    }));
    expect(screen.getAllByText(/\u2068Swords & Wizardry\u2069/).length).toBeGreaterThan(2);
    expect(englishTexts()).toEqual([]);
  });
});

describe('the difficulty in the header of a fight', () => {
  test.each([
    ['rated', computeDnd5eEncounterDifficulty({ partyLevels: [3, 3], monsterChallengeRatings: [1, 1, 1] })],
    ['without a party', computeDnd5eEncounterDifficulty({ partyLevels: [], monsterChallengeRatings: [1] })],
    ['unknown', computeDnd5eEncounterDifficulty({ partyLevels: [3], monsterChallengeRatings: [null] })],
    ['of a game that is not rated', unsupportedEncounterDifficulty('Swords & Wizardry', { partyLevels: [3], monsterChallengeRatings: [1] })],
  ])('%s', (_which, difficulty) => {
    renderInApp(<DifficultyBadge difficulty={difficulty} />);
    fireEvent.click(screen.getByTestId('difficulty-help-toggle'));
    expect(screen.getByTestId('difficulty-help-panel').querySelectorAll('li').length).toBeGreaterThan(0);
    expect(englishTexts()).toEqual([]);
  });
});

const ogre = { name: 'Ogre', kind: 'monster' };
const aftermath = (overrides: Record<string, unknown> = {}): EncounterAftermath => EncounterAftermath.parse({
  encounterId: 1, campaignId: 1, outcome: { rounds: 3, dead: [ogre, ogre], downed: [ogre], survivors: [ogre] },
  recapDraft: 'Ogre', combatLogHighlights: [], difficulty: rated,
  xp: { supported: true, suggestedPartyTotal: 400, suggestedPerCharacter: 133, undistributedXp: 1, difficultyLabel: 'English', warnings: [] },
  xpAwardedAt: null, xpAwarded: true, milestoneMode: false,
  loot: { items: [{ id: 'a', name: 'Ogre', qty: 2 }, { id: 'b', name: 'Ogre', claimed: true }], coins: { cp: 1, sp: 2, ep: 3, gp: 4, pp: 5 }, coinsClaimed: false },
  handoffs: { recapPath: '/recap', awardXpPath: '/xp', inventoryPath: '/inventory', questPath: '/quest', sessionPath: '/session', encounterLogPath: '/log' },
  questId: 31, sessionId: 11, locationId: null, dismissedAt: null, ...overrides,
});

describe('the page after a fight', () => {
  test.each([
    ['experience points', {}, 'منح نقاط الخبرة مجددًا', 'مُنحت نقاط الخبرة للمجموعة!'],
    ['milestones', { milestoneMode: true }, 'تسجيل التقدم المرحلي', 'سُجّل التقدم المرحلي!'],
  ])('with %s', async (_how, how, button, done) => {
    open(<EncounterAftermathPanel campaignId={1} encounterId={1} />, {
      'GET /encounters/1/aftermath': () => aftermath(how),
      'POST /encounters/1/aftermath/apply-xp': () => aftermath({ ...how, loot: { items: [], coins: { cp: 1, sp: 0, ep: 0, gp: 0, pp: 0 }, coinsClaimed: true } }),
    });
    fireEvent.click(await screen.findByRole('button', { name: button }));
    expect(englishTexts()).toEqual([]);
    expect(await screen.findByText(new RegExp(done))).toBeTruthy();
    expect(englishTexts()).toEqual([]);
  });

  test.each([
    ['نقل إلى المجموعة', 'transfer-loot', 'نُقل الغرض إلى مخزون المجموعة!'],
    ['إضافة العملات إلى الخزينة', 'transfer-loot', 'أُضيفت العملات إلى خزينة المجموعة!'],
    ['وضع علامة «مكتملة» على المهمة', 'update-quest', 'تم تحديث حالة المهمة!'],
    ['تسجيل الحدث', 'update-beat', 'سُجّل حدث القصة!'],
    ['إضافة الحدث', 'add-timeline-event', 'أُضيف الحدث إلى الخط الزمني!'],
  ])('"%s" says what was done', async (button, action, done) => {
    open(<EncounterAftermathPanel campaignId={1} encounterId={1} />, {
      'GET /encounters/1/aftermath': () => aftermath(),
      [`POST /encounters/1/aftermath/${action}`]: () => aftermath(),
    });
    fireEvent.change(await screen.findByPlaceholderText(/^عنوان الحدث \(مثل: طرد/), { target: { value: 'Ogre' } });
    fireEvent.change(screen.getByPlaceholderText(/^عنوان الحدث \(مثل: معركة/), { target: { value: 'Ogre' } });
    fireEvent.click(screen.getByRole('button', { name: button }));
    expect(await screen.findByText(new RegExp(done))).toBeTruthy();
    expect(englishTexts()).toEqual([]);
  });

  test('put off for later', async () => {
    open(<EncounterAftermathPanel campaignId={1} encounterId={1} />, { 'GET /encounters/1/aftermath': () => aftermath({ dismissedAt: at.createdAt }) });
    expect(await screen.findByRole('button', { name: 'عرض ما بعد المواجهة' })).toBeTruthy();
    expect(englishTexts()).toEqual([]);
  });
});
