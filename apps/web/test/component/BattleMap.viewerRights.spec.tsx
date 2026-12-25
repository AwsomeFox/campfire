/**
 * What the battle map shows and allows each viewer: area templates under fog, who may move
 * them, token details, undo after placing tokens, and the smaller copies of the picture.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  AoeTemplate,
  Combatant,
  EncounterWithCombatants,
  type AttachmentDerivativeManifest,
} from '@campfire/schema';
import '../../src/i18n';

const { getMock, postMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(async (_path: string): Promise<unknown> => ({})),
}));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get: getMock, post: postMock } };
});

import { BattleMap, type BattleMapProps } from '../../src/features/encounters/map/BattleMap';

const NOW = '2026-01-01T00:00:00.000Z';
const template = (id: string, extra: Partial<AoeTemplate>) =>
  AoeTemplate.parse({ id, shape: 'circle', x: 50, y: 50, sizeFt: 10, ...extra });
const encounterWith = (extra: Partial<EncounterWithCombatants>) =>
  EncounterWithCombatants.parse({
    id: 1,
    campaignId: 7,
    name: 'Goblin ambush',
    mapAttachmentId: 42,
    gridSize: 10,
    gridScale: 5,
    combatants: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  });

/** `me` is a player; pass `asDm` for the DM. */
function mapFor(overrides: Partial<BattleMapProps>): BattleMapProps {
  return {
    encounter: encounterWith({}),
    campaignId: 7,
    isDm: false,
    viewerUserId: 'me',
    canDmWrite: false,
    canDeclareAoe: true,
    busy: false,
    canMoveToken: () => false,
    onSetMap: vi.fn(),
    onMoveToken: vi.fn(),
    onUnplaceToken: vi.fn(),
    onSetGrid: vi.fn(),
    onSetFog: vi.fn(),
    onSetAoe: vi.fn(),
    onDeclareAoe: vi.fn(),
    onUpdateAoe: vi.fn(),
    onRemoveAoe: vi.fn(),
    onPing: vi.fn(),
    pings: [],
    onDismissPing: vi.fn(),
    onError: vi.fn(),
    ruleSystem: null,
    ...overrides,
  };
}
const asDm: Partial<BattleMapProps> = { isDm: true, canDmWrite: true };

/** The smaller copies of the map picture, as the server lists them. */
const manifest = (extra: Partial<AttachmentDerivativeManifest> = {}): AttachmentDerivativeManifest => ({
  attachmentId: 42,
  status: 'ready',
  stale: false,
  derivatives: [
    { variant: 'thumb', state: 'ready', width: 512, height: 512, bytes: 1, format: 'image/png', attempts: 1, lastError: '', stale: false },
  ],
  ...extra,
});
const serve = (answer: AttachmentDerivativeManifest) =>
  getMock.mockImplementation(async (path: string) => (path.endsWith('/derivatives') ? answer : []));

function openMap(overrides: Partial<BattleMapProps>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (props: BattleMapProps) => (
    <QueryClientProvider client={client}>
      <BattleMap {...props} />
    </QueryClientProvider>
  );
  let props = mapFor(overrides);
  const view = render(tree(props));
  // Nothing is drawn on the map before the picture's own size is known.
  fireEvent.load(screen.getByAltText('Battle map'));
  return {
    props,
    change: (next: Partial<BattleMapProps>) => {
      props = { ...props, ...next };
      view.rerender(tree(props));
    },
  };
}

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  // jsdom does no layout: give the map surface and the picture a size.
  serve(manifest({ derivatives: [] }));
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(1000);
  vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(1000);
  vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(1000);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  postMock.mockReset().mockResolvedValue(manifest({ derivatives: [] }));
  localStorage.clear();
});

