/** What a DM can edit on a combatant row: its statblock, and its side in group initiative. */
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { Character, CombatantInitiativeBreakdown, defaultCombatantStatblock, type Combatant, type CustomMechanicsProfile } from '@campfire/schema';
import '../../src/i18n';
import { CombatantRow, type CombatantRowProps } from '../../src/features/encounters/combat/CombatantRow';
import { combatant, installBrowserStubs, renderInApp, stubServer } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Statblock = NonNullable<Combatant['statblock']>;

function row(overrides: Partial<CombatantRowProps> = {}) {
  const props: CombatantRowProps = {
    encounterId: 1,
    hpFeedbackEvents: [],
    isCurrentTurn: false,
    canEditPermission: true,
    syncBlocked: false,
    canEditIdentity: true,
    canRemove: false,
    canAwardSpecialResource: false,
    canSetInitiative: true,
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
    combatant: combatant(),
    ...overrides,
  };
  return <CombatantRow {...props} />;
}

function statblock(dmNotes: string): Statblock {
  return { ...defaultCombatantStatblock(), notes: dmNotes };
}

function goblin(dmNotes: string): Combatant {
  return combatant({ statblock: statblock(dmNotes) });
}

interface Write {
  notes: string | undefined;
  expected: string | undefined;
  settle: (ok: boolean) => Promise<void>;
}

/** Records each statblock write and lets the test decide when and how the server answers. */
function statblockWrites() {
  const writes: Write[] = [];
  const onPatchCombatant: NonNullable<CombatantRowProps['onPatchCombatant']> = (patch) =>
    new Promise((resolve) => {
      const sent = patch as { statblock?: Statblock; expectedStatblock?: Statblock };
      writes.push({
        notes: sent.statblock?.notes,
        expected: sent.expectedStatblock?.notes,
        settle: (ok) => act(async () => resolve({ ok })),
      });
    });
  return { writes, onPatchCombatant };
}

function typeNotes(text: string) {
  fireEvent.change(screen.getByLabelText(/DM notes/), { target: { value: text } });
}

function leaveEditor() {
  fireEvent.blur(screen.getByLabelText(/DM notes/));
}

describe('saving a statblock edit', () => {
  test('leaving the editor saves the text together with the version it was based on', () => {
    const { writes, onPatchCombatant } = statblockWrites();
    renderInApp(row({ combatant: goblin('old'), onPatchCombatant }));
    typeNotes('new');
    expect(writes).toHaveLength(0);
    leaveEditor();
    expect(writes).toMatchObject([{ notes: 'new', expected: 'old' }]);
  });

  test('an edit made during a save waits, and is then sent on top of the saved one', async () => {
    const { writes, onPatchCombatant } = statblockWrites();
    renderInApp(row({ combatant: goblin('old'), onPatchCombatant }));
    typeNotes('first');
    leaveEditor();
    typeNotes('second');
    leaveEditor();
    expect(writes).toHaveLength(1);

    await writes[0]?.settle(true);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({ notes: 'second', expected: 'first' });
  });

  test('after a refused save, another DM\'s change is only replaced when this DM saves again', async () => {
    const { writes, onPatchCombatant } = statblockWrites();
    const view = renderInApp(row({ combatant: goblin('old'), onPatchCombatant }));
    typeNotes('mine');
    leaveEditor();
    await writes[0]?.settle(false);
    view.rerenderInApp(row({ combatant: goblin('theirs'), onPatchCombatant }));
    expect((screen.getByLabelText(/DM notes/) as HTMLTextAreaElement).value).toBe('mine');

    view.rerenderInApp(row({ combatant: goblin('theirs'), onPatchCombatant, syncBlocked: true }));
    view.rerenderInApp(row({ combatant: goblin('theirs'), onPatchCombatant }));
    expect(writes).toHaveLength(1);

    leaveEditor();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({ notes: 'mine', expected: 'theirs' });
  });

  test('a refused save is not repeated when the row goes away', async () => {
    const { writes, onPatchCombatant } = statblockWrites();
    const view = renderInApp(row({ combatant: goblin('old'), onPatchCombatant }));
    typeNotes('mine');
    leaveEditor();
    await writes[0]?.settle(false);
    view.rerenderInApp(row({ combatant: goblin('theirs'), onPatchCombatant }));
    view.unmount();
    expect(writes).toHaveLength(1);
  });

  test('while the live connection is lost the edit waits, and is sent when it is back', () => {
    const { writes, onPatchCombatant } = statblockWrites();
    const view = renderInApp(row({ combatant: goblin('old'), onPatchCombatant, syncBlocked: true }));
    typeNotes('new');
    leaveEditor();
    expect(writes).toHaveLength(0);
    view.rerenderInApp(row({ combatant: goblin('old'), onPatchCombatant }));
    expect(writes).toMatchObject([{ notes: 'new', expected: 'old' }]);
  });

  test('an unsaved edit is sent when the row goes away, to the fight it was made in', () => {
    const onPatchCombatant = vi.fn();
    const view = renderInApp(row({ combatant: goblin('old'), onPatchCombatant, encounterId: 3 }));
    typeNotes('new');
    view.unmount();
    expect(onPatchCombatant).toHaveBeenCalledTimes(1);
    expect(onPatchCombatant).toHaveBeenCalledWith(expect.objectContaining({ statblock: expect.objectContaining({ notes: 'new' }) }), 3);
  });
});

// No built-in system uses group initiative; a homebrew profile can.
const GROUP_INITIATIVE: CustomMechanicsProfile = {
  slug: 'sides-homebrew',
  label: 'Sides',
  mechanicsSummary: 'Each side shares one initiative roll',
  abilityTable: 'sw-banded',
  abilityCap: 3,
  saves: ['death'],
  acMode: 'ascending',
  acAnchor: 10,
  initiativeMode: 'group',
  initiativeDie: 6,
  initiativeUsesDexMod: false,
  tiebreak: 'dex-then-order',
};

describe('initiative on a row', () => {
  test('group initiative lets the DM move a monster to the party\'s side', () => {
    const onPatchCombatant = vi.fn();
    renderInApp(row({ ruleSystem: 'sides-homebrew', customMechanicsProfile: GROUP_INITIATIVE, onPatchCombatant }));
    const side = screen.getByRole('combobox', { name: 'Initiative group for Goblin' }) as HTMLSelectElement;
    expect(side.value).toBe('monsters');
    fireEvent.change(side, { target: { value: 'party' } });
    expect(onPatchCombatant).toHaveBeenCalledWith({ initiativeGroup: 'party' }, 1);
  });

  test('the number explains how it was rolled', () => {
    const initiativeBreakdown = CombatantInitiativeBreakdown.parse({ die: 20, modifier: 2, formula: 'd20 (12) + 2' });
    renderInApp(row({ canSetInitiative: false, combatant: combatant({ initiative: 14, initiativeBreakdown }) }));
    expect(screen.getByText('14').getAttribute('title')).toBe('d20 (12) + 2');
  });
});

test('a character\'s row loads that combatant\'s actions in this fight', async () => {
  const server = stubServer({});
  const character = Character.parse({ id: 7, campaignId: 1, name: 'Aria', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
  renderInApp(row({ combatant: combatant({ id: 11, kind: 'character', characterId: 7, name: 'Aria' }), character, openCardByDefault: true }));
  await waitFor(() => expect(server.to('GET', '/encounters/1/combatants/11/actions')).toHaveLength(1));
});
