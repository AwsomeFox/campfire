/**
 * Component-render coverage for the colorVisionAssist conditional-render gates
 * in `CombatantRow` (issue #1942), converting the source-scan assertion in
 * `e2e/tests/color-vision-assist.unit.spec.ts` ("CombatantRow: turn chevron
 * gated on colorVisionAssist, HpBar receives the prop") to a rendered
 * assertion, per issue #2025.
 *
 * A source-scan test can confirm `colorVisionAssist && isCurrentTurn && (` and
 * the HpBar prop-pass still appear in the file; it cannot tell whether the
 * gate is actually `&&` vs `||`, attached to the right element, or whether
 * HpBar actually consumes the prop to render anything. This test renders the
 * real row + the real HpBar underneath it and asserts on what appears in the
 * DOM for each combination of (colorVisionAssist, isCurrentTurn).
 */
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, test, expect, vi, afterEach, beforeAll } from 'vitest';
import { Character, defaultCombatantStatblock, type RollCheckDefinition } from '@campfire/schema';
import type { Combatant } from '@campfire/schema';
import { MemoryRouter } from 'react-router-dom';
import '../../src/i18n';
import { CombatantRow, type CombatantRowProps } from '../../src/features/encounters/combat/CombatantRow';

const { getMock } = vi.hoisted(() => ({
  getMock: vi.fn(async (_path: string) => [] as unknown),
}));

vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      get: getMock,
    },
  };
});

// jsdom has no ResizeObserver; RulesHintPopover (issue #1939) only uses it to re-run its
// viewport-clamped positioning math, which these tests do not assert on.
beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
  getMock.mockReset();
  getMock.mockResolvedValue([]);
});

function baseCombatant(overrides: Partial<Combatant> = {}): Combatant {
  return {
    id: 101,
    encounterId: 1,
    kind: 'monster',
    characterId: null,
    npcId: null,
    name: 'Goblin',
    initiative: 5,
    initMod: 0,
    initiativeBreakdown: null,
    initiativeGroup: null,
    // 5 / 20 = 25% — hpTone() classes this 'low' (< 50%, >= 25%), so
    // hpToneGlyph() returns a real glyph rather than null.
    hpCurrent: 5,
    hpMax: 20,
    spCurrent: 0,
    spMax: 0,
    rpCurrent: 0,
    rpMax: 0,
    eac: null,
    kac: null,
    speed: null,
    hpTemp: 0,
    hpBand: null,
    deathState: 'none',
    deathSaveSuccesses: 0,
    deathSaveFailures: 0,
    conditions: [],
    ruleEntryId: null,
    sortOrder: 0,
    manualOrder: null,
    tokenX: null,
    tokenY: null,
    tokenSize: 'medium',
    tokenHiddenByFog: false,
    turnState: {
      used: {},
      movementUsedFt: 0,
      concentration: null,
      pendingConcentrationChecks: [],
      delaying: false,
      readied: null,
    },
    activeEffects: [],
    conditionInstances: [],
    legendaryActions: null,
    statblock: null,
    statblockRevealed: false,
    controllerUserId: null,
    ...overrides,
  };
}

