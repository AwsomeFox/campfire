/**
 * What a roll does besides landing in the log: the toast and its Apply button (#1315), and the
 * sound and buzz (#1920). Replaced checks of the source text (#2327). That the dice tray, the
 * quick rolls and the character sheet call it is in the browser test combat-dice.spec.ts.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Me, type DiceRoll, type TableAudioLevel } from '@campfire/schema';
import '../../src/i18n';
import { installBrowserStubs, setReducedMotion } from './support/browserStubs';

const { patch, get } = vi.hoisted(() => ({ patch: vi.fn(async () => ({})), get: vi.fn(async () => ({ campaigns: [] })) }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, patch, get } };
});

import { AuthContext, type AuthState } from '../../src/app/auth';
import { RollResultToastProvider, useRollApplyDamageBridge, useRollResultToast } from '../../src/components/RollResultToastContext';
import PreferencesPage from '../../src/features/preferences/PreferencesPage';
import { tableAudioEngine, SETTLE_VIBRATION_PATTERN } from '../../src/lib/tableAudio';

const vibrate = vi.fn();
const roll = (extra: Partial<DiceRoll> = {}) =>
  ({ id: 1, campaignId: 1, rollerUserId: '7', rollerName: 'Me', expr: '2d6+4', rolls: [3, 4], kept: null, total: 11, label: null, createdAt: '2026-01-01T00:00:00.000Z', ...extra }) as unknown as DiceRoll;

let toast: ReturnType<typeof useRollResultToast>;
function Fight({ onDamage }: { onDamage?: Parameters<typeof useRollApplyDamageBridge>[0] }) {
  toast = useRollResultToast();
  useRollApplyDamageBridge(onDamage);
  return null;
}

function auth(tableAudio: TableAudioLevel): AuthState {
  return {
    me: Me.parse({
      user: { id: 7, username: 'me', tableAudio, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      memberships: [],
      instance: { instanceId: 'test-instance', dataGeneration: 1 },
    }),
    ready: true,
    connectionError: false,
    staleIdentity: false,
    lastSyncedAt: null,
    sessionExpired: false,
    isAdmin: false,
    roleIn: () => null,
    refresh: async () => {},
    logout: async () => {},
  };
}

const mount = (onDamage?: Parameters<typeof useRollApplyDamageBridge>[0], audio: TableAudioLevel = 'off') =>
  render(
    <AuthContext.Provider value={auth(audio)}>
      <RollResultToastProvider><Fight onDamage={onDamage} /></RollResultToastProvider>
    </AuthContext.Provider>,
  );
const applyButton = () => screen.queryByTestId('roll-result-apply');

beforeAll(() => {
  installBrowserStubs();
  Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
});
beforeEach(() => {
  setReducedMotion(true);
  vibrate.mockClear();
  patch.mockClear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the toast after a roll', () => {
  test('hands your own damage roll to the fight, once', () => {
    const onDamage = vi.fn();
    mount(onDamage);
    act(() => toast.showRoll(roll({ label: 'Greatsword damage' })));
    fireEvent.click(applyButton()!);
    expect(onDamage).toHaveBeenCalledTimes(1);
    expect(onDamage.mock.calls[0]!.slice(0, 2)).toEqual([11, 'Greatsword damage']);
    expect(screen.queryByTestId('roll-result-toast')).toBeNull();
  });

  test.each([
    ['a roll that is no damage', roll({ expr: '1d20+5', rolls: [13], total: 18 }), undefined],
    ["someone else's roll", roll({ rollerUserId: '8' }), undefined],
    ['a roll whose sender says it is no damage', roll(), { applyDisabled: true }],
    ['such a roll that also brings its own handler', roll(), { applyDisabled: true, onApply: vi.fn() }],
  ])('offers nothing to apply for %s', (_what, shown, options) => {
    mount(vi.fn());
    act(() => toast.showRoll(shown, options));
    expect(screen.getByTestId('roll-result-toast')).toBeTruthy();
    expect(applyButton()).toBeNull();
  });

  test('offers nothing to apply outside a fight, and can be closed', () => {
    mount();
    act(() => toast.showRoll(roll()));
    expect(applyButton()).toBeNull();
    fireEvent.click(screen.getByTestId('roll-result-toast-dismiss'));
    expect(screen.queryByTestId('roll-result-toast')).toBeNull();
  });
});

describe('sound and buzz', () => {
  test.each([['pointer', () => fireEvent.pointerDown(window)], ['key', () => fireEvent.keyDown(window, { key: 'a' })]])(
    'sound waits for the first %s, and only when it is turned on',
    (_what, touch) => {
      const unlock = vi.spyOn(tableAudioEngine, 'unlock').mockImplementation(() => {});
      const off = mount(undefined, 'off');
      touch();
      expect(unlock).not.toHaveBeenCalled();
      off.unmount();

      mount(undefined, 'low');
      expect(unlock).not.toHaveBeenCalled();
      touch();
      touch();
      expect(unlock).toHaveBeenCalledTimes(1);
    },
  );

  test('a roll clatters, then gives its cue and a buzz when it lands', () => {
    setReducedMotion(false);
    const tumble = vi.spyOn(tableAudioEngine, 'playTumble').mockImplementation(() => {});
    const settle = vi.spyOn(tableAudioEngine, 'playSettleCue').mockImplementation(() => {});
    mount(undefined, 'medium');
    // Nothing tumbles on screen for a flat number, so it lands at once.
    act(() => toast.showRoll(roll({ expr: '1d20', rolls: [20], total: 20 })));
    expect(settle).toHaveBeenCalledWith('crit', 'medium');
    expect(vibrate).toHaveBeenCalledWith(SETTLE_VIBRATION_PATTERN);
    act(() => toast.beginRollAnimation('1d20'));
    expect(tumble).toHaveBeenCalledWith('medium', undefined, undefined);
  });

  test('with reduced motion the clatter is short, and nothing tumbles or buzzes', () => {
    const tumble = vi.spyOn(tableAudioEngine, 'playTumble').mockImplementation(() => {});
    vi.spyOn(tableAudioEngine, 'playSettleCue').mockImplementation(() => {});
    mount(undefined, 'medium');
    act(() => toast.beginRollAnimation('1d20'));
    expect(tumble).toHaveBeenCalledWith('medium', undefined, expect.any(Number));
    expect(screen.queryByTestId('dice-roll-overlay')).toBeNull();
    act(() => toast.showRoll(roll()));
    expect(vibrate).not.toHaveBeenCalled();
  });

  test('the preference offers four levels and saves the chosen one at once', async () => {
    render(
      <MemoryRouter>
        <AuthContext.Provider value={auth('off')}><PreferencesPage /></AuthContext.Provider>
      </MemoryRouter>,
    );
    const choice = document.querySelector<HTMLSelectElement>('#prefs-table-audio')!;
    expect([...choice.options].map((option) => option.value)).toEqual(['off', 'low', 'medium', 'high']);
    fireEvent.change(choice, { target: { value: 'high' } });
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/v1/me/preferences', { tableAudio: 'high' }));
  });
});
