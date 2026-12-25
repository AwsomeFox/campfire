/** An inventory row: equipping it, the combat action it grants, and the compendium entry it came from. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { CharacterAction, CompendiumSnapshot, InventoryItem } from '@campfire/schema';
import '../../src/i18n';
import { ItemRow } from '../../src/features/inventory/inventoryShared';
import { attackSpec, refusal, stubServer } from './support/fight';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function item(overrides: Partial<InventoryItem> = {}): InventoryItem {
  return {
    ...InventoryItem.parse({
      id: 5,
      campaignId: 1,
      ownerType: 'character',
      characterId: 7,
      name: 'Longsword',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
    ...overrides,
  };
}

function renderRow(row: InventoryItem, editable = true) {
  const onChanged = vi.fn();
  render(
    <MemoryRouter>
      <ItemRow item={row} editable={editable} characters={[{ id: 7, name: 'Aria' }]} writableOwners={[]} onChanged={onChanged} />
    </MemoryRouter>,
  );
  return onChanged;
}

function slotTaken(id: number, name: string) {
  return refusal(409, {
    message: 'slot taken',
    code: 'INVENTORY_SLOT_CONFLICT',
    conflictingItemId: id,
    conflictingItemName: name,
    equipSlot: 'Main hand',
  });
}

/** Opens the slot form, types a slot and sends it. */
function equipInto(slot: string) {
  fireEvent.click(screen.getByTestId('inventory-equip-btn'));
  fireEvent.change(screen.getByRole('combobox', { name: 'Slot' }), { target: { value: slot } });
  fireEvent.click(screen.getByRole('button', { name: 'Equip' }));
}

describe('equipping an item', () => {
  test('an item in the party stash cannot be equipped', () => {
    renderRow(item({ ownerType: 'party', characterId: null }));
    expect(screen.queryByTestId('inventory-equip')).toBeNull();
  });

  test('any slot name is accepted, and the row then shows the slot and can be unequipped', async () => {
    const server = stubServer({
      'PATCH /inventory/5': ({ body }) => item({ ...(body as Partial<InventoryItem>) }),
    });
    renderRow(item());

    equipInto('Tail ring');

    expect((await screen.findByTestId('inventory-equipped-badge')).textContent).toContain('Tail ring');
    expect(server.sent.at(-1)?.body).toEqual({ equipped: true, equipSlot: 'Tail ring' });
    fireEvent.click(screen.getByTestId('inventory-unequip-btn'));
    expect(await screen.findByTestId('inventory-equip-btn')).toBeTruthy();
    expect(server.sent.at(-1)?.body).toMatchObject({ equipped: false });
  });

  test('only an equipped item says that it grants a combat action', () => {
    const equippedAction = CharacterAction.parse({ name: 'Slash' });
    renderRow(item({ equippedAction }));
    expect(screen.queryByTestId('inventory-grants-action')).toBeNull();
    cleanup();
    renderRow(item({ equippedAction, equipped: true, equipSlot: 'Main hand' }));
    expect(screen.getByTestId('inventory-grants-action').textContent).toContain('Slash');
  });
});