function renderRow(overrides: Partial<CombatantRowProps> = {}) {
  const { combatant: combatantOverride, ...rest } = overrides;
  const combatant = combatantOverride ?? baseCombatant();
  const props: CombatantRowProps = {
    encounterId: 1,
    hpFeedbackEvents: [],
    isCurrentTurn: false,
    canEditPermission: false,
    syncBlocked: false,
    canEditIdentity: false,
    canRemove: false,
    // Issue #1944: DM-only Award control mount gate, same shape as canRemove above.
    canAwardSpecialResource: false,
    canSetInitiative: false,
    running: false,
    character: null,
    openCardByDefault: false,
    openCardOnActiveTurn: false,
    campaignId: 1,
    onRollError: vi.fn(),
    onApplyDamage: vi.fn(),
    busy: false,
    conditionSuggestions: [],
    conditionSourceOptions: [],
    defaultConditionSourceCombatantId: null,
    ruleSystem: null,
    onHpDelta: vi.fn(),
    onSetTempHp: vi.fn(),
    onSetDeathSaves: vi.fn(),
    onRollDeathSave: vi.fn(),
    onRollInitiative: vi.fn(),
    onSetInitiative: vi.fn(),
    onClearInitiative: vi.fn(),
    onAddCondition: vi.fn(),
    onRemoveCondition: vi.fn(),
    onRename: vi.fn(),
    onSetHpMax: vi.fn(),
    onSetTokenSize: vi.fn(),
    onRemove: vi.fn(),
    targeting: null,
    colorVisionAssist: false,
    ...rest,
    combatant,
  };
  // A PC row mounts CharacterStatCard, which issues a react-query useQuery for the
  // combatant's usable actions — so the row needs a client in context. Retries off and
  // a fresh client per render keep one test's fetch state out of the next one's.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <CombatantRow {...props} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('CombatantRow colorVisionAssist gates (issue #1942, harness issue #2025)', () => {
  test('turn chevron renders only when colorVisionAssist AND isCurrentTurn are both true', () => {
    renderRow({ colorVisionAssist: true, isCurrentTurn: true });
    expect(screen.getByTestId('combatant-row-turn-chevron-101')).toBeTruthy();
  });

  test('turn chevron does not render when colorVisionAssist is on but it is not this combatant\'s turn', () => {
    renderRow({ colorVisionAssist: true, isCurrentTurn: false });
    expect(screen.queryByTestId('combatant-row-turn-chevron-101')).toBeNull();
  });

  test('turn chevron does not render on its turn when colorVisionAssist is off', () => {
    renderRow({ colorVisionAssist: false, isCurrentTurn: true });
    expect(screen.queryByTestId('combatant-row-turn-chevron-101')).toBeNull();
  });

  test('HpBar renders the danger glyph only when colorVisionAssist is on', () => {
    renderRow({ colorVisionAssist: true });
    const glyph = screen.getByTestId('hp-tone-glyph');
    expect(glyph.textContent).toBe('▲');
    expect(glyph.getAttribute('data-tone')).toBe('low');
  });

  test('HpBar renders no danger glyph when colorVisionAssist is off, even at low HP', () => {
    renderRow({ colorVisionAssist: false });
    expect(screen.queryByTestId('hp-tone-glyph')).toBeNull();
  });
});

describe('CombatantRow statblock template HP visibility (issue #2093)', () => {
  const statblock = { ...defaultCombatantStatblock(), hp: 37, actions: [] };

  test('the editable inline statblock hides template HP because the live row owns Max HP', () => {
    renderRow({
      canEditIdentity: true,
      combatant: baseCombatant({ statblock }),
    });

    fireEvent.click(screen.getByText('Edit statblock'));
    const editor = within(screen.getByTestId('combatant-statblock-editor'));
    expect(editor.queryByText('Max HP')).toBeNull();
    expect(editor.queryByDisplayValue('37')).toBeNull();
  });

  test('the revealed read-only inline statblock also hides the duplicate template HP', () => {
    renderRow({
      combatant: baseCombatant({ statblock, statblockRevealed: true }),
    });

    fireEvent.click(screen.getByText('Statblock (revealed to players)'));
    const editor = within(screen.getByTestId('combatant-statblock-editor'));
    expect(editor.queryByText('Max HP')).toBeNull();
    expect(editor.queryByDisplayValue('37')).toBeNull();
  });
});

