/**
 * A shortcut listed in the help must do something. The safety shortcut was listed and
 * registered, but nothing ever called it (issue #2249).
 */
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import '../../src/i18n';

vi.mock('../../src/app/CampaignAccessContext', () => ({ useCampaignAccess: () => ({ canMemberWrite: true }) }));
vi.mock('../../src/components/GlobalSearchPalette', () => ({ GlobalSearchPalette: () => <div role="dialog" aria-label="globalSearch" /> }));
vi.mock('../../src/components/QuickCaptureDialog', () => ({ QuickCaptureDialog: () => <div role="dialog" aria-label="quickCapture" /> }));

import { KeyboardCommandProvider, useKeyboardGuardedAction } from '../../src/components/KeyboardCommandProvider';
import {
  KEYBOARD_BINDINGS_STORAGE_KEY,
  KEYBOARD_COMMANDS,
  keyboardCommandMeta,
  type KeyboardCommandId,
  type KeyChord,
} from '../../src/lib/keyboardCommands/keyboardCommandRegistry';

/** What the provider opens by itself, by the name of the dialog. Every other command is registered. */
const OWN: Partial<Record<KeyboardCommandId, string>> = {
  globalSearch: 'globalSearch', quickCapture: 'quickCapture', shortcutHelp: 'Keyboard shortcuts',
};

function Registered({ id, run }: { id: KeyboardCommandId; run: () => void }) {
  useKeyboardGuardedAction(id, { canExecute: () => true, execute: run });
  return <input aria-label="Chat" />;
}

function setup(id: KeyboardCommandId) {
  const run = vi.fn();
  render(<KeyboardCommandProvider campaignId={7}><Registered id={id} run={run} /></KeyboardCommandProvider>);
  return run;
}

/** Returns true when the browser was told to do nothing itself, such as typing the character. */
function press(target: Element, chord: KeyChord, init: KeyboardEventInit = {}): boolean {
  const event = createEvent.keyDown(target, {
    key: chord.key, ctrlKey: chord.mod, shiftKey: chord.shift, altKey: chord.alt, ...init,
  });
  fireEvent(target, event);
  return event.defaultPrevented;
}

const safety = keyboardCommandMeta('safetyHold').defaultChord;

afterEach(() => { cleanup(); localStorage.clear(); });

test.each(KEYBOARD_COMMANDS.map((command) => command.id))('%s runs from its shortcut', (id) => {
  const run = setup(id);
  expect(press(document.body, keyboardCommandMeta(id).defaultChord)).toBe(true);
  const dialog = OWN[id];
  if (dialog) expect(screen.getByRole('dialog', { name: dialog })).toBeTruthy();
  else expect(run).toHaveBeenCalledTimes(1);
});

test('what a shortcut opened for one campaign closes when another one opens', () => {
  const provider = (campaignId: number) => <KeyboardCommandProvider campaignId={campaignId}>{null}</KeyboardCommandProvider>;
  const { rerender } = render(provider(7));
  press(document.body, keyboardCommandMeta('quickCapture').defaultChord);
  rerender(provider(7));
  expect(screen.getByRole('dialog', { name: 'quickCapture' })).toBeTruthy();
  rerender(provider(8));
  expect(screen.queryByRole('dialog')).toBeNull();
});

describe('while typing', () => {
  test('only the safety pause runs', () => {
    const run = setup('safetyHold');
    const input = screen.getByLabelText('Chat');
    input.focus();
    expect(press(input, keyboardCommandMeta('globalSearch').defaultChord)).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(press(input, safety)).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('it never runs from ordinary typing', () => {
    localStorage.setItem(KEYBOARD_BINDINGS_STORAGE_KEY, JSON.stringify({ safetyHold: 'p' }));
    const run = setup('safetyHold');
    const input = screen.getByLabelText('Chat');
    input.focus();
    expect(press(input, { key: 'p' })).toBe(false);
    expect(run).not.toHaveBeenCalled();
    input.blur();
    expect(press(document.body, { key: 'p' })).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('it leaves an input method alone while it composes text', () => {
    const run = setup('safetyHold');
    const input = screen.getByLabelText('Chat');
    input.focus();
    expect(press(input, safety, { isComposing: true })).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

test('pressing the keys while the help dialog is open does not pause the table', () => {
  const run = setup('safetyHold');
  press(document.body, keyboardCommandMeta('shortcutHelp').defaultChord);
  press(document.body, safety);
  expect(run).not.toHaveBeenCalled();
});

test('holding the keys down runs a command once', () => {
  const run = setup('safetyHold');
  expect(press(document.body, safety)).toBe(true);
  expect(press(document.body, safety, { repeat: true })).toBe(true);
  expect(run).toHaveBeenCalledTimes(1);
});