describe('replacing the item that holds the slot', () => {
  test('one request replaces the named item, even when the slot text was changed afterwards', async () => {
    const answers = [slotTaken(9, 'Old club'), item({ equipped: true, equipSlot: 'Main hand' })];
    const server = stubServer({ 'PATCH /inventory/5': () => answers.shift() });
    const onChanged = renderRow(item());
    equipInto('Main hand');

    const replace = await screen.findByRole('button', { name: 'Replace Old club' });
    await waitFor(() => expect(replace.hasAttribute('disabled')).toBe(false));
    fireEvent.change(screen.getByRole('combobox', { name: 'Slot' }), { target: { value: 'Off hand' } });
    fireEvent.click(replace);

    await screen.findByTestId('inventory-equipped-badge');
    expect(server.sent.slice(1)).toEqual([
      {
        method: 'PATCH',
        path: '/inventory/5',
        body: { equipped: true, equipSlot: 'Main hand', displaceEquipped: true, expectedConflictingItemId: 9 },
      },
    ]);
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ displacedId: 9 }));
  });

  test('when another item took the slot meanwhile, the row asks again about that item', async () => {
    const answers = [slotTaken(9, 'Old club'), slotTaken(12, 'Magic wand'), item({ equipped: true, equipSlot: 'Main hand' })];
    const server = stubServer({ 'PATCH /inventory/5': () => answers.shift() });
    renderRow(item());
    equipInto('Main hand');
    fireEvent.click(await screen.findByRole('button', { name: 'Replace Old club' }));

    const again = await screen.findByRole('button', { name: 'Replace Magic wand' });
    await waitFor(() => expect(again.hasAttribute('disabled')).toBe(false));
    fireEvent.click(again);

    await waitFor(() => expect(server.sent).toHaveLength(3));
    expect(server.sent[2]?.body).toMatchObject({ expectedConflictingItemId: 12 });
    expect(await screen.findByTestId('inventory-equipped-badge')).toBeTruthy();
  });

  test('after any other failure the controls work again', async () => {
    const answers = [slotTaken(9, 'Old club'), refusal(500)];
    stubServer({ 'PATCH /inventory/5': () => answers.shift() });
    renderRow(item());
    equipInto('Main hand');
    fireEvent.click(await screen.findByRole('button', { name: 'Replace Old club' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Replace Old club' }).hasAttribute('disabled')).toBe(false));
    expect(screen.getByRole('button', { name: 'Equip' }).hasAttribute('disabled')).toBe(false);
  });
});

describe('the combat action of an item', () => {
  const slash = CharacterAction.parse({ name: 'Slash', kind: 'melee', toHit: '+5', damage: '1d8+3 slashing', spec: attackSpec() });
  const sword = (overrides: Partial<InventoryItem> = {}) => item({ equipped: true, equipSlot: 'Main hand', equippedAction: slash, equippedActionSource: 'manual', ...overrides });
  const type = (label: string, value: string) => fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value } });
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save action' }));

  test.each([
    ['an item in the party stash', { ownerType: 'party', characterId: null, equipped: false, equippedAction: null }, true],
    ['somebody who may only read', {}, false],
  ] as const)('there is no editor for %s', (_who, overrides, editable) => {
    renderRow(sword(overrides), editable);
    expect(screen.queryByTestId('inventory-edit-action-btn')).toBeNull();
  });

  test('new numbers are saved without the old dice, a new name keeps them', async () => {
    const server = stubServer({ 'PATCH /inventory/5': ({ body }) => sword(body as Partial<InventoryItem>) });
    renderRow(sword());
    const edit = async () => fireEvent.click(await screen.findByRole('button', { name: 'Edit the combat action Longsword grants' }));
    const last = () => (server.sent.at(-1)?.body as { equippedAction: CharacterAction }).equippedAction;

    await edit();
    type('Name', ' Big slash ');
    save();
    await waitFor(() => expect(screen.getByTestId('inventory-grants-action').textContent).toContain('Big slash'));
    expect(last()).toMatchObject({ name: 'Big slash', toHit: '+5', damage: '1d8+3 slashing', spec: slash.spec });

    for (const [label, value] of [['To hit', '+6'], ['Damage', '1d8+4 slashing']] as const) {
      const sent = server.sent.length;
      await edit();
      type(label, value);
      save();
      await waitFor(() => expect(server.sent).toHaveLength(sent + 1));
      expect(Object.values(last())).toContain(value);
      expect(last().spec).toBeUndefined();
      await screen.findByTestId('inventory-edit-action-btn');
      cleanup();
      renderRow(sword());
    }
  });

  test('an action without a name is not saved', async () => {
    const server = stubServer({});
    renderRow(item());
    fireEvent.click(screen.getByRole('button', { name: 'Add a combat action for Longsword' }));
    type('Name', '  ');
    save();
    expect(await screen.findByText('The action needs a name.')).toBeTruthy();
    expect(server.sent).toEqual([]);
  });

  test('an action that the server worked out says so, and has nothing to reset', () => {
    renderRow(sword({ equippedActionSource: 'derived' }));
    expect(screen.getByText('Auto-derived')).toBeTruthy();
    fireEvent.click(screen.getByTestId('inventory-edit-action-btn'));
    expect(screen.queryByRole('button', { name: 'Reset to auto-derived' })).toBeNull();
  });

  test('an action that a person wrote can be reset', async () => {
    const server = stubServer({ 'PATCH /inventory/5': () => sword({ equippedActionSource: 'derived' }) });
    renderRow(sword());
    expect(screen.queryByText('Auto-derived')).toBeNull();
    fireEvent.click(screen.getByTestId('inventory-edit-action-btn'));
    fireEvent.click(screen.getByRole('button', { name: 'Reset to auto-derived' }));
    expect(await screen.findByText('Auto-derived')).toBeTruthy();
    expect(server.sent.map(({ body }) => body)).toEqual([{ equippedAction: null }]);
  });
});

describe('an item from the compendium', () => {
  const linked = (compendiumState: InventoryItem['compendiumState']) => item({
    ruleEntryId: 42,
    compendiumState,
    compendiumSnapshot: CompendiumSnapshot.parse({ slug: 'longsword', name: 'Longsword', type: 'item', body: 'A knightly blade.', source: 'SRD 5.1', license: 'CC-BY-4.0' }),
  });

  test('tells where it comes from, what the book says, and leads there', () => {
    renderRow(linked('linked'), false);
    const source = screen.getByTestId('compendium-inventory-source');
    expect(source.textContent).toContain('SRD 5.1 · CC-BY-4.0');
    expect(source.textContent).toContain('A knightly blade.');
    expect(screen.getByRole('link', { name: 'Open in Compendium' }).getAttribute('href')).toBe('/c/1/compendium/42');
    expect(screen.queryByRole('button', { name: 'Detach' })).toBeNull();
  });

  test.each([
    ['Refresh source', 'linked_updated', 'refresh', 'linked'],
    ['Keep local', 'linked_updated', 'overridden', 'overridden'],
    ['Detach', 'linked', 'detached', 'detached'],
  ] as const)('"%s" asks the server and shows the new state', async (name, before, path, after) => {
    const server = stubServer({ [`POST /inventory/5/compendium/${path}`]: () => linked(after) });
    renderRow(linked(before));
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(screen.getByTestId('compendium-inventory-source').firstElementChild?.textContent).toBe(after));
    expect(server.sent).toHaveLength(1);
  });

  test('only a changed entry can be refreshed, and a detached item has no link any more', () => {
    renderRow(linked('linked'));
    expect(screen.queryByRole('button', { name: 'Refresh source' })).toBeNull();
    cleanup();
    renderRow(linked('detached'));
    expect(screen.queryByRole('link', { name: 'Open in Compendium' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Detach' })).toBeNull();
  });
});