describe('area templates', () => {
  const aoe = [
    template('dark', { x: 10, y: 10 }),
    template('lit', { x: 80, y: 80 }),
    template('mine', { x: 10, y: 20, declaredByUserId: 'me' }),
    template('theirs', { x: 80, y: 70, declaredByUserId: 'other' }),
  ];
  const underFog = encounterWith({ aoe, fog: { enabled: true, revealed: [{ id: 'r', x: 60, y: 60, w: 40, h: 40 }] } });
  const drawn = () => aoe.map(({ id }) => id).filter((id) => screen.queryByTestId(`map-aoe-shape-${id}`));
  const movable = () => aoe.map(({ id }) => id).filter((id) => screen.queryByTestId(`map-aoe-${id}`));

  test('a player is not drawn a template that lies under fog, unless it is their own', () => {
    openMap({ encounter: underFog });
    expect(drawn()).toEqual(['lit', 'mine', 'theirs']);
  });

  test('the DM is drawn all of them', () => {
    openMap({ ...asDm, encounter: underFog });
    expect(drawn()).toEqual(['dark', 'lit', 'mine', 'theirs']);
  });

  test('a player can take hold of their own templates only, the DM of all', () => {
    const player = openMap({ encounter: underFog });
    expect(movable()).toEqual(['mine']);
    player.change(asDm);
    expect(movable()).toEqual(['dark', 'lit', 'mine', 'theirs']);
  });

  test('a player adds, moves and removes one template; the whole list is never theirs to send', async () => {
    const { props } = openMap({ encounter: underFog });
    fireEvent.click(screen.getByTitle('Add a cone'));
    fireEvent.keyDown(screen.getByTestId('map-aoe-mine'), { key: 'ArrowRight' });
    await waitFor(() => expect(props.onUpdateAoe).toHaveBeenCalledWith('mine', { x: 25, y: 25 }));
    fireEvent.keyDown(screen.getByTestId('map-aoe-mine'), { key: 'Delete' });

    expect(props.onDeclareAoe).toHaveBeenCalledWith(expect.objectContaining({ shape: 'cone' }));
    // Whose template it is, only the server says.
    expect(vi.mocked(props.onDeclareAoe!).mock.calls[0]![0]).not.toHaveProperty('declaredByUserId');
    expect(props.onRemoveAoe).toHaveBeenCalledWith('mine');
    expect(props.onSetAoe).not.toHaveBeenCalled();
  });

  describe('typing a position', () => {
    const at = (x: number) => encounterWith({ aoe: [template('mine', { x, declaredByUserId: 'me' })] });
    const field = () => screen.getByLabelText('x%') as HTMLInputElement;

    test('what you type is not overwritten by a move from elsewhere, and is sent when you leave the field', async () => {
      const map = openMap({ encounter: at(50) });
      fireEvent.focus(screen.getByTestId('map-aoe-mine'));
      fireEvent.focus(field());
      fireEvent.change(field(), { target: { value: '7' } });
      map.change({ encounter: at(60) });
      expect(field().value).toBe('7');

      fireEvent.blur(field());
      await waitFor(() => expect(map.props.onUpdateAoe).toHaveBeenCalledWith('mine', { x: 7 }));
    });

    test('when you are not typing, the field follows the template', () => {
      const map = openMap({ encounter: at(50) });
      fireEvent.focus(screen.getByTestId('map-aoe-mine'));
      expect(field().value).toBe('50');
      map.change({ encounter: at(60) });
      expect(field().value).toBe('60');
    });

    test('a refused position falls back to where the template really is', async () => {
      openMap({ encounter: at(50), onUpdateAoe: vi.fn(async () => Promise.reject(new Error('no'))) });
      fireEvent.focus(screen.getByTestId('map-aoe-mine'));
      fireEvent.focus(field());
      fireEvent.change(field(), { target: { value: '7' } });
      fireEvent.blur(field());
      await waitFor(() => expect(field().value).toBe('50'));
    });
  });
});

test('the saved amount of token detail applies even if the page learns only later that you are the DM', () => {
  localStorage.setItem('cf.encounters.tokenDetail', 'minimal');
  const wizard = Combatant.parse({ id: 2, encounterId: 1, kind: 'monster', name: 'Wizard', hpCurrent: 5, hpMax: 10, tokenX: 50, tokenY: 50 });
  wizard.turnState = { ...wizard.turnState, concentration: 'Haste' };
  const map = openMap({ encounter: encounterWith({ combatants: [wizard] }) });
  // The setting is the DM's own; everybody else sees all details.
  expect(screen.queryByTestId('map-token-concentration-2')).toBeTruthy();

  map.change(asDm);
  expect((screen.getByTestId('map-token-detail-mode') as HTMLSelectElement).value).toBe('minimal');
  expect(screen.queryByTestId('map-token-concentration-2')).toBeNull();
  expect(screen.queryByTestId('map-token-hp-arc-2')).toBeTruthy();
});

describe('undo after placing all tokens', () => {
  const unplaced = encounterWith({ combatants: [Combatant.parse({ id: 2, encounterId: 1, kind: 'monster', name: 'Wolf' })] });
  const placeAll = () => act(async () => fireEvent.click(screen.getByTestId('map-token-place-all')));

  test('is offered, and leaves again when a newer undo takes its place', async () => {
    const map = openMap({ ...asDm, encounter: unplaced, onBatchTokens: vi.fn(async () => ({ undoToken: 'batch-1' })), dismissTokenUndoNonce: 0 });
    await placeAll();
    expect(screen.getByTestId('undo-snackbar')).toBeTruthy();
    map.change({ dismissTokenUndoNonce: 1 });
    expect(screen.queryByTestId('undo-snackbar')).toBeNull();
  });

  test('is not offered when the page says the fight is gone', async () => {
    const onBeginTokenBatchUndo = vi.fn(() => false);
    openMap({ ...asDm, encounter: unplaced, onBatchTokens: vi.fn(async () => ({ undoToken: 'batch-1' })), onBeginTokenBatchUndo });
    await placeAll();
    expect(onBeginTokenBatchUndo).toHaveBeenCalled();
    expect(screen.queryByTestId('undo-snackbar')).toBeNull();
  });
});

describe('smaller copies of the picture (issue #604)', () => {
  test('the browser may choose one, and a player reaches it only through the fight', async () => {
    serve(manifest());
    openMap({});
    const picture = screen.getByAltText('Battle map') as HTMLImageElement;
    await waitFor(() => expect(picture.srcset).toMatch(/^\/api\/v1\/encounters\/1\/map\?.*size=thumb 512w$/));
    expect(picture.sizes).toBe('100vw');
    expect(getMock).toHaveBeenCalledWith('/api/v1/encounters/1/map/derivatives');
    expect(screen.queryByTestId('battle-map-derivative-status')).toBeNull();
  });

  test('an outdated copy is marked for everybody; only the DM can have it made again', async () => {
    serve(manifest({ stale: true }));
    const map = openMap({});
    const status = await screen.findByTestId('battle-map-derivative-status');
    expect(status.querySelector('button')).toBeNull();

    map.change(asDm);
    fireEvent.click(await waitFor(() => screen.getByTestId('battle-map-derivative-status').querySelector('button')!));
    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/api/v1/attachments/42/derivatives/retry', {}));
  });
});
