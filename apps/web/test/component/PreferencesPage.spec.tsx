/**
 * Component-render coverage for the colorVisionAssist preference wiring
 * (issue #1942), converting the source-scan assertion in
 * `e2e/tests/color-vision-assist.unit.spec.ts` ("PreferencesPage:
 * colorVisionAssist toggle is wired to state and PATCH /me/preferences") to a
 * rendered assertion, per issue #2025.
 *
 * A source-scan test can only prove the strings `checked={colorVisionAssist}`
 * and `colorVisionAssist,` still appear in the file — it cannot tell an
 * inverted condition, a disconnected onChange, or a payload that silently
 * drops the field from one that works. This test drives the real rendered
 * checkbox and Save button and asserts on the actual PATCH payload sent.
 */
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { Me } from '@campfire/schema';
import '../../src/i18n';
import { AuthContext, type AuthState } from '../../src/app/auth';

// vi.mock is hoisted above every top-level statement in this file, so the
// mocks it references must be created through vi.hoisted rather than a plain
// top-level const (which would still be in the temporal dead zone at hoist
// time).
const { patchMock, getMock } = vi.hoisted(() => ({
  patchMock: vi.fn(async (_path: string, _json?: Record<string, unknown>) => ({}) as unknown),
  getMock: vi.fn(async (_path: string) => ({ campaigns: [] }) as unknown),
}));

// Hoisted above the imports below by Vitest, so PreferencesPage (and the
// NotificationPreferencesCard it renders) pick up the mocked module.
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      patch: patchMock,
      get: getMock,
    },
  };
});

import PreferencesPage from '../../src/features/preferences/PreferencesPage';

function baseMe(overrides: Partial<Me['user']> = {}): Me {
  return {
    user: {
      id: 1,
      username: 'tester',
      displayName: 'Tester',
      serverRole: 'user',
      disabled: false,
      accentColor: null,
      textSize: 'default',
      diceTheme: 'nocturne',
      tableAudio: 'off',
      timeFormat: 'system',
      animateOthersRolls: true,
      canCreateCampaigns: false,
      colorVisionAssist: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    },
    memberships: [],
    instance: { instanceId: 'test-instance', dataGeneration: 0 },
  };
}