describe('CombatantRow statblock of a compendium monster (issue #2241)', () => {
  const statblock = { ...defaultCombatantStatblock(), ac: 17 };

  test('an unedited one can be given a statblock to edit', () => {
    const onPatchCombatant = vi.fn();
    renderRow({ canEditIdentity: true, onPatchCombatant, combatant: baseCombatant({ ruleEntryId: 7 }) });
    fireEvent.click(screen.getByRole('button', { name: 'Edit statblock' }));
    expect(onPatchCombatant).toHaveBeenCalledWith({ statblock: {} }, 1);
  });

  test('an edited one goes back to the compendium version after a confirmation', () => {
    const onPatchCombatant = vi.fn();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderRow({ canEditIdentity: true, onPatchCombatant, combatant: baseCombatant({ ruleEntryId: 7, statblock }) });
    const button = screen.getByRole('button', { name: 'Use compendium version' });
    fireEvent.click(button);
    expect(onPatchCombatant).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(onPatchCombatant).toHaveBeenCalledWith({ statblock: null }, 1);
    confirm.mockRestore();
  });

  test('the compendium panel is marked as the original once the monster has its own statblock', () => {
    const note = () => screen.queryByText(/Compendium original.*the edited statblock counts/);
    const panel = <button type="button">Statblock</button>;
    renderRow({ statblock: panel, combatant: baseCombatant({ ruleEntryId: 7 }) });
    expect(note()).toBeNull();
    cleanup();
    // What a player gets after a reveal: both versions, with the one that counts named.
    renderRow({ statblock: panel, combatant: baseCombatant({ ruleEntryId: 7, statblock, statblockRevealed: true }) });
    expect(note()).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Statblock' })).toBeTruthy();
    expect(screen.getByText('Statblock (revealed to players)')).toBeTruthy();
    cleanup();
    // Before a reveal a player has neither the panel nor the statblock, so no hint of an edit.
    renderRow({ combatant: baseCombatant({ ruleEntryId: 7 }) });
    expect(note()).toBeNull();
  });

  test('neither button shows for a hand-made monster or without edit rights', () => {
    const hidden = () => expect(screen.queryByRole('button', { name: /Edit statblock|Use compendium version/ })).toBeNull();
    renderRow({ canEditIdentity: true, onPatchCombatant: vi.fn(), combatant: baseCombatant({ statblock }) });
    hidden();
    cleanup();
    renderRow({ onPatchCombatant: vi.fn(), combatant: baseCombatant({ ruleEntryId: 7 }) });
    hidden();
  });
});

describe('CombatantRow creature mechanics read/roll gates (issue #1314)', () => {
  test('keeps the DM catalog mounted from the route campaign id while read-only and disables its rolls', async () => {
    const strength: RollCheckDefinition = {
      id: 'str',
      label: 'Strength',
      category: 'ability',
      ability: 'STR',
      proficiency: null,
      favorite: false,
      modifier: 2,
      breakdown: [{ label: 'STR', value: 2 }],
      die: 20,
      supportsAdvantage: true,
      supportsDegrees: false,
    };
    getMock.mockResolvedValue([strength]);

    renderRow({
      campaignId: undefined,
      routeCampaignId: 1,
      canViewCreatureChecks: true,
      canRollCreatureChecks: false,
    });

    fireEvent.click(screen.getByRole('button', { name: "Expand Goblin's creature mechanics" }));
    const roll = await screen.findByTestId('creature-check-roll-str');
    expect(roll).toBeInstanceOf(HTMLButtonElement);
    expect((roll as HTMLButtonElement).disabled).toBe(true);
    expect((roll as HTMLButtonElement).title).toContain('read-only');
  });
});

