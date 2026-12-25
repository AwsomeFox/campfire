/** Taking an item out of the compendium: from the inventory, from a character, or while reading it. */
import type { ReactElement } from 'react';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import { Character, InventoryItem, RuleEntry, type Role } from '@campfire/schema';
import '../../src/i18n';
import { CharacterInventorySection } from '../../src/features/characters/CharacterInventorySection';
import ReaderPage from '../../src/features/compendium/ReaderPage';
import InventoryPage from '../../src/features/inventory/InventoryPage';
import { AsMember, campaign, installBrowserStubs, refusal, renderInApp, stubServer } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const saved = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
const aria = Character.parse({ id: 7, campaignId: 1, name: 'Aria', ownerUserId: '1', ...saved });
const rope = RuleEntry.parse({ id: 42, packId: 1, slug: 'rope', name: 'Silk rope', type: 'item', ...saved });
const taken = InventoryItem.parse({ id: 9, campaignId: 1, ownerType: 'party', characterId: null, name: 'Silk rope', ...saved });

async function open(page: ReactElement, path: string, role: Role = 'player') {
  const server = stubServer({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1/characters': () => [aria],
    'GET /campaigns/1/treasury': () => ({ campaignId: 1, pp: 0, gp: 0, ep: 0, sp: 0, cp: 0, updatedAt: saved.updatedAt }),
    'GET /rules/search': () => ({ items: [rope] }),
    'GET /campaigns/1/homebrew/42': () => refusal(404),
    'GET /rules/entries/42': () => rope,
    'POST /campaigns/1/inventory/from-compendium': () => taken,
  });
  renderInApp(
    <AsMember role={role} characterId={7}>
      <Routes>
        <Route path="/c/:campaignId/inventory" element={<InventoryPage />} />
        <Route path="*" element={page} />
        <Route path="/c/:campaignId/compendium/:entryId" element={page} />
      </Routes>
    </AsMember>,
    path,
  );
  await waitFor(() => expect(server.to('GET', '/campaigns').length).toBeGreaterThan(0));
  return { server, orders: () => server.to('POST', '/campaigns/1/inventory/from-compendium').map(({ body }) => body) };
}
/** A dialog that says the page behind it is out of reach, and keeps the Tab key inside. */
function modal(name: string) {
  const dialog = screen.getByRole('dialog', { name });
  expect(dialog.getAttribute('aria-modal')).toBe('true');
  screen.getAllByRole('button', { hidden: true }).find((button) => !dialog.contains(button))!.focus();
  fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
  expect(dialog.contains(document.activeElement)).toBe(true);
  return within(dialog);
}
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const sheet = <CharacterInventorySection campaignId={1} character={aria} />;

