/** The battle map and its tools, read in Arabic. Almost all of it used to stay English. */
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { AoeTemplate, EncounterWithCombatants } from '@campfire/schema';
import i18n from '../../src/i18n';
import { ApplyDamageBar, BattleMap, type BattleMapProps } from '../../src/features/encounters/map/BattleMap';
import { combatant, installBrowserStubs, refusal, renderInApp, stubServer } from './support/fight';

// jsdom lays nothing out: every element is 1000 x 600 px here.
beforeAll(() => {
  installBrowserStubs();
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1000 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });
  HTMLElement.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600, toJSON() {} }) as DOMRect;
});
beforeEach(async () => { await i18n.changeLanguage('ar'); });
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

/** Every text, hint and name that still holds an English word; names of combatants, keys and units are none. */
function englishTexts(): string[] {
  const texts = [...document.body.querySelectorAll('*:not(style)')].flatMap((el) => [
    ...[...el.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? ''),
    ...['aria-label', 'placeholder', 'title', 'alt'].map((name) => el.getAttribute(name) ?? ''),
  ]);
  const names = /\u2068[^\u2069]*\u2069|Ogre|Aria|OG|\bAR\b|\bft\b|Enter|Space|Shift|Escape|Esc|Delete|Backspace|Ctrl|Command|Tab|Alt/g;
  return [...new Set(texts.filter((text) => /[A-Za-z]{2,}/.test(text.replace(names, ''))))];
}

const ogre = combatant({ id: 501, name: 'Ogre', kind: 'monster', tokenX: 50, tokenY: 50, tokenSize: 'large' });
const aria = combatant({ id: 502, name: 'Aria', kind: 'character', tokenX: null, tokenY: null });
const lost = combatant({ id: 503, name: 'Ogre', tokenX: null, tokenY: null, tokenHiddenByFog: true });
const aoe = (['circle', 'cone', 'line'] as const).map((shape) =>
  AoeTemplate.parse({ id: shape, shape, x: 50, y: 50, sizeFt: 20, angleDeg: 90 }));
const fight = (overrides: Record<string, unknown> = {}) => EncounterWithCombatants.parse({
  id: 1, campaignId: 1, name: 'Ogre', status: 'running', combatants: [ogre, aria, lost], mapAttachmentId: 42,
  gridSize: 10, gridScale: 5, gridUnit: 'ft', gridType: 'hex', aoe,
  fog: { enabled: true, revealed: [{ id: 'r', x: 0, y: 0, w: 10, h: 10 }] },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
});

function openMap(overrides: Partial<BattleMapProps> = {}) {
  stubServer({
    'GET /encounters/1/map/derivatives': () => refusal(404),
    'GET /campaigns/1/encounters/token-formations': () => [{ id: 1, name: 'Ogre', layoutJson: '[]' }],
  });
  const onError = vi.fn();
  renderInApp(
    <BattleMap
      encounter={fight()} campaignId={1} isDm viewerUserId="1" canDmWrite canDeclareAoe busy={false} canMoveToken={() => true}
      onSetMap={vi.fn()} onMoveToken={vi.fn()} onUnplaceToken={vi.fn()} onSetTokenSize={vi.fn()} onSetGrid={vi.fn()}
      onSetFog={vi.fn()} onSetAoe={vi.fn()} onPing={vi.fn()} onDismissPing={vi.fn()} onError={onError}
      onBatchTokens={vi.fn()} pings={[]} ruleSystem={null} showGuidance {...overrides}
    />,
  );
  return onError;
}