describe('CombatantRow condition-tag rules hints (issue #1939)', () => {
  test('a 5e campaign shows a rules-hint affordance on a condition tag, and it opens the mechanical summary', () => {
    renderRow({ ruleSystem: 'dnd5e', combatant: baseCombatant({ conditions: ['Restrained'] }) });
    const trigger = screen.getByTestId('rules-hint-trigger-Restrained');
    fireEvent.click(trigger);
    const panel = screen.getByTestId('rules-hint-panel-Restrained');
    expect(panel.textContent).toContain('Speed becomes 0');
  });

  test('an adapter with no authored hints (Starforged) shows no affordance and no 5e text', () => {
    renderRow({ ruleSystem: 'starforged', combatant: baseCombatant({ conditions: ['Restrained'] }) });
    expect(screen.queryByTestId('rules-hint-trigger-Restrained')).toBeNull();
    expect(screen.queryByText(/Speed becomes 0/)).toBeNull();
  });

  test('a leveled instance ("Frightened 2") resolves the same base-name hint as its unleveled form', () => {
    renderRow({ ruleSystem: 'dnd5e', combatant: baseCombatant({ conditions: ['Frightened 2'] }) });
    const trigger = screen.getByTestId('rules-hint-trigger-Frightened 2');
    fireEvent.click(trigger);
    const panel = screen.getByTestId('rules-hint-panel-Frightened 2');
    expect(panel.textContent).toContain('disadvantage on ability checks and attack rolls');
  });

  test('no "Full rule" link when rulesHintCompendiumAvailable is false', () => {
    renderRow({
      ruleSystem: 'dnd5e',
      combatant: baseCombatant({ conditions: ['Restrained'] }),
      rulesHintCompendiumAvailable: false,
      rulesHintCampaignId: 7,
    });
    fireEvent.click(screen.getByTestId('rules-hint-trigger-Restrained'));
    expect(screen.queryByRole('link')).toBeNull();
  });

  test('a "Full rule" link to the compendium search appears once rulesHintCompendiumAvailable is true', () => {
    renderRow({
      ruleSystem: 'dnd5e',
      combatant: baseCombatant({ conditions: ['Restrained'] }),
      rulesHintCompendiumAvailable: true,
      rulesHintCampaignId: 7,
    });
    fireEvent.click(screen.getByTestId('rules-hint-trigger-Restrained'));
    const link = screen.getByRole('link');
    expect(link.getAttribute('href')).toBe('/c/7/compendium?q=Restrained');
  });
});

describe('CombatantRow campaign condition definitions (issue #1505)', () => {
  test('a campaign definition is offered as a quick condition and prefills its structured instance', () => {
    const onPatchCombatant = vi.fn();
    renderRow({
      canEditPermission: true,
      conditionSuggestions: ['Frostbite'],
      conditionDefinitions: [{
        name: 'Frostbite', durationRounds: 3, timing: 'end-of-turn', saveTiming: 'end-of-turn',
        saveAbility: 'CON', saveDc: 14, isConcentration: false, stacks: 1, notes: 'Save ends',
      }],
      onPatchCombatant,
    });

    fireEvent.click(screen.getByTestId('add-condition-toggle-101'));
    fireEvent.click(screen.getByRole('button', { name: 'Frostbite' }));

    expect(onPatchCombatant).toHaveBeenCalledWith(
      expect.objectContaining({
        addConditionInstance: expect.objectContaining({
          name: 'Frostbite', durationRounds: 3, roundsRemaining: 3, saveTiming: 'end-of-turn', saveAbility: 'CON', saveDc: 14, notes: 'Save ends', custom: false,
        }),
      }),
      1,
    );
  });
});