function renderWithAuth(me: Me) {
  // Model the real PATCH /me/preferences contract: the server always echoes
  // back the persisted record (every field of `User`, not just the ones this
  // request touched), not merely the fields the caller sent. `patchMock`
  // returns the ORIGINAL user merged with the request body, so a field the
  // component doesn't consume from the response — and any field it does,
  // e.g. `displayName` — reflects what the server would actually have on
  // file after this save, the same way a bare `{}` response never would.
  // (Review finding on PR #2033: a bare `{}` response let a later
  // `setColorVisionAssist(updated.colorVisionAssist ?? false)` silently
  // revert the just-saved preference, and the test never noticed because it
  // only asserted on the outgoing request, not the resulting UI state.)
  patchMock.mockImplementation(async (_path: string, json?: Record<string, unknown>) => ({
    ...me.user,
    ...(json ?? {}),
  }));

  const authState: AuthState = {
    me,
    ready: true,
    connectionError: false,
    staleIdentity: false,
    lastSyncedAt: Date.now(),
    sessionExpired: false,
    isAdmin: false,
    roleIn: () => null,
    refresh: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
  };
  return render(
    <MemoryRouter>
      <AuthContext.Provider value={authState}>
        <PreferencesPage />
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

describe('PreferencesPage colorVisionAssist wiring (issue #1942, harness issue #2025)', () => {
  beforeEach(() => {
    patchMock.mockClear();
    getMock.mockClear();
  });

  afterEach(() => cleanup());

  test('toggling the checkbox and saving PATCHes colorVisionAssist: true, and the checkbox stays checked after save', async () => {
    renderWithAuth(baseMe({ colorVisionAssist: false }));

    const checkbox = document.getElementById('prefs-color-vision-assist') as HTMLInputElement;
    const displayNameInput = document.getElementById('prefs-display-name') as HTMLInputElement;
    expect(checkbox).toBeTruthy();
    expect(checkbox.checked).toBe(false);

    const saveButton = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(saveButton.disabled).toBe(false);

    fireEvent.click(saveButton);

    await waitFor(() => expect(patchMock).toHaveBeenCalled());
    const [path, body] = patchMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('/api/v1/me/preferences');
    expect(body).toMatchObject({ colorVisionAssist: true });

    // Post-save UI state: once the (realistic, merged) server response lands
    // and the component re-syncs its local state from it, the just-saved
    // checkbox must stay checked and the untouched displayName must stay
    // put — with the old `{}` response, both would have silently reverted
    // to their zero-value defaults (unchecked, empty) right here.
    await waitFor(() => expect(checkbox.checked).toBe(true));
    expect(displayNameInput.value).toBe('Tester');
  });

  test('unchecking an already-on preference PATCHes colorVisionAssist: false, and the checkbox stays unchecked after save', async () => {
    renderWithAuth(baseMe({ colorVisionAssist: true }));

    const checkbox = document.getElementById('prefs-color-vision-assist') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(patchMock).toHaveBeenCalled());
    const [, body] = patchMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(body).toMatchObject({ colorVisionAssist: false });

    // Without the realistic merged mock response, `setColorVisionAssist(updated.colorVisionAssist ?? false)`
    // would still land on `false` here by coincidence (`??` on `undefined`) — the first test above is the one
    // that actually distinguishes a merged response from a bare `{}`, since it saves to `true`.
    await waitFor(() => expect(checkbox.checked).toBe(false));
  });
});

describe('trying out an accent colour (issue #795)', () => {
  const byId = (id: string) => screen.getByTestId(id) as HTMLButtonElement;
  const sampleColour = () => byId('accent-state-preview').style.getPropertyValue('--color-accent');
  const appColour = () => document.documentElement.style.getPropertyValue('--color-accent');
  const type = (hex: string) =>
    fireEvent.change(document.getElementById('prefs-hex')!, { target: { value: hex } });

  beforeEach(() => patchMock.mockClear());
  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute('style');
  });

  test('the sample shows it on a link, buttons, a chip, a selection and focus; the app keeps its own until Apply', async () => {
    renderWithAuth(baseMe());
    const before = sampleColour();
    const own = appColour();
    expect(byId('accent-apply').disabled).toBe(true);
    for (const state of ['link', 'button', 'hover', 'chip', 'selected', 'focus']) {
      expect(byId('accent-state-preview').contains(byId(`accent-preview-${state}`))).toBe(true);
    }

    type('#3fb8a0');
    expect(sampleColour()).not.toBe(before);
    expect(appColour()).toBe(own);
    expect(patchMock).not.toHaveBeenCalled();

    fireEvent.click(byId('accent-apply'));
    await waitFor(() => expect(appColour()).toBe(sampleColour()));
    expect(patchMock.mock.calls.map(([, body]) => body)).toEqual([{ accentColor: '#3fb8a0' }]);
  });

  test('Cancel goes back to the saved colour, Reset to the standard one, which Apply then saves', async () => {
    renderWithAuth(baseMe({ accentColor: '#3fb8a0' }));
    const saved = sampleColour();
    type('#d9845c');
    expect(sampleColour()).not.toBe(saved);
    fireEvent.click(byId('accent-cancel'));
    expect(sampleColour()).toBe(saved);
    expect(byId('accent-apply').disabled).toBe(true);

    fireEvent.click(byId('accent-reset'));
    expect(sampleColour()).not.toBe(saved);
    fireEvent.click(byId('accent-apply'));
    await waitFor(() => expect(patchMock.mock.calls.map(([, body]) => body)).toEqual([{ accentColor: null }]));
  });
});

describe('the dice', () => {
  const theme = (name: string) => screen.getByRole('button', { name: new RegExp(`${name}$`) });
  const active = () => screen.getByText(/^Active skin: /).textContent;
  /** Answers each save by hand, in any order. */
  function holdSaves() {
    const saves: { body: unknown; accept: () => void; refuse: () => void }[] = [];
    patchMock.mockImplementation((_path, body) => new Promise((resolve, reject) => {
      saves.push({ body, accept: () => resolve({}), refuse: () => reject(new Error('refused')) });
    }));
    return saves;
  }
  const settle = (answer: () => void) => act(async () => answer());

  beforeEach(() => {
    patchMock.mockReset();
  });
  afterEach(() => cleanup());

  test('a look that the server refuses goes back to the one before (#1534)', async () => {
    renderWithAuth(baseMe());
    const saves = holdSaves();
    const before = active();
    fireEvent.click(theme('Dragon Ruby'));
    expect(active()).toBe('Active skin: Dragon Ruby');
    expect(saves.map(({ body }) => body)).toEqual([{ diceTheme: 'dragon_ruby' }]);
    await settle(saves[0]!.refuse);
    expect(active()).toBe(before);
  });

  test('a refusal that comes late does not undo a newer choice (#1534)', async () => {
    renderWithAuth(baseMe());
    const saves = holdSaves();
    fireEvent.click(theme('Dragon Ruby'));
    fireEvent.click(theme('Eldritch Void'));
    await settle(saves[1]!.accept);
    await settle(saves[0]!.refuse);
    expect(active()).toBe('Active skin: Eldritch Void');
  });

  test("showing others' rolls is saved at once, and goes back when the server refuses (#1899)", async () => {
    renderWithAuth(baseMe());
    const saves = holdSaves();
    const box = document.getElementById('prefs-animate-others') as HTMLInputElement;
    expect(box.labels?.[0]?.textContent).toBe("Animate others' rolls");
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    expect(box.checked).toBe(false);
    expect(saves.map(({ body }) => body)).toEqual([{ animateOthersRolls: false }]);
    await settle(saves[0]!.refuse);
    expect(box.checked).toBe(true);
  });
});