test.each([
  ['the inventory', <InventoryPage />, '/c/1/inventory', false, { ownerType: 'party', characterId: null }],
  ['the form for a new item', <InventoryPage />, '/c/1/inventory', true, { ownerType: 'party', characterId: null }],
  ['a character', sheet, '/c/1/characters/7', false, { ownerType: 'character', characterId: 7 }],
])('from %s, one searches the compendium for items and adds one', async (_where, page, path, throughForm, owner) => {
  const { orders } = await open(page, path);
  if (throughForm) {
    fireEvent.click(await screen.findByRole('button', { name: '+ Add item' }));
    await screen.findByTestId('inventory-add-item');
  }
  // While the form is open, the page has no such button of its own.
  fireEvent.click(await screen.findByRole('button', { name: 'From compendium…' }));
  const searches = vi.spyOn(globalThis, 'fetch');
  const picker = modal('Add from compendium');
  expect(picker.getByRole('link', { name: /Browse compendium/ }).getAttribute('href')).toBe('/c/1/compendium?type=item');
  fireEvent.change(picker.getByPlaceholderText('Search compendium items…'), { target: { value: 'silk & rope' } });
  await waitFor(() => expect(searches.mock.calls.map(([url]) => String(url))).toEqual([
    expect.stringMatching(/\/rules\/search\?campaignId=1&type=item&q=silk%20%26%20rope$/),
  ]));
  fireEvent.click(await picker.findByText('Silk rope'));
  fireEvent.change(picker.getByLabelText('Quantity'), { target: { value: '3' } });
  fireEvent.click(picker.getByRole('button', { name: 'Add to inventory' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(orders()).toEqual([{ ruleEntryId: 42, ...owner, qty: 3, notes: '', duplicateMode: 'confirm' }]);
});

test.each([['Increment quantity', 'increment'], ['Add separate copy', 'separate']])(
  'an item that is there already is only added after "%s"', async (choice, duplicateMode) => {
    const { server, orders } = await open(<InventoryPage />, '/c/1/inventory');
    fireEvent.click(await screen.findByRole('button', { name: 'From compendium…' }));
    fireEvent.click(await screen.findByText('Silk rope'));
    expect(screen.queryByRole('button', { name: choice })).toBeNull();
    server.routes['POST /campaigns/1/inventory/from-compendium'] = () => refusal(409, { message: 'there', code: 'INVENTORY_COMPENDIUM_DUPLICATE' });
    press('Add to inventory');
    const answer = await screen.findByRole('button', { name: choice });
    server.routes['POST /campaigns/1/inventory/from-compendium'] = () => taken;
    await waitFor(() => expect(answer.hasAttribute('disabled')).toBe(false));
    fireEvent.click(answer);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(orders()).toEqual([expect.objectContaining({ duplicateMode: 'confirm' }), expect.objectContaining({ ruleEntryId: 42, duplicateMode })]);
  },
);

test('while reading an item, one adds it to a character and then sees the inventory', async () => {
  const { orders } = await open(<ReaderPage />, '/c/1/compendium/42');
  fireEvent.click(await screen.findByRole('button', { name: 'Add to inventory' }));
  const dialog = modal('Add Silk rope to inventory');
  await dialog.findByRole('option', { name: 'Aria' });
  fireEvent.change(dialog.getByRole('combobox', { name: 'Owner' }), { target: { value: '7' } });
  fireEvent.change(dialog.getByRole('spinbutton', { name: 'Quantity' }), { target: { value: '2' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Add' }));
  expect(await screen.findByRole('heading', { name: 'Inventory' })).toBeTruthy();
  expect(orders()).toEqual([{ ruleEntryId: 42, ownerType: 'character', characterId: 7, qty: 2, notes: '', duplicateMode: 'confirm' }]);
});

test.each([['Increment existing', 'increment'], ['Create separate', 'separate']])(
  'while reading an item that is there already, it is only added after "%s"', async (choice, duplicateMode) => {
    const { server, orders } = await open(<ReaderPage />, '/c/1/compendium/42');
    server.routes['POST /campaigns/1/inventory/from-compendium'] = () => refusal(409, { message: 'there', code: 'INVENTORY_COMPENDIUM_DUPLICATE' });
    fireEvent.click(await screen.findByRole('button', { name: 'Add to inventory' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Quantity' }), { target: { value: '2' } });
    expect(screen.queryByRole('button', { name: choice })).toBeNull();
    press('Add');
    const answer = await screen.findByRole('button', { name: choice });
    expect(screen.getByRole('alert').textContent).toContain('That item is already here.');
    server.routes['POST /campaigns/1/inventory/from-compendium'] = () => taken;
    fireEvent.click(answer);
    expect(await screen.findByRole('heading', { name: 'Inventory' })).toBeTruthy();
    expect(orders()).toEqual([
      expect.objectContaining({ ruleEntryId: 42, qty: 2, duplicateMode: 'confirm' }),
      expect.objectContaining({ ruleEntryId: 42, qty: 2, duplicateMode }),
    ]);
  },
);

test('while reading an item that is there already, cancelling or another owner takes the choice away', async () => {
  const { server, orders } = await open(<ReaderPage />, '/c/1/compendium/42');
  server.routes['POST /campaigns/1/inventory/from-compendium'] = () => refusal(409, { message: 'there', code: 'INVENTORY_COMPENDIUM_DUPLICATE' });
  fireEvent.click(await screen.findByRole('button', { name: 'Add to inventory' }));
  press('Add');
  await screen.findByRole('button', { name: 'Increment existing' });
  press('Cancel');
  expect(screen.queryByRole('dialog')).toBeNull();
  press('Add to inventory');
  expect(screen.queryByRole('button', { name: 'Increment existing' })).toBeNull();
  press('Add');
  await screen.findByRole('button', { name: 'Increment existing' });
  await screen.findByRole('option', { name: 'Aria' });
  fireEvent.change(screen.getByRole('combobox', { name: 'Owner' }), { target: { value: '7' } });
  expect(screen.queryByRole('button', { name: 'Increment existing' })).toBeNull();
  expect(orders()).toEqual([expect.objectContaining({ duplicateMode: 'confirm' }), expect.objectContaining({ duplicateMode: 'confirm' })]);
});

test.each([
  ['the inventory', <InventoryPage />, '/c/1/inventory', 'Increment quantity'],
  ['the reading page', <ReaderPage />, '/c/1/compendium/42', 'Increment existing'],
])('on %s, another refusal shows its reason and offers no choice', async (_where, page, path, choice) => {
  const { server } = await open(page, path);
  server.routes['POST /campaigns/1/inventory/from-compendium'] = () => refusal(409, { message: 'Try again in a moment', code: 'conflict' });
  if (path.endsWith('inventory')) {
    fireEvent.click(await screen.findByRole('button', { name: 'From compendium…' }));
    fireEvent.click(await screen.findByText('Silk rope'));
    press('Add to inventory');
  } else {
    fireEvent.click(await screen.findByRole('button', { name: 'Add to inventory' }));
    press('Add');
  }
  expect((await screen.findByRole('alert')).textContent).toContain('Try again in a moment');
  expect(screen.queryByRole('button', { name: choice })).toBeNull();
});

test.each([
  ['the inventory', <InventoryPage />, '/c/1/inventory', 'Add to inventory'],
  ['the reading page', <ReaderPage />, '/c/1/compendium/42', 'Add'],
])('on %s, neither the item nor its owner can change while the answer is awaited', async (_where, page, path, add) => {
  const { server, orders } = await open(page, path);
  let answer = () => {};
  const answered = new Promise<void>((done) => { answer = done; });
  server.routes['POST /campaigns/1/inventory/from-compendium'] = async () => {
    await answered;
    return refusal(409, { message: 'there', code: 'INVENTORY_COMPENDIUM_DUPLICATE' });
  };
  if (path.endsWith('inventory')) {
    fireEvent.click(await screen.findByRole('button', { name: 'From compendium…' }));
    fireEvent.click(await screen.findByText('Silk rope'));
  } else {
    fireEvent.click(await screen.findByRole('button', { name: 'Add to inventory' }));
  }
  const dialog = within(screen.getByRole('dialog'));
  const controls = [
    dialog.getByRole('button', { name: add }), dialog.getByLabelText('Owner'),
    ...dialog.getAllByRole('button', { name: 'Cancel' }).slice(-1),
    ...(path.endsWith('inventory') ? [dialog.getByPlaceholderText('Search compendium items…'), dialog.getByText('Silk rope', { selector: 'p' }).closest('button')!] : []),
  ];
  const fixed = () => controls.map((control) => control.hasAttribute('disabled'));
  expect(fixed()).not.toContain(true);
  fireEvent.click(dialog.getByRole('button', { name: add }));
  await waitFor(() => expect(orders()).toHaveLength(1));
  expect(fixed()).not.toContain(false);
  if (!path.endsWith('inventory')) {
    // No other way out either, or the choice would greet the next visit.
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.mouseDown(document.querySelector('[data-overlay="dialog"]')!);
  }
  answer();
  expect(await dialog.findByRole('button', { name: /^Increment/ })).toBeTruthy();
});

test('somebody who only watches cannot take anything', async () => {
  await open(<ReaderPage />, '/c/1/compendium/42', 'viewer');
  await screen.findByRole('heading', { name: 'Silk rope' });
  expect(screen.queryByRole('button', { name: 'Add to inventory' })).toBeNull();
  cleanup();
  await open(<InventoryPage />, '/c/1/inventory', 'viewer');
  await screen.findByRole('heading', { name: 'Inventory' });
  expect(screen.queryByRole('button', { name: 'From compendium…' })).toBeNull();
});
