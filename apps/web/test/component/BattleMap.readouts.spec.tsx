/** What the battle map tells about distances, token sizes, fog and pings. */
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { EncounterWithCombatants } from '@campfire/schema';
import i18n from '../../src/i18n';
import { BattleMap, type BattleMapProps } from '../../src/features/encounters/map/BattleMap';
import { combatant, installBrowserStubs, refusal, renderInApp, stubServer } from './support/fight';

// jsdom lays nothing out: every element is 1000 x 600 px here, so 1% of the map is 10 px wide.
beforeAll(() => {
  installBrowserStubs();
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1000 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });
  HTMLElement.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 600);
  globalThis.DOMRect ??= class {
    constructor(public x: number, public y: number, public width: number, public height: number) {}
    get left() { return this.x; }
    get top() { return this.y; }
    get right() { return this.x + this.width; }
    get bottom() { return this.y + this.height; }
    toJSON() {}
  } as unknown as typeof DOMRect;
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

const ogre = combatant({ id: 501, name: 'Ogre', tokenX: 50, tokenY: 50 });

/** A map whose grid cells are 10% of its width (100 px) and stand for 5 ft. */
function fight(overrides: Record<string, unknown> = {}): EncounterWithCombatants {
  return EncounterWithCombatants.parse({
    id: 1,
    campaignId: 1,
    name: 'Ogre den',
    status: 'running',
    combatants: [ogre],
    mapAttachmentId: 42,
    gridSize: 10,
    gridScale: 5,
    gridUnit: 'ft',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

function renderMap(overrides: Partial<BattleMapProps> = {}) {
  stubServer({ 'GET /encounters/1/map/derivatives': () => refusal(404) });
  const props: BattleMapProps = {
    encounter: fight(),
    campaignId: 1,
    isDm: true,
    viewerUserId: '1',
    canDmWrite: true,
    busy: false,
    canMoveToken: () => true,
    onSetMap: vi.fn(),
    onMoveToken: vi.fn(),
    onUnplaceToken: vi.fn(),
    onSetGrid: vi.fn(),
    onSetFog: vi.fn(),
    onSetAoe: vi.fn(),
    onPing: vi.fn(),
    pings: [],
    onDismissPing: vi.fn(),
    onError: vi.fn(),
    ruleSystem: null,
    ...overrides,
  };
  return renderInApp(<BattleMap {...props} />);
}

const at = (clientX: number, clientY = 300) => ({ pointerId: 1, isPrimary: true, clientX, clientY });

function dragOgreTwoCells() {
  fireEvent.pointerDown(screen.getByTestId('map-token-501'), at(500));
  fireEvent.pointerMove(screen.getByTestId('battle-map-surface'), at(700));
}

describe('distances on the map', () => {
  test('dragging the acting token shows the distance and the movement left, and declares the move', () => {
    const onMoveFt = vi.fn();
    const acting = { ...ogre, turnState: { ...ogre.turnState, movementUsedFt: 25 } };
    renderMap({ encounter: fight({ combatants: [acting] }), currentTurnCombatantId: 501, currentTurnMovementMaxFt: 30, onMoveFt });
    dragOgreTwoCells();
    expect(screen.getByTestId('map-drag-distance-readout').textContent).toMatch(/2\.0 sq · 10 ft/);
    expect(screen.getByTestId('map-drag-distance-budget').textContent).toMatch(/used 35 of 30 ft.*over speed/);

    fireEvent.pointerUp(screen.getByTestId('battle-map-surface'), at(700));
    expect(onMoveFt).toHaveBeenCalledWith(501, 10);
  });

  test('dragging any other token shows no movement and declares none', () => {
    const onMoveFt = vi.fn();
    renderMap({ currentTurnCombatantId: 999, currentTurnMovementMaxFt: 30, onMoveFt });
    dragOgreTwoCells();
    expect(screen.getByTestId('map-drag-distance-readout')).toBeTruthy();
    expect(screen.queryByTestId('map-drag-distance-budget')).toBeNull();
    fireEvent.pointerUp(screen.getByTestId('battle-map-surface'), at(700));
    expect(onMoveFt).not.toHaveBeenCalled();
  });

  test.each([
    ['square', /2\.0 sq · 10 ft/],
    ['hex', /2\.0 hex · 10 ft/],
  ])('measuring on a %s grid uses that grid\'s words', (gridType, readout) => {
    renderMap({ encounter: fight({ gridType }) });
    fireEvent.click(screen.getByTestId('map-tool-measure'));
    fireEvent.pointerDown(screen.getByTestId('battle-map-surface'), at(200));
    fireEvent.pointerMove(screen.getByTestId('battle-map-surface'), at(400));
    expect(screen.getByTestId('map-ruler-line')).toBeTruthy();
    expect(screen.getByText(readout)).toBeTruthy();
  });
});

test('a token grows with the grid cells and with the size of the creature', () => {
  const width = () => (screen.getByTestId('map-token-501').firstElementChild as HTMLElement).style.width;
  renderMap();
  expect(width()).toBe('100px');
  cleanup();
  renderMap({ encounter: fight({ combatants: [{ ...ogre, tokenSize: 'large' }] }) });
  expect(width()).toBe('200px');
  cleanup();
  renderMap({ encounter: fight({ gridSize: 5 }) });
  expect(width()).toBe('50px');
});

test('the DM reads what players see through the fog, and that handouts have none', () => {
  const hidden = { ...ogre, id: 502, tokenX: null, tokenY: null, tokenHiddenByFog: true };
  renderMap({ encounter: fight({ combatants: [ogre, hidden], fog: { enabled: true, revealed: [{ x: 0, y: 0, w: 10, h: 10 }] } }) });
  expect(screen.getByTestId('map-player-preview-note').textContent).toMatch(/player-safe fog projection/);
  fireEvent.click(screen.getByTitle('Grid & fog settings'));
  const preview = screen.getByTestId('map-fog-player-preview').textContent;
  expect(preview).toMatch(/1 revealed fog region; 1 token currently stay hidden by fog/);
  expect(preview).toMatch(/Handout reveal is different/);
});

test('the ping log is one Arabic sentence, also for a ping without a sender', async () => {
  await i18n.changeLanguage('ar');
  const ping = { x: 10, y: 10, color: null };
  renderMap({
    pings: [
      { ...ping, key: 1, senderName: 'زارا', label: 'خطر' },
      { ...ping, key: 2, senderName: null, label: null },
    ],
  });
  const log = screen.getAllByRole('button', { name: 'إخفاء الإشارة' }).map((dismiss) => dismiss.parentElement?.textContent ?? '');
  expect(log).toHaveLength(2);
  for (const line of log) {
    expect(line).toMatch(/[\u0600-\u06FF]/);
    expect(line).not.toMatch(/[A-Za-z]/);
  }
  expect(log.some((line) => line.includes('زارا') && line.includes('خطر'))).toBe(true);
});
