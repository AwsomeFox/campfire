/** Equipping an item from an inventory row, and replacing the item that holds the slot. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CharacterAction, InventoryItem } from '@campfire/schema';
import '../../src/i18n';
import { ItemRow } from '../../src/features/inventory/inventoryShared';
import { refusal, stubServer } from './support/fight';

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
  render(<ItemRow item={row} editable={editable} characters={[{ id: 7, name: 'Aria' }]} writableOwners={[]} onChanged={onChanged} />);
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