describe('CombatantRow condition editor (issue #2286)', () => {
  test('emptying fields sends them as empty instead of leaving them out, so they are cleared', () => {
    const onPatchCombatant = vi.fn();
    renderRow({
      canEditPermission: true,
      conditionSuggestions: ['Poisoned'],
      onPatchCombatant,
      combatant: baseCombatant({
        conditions: ['Poisoned'],
        conditionInstances: [{
          id: 'c1', name: 'Poisoned', ruleEntryId: 3, source: 'Dart', sourceCombatantId: null, durationRounds: 5, roundsRemaining: 2,
          timing: 'end-of-turn', saveTiming: 'end-of-turn', saveDc: 14, saveAbility: 'CON', isConcentration: false, stacks: 2, notes: 'Burns', custom: false,
        }],
      }),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Edit Poisoned' }));
    for (const label of ['Source', 'Rule ID', 'Rounds', 'Save', 'DC', 'Notes']) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: '' } });
    }
    fireEvent.change(screen.getByLabelText('Repeat save'), { target: { value: 'none' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update condition' }));

    expect(onPatchCombatant).toHaveBeenCalledWith({
      updateConditionInstance: {
        id: 'c1', name: 'Poisoned', ruleEntryId: null, source: null, sourceCombatantId: null, durationRounds: null, roundsRemaining: null,
        timing: 'none', saveTiming: 'none', saveDc: null, saveAbility: null, isConcentration: false, stacks: 2, notes: '', custom: false,
      },
    }, 1);
  });
});

/**
 * Mount-gate coverage for the DM Award control (issue #1944).
 *
 * The helpers behind it (`findSpecialResource`, `canAdjustSpecialResource`,
 * `specialResourceAdjustBody`) are unit-tested in
 * `e2e/tests/character-special-resource.unit.spec.ts`, but nothing covered the
 * four-condition JSX gate that decides whether the control appears at all:
 * `kind === 'character' && character && canAwardSpecialResource && specialResourceDef`.
 * That gate is where the consequential failures live — a non-DM seeing an Award
 * button, or a 5e-shaped affordance appearing for a table whose adapter declares
 * neither inspiration nor hero points. A source-scan test cannot tell `&&` from
 * `||` here; this renders the real row for each combination instead.
 */
function pcCombatant() {
  return baseCombatant({ id: 202, kind: 'character', characterId: 7, name: 'Ayla' });
}

// Built through the real schema rather than hand-written, so a new required field
// on `Character` fails here loudly instead of being papered over by a blind cast.
const partyCharacter: Character = Character.parse({
  id: 7,
  campaignId: 1,
  name: 'Ayla',
  resources: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

describe('CombatantRow special-resource Award gate (issue #1944)', () => {
  test('renders for a DM on a PC row when the adapter declares inspiration', () => {
    renderRow({ combatant: pcCombatant(), character: partyCharacter, canAwardSpecialResource: true, ruleSystem: 'dnd5e' });
    const award = screen.getByTestId('award-special-resource-202');
    expect(award.textContent).toContain('Inspiration');
  });

  test('does not render for a non-DM viewer, even on the same PC row and adapter', () => {
    renderRow({ combatant: pcCombatant(), character: partyCharacter, canAwardSpecialResource: false, ruleSystem: 'dnd5e' });
    expect(screen.queryByTestId('award-special-resource-202')).toBeNull();
  });

  test('does not render when the adapter declares neither inspiration nor hero points', () => {
    // 'osr' declares no resources at all. Note the contrast with `ruleSystem: null`,
    // which is NOT this case: `ruleSystemAdapter(null)` resolves to dnd5e app-wide, so an
    // unset rule system deliberately DOES show Inspiration, consistent with every other
    // 5e-shaped affordance on the page. Asserting null-means-nothing here would have
    // pinned the wrong contract.
    renderRow({ combatant: pcCombatant(), character: partyCharacter, canAwardSpecialResource: true, ruleSystem: 'osr' });
    expect(screen.queryByTestId('award-special-resource-202')).toBeNull();
  });

  test('does not render on a monster row, which has no character to award to', () => {
    renderRow({ combatant: baseCombatant(), character: null, canAwardSpecialResource: true, ruleSystem: 'dnd5e' });
    expect(screen.queryByTestId('award-special-resource-101')).toBeNull();
  });

  test('is enabled on an untouched pool (nothing awarded yet) and disabled at the adapter cap', () => {
    renderRow({ combatant: pcCombatant(), character: partyCharacter, canAwardSpecialResource: true, ruleSystem: 'dnd5e' });
    const untouched = screen.getByTestId('award-special-resource-202').querySelector('button') as HTMLButtonElement;
    expect(untouched.disabled).toBe(false);
    cleanup();

    // `used: 0` of `max: 1` is a FULL pool per `resourceAvailability` — there is
    // nothing left to top up, so Award must be off. This is the boundary the sheet's
    // own Restore button uses, and getting it backwards is invisible without a render.
    // No `key` field — the map key IS the resource key in `Character.resources`.
    const atCap: Character = { ...partyCharacter, resources: { inspiration: { name: 'Inspiration', max: 1, used: 0, recharge: 'special' } } };
    renderRow({ combatant: pcCombatant(), character: atCap, canAwardSpecialResource: true, ruleSystem: 'dnd5e' });
    const full = screen.getByTestId('award-special-resource-202').querySelector('button') as HTMLButtonElement;
    expect(full.disabled).toBe(true);
  });

  // Issue #1944 review: `CombatantRowProps.syncBlocked`'s own doc says "EVERY control
  // that performs a write must consult both — permission for mount, this for disabled".
  // The Award button (added by this same feature) did not, until this fix.
  test('is disabled while syncBlocked, even on an otherwise-awardable untouched pool', () => {
    renderRow({ combatant: pcCombatant(), character: partyCharacter, canAwardSpecialResource: true, ruleSystem: 'dnd5e', syncBlocked: false });
    const notBlocked = screen.getByTestId('award-special-resource-202').querySelector('button') as HTMLButtonElement;
    expect(notBlocked.disabled).toBe(false);
    cleanup();

    renderRow({ combatant: pcCombatant(), character: partyCharacter, canAwardSpecialResource: true, ruleSystem: 'dnd5e', syncBlocked: true });
    const blocked = screen.getByTestId('award-special-resource-202').querySelector('button') as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
  });
});

describe('CombatantRow reorder controls (issue #1923)', () => {
  const noopDragHandleProps = { onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerUp: vi.fn(), onPointerCancel: vi.fn() };

  test('no drag handle or reorder menu renders when reorder is null (player/viewer, or DM-ineligible)', () => {
    renderRow({ reorder: null });
    expect(screen.queryByTestId('reorder-drag-handle-101')).toBeNull();
    expect(screen.queryByTestId('reorder-menu-trigger-Goblin')).toBeNull();
  });

  test('a DM-eligible row renders both the drag handle and the menu trigger', () => {
    renderRow({
      reorder: {
        canMoveUp: true,
        canMoveDown: true,
        onMoveUp: vi.fn(),
        onMoveDown: vi.fn(),
        menuTargets: [],
        onMoveAfter: vi.fn(),
        dragHandleProps: noopDragHandleProps,
        isDragging: false,
        isDropTarget: false,
        busy: false,
      },
    });
    expect(screen.getByTestId('reorder-drag-handle-101')).toBeTruthy();
    expect(screen.getByTestId('reorder-menu-trigger-Goblin')).toBeTruthy();
  });

  test('the menu opens on click, disables Move up/down at the roster ends, and Move down fires onMoveDown', () => {
    const onMoveUp = vi.fn();
    const onMoveDown = vi.fn();
    renderRow({
      reorder: {
        canMoveUp: false, // first in the roster
        canMoveDown: true,
        onMoveUp,
        onMoveDown,
        menuTargets: [{ id: 202, name: 'Fighter' }],
        onMoveAfter: vi.fn(),
        dragHandleProps: noopDragHandleProps,
        isDragging: false,
        isDropTarget: false,
        busy: false,
      },
    });
    fireEvent.click(screen.getByTestId('reorder-menu-trigger-Goblin'));
    expect(screen.getByTestId('reorder-menu-panel-Goblin')).toBeTruthy();
    const moveUpBtn = screen.getByTestId('reorder-move-up-Goblin') as HTMLButtonElement;
    expect(moveUpBtn.disabled).toBe(true);
    const moveDownBtn = screen.getByTestId('reorder-move-down-Goblin') as HTMLButtonElement;
    expect(moveDownBtn.disabled).toBe(false);
    fireEvent.click(moveDownBtn);
    expect(onMoveDown).toHaveBeenCalledTimes(1);
    expect(onMoveUp).not.toHaveBeenCalled();
  });

  // Issue #2074 review finding 6: ReorderMenu's own doc comment claimed to mirror
  // PageHeader's OverflowMenuPanel (outside-click dismissal included) without actually
  // adding the listener.
  test('a pointerdown outside the open reorder menu closes it (issue #2074 review finding 6)', () => {
    renderRow({
      reorder: {
        canMoveUp: true,
        canMoveDown: true,
        onMoveUp: vi.fn(),
        onMoveDown: vi.fn(),
        menuTargets: [],
        onMoveAfter: vi.fn(),
        dragHandleProps: noopDragHandleProps,
        isDragging: false,
        isDropTarget: false,
        busy: false,
      },
    });
    fireEvent.click(screen.getByTestId('reorder-menu-trigger-Goblin'));
    expect(screen.getByTestId('reorder-menu-panel-Goblin')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('reorder-menu-panel-Goblin')).toBeNull();
  });

  test('busy disables the menu trigger', () => {
    renderRow({
      reorder: {
        canMoveUp: true,
        canMoveDown: true,
        onMoveUp: vi.fn(),
        onMoveDown: vi.fn(),
        menuTargets: [],
        onMoveAfter: vi.fn(),
        dragHandleProps: noopDragHandleProps,
        isDragging: false,
        isDropTarget: false,
        busy: true,
      },
    });
    const trigger = screen.getByTestId('reorder-menu-trigger-Goblin') as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
  });

  // Issue #2074 review finding 4: a second drag must not be able to start on the handle
  // while the first move's write is still in flight (`reorder.busy`).
  test('the drag handle withholds its pointer handlers while reorder.busy is true', () => {
    const dragHandleProps = { onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerUp: vi.fn(), onPointerCancel: vi.fn() };
    renderRow({
      reorder: {
        canMoveUp: true,
        canMoveDown: true,
        onMoveUp: vi.fn(),
        onMoveDown: vi.fn(),
        menuTargets: [],
        onMoveAfter: vi.fn(),
        dragHandleProps,
        isDragging: false,
        isDropTarget: false,
        busy: true,
      },
    });
    const handle = screen.getByTestId('reorder-drag-handle-101');
    fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, clientX: 0, clientY: 0 });
    expect(dragHandleProps.onPointerDown).not.toHaveBeenCalled();
  });

  test('the drag handle DOES fire its pointer handlers when reorder.busy is false (contrast case)', () => {
    const dragHandleProps = { onPointerDown: vi.fn(), onPointerMove: vi.fn(), onPointerUp: vi.fn(), onPointerCancel: vi.fn() };
    renderRow({
      reorder: {
        canMoveUp: true,
        canMoveDown: true,
        onMoveUp: vi.fn(),
        onMoveDown: vi.fn(),
        menuTargets: [],
        onMoveAfter: vi.fn(),
        dragHandleProps,
        isDragging: false,
        isDropTarget: false,
        busy: false,
      },
    });
    const handle = screen.getByTestId('reorder-drag-handle-101');
    fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, clientX: 0, clientY: 0 });
    expect(dragHandleProps.onPointerDown).toHaveBeenCalledTimes(1);
  });
});

