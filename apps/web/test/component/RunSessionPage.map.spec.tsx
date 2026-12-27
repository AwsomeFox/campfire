/**
 * What the fight page does for its map: what each action on the map sends, what is shown when
 * the server refuses, and what stays on the page from one fight to the next. The map itself has
 * its own specs, so these call what the page hands to it.
 */
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { AoeTemplate, FogState, GenerateMapParams, type MapObjectCreate } from '@campfire/schema';
import '../../src/i18n';
import { BattleMap, type BattleMapProps } from '../../src/features/encounters/map/BattleMap';
import { pingIdentityColor } from '../../src/features/encounters/tokenIdentity';
import { installBrowserStubs, refusal, turnWorkspace } from './support/fight';
import { fight, openFight as openPage } from './support/fightPage';
import { liveStream } from './support/liveStream';
import { watchRenders } from './support/watchRenders';

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));

vi.setConfig({ testTimeout: 20_000 });

let rendered: ReturnType<typeof watchRenders<BattleMapProps>>;
const map = () => rendered.lastProps();
/** Does something on the map and lets the page finish with it. */
const onMap = (doIt: (props: BattleMapProps) => unknown) => act(async () => { await doIt(map()); });

beforeAll(installBrowserStubs);
beforeEach(() => {
  localStorage.clear();
  rendered = watchRenders<BattleMapProps>(BattleMap);
});
afterEach(() => {
  rendered.stop();
  cleanup();
  vi.unstubAllGlobals();
});

/** Opens the page; the pictures of the maps have no smaller versions. */
const openFight = (options: Parameters<typeof openPage>[0] = {}) =>
  openPage({ ...options, routes: { 'GET /encounters/1/map/derivatives': () => refusal(404), ...options.routes } });

const no = () => refusal(400, { message: 'The server said no' });
const errorShown = () => screen.queryAllByText('The server said no').length > 0;
const goToTheOtherFight = async () => {
  fireEvent.click(screen.getByText('Go to the other fight'));
  await screen.findAllByText('Second fight');
};
const otherFight = {
  'GET /encounters/2': () => fight({ id: 2, name: 'Second fight' }),
  'GET /encounters/2/turn': () => turnWorkspace(),
  'GET /encounters/2/difficulty': () => refusal(404),
  'POST /encounters/2/presence': () => ({ members: [] }),
};

