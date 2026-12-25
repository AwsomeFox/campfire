/**
 * The battle map without a mouse (#419), the fog tools (#472), and who may see or place which
 * token. These replaced checks that read BattleMap's source text (#2327). The map is 1000 by
 * 600 here with a 5 percent grid, so one step to the side is five percent.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Combatant, EncounterWithCombatants, type FogState } from '@campfire/schema';
import '../../src/i18n';
import { installBrowserStubs, scrolledIntoView } from './support/browserStubs';

const announce = vi.hoisted(() => vi.fn());
vi.mock('../../src/components/Announcer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/components/Announcer')>()),
  useAnnounce: () => announce,
}));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  const offline = () => Promise.reject(new Error('no network in this test'));
  return { ...actual, api: { ...actual.api, get: offline, post: offline } };
});

import { BattleMap, type BattleMapProps } from '../../src/features/encounters/map/BattleMap';

function combatant(extra: Record<string, unknown> = {}): Combatant {
  return Combatant.parse({
    id: 501,
    encounterId: 1,
    kind: 'monster',
    name: 'Ogre',
    initiative: 3,
    hpCurrent: 30,
    hpMax: 30,
    conditions: [],
    sortOrder: 0,
    tokenX: 47.5,
    tokenY: 50,
    tokenSize: 'medium',
    turnState: { used: {}, movementUsedFt: 0, concentration: null, pendingConcentrationChecks: [], delaying: false, readied: null },
    ...extra,
  });
}

function showMap(encounter: Record<string, unknown> = {}, props: Partial<BattleMapProps> = {}) {
  const calls = {
    onMoveToken: vi.fn(),
    onUnplaceToken: vi.fn(),
    onSetTokenSize: vi.fn(),
    onSetFog: vi.fn(),
    onSetAoe: vi.fn(),
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <BattleMap
        encounter={EncounterWithCombatants.parse({
          id: 1,
          campaignId: 1,
          name: 'Ogre den',
          combatants: [combatant()],
          mapAttachmentId: 42,
          gridSize: 5,
          gridScale: 5,
          gridUnit: 'ft',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          ...encounter,
        })}
        campaignId={1}
        isDm
        viewerUserId="dm-1"
        canDmWrite
        busy={false}
        canMoveToken={() => true}
        onSetMap={vi.fn()}
        onSetGrid={vi.fn()}
        onPing={vi.fn()}
        pings={[]}
        onDismissPing={vi.fn()}
        onError={vi.fn()}
        ruleSystem={null}
        {...calls}
        {...props}
      />
    </QueryClientProvider>,
  );
  return calls;
}

const surface = () => screen.getByTestId('battle-map-surface');
const press = (element: HTMLElement, ...keys: string[]) => keys.forEach((key) => fireEvent.keyDown(element, { key }));
const pressed = (tool: string) => screen.getByTestId(`map-tool-${tool}`).getAttribute('aria-pressed');
const revealedRooms = (call: unknown[]) => (call[0] as FogState).revealed;
const FOG = { enabled: true, revealed: [{ id: 'room', x: 10, y: 10, w: 20, h: 20 }] };

beforeAll(installBrowserStubs);
beforeEach(() => {
  announce.mockClear();
  scrolledIntoView.length = 0;
});
afterEach(cleanup);

describe('a token without a mouse', () => {
  test('can be reached, explains itself, and comes into view', () => {
    showMap();
    const token = screen.getByRole('button', { name: /Ogre/, description: /Arrow keys nudge one grid cell/ });
    expect(token.dataset.testid).toBe('map-token-501');
    expect(token.tabIndex).toBe(0);
    expect(token.getAttribute('aria-keyshortcuts')).toContain('ArrowUp');
    act(() => token.focus());
    expect(scrolledIntoView).toContain('map-token-501');
  });

  test('is not a stop on the way for someone who may not move it', () => {
    showMap({}, { isDm: false, canDmWrite: false, canMoveToken: () => false });
    const token = screen.getByTestId('map-token-501');
    expect(token.tabIndex).toBe(-1);
    expect(token.getAttribute('aria-keyshortcuts')).toBeNull();
  });

  test('moves one square with an arrow and five with Shift, and says where it went', () => {
    const { onMoveToken } = showMap();
    const token = screen.getByTestId('map-token-501');
    fireEvent.keyDown(token, { key: 'ArrowRight' });
    fireEvent.keyDown(token, { key: 'ArrowRight', shiftKey: true });
    const [one, five] = onMoveToken.mock.calls;
    expect(one![0]).toBe(501);
    expect(one![1]).toBeCloseTo(52.5);
    expect(five![1]).toBeCloseTo(72.5);
    expect(announce).toHaveBeenCalledWith(expect.stringMatching(/^Ogre moved to 5[23] percent across/));
  });

  test.each(['Delete', 'Backspace'])('leaves the map with %s', (key) => {
    const { onUnplaceToken } = showMap();
    press(screen.getByTestId('map-token-501'), key);
    expect(onUnplaceToken).toHaveBeenCalledWith(501);
    expect(announce).toHaveBeenCalledWith('Ogre removed from map');
  });

  test('can be placed by numbers and resized once it is selected', () => {
    const { onMoveToken, onSetTokenSize } = showMap();
    fireEvent.focus(screen.getByTestId('map-token-501'));
    const panel = within(screen.getByTestId('selected-token-panel'));
    fireEvent.change(panel.getByLabelText('x%'), { target: { value: '12' } });
    fireEvent.blur(panel.getByLabelText('x%'));
    expect(onMoveToken).toHaveBeenLastCalledWith(501, 12, 50);
    fireEvent.change(panel.getByLabelText('y%'), { target: { value: '130' } });
    fireEvent.blur(panel.getByLabelText('y%'));
    expect(onMoveToken).toHaveBeenLastCalledWith(501, 12, 100);
    fireEvent.change(panel.getByLabelText('Token size for Ogre'), { target: { value: 'huge' } });
    expect(onSetTokenSize).toHaveBeenCalledWith(501, 'huge');
  });
});

describe('an area template without a mouse', () => {
  const aoe = [{ id: 'fire', shape: 'circle', x: 47.5, y: 50, sizeFt: 20, angleDeg: 0, color: null, declaredByUserId: null }];

  test('moves with the arrows, takes numbers, and goes away with Delete', () => {
    const { onSetAoe } = showMap({ aoe });
    const handle = screen.getByRole('button', { name: /circle template · 20 ft/, description: /Arrow keys nudge/ });
    expect(handle.tabIndex).toBe(0);
    press(handle, 'ArrowLeft');
    expect(onSetAoe.mock.lastCall![0][0].x).toBeCloseTo(42.5);

    fireEvent.focus(handle);
    fireEvent.change(screen.getByLabelText('x%'), { target: { value: '80' } });
    expect(onSetAoe.mock.lastCall![0][0]).toMatchObject({ id: 'fire', x: 80 });
    fireEvent.change(screen.getByLabelText('y%'), { target: { value: '20' } });
    expect(onSetAoe.mock.lastCall![0][0]).toMatchObject({ id: 'fire', y: 20 });

    press(handle, 'Delete');
    expect(onSetAoe.mock.lastCall![0]).toEqual([]);
  });

  test("somebody else's template is out of reach for a player", () => {
    showMap({ aoe }, { isDm: false, canDmWrite: false, canDeclareAoe: true });
    expect(screen.getByTestId('map-aoe-shape-fire')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /circle template/ })).toBeNull();
  });
});

describe('the map tools without a mouse', () => {
  test('the number keys choose the tool', () => {
    showMap({ fog: FOG });
    for (const [key, tool] of [['2', 'measure'], ['3', 'ping'], ['4', 'reveal'], ['5', 'calibrate'], ['6', 'erase'], ['7', 'select'], ['1', 'move']] as const) {
      press(surface(), key);
      expect(pressed(tool), `key ${key}`).toBe('true');
    }
  });

  test('measuring starts in the middle, follows the arrows, reads out the distance, and can be dropped', () => {
    showMap();
    press(surface(), '2', 'Enter');
    expect(announce).toHaveBeenLastCalledWith(expect.stringMatching(/^Measurement started at map center/));
    press(surface(), 'ArrowRight', 'ArrowRight', 'Enter');
    expect(announce).toHaveBeenLastCalledWith(expect.stringMatching(/^2\.5 squares · \d+(\.\d+)? ft$/));
    expect(screen.queryByTestId('map-ruler-line')).toBeTruthy();
    press(surface(), 'Escape');
    expect(screen.queryByTestId('map-ruler-line')).toBeNull();
  });

  test('revealing starts in the middle and shows what the arrows marked out; Escape shows nothing', () => {
    const { onSetFog } = showMap({ fog: FOG });
    press(surface(), '4', 'Enter');
    expect(announce).toHaveBeenLastCalledWith(expect.stringMatching(/^Reveal rectangle started at map center/));
    press(surface(), 'ArrowRight', 'ArrowDown', 'Escape');
    expect(onSetFog).not.toHaveBeenCalled();

    press(surface(), 'Enter', 'ArrowRight', 'ArrowRight', 'ArrowDown', 'ArrowDown', 'Enter');
    expect(onSetFog).toHaveBeenCalledTimes(1);
    const rooms = revealedRooms(onSetFog.mock.calls[0]!);
    expect(rooms).toHaveLength(2);
    expect(rooms[0]).toEqual(FOG.revealed[0]);
    expect(announce).toHaveBeenLastCalledWith(expect.stringMatching(/^Revealed \d+ by \d+ percent/));
  });
});

describe('changing the fog', () => {
  const at = (x: number, y: number) => ({ pointerId: 1, isPrimary: true, button: 0, clientX: x * 10, clientY: y * 6 });

  test('a revealed room can be picked and removed, and that can be undone and done again', () => {
    const { onSetFog } = showMap({ fog: FOG });
    press(surface(), '7');
    fireEvent.pointerDown(surface(), at(20, 20));
    fireEvent.pointerUp(surface(), at(20, 20));
    expect(screen.getByTestId('map-fog-region-selected')).toBeTruthy();

    press(surface(), 'Delete');
    expect(revealedRooms(onSetFog.mock.lastCall!)).toEqual([]);
    expect(announce).toHaveBeenLastCalledWith('Fog region removed.');

    fireEvent.click(screen.getByTestId('map-fog-undo'));
    expect(revealedRooms(onSetFog.mock.lastCall!)).toEqual(FOG.revealed);
    fireEvent.keyDown(surface(), { key: 'Z', ctrlKey: true, shiftKey: true });
    expect(revealedRooms(onSetFog.mock.lastCall!)).toEqual([]);
    fireEvent.keyDown(surface(), { key: 'z', ctrlKey: true });
    expect(revealedRooms(onSetFog.mock.lastCall!)).toEqual(FOG.revealed);
  });

  test('erasing covers the part that was dragged over', () => {
    const { onSetFog } = showMap({ fog: FOG });
    press(surface(), '6');
    fireEvent.pointerDown(surface(), at(5, 5));
    fireEvent.pointerMove(surface(), at(40, 20));
    fireEvent.pointerUp(surface(), at(40, 20));
    const rooms = revealedRooms(onSetFog.mock.lastCall!);
    expect(rooms).toHaveLength(1);
    expect(rooms[0]!.y).toBeCloseTo(20);
    expect(rooms[0]!.y + rooms[0]!.h).toBeCloseTo(30);
  });

  test('a player is not offered the fog tools', () => {
    showMap({ fog: FOG }, { isDm: false, canDmWrite: false });
    for (const tool of ['reveal', 'erase', 'select']) expect(screen.queryByTestId(`map-tool-${tool}`)).toBeNull();
    expect(screen.queryByTestId('map-fog-undo')).toBeNull();
  });
});

describe('tokens that are not on the visible map', () => {
  const player = { isDm: false, canDmWrite: false, viewerUserId: '7', layout: 'vtt' } as const;

  test('a player can put their own unplaced token on the map in the full-screen fight', () => {
    const { onMoveToken } = showMap({ combatants: [combatant({ id: 502, name: 'Mira', tokenX: null, tokenY: null })] }, player);
    fireEvent.click(screen.getByTestId('map-token-unplaced-502'));
    expect(onMoveToken).toHaveBeenCalledWith(502, 50, 50);
  });

  test('a token under the fog is said to be there, with no way to move it and no place given', () => {
    showMap({ fog: FOG, combatants: [combatant({ id: 502, name: 'Mira', tokenX: null, tokenY: null, tokenHiddenByFog: true })] }, player);
    const note = screen.getByTestId('map-token-fog-hidden');
    expect(note.textContent).toMatch(/outside the revealed area.*Mira/i);
    expect(note.textContent).not.toMatch(/\d/);
    expect(within(note).queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('map-token-unplaced-502')).toBeNull();
    expect(screen.queryByTestId('map-token-502')).toBeNull();
  });
});