/**
 * Issue #2123: the per-combatant "Roll initiative" button must be absent for a rule system
 * that declares `hasInitiativeRoll: false` (Ironsworn: Starforged). The server 400s that
 * write, and turn order on such a table is the roster order, not a rolled number.
 *
 * Rendered rather than source-scanned for the reason this file exists: the gate is one more
 * `&&` on a condition that already had two, and only a real render proves the button is gone
 * for Starforged while still there for the default system with the same props.
 */
describe('CombatantRow initiative roll gate (issue #2123)', () => {
  const unrolled = () => baseCombatant({ initiative: null });

  test('a system with no initiative roll renders no Roll initiative button', () => {
    renderRow({ combatant: unrolled(), canEditPermission: true, ruleSystem: 'starforged' });
    expect(screen.queryByTestId('roll-initiative-101')).toBeNull();
  });

  test('the same unrolled row under the default system DOES offer the roll (contrast case)', () => {
    renderRow({ combatant: unrolled(), canEditPermission: true, ruleSystem: null });
    expect(screen.getByTestId('roll-initiative-101')).toBeTruthy();
  });

  test('the placeholder the Starforged row falls back to reads as no value, not a fabricated 0', () => {
    renderRow({ combatant: unrolled(), canEditPermission: true, ruleSystem: 'starforged' });
    expect(screen.getByText('–')).toBeTruthy();
  });
});

