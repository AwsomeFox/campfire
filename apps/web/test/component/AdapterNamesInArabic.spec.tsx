/**
 * The rule systems name their resources and conditions in English. Every place that shows such
 * a name must translate it (#2053, #1944). In English a forgotten place looks right, so these
 * tests read the screens in Arabic. Replaced checks of the source text (#2327).
 */
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Character, Combatant, EncounterWithCombatants } from '@campfire/schema';
import i18n from '../../src/i18n';
import arabic from '../../src/i18n/locales/ar/encounters.json';
import { installBrowserStubs } from './support/browserStubs';

const { get, post, announce, access } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  announce: vi.fn(),
  access: { isDm: true, canDmWrite: true, canPlayerWrite: true, canAnyMemberWrite: true, writable: true },
}));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get, post } };
});
vi.mock('../../src/components/Announcer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/components/Announcer')>()),
  useAnnounce: () => announce,
}));
vi.mock('../../src/app/CampaignContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/app/CampaignContext')>()),
  useCampaign: () => ({ id: 1, name: 'Cinderhaven', ruleSystem: 'dnd5e' }),
}));
vi.mock('../../src/app/CampaignAccessContext', () => ({
  useCampaignAccess: () => access,
  useCampaignAccessFor: () => access,
}));

import { BattleMap } from '../../src/features/encounters/map/BattleMap';
import { CombatantRow } from '../../src/features/encounters/combat/CombatantRow';
import { PlayerVitalsHeader } from '../../src/features/encounters/PlayerVitalsHeader';
import { ResourceTrackerPanel } from '../../src/features/encounters/ResourceTrackerPanel';
import CharacterPage from '../../src/features/characters/CharacterPage';

const INSPIRATION = arabic.encounters.adapterResource.inspiration;
const EXHAUSTION = arabic.encounters.adapterCondition.Exhaustion;
const at = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const hero = (used = 0) => Character.parse({
  id: 7,
  campaignId: 1,
  name: 'أيلا',
  ownerUserId: '1',
  resources: { inspiration: { name: 'Inspiration', max: 1, used, recharge: 'special' } },
  ...at,
});
const fighter = Combatant.parse({
  id: 202,
  encounterId: 1,
  kind: 'character',
  characterId: 7,
  name: 'أيلا',
  initiative: 5,
  hpCurrent: 10,
  hpMax: 10,
  conditions: ['Exhaustion'],
  tokenX: 50,
  tokenY: 50,
  tokenSize: 'huge',
  sortOrder: 0,
  turnState: { used: {}, movementUsedFt: 0, concentration: null, pendingConcentrationChecks: [], delaying: false, readied: null },
});

const page = (ui: ReactNode) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={['/c/1/party/7']}>{ui}</MemoryRouter>
  </QueryClientProvider>
);
const allText = (element: Element) =>
  [element.textContent, ...[element, ...element.querySelectorAll('*')].flatMap((e) => [e.getAttribute('aria-label'), e.getAttribute('title')])].join('\n');
function expectOnlyArabic(element: Element, name: string) {
  expect(allText(element)).toContain(name);
  expect(allText(element)).not.toMatch(/[A-Za-z]/);
}

