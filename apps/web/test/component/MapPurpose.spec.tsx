/**
 * World maps, handouts and battle maps are three different things (issue #520). A panel that
 * saves one kind refuses the others, and revealing a handout warns that the raw file has no fog.
 */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { Attachment, EncounterWithCombatants, GeneratedMapPreview, MapSource } from '@campfire/schema';
import '../../src/i18n';
import { GetAMapPanel } from '../../src/components/GetAMapPanel';
import { HandoutsCard } from '../../src/features/dashboard/HandoutsCard';
import { RegionMap } from '../../src/features/dashboard/RegionMap';
import { BattleMap } from '../../src/features/encounters/map/BattleMap';
import { AsMember, campaign, installBrowserStubs, renderInApp, stubServer } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const preview: GeneratedMapPreview = {
  svg: '<svg xmlns="http://www.w3.org/2000/svg"/>',
  seed: 'seed-1',
  kind: 'dungeon',
  widthCells: 20,
  heightCells: 20,
  roomCount: 4,
  gridConfig: { gridSize: 5, gridScale: 5, gridUnit: 'ft', gridType: 'square' },
};

const watabou = MapSource.parse({
  id: 'watabou-one-page-dungeon',
  name: 'One Page Dungeon',
  kind: 'generator-external',
  description: 'Dungeons',
  url: 'https://maps.example/dungeon',
  license: 'free',
  attributionRequired: false,
  goodFor: [],
  importable: false,
});

const contest = MapSource.parse({ ...watabou, id: 'contest', name: 'Contest', kind: 'importable-collection', attributionRequired: true, importable: true });

function mapServer() {
  return stubServer({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1/maps/sources': () => [watabou, contest],
    'POST /campaigns/1/maps/generate/preview': () => preview,
  });
}

function choosePurpose(name: RegExp) {
  fireEvent.click(within(screen.getByTestId('map-purpose-picker')).getByRole('radio', { name }));
}

describe('getting a map for one purpose', () => {
  test('a generated map can only be used for what this panel saves', async () => {
    mapServer();
    const onGenerate = vi.fn(async () => {});
    renderInApp(<GetAMapPanel campaignId={1} surfacePurpose="encounter" onImported={vi.fn()} onGenerate={onGenerate} />);
    fireEvent.click(screen.getByTestId('generate-map-toggle'));
    const use = screen.getByTestId('generate-map-use');
    await waitFor(() => expect(use.hasAttribute('disabled')).toBe(false));

    choosePurpose(/^World map/);
    expect(use.hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('generate-map-route-required').textContent).toContain('world map on the Locations page');

    choosePurpose(/^Encounter battle map/);
    fireEvent.click(use);
    await waitFor(() => expect(onGenerate).toHaveBeenCalledWith(expect.objectContaining({ seed: 'seed-1' })));
  });

  test('files from outside are refused too while the purpose does not match', async () => {
    mapServer();
    renderInApp(<GetAMapPanel campaignId={1} surfacePurpose="world" onImported={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('get-a-map-toggle'));
    fireEvent.click(screen.getByTestId(`open-generator-${watabou.id}`));
    choosePurpose(/^Handout/);
    expect(screen.getByTestId(`generator-route-required-${watabou.id}`)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Import a downloaded map…' }));
    const form = within(screen.getByTestId('map-import-form'));
    fireEvent.change(form.getByPlaceholderText('The Sunken Abbey'), { target: { value: 'Abbey' } });
    fireEvent.change(form.getByPlaceholderText('Cartographer name'), { target: { value: 'Ann' } });
    fireEvent.change(form.getByLabelText(/file/i, { selector: 'input[type="file"]' }), {
      target: { files: [new File(['x'], 'abbey.png', { type: 'image/png' })] },
    });
    const importMap = form.getByRole('button', { name: 'Import map' });
    expect(importMap.hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('map-import-route-required')).toBeTruthy();
  });

  test('the dashboard map saves world maps, and a fight saves battle maps', async () => {
    mapServer();
    const world = renderInApp(
      <AsMember role="dm">
        <RegionMap campaignId={1} campaign={campaign()} locations={[]} onChange={vi.fn()} />
      </AsMember>,
    );
    fireEvent.click(await screen.findByTestId('generate-map-toggle'));
    expect(screen.getByText('This panel saves here.').closest('label')?.textContent).toMatch(/^World map/);
    world.unmount();

    renderInApp(
      <AsMember role="dm">
        <BattleMap
          encounter={EncounterWithCombatants.parse({
            id: 1,
            campaignId: 1,
            name: 'Ambush',
            combatants: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          })}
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
          onGenerateMap={vi.fn(async () => {})}
          ruleSystem={null}
        />
      </AsMember>,
    );
    fireEvent.click(await screen.findByTestId('generate-map-toggle'));
    expect(screen.getByText('This panel saves here.').closest('label')?.textContent).toMatch(/^Encounter battle map/);
  });
});

test('revealing a handout first warns that players get the raw file without fog', async () => {
  const handout = Attachment.parse({
    id: 8,
    campaignId: 1,
    uploaderUserId: '1',
    kind: 'map',
    filename: 'crypt.png',
    mime: 'image/png',
    size: 10,
    hidden: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const server = stubServer({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1/attachments': () => [handout],
  });
  renderInApp(
    <AsMember role="dm">
      <HandoutsCard campaignId={1} />
    </AsMember>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Reveal' }));

  const warning = await screen.findByTestId('handout-reveal-warning');
  expect(warning.textContent).toMatch(/raw image or PDF/);
  expect(warning.textContent).toMatch(/Encounter fog.*do not protect/s);
  expect(server.to('POST', '/attachments/8/reveal')).toHaveLength(0);

  fireEvent.click(screen.getByRole('button', { name: 'Reveal raw file' }));
  await waitFor(() => expect(server.to('POST', '/attachments/8/reveal')).toHaveLength(1));
});