/**
 * Issue #1513 gap 7: zero routes from the encounter to the full character sheet — a
 * player or DM mid-fight had no way to reach inventory, background, XP, or notes without
 * navigating away by hand. `CharacterStatCard` now renders a "Full sheet" escape-hatch
 * link next to its own collapse toggle. Rendered rather than source-scanned: the point is
 * to prove the href actually resolves to this character's real sheet route.
 *
 * Gated on `routeCampaignId`, NOT `campaignId` (review finding on PR #2153): `campaignId`
 * is a WRITE gate that `RunSessionPage` clears to `undefined` while SSE is stale/reconnecting
 * and, for a non-DM, whenever it isn't this combatant's active turn — gating a read-only nav
 * link on it would have hidden the escape hatch for most of a fight, for a reader who already
 * has real read access (mounting this card at all with a resolvable `character` already implies
 * DM-or-owner, matching `GET /characters/:id`'s own rule). `routeCampaignId` carries none of
 * that staleness/turn concern, so the link should render whenever it's set, independent of
 * whether `campaignId` (and therefore rolling) is currently enabled.
 */
describe('CombatantRow -> CharacterStatCard "open full sheet" link (issue #1513)', () => {
  test('renders next to the collapse toggle with an href to this character\'s sheet', () => {
    renderRow({ combatant: pcCombatant(), character: partyCharacter, campaignId: 5, routeCampaignId: 5 });
    const link = screen.getByTestId('open-full-sheet-7') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/c/5/characters/7');
  });

  test('renders for a read-authorized player whose card is NOT roll-enabled (off-turn and/or SSE-stale) — campaignId undefined, routeCampaignId still set', () => {
    renderRow({ combatant: pcCombatant(), character: partyCharacter, campaignId: undefined, routeCampaignId: 5 });
    const link = screen.getByTestId('open-full-sheet-7') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/c/5/characters/7');
  });

  test('renders for the DM viewing another player\'s card, same as the player\'s own', () => {
    renderRow({ combatant: pcCombatant(), character: partyCharacter, campaignId: 5, routeCampaignId: 5 });
    expect(screen.getByTestId('open-full-sheet-7')).toBeTruthy();
  });

  test('does not render when routeCampaignId is undefined — nowhere real to link to', () => {
    renderRow({ combatant: pcCombatant(), character: partyCharacter, campaignId: 5, routeCampaignId: undefined });
    expect(screen.queryByTestId('open-full-sheet-7')).toBeNull();
  });

  test('does not render on a monster row, which has no character sheet to open', () => {
    renderRow({ combatant: baseCombatant(), character: null, campaignId: 5, routeCampaignId: 5 });
    expect(screen.queryByTestId('open-full-sheet-101')).toBeNull();
  });
});