describe.each(['card', 'vtt'] as const)('the map of the DM, laid out as %s', (layout) => {
  test('every tool with its settings and its help', () => {
    openMap({ layout });
    expect(englishTexts()).toEqual([]);
    for (const tool of ['token-select', 'measure', 'reveal', 'erase', 'select', 'calibrate', 'ping', 'move']) {
      const button = screen.queryByTestId(`map-tool-${tool}`);
      if (!button) continue;
      fireEvent.click(button);
      fireEvent.keyDown(screen.getByTestId('battle-map-surface'), { key: 'Enter' });
      expect(englishTexts()).toEqual([]);
    }
    fireEvent.click(screen.getByTitle('إعدادات الشبكة والضباب'));
    expect(screen.getByTestId('map-fog-player-preview').textContent).toContain('منطقة مكشوفة واحدة');
    fireEvent.focus(screen.getByTestId('map-token-501'));
    fireEvent.focus(screen.getByTestId('map-aoe-cone'));
    expect(englishTexts()).toEqual([]);
    for (const panel of ['map-setup-toggle', 'map-selection-toggle']) {
      const toggle = screen.queryByTestId(panel);
      if (toggle) fireEvent.click(toggle);
      expect(englishTexts()).toEqual([]);
    }
  });
});

test('the next steps after a map is attached stress the names of the tools', () => {
  openMap();
  const steps = screen.getByTestId('map-attach-guidance');
  expect([...steps.querySelectorAll('em')].map((el) => el.textContent)).toEqual(['الشبكة والضباب', 'الضباب', 'كشف', 'غير موضوعة']);
  expect(steps.textContent).not.toContain('[object');
});

test('a token says its name, size and what it is', () => {
  openMap();
  expect(screen.getByTestId('map-token-501').getAttribute('aria-label')).toBe('رمز \u2068\u2068Ogre\u2069 (كبير)\u2069');
});

test('the DM is told in Arabic that a token has no free place', () => {
  const crowd = Array.from({ length: 3 }, (_, i) => combatant({ id: 600 + i, name: 'Ogre', tokenX: null, tokenY: null, tokenSize: 'gargantuan' }));
  const onError = openMap({ encounter: fight({ combatants: crowd, gridSize: 40, gridType: 'square' }) });
  const picture = screen.getByAltText('خريطة القتال');
  Object.defineProperties(picture, { naturalWidth: { value: 1000 }, naturalHeight: { value: 600 } });
  fireEvent.load(picture);
  fireEvent.click(screen.getByTestId('map-token-place-all'));
  expect(onError).toHaveBeenCalledWith('لا مكان خاليًا على الخريطة لوضع \u2068Ogre\u2069');
});

test('the map of a player, and a fight without a map', () => {
  openMap({ isDm: false, canDmWrite: false, canMoveToken: (c) => c.id === 502, showGuidance: false });
  expect(englishTexts()).toEqual([]);
  cleanup();
  openMap({ isDm: false, canDmWrite: false, encounter: fight({ mapAttachmentId: null }) });
  expect(englishTexts()).toEqual([]);
});

test('the bar that applies rolled damage', () => {
  const target = combatant({ id: 1, name: 'Ogre', tokenX: 50, tokenY: 50 });
  for (const ruleSystem of ['open-legend', 'starfinder']) {
    renderInApp(
      <ApplyDamageBar
        amount={12} label="Ogre" ruleSystem={ruleSystem} targets={[target]} isStarfinder={ruleSystem === 'starfinder'}
        aoeTemplates={aoe} aoeHitContext={{ gridSize: 10, gridScale: 5 }} onApply={vi.fn()} onApplyToAll={vi.fn()} onDismiss={vi.fn()}
      />,
    );
    // The kinds of damage and the two armor classes of Starfinder are names of the rule system.
    const kinds = screen.queryAllByRole('option').map((option) => option.getAttribute('value'));
    expect(englishTexts().filter((text) => !/[KE]AC/.test(text) && !kinds.includes(text))).toEqual([]);
    cleanup();
  }
  renderInApp(<ApplyDamageBar amount={12} label="Ogre" ruleSystem="dnd5e" targets={[]} onApply={vi.fn()} onApplyToAll={vi.fn()} onDismiss={vi.fn()} />);
  expect(screen.getByRole('option', { name: 'نجح الإنقاذ — النصف' })).toBeTruthy();
});