describe('changes to the map of a fight', () => {
  const PATCH = '/encounters/1';
  const saved = (updatedAt: string, overrides = {}) => fight({ updatedAt, ...overrides });

  test('wait for each other, and each builds on the version that the one before it made', async () => {
    let first = () => {};
    const { server } = await openFight();
    server.routes[`PATCH ${PATCH}`] = async ({ body }) => {
      if ((body as { gridSnap?: boolean }).gridSnap === undefined) return saved('2026-01-01T00:00:03.000Z', { gridSnap: true, gridOpacity: 0.5 });
      await new Promise<void>((done) => { first = done; });
      return saved('2026-01-01T00:00:02.000Z', { gridSnap: true });
    };
    act(() => { map().onSetGrid({ gridSnap: true }); });
    act(() => { map().onSetGrid({ gridOpacity: 0.5 }); });
    await waitFor(() => expect(server.to('PATCH', PATCH)).toHaveLength(1));
    expect(map()).toMatchObject({ busy: true, encounter: { gridSnap: true, gridOpacity: 0.5 } });

    await act(async () => first());
    await waitFor(() => expect(server.to('PATCH', PATCH)).toHaveLength(2));
    expect(server.to('PATCH', PATCH).map((r) => r.body)).toEqual([
      { gridSnap: true, expectedUpdatedAt: '2026-01-01T00:00:00.000Z' },
      { gridOpacity: 0.5, expectedUpdatedAt: '2026-01-01T00:00:02.000Z' },
    ]);
    await waitFor(() => expect(map().busy).toBe(false));
  });

  test('stay on the map while they are being saved, also when the fight is read again', async () => {
    let stored = fight();
    const { server } = await openFight({ routes: {
      [`GET ${PATCH}`]: () => stored,
      [`PATCH ${PATCH}`]: () => new Promise(() => {}),
    } });
    act(() => { map().onSetGrid({ gridSnap: true }); });
    await waitFor(() => expect(server.to('PATCH', PATCH)).toHaveLength(1));

    // Another device changes something else. The server does not know of the grid yet.
    stored = saved('2026-01-01T00:00:02.000Z', { gridSnap: false, gridOpacity: 0.5 });
    await liveStream.send({ type: 'encounter.updated', encounterId: 1 });
    await waitFor(() => expect(map().encounter.gridOpacity).toBe(0.5));
    expect(map().encounter.gridSnap).toBe(true);
  });

  test.each([
    ['refused', no, /The server said no/],
    ['too late, because another device was first', () => refusal(409, { code: 'STALE_WRITE', message: 'stale' }), /Another device saved a newer encounter version/],
  ])('are taken back when the answer is: %s', async (_name, answer, message) => {
    await openFight({ routes: { [`PATCH ${PATCH}`]: answer } });
    await onMap((props) => props.onSetFog(FogState.parse({ enabled: true, revealed: [] })));
    expect((await screen.findAllByText(message)).length).toBeGreaterThan(0);
    await waitFor(() => expect(map()).toMatchObject({ pendingFog: undefined, encounter: { fog: null } }));
  });

  test('the same change twice in a row is sent once', async () => {
    let answer = () => {};
    const { server } = await openFight({
      routes: { [`PATCH ${PATCH}`]: async () => { await new Promise<void>((done) => { answer = done; }); return fight(); } },
    });
    act(() => { map().onSetMap(5, 'reset'); });
    act(() => { map().onSetMap(5, 'reset'); });
    await waitFor(() => expect(server.to('PATCH', PATCH)).toHaveLength(1));
    await act(async () => answer());
    await waitFor(() => expect(map().busy).toBe(false));
    expect(server.to('PATCH', PATCH).map((r) => r.body)).toEqual([
      { mapAttachmentId: 5, mapAlignment: 'reset', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' },
    ]);
  });

  test('a grid without a scale gets the usual one from the DM, and nothing from a player', async () => {
    const noScale = fight({ gridSize: 40, mapAttachmentId: 5 });
    const asPlayer = await openFight({ role: 'player', encounter: noScale });
    await act(async () => {});
    expect(asPlayer.server.to('PATCH', PATCH)).toHaveLength(0);
    cleanup();

    let stored = noScale;
    const { server } = await openFight({ routes: {
      [`GET ${PATCH}`]: () => stored,
      [`PATCH ${PATCH}`]: () => { stored = fight({ gridSize: 40, mapAttachmentId: 5, gridScale: 5, gridUnit: 'ft' }); return stored; },
    } });
    await waitFor(() => expect(server.to('PATCH', PATCH)).toHaveLength(1));
    expect(server.to('PATCH', PATCH)[0].body).toMatchObject({ gridScale: 5, gridUnit: 'ft' });
  });
});

describe('what comes next after a new map', () => {
  test.each<[string, (props: BattleMapProps) => unknown, string]>([
    ['made', (props) => props.onGenerateMap!(GenerateMapParams.parse({ kind: 'dungeon' })), 'POST /encounters/1/generate-map'],
    ['imported', (props) => props.onImportMap!(5), 'PATCH /encounters/1'],
  ])('is said once it was %s, until it is closed or another fight opens', async (_name, add, request) => {
    const { server } = await openFight({ routes: otherFight });
    // Once both fights are in memory, the page goes from one to the other without a pause.
    await goToTheOtherFight();
    await waitFor(() => expect(map().encounter.id).toBe(2));
    fireEvent.click(screen.getByText('Back to the first fight'));
    await waitFor(() => expect(map()).toMatchObject({ showGuidance: false, encounter: { id: 1 } }));

    await onMap(add);
    const [method, path] = request.split(' ');
    await waitFor(() => expect(server.to(method, path)).toHaveLength(1));
    await waitFor(() => expect(map().showGuidance).toBe(true));
    await onMap((props) => props.onDismissGuidance!());
    expect(map().showGuidance).toBe(false);

    await onMap(add);
    await waitFor(() => expect(map().showGuidance).toBe(true));
    await goToTheOtherFight();
    await waitFor(() => expect(map()).toMatchObject({ showGuidance: false, encounter: { id: 2 } }));
  });

  test('is also said when the DM left for a moment and came back before the map was ready', async () => {
    let ready = () => {};
    const { server } = await openFight({ routes: {
      ...otherFight,
      'POST /encounters/1/generate-map': async () => { await new Promise<void>((done) => { ready = done; }); return {}; },
    } });
    act(() => { void map().onGenerateMap!(GenerateMapParams.parse({ kind: 'dungeon' })); });
    await waitFor(() => expect(server.to('POST', '/encounters/1/generate-map')).toHaveLength(1));
    // The other fight is not in memory yet, so the page takes the map down while it loads.
    await goToTheOtherFight();
    fireEvent.click(screen.getByText('Back to the first fight'));
    await waitFor(() => expect(map()).toMatchObject({ showGuidance: false, encounter: { id: 1 } }));

    await act(async () => ready());
    await waitFor(() => expect(map().showGuidance).toBe(true));
  });

  test('is not said when no map could be made', async () => {
    await openFight({ routes: { 'POST /encounters/1/generate-map': no } });
    await expect(act(() => map().onGenerateMap!(GenerateMapParams.parse({ kind: 'dungeon' })))).rejects.toThrow('The server said no');
    expect(map().showGuidance).toBe(false);
  });
});

describe('area templates', () => {
  const template = (id: string, declaredByUserId?: string) =>
    AoeTemplate.parse({ id, shape: 'circle', x: 25, y: 25, sizeFt: 10, declaredByUserId });
  const TEMPLATES = '/encounters/1/aoe-templates';

  test('a new one is sent, one can be removed, and a refusal is shown', async () => {
    const { server } = await openFight();
    const { declaredByUserId: _by, ...mine } = template('mine');
    await onMap((props) => props.onDeclareAoe!(mine));
    expect(server.to('POST', TEMPLATES)[0].body).toEqual(mine);
    await onMap((props) => props.onRemoveAoe!('a/b'));
    expect(server.to('DELETE', `${TEMPLATES}/a%2Fb`)).toHaveLength(1);
    expect(errorShown()).toBe(false);

    server.routes[`POST ${TEMPLATES}`] = no;
    await onMap((props) => props.onDeclareAoe!(mine));
    await waitFor(() => expect(errorShown()).toBe(true));
  });

  test('the DM can clear those of the players; the own ones stay, and one refusal does not stop the rest', async () => {
    const encounter = fight({ aoe: [template('dm'), template('one', '2'), template('two', '3')] });
    const { server } = await openFight({ encounter, routes: { [`DELETE ${TEMPLATES}/one`]: no } });
    await onMap((props) => props.onClearPlayerAoe!());
    await waitFor(() => expect(errorShown()).toBe(true));
    expect(server.sent.filter((r) => r.method === 'DELETE').map((r) => r.path)).toEqual([`${TEMPLATES}/one`, `${TEMPLATES}/two`]);
  });
});

describe('tokens', () => {
  const placements = [{ combatantId: 101, x: 10, y: 20 }];
  const PREVIEW = '/encounters/1/token-batches/preview';
  const APPLY = '/encounters/1/token-batches/apply';
  const UNDO = '/encounters/1/token-batches/undo';
  /** Places the tokens; null when it failed. */
  const place = async () => {
    let result: { undoToken: string } | null = null;
    await onMap(async (props) => { result = await props.onBatchTokens!(placements, 1.5).catch(() => null); });
    return result;
  };
  const keys = (sent: { body: unknown }[]) => sent.map((r) => r.body as Record<string, string>);

  test('one token is moved, taken off the map, and given a size', async () => {
    const { server } = await openFight();
    await onMap((props) => props.onMoveToken(101, 30, 40));
    await onMap((props) => props.onUnplaceToken(101));
    await onMap((props) => props.onSetTokenSize!(101, 'large'));
    await onMap((props) => props.onMoveFt!(11, 15));
    expect(server.to('PATCH', '/encounters/1/combatants/101').map((r) => r.body)).toEqual([
      { tokenX: 30, tokenY: 40 }, { tokenX: null, tokenY: null }, { tokenSize: 'large' },
    ]);
    expect(server.to('POST', '/encounters/1/combatants/11/turn-state').map((r) => r.body)).toEqual([{ moveFt: 15 }]);
  });

  test('placing several again after a lost answer repeats the same request; after a clear no it starts anew', async () => {
    let previews = 0;
    const { server } = await openFight({ routes: {
      [`POST ${PREVIEW}`]: () => ({ previewToken: `preview-${++previews}` }),
      [`POST ${APPLY}`]: () => { throw new TypeError('connection lost'); },
    } });
    expect(await place()).toBeNull();
    server.routes[`POST ${APPLY}`] = no;
    expect(await place()).toBeNull();
    server.routes[`POST ${APPLY}`] = () => ({ undoToken: 'undo' });
    expect(await place()).toEqual({ undoToken: 'undo' });

    expect(server.to('POST', PREVIEW).map((r) => r.body)).toEqual([{ placements, mapAspect: 1.5 }, { placements, mapAspect: 1.5 }]);
    const [lost, refused, saved] = keys(server.to('POST', APPLY));
    expect(refused).toEqual(lost);
    expect(saved.previewToken).toBe('preview-2');
    expect(saved.idempotencyKey).not.toBe(lost.idempotencyKey);
  });

  test('an undo that is tried again uses the same key', async () => {
    const { server } = await openFight({ routes: { [`POST ${UNDO}`]: no } });
    const undo = () => onMap((props) => props.onUndoTokenBatch!('undo').catch(() => {}));
    await undo();
    server.routes[`POST ${UNDO}`] = () => ({});
    await undo();
    await undo();
    const [first, second, third] = keys(server.to('POST', UNDO));
    expect(first).toEqual({ undoToken: 'undo', idempotencyKey: expect.any(String) });
    expect(second).toEqual(first);
    expect(third.idempotencyKey).not.toBe(first.idempotencyKey);
  });
});

describe('pings', () => {
  test('one is sent in the colour of the person; a refusal is shown', async () => {
    const { server } = await openFight({ role: 'player', encounter: fight({ mapAttachmentId: 5 }) });
    await onMap((props) => props.onPing(10, 20));
    await onMap((props) => props.onPing(10, 20, 'Danger'));
    const ping = { x: 10, y: 20, color: pingIdentityColor('2'), label: null, senderId: null, senderName: null };
    expect(server.to('POST', '/encounters/1/ping').map((r) => r.body)).toEqual([ping, { ...ping, label: 'Danger' }]);

    server.routes['POST /encounters/1/ping'] = no;
    await onMap((props) => props.onPing(10, 20));
    await waitFor(() => expect(errorShown()).toBe(true));
  });

  test('the last ten are kept, and one can be closed', async () => {
    await openFight();
    for (let x = 1; x <= 11; x += 1) await liveStream.send({ type: 'encounter.ping', encounterId: 1, ping: { x, y: 2, senderName: 'Mira' } });
    expect(map().pings.map((ping) => ping.x)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    await onMap((props) => props.onDismissPing(props.pings[0].key));
    expect(map().pings).toHaveLength(9);
  });
});

test('a set piece is placed once for each time it was chosen; a refusal is shown', async () => {
  const { server } = await openFight();
  const piece: MapObjectCreate = { iconSlug: 'chest', label: 'Chest', x: 10, y: 20, dmOnly: false } as MapObjectCreate;
  const arm = { iconSlug: 'chest', label: 'Chest', dmOnly: false };
  await onMap((props) => props.onMapObjectPlacementArmChange!(arm));
  expect(map().mapObjectPlacementArm).toEqual(arm);
  await onMap((props) => props.onPlaceMapObject!(piece));
  expect(map().mapObjectPlacementArm).toBeNull();
  expect(server.to('POST', '/encounters/1/map-objects').map((r) => r.body)).toEqual([piece]);

  server.routes['PATCH /encounters/1/map-objects/chest-1'] = no;
  await onMap((props) => props.onUpdateMapObject!('chest-1', { x: 50 }));
  await waitFor(() => expect(errorShown()).toBe(true));
});

test.each([
  ['the DM of a running fight', 'dm', 'running', true, true],
  ['the DM after the fight', 'dm', 'ended', false, false],
  ['a player', 'player', 'running', false, true],
] as const)('%s gets only the map actions that are theirs', async (_name, role, status, edits, declares) => {
  await openFight({ role, encounter: fight({ status, mapAttachmentId: 5 }) });
  const onlyForChanges = ['onClearPlayerAoe', 'onPlaceMapObject', 'onUpdateMapObject', 'onMapObjectPlacementArmChange', 'onGenerateMap', 'onImportMap'] as const;
  expect(onlyForChanges.filter((name) => map()[name] !== undefined)).toEqual(edits ? onlyForChanges : []);
  expect(map()).toMatchObject({ canDmWrite: edits, canDeclareAoe: declares });
  await liveStream.status('reconnecting');
  await waitFor(() => expect(map().canDeclareAoe).toBe(false));
});