beforeAll(async () => {
  installBrowserStubs();
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  await i18n.changeLanguage('ar');
});
afterAll(async () => {
  await i18n.changeLanguage('en');
});
beforeEach(() => {
  announce.mockClear();
  post.mockReset().mockResolvedValue({});
  get.mockReset().mockImplementation(async (url: string) => {
    if (url.endsWith('/derivatives')) throw new Error('no smaller images');
    return url.endsWith('/characters/7') ? hero() : [];
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('names from the rule system', () => {
  test('the resource in the vitals bar: its label, its question and what is said afterwards', async () => {
    const asked = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const bar = (used: number) => (
      <MemoryRouter><PlayerVitalsHeader combatants={[fighter]} charactersById={new Map([[7, hero(used)]])} ruleSystem="dnd5e" /></MemoryRouter>
    );
    const { rerender } = render(bar(0));
    const pip = screen.getByTestId('special-resource-pip-7');
    expectOnlyArabic(pip, INSPIRATION);
    fireEvent.click(within(pip).getByRole('button'));
    expect(asked.mock.calls[0]![0]).toContain(INSPIRATION);
    await waitFor(() => expect(announce).toHaveBeenCalledTimes(1));
    rerender(bar(1));
    rerender(bar(0));
    expect(announce).toHaveBeenCalledTimes(2);
    for (const [said] of announce.mock.calls) {
      expect(said).toContain(INSPIRATION);
      expect(said).not.toMatch(/[A-Za-z]/);
    }
  });

  test('the button that awards it, and what is said afterwards', async () => {
    render(page(
      <CombatantRow
        encounterId={1}
        hpFeedbackEvents={[]}
        isCurrentTurn={false}
        canEditPermission
        syncBlocked={false}
        canEditIdentity={false}
        canRemove={false}
        canAwardSpecialResource
        canSetInitiative={false}
        running={false}
        character={hero(1)}
        openCardByDefault={false}
        openCardOnActiveTurn={false}
        campaignId={1}
        onRollError={vi.fn()}
        onApplyDamage={vi.fn()}
        busy={false}
        conditionSuggestions={[]}
        conditionSourceOptions={[]}
        defaultConditionSourceCombatantId={null}
        onHpDelta={vi.fn()}
        onSetTempHp={vi.fn()}
        onSetDeathSaves={vi.fn()}
        onRollDeathSave={vi.fn()}
        onRollInitiative={vi.fn()}
        onSetInitiative={vi.fn()}
        onClearInitiative={vi.fn()}
        onAddCondition={vi.fn()}
        onRemoveCondition={vi.fn()}
        onRename={vi.fn()}
        onSetHpMax={vi.fn()}
        onSetTokenSize={vi.fn()}
        onRemove={vi.fn()}
        targeting={null}
        colorVisionAssist={false}
        combatant={fighter}
        ruleSystem="dnd5e"
      />,
    ));
    const award = screen.getByTestId('award-special-resource-202');
    expectOnlyArabic(award, INSPIRATION);
    fireEvent.click(within(award).getByRole('button', { hidden: true }));
    await waitFor(() => expect(announce).toHaveBeenCalled());
    expect(announce.mock.lastCall![0]).toContain(INSPIRATION);
    expect(announce.mock.lastCall![0]).not.toMatch(/[A-Za-z]/);
  });

  test('the resource in the list of everyone\'s resources', () => {
    render(page(
      <ResourceTrackerPanel campaignId={1} encounterId={1} characters={[hero()]} combatants={[fighter]} canDmWrite canPlayerWrite ownedCharacterIds={new Set([7])} encounterWritable />,
    ));
    expect(screen.getByText(INSPIRATION, { exact: false })).toBeTruthy();
    expect(screen.queryByText(/Inspiration/)).toBeNull();
    expect(screen.getByRole('button', { name: 'راحة قصيرة' }).title).not.toMatch(/[A-Za-z]/);
  });

  test('the condition on a token', () => {
    render(page(
      <BattleMap
        encounter={EncounterWithCombatants.parse({ id: 1, campaignId: 1, name: 'x', combatants: [fighter], mapAttachmentId: 42, ...at })}
        campaignId={1}
        isDm
        viewerUserId="1"
        canDmWrite
        busy={false}
        canMoveToken={() => true}
        onSetMap={vi.fn()}
        onMoveToken={vi.fn()}
        onUnplaceToken={vi.fn()}
        onSetGrid={vi.fn()}
        onSetFog={vi.fn()}
        onSetAoe={vi.fn()}
        onPing={vi.fn()}
        pings={[]}
        onDismissPing={vi.fn()}
        onError={vi.fn()}
        ruleSystem="dnd5e"
      />,
    ));
    const badge = screen.getByTestId('map-token-condition-202-0');
    expect(badge.title).toBe(EXHAUSTION);
    expect(badge.getAttribute('aria-label')).toContain(EXHAUSTION);
  });

  test('the resource and the condition level on the character sheet, and what is said afterwards', async () => {
    render(page(<Routes><Route path="/c/:campaignId/party/:characterId" element={<CharacterPage />} /></Routes>));
    const resource = (await screen.findByRole('heading', { name: INSPIRATION })).parentElement!;
    expectOnlyArabic(resource, INSPIRATION);
    fireEvent.click(within(resource).getAllByRole('button')[0]!);
    await waitFor(() => expect(announce).toHaveBeenCalledTimes(1));

    const level = screen.getByText(EXHAUSTION).parentElement!;
    expectOnlyArabic(level, EXHAUSTION);
    fireEvent.click(within(level).getAllByRole('button')[1]!);
    await waitFor(() => expect(announce).toHaveBeenCalledTimes(2));
    expect(announce.mock.calls[0]![0]).toContain(INSPIRATION);
    expect(announce.mock.calls[1]![0]).toContain(EXHAUSTION);
    for (const [said] of announce.mock.calls) expect(said).not.toMatch(/[A-Za-z]/);
  });
});
