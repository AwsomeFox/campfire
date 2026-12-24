/**
 * Component-render coverage for the MarkdownEditor `@`-mention autocomplete (issue
 * #2218). A source scan can confirm a trigger regex and a listbox exist; it cannot
 * confirm typing `@` actually opens a filtered, keyboard-navigable picker, that
 * committing one inserts the identity-persisted `/.cf/<type>/<id>` token (not a
 * plain-text name), that a multi-word name keeps matching while typed, or that an
 * ordinary `@` inside an email address never triggers it. This test mounts the real
 * component (with `useMentions` stubbed to fixed targets — the provider's own fetch
 * is covered separately by MentionsContext's own tests) and drives it.
 */
import { useState } from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, test, expect, vi, afterEach } from 'vitest';
import type { MentionTarget } from '@campfire/schema';
import { MarkdownEditor } from '../../src/components/MarkdownEditor';

const FAKE_TARGETS: MentionTarget[] = [
  { type: 'npc', id: 5, name: 'Captain Varos' },
  { type: 'npc', id: 6, name: 'Captain Zell' },
  { type: 'location', id: 12, name: 'Ludenvic Keep' },
  { type: 'npc', id: 20, name: 'Mirela' },
  { type: 'npc', id: 21, name: 'Mirela' },
  { type: 'npc', id: 30, name: 'Zarkov [the Blade]' },
  // `hidden: true` (DM-only data, per the real /mentions endpoint) — never a
  // selectable candidate; only ever surfaces as the "not offered here" hint.
  { type: 'arc', id: 40, name: 'Shadow Conspiracy', hidden: true },
];

const refreshSpy = vi.fn();

vi.mock('../../src/app/MentionsContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/app/MentionsContext')>();
  return {
    ...actual,
    useMentions: () => ({ campaignId: 1, targets: FAKE_TARGETS, refresh: refreshSpy }),
  };
});

afterEach(() => {
  cleanup();
  refreshSpy.mockClear();
});

/** Controlled wrapper — MarkdownEditor is a controlled textarea, like every real caller. */
function Harness() {
  const [value, setValue] = useState('');
  return <MarkdownEditor aria-label="Recap" value={value} onChange={(e) => setValue(e.target.value)} />;
}

function getTextarea() {
  return screen.getByRole('textbox', { name: 'Recap' }) as HTMLTextAreaElement;
}

/**
 * Types `text` by firing a real change event with the new value/caret in `target` —
 * `fireEvent.change`'s `target.value` goes through the native value setter React's
 * own value-tracker patches, which a plain `textarea.value = text` assignment does
 * not; the latter leaves React's tracker believing nothing changed, so its onChange
 * never fires (see @testing-library/dom's `setNativeValue`).
 */
function typeInto(textarea: HTMLTextAreaElement, text: string) {
  fireEvent.change(textarea, { target: { value: text, selectionStart: text.length, selectionEnd: text.length } });
}

describe('MarkdownEditor @-mention autocomplete (issue #2218)', () => {
  test('typing "@" opens a filtered, labeled listbox of matching entities', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Cap');

    const listbox = screen.getByRole('listbox', { name: 'Mention suggestions' });
    expect(listbox).toBeTruthy();
    const options = screen.getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('Captain Varos'), expect.stringContaining('Captain Zell')]),
    );
    // Ludenvic Keep doesn't match "Cap" — never offered.
    expect(screen.queryByText('Ludenvic Keep')).toBeNull();
  });

  test('a multi-word name keeps matching as spaces are typed', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Captain Varos');

    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain('Captain Varos');
  });

  test('Enter commits the highlighted option as an identity-persisted typed link', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, 'We met @Varos');
    expect(screen.getByRole('listbox')).toBeTruthy();

    fireEvent.keyDown(textarea, { key: 'Enter' });

    // At end-of-text there's nothing after the caret to separate from, so no
    // trailing space is added.
    expect(textarea.value).toBe('We met [Captain Varos](/.cf/npc/5)');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  test('committing mid-sentence inserts a separating space before the following word', () => {
    render(<Harness />);
    const textarea = getTextarea();

    // Caret right after "Varos", with " at the gate" still ahead of it.
    const text = 'We met @Varos at the gate';
    fireEvent.change(textarea, { target: { value: text, selectionStart: 13, selectionEnd: 13 } });
    expect(screen.getByRole('listbox')).toBeTruthy();

    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(textarea.value).toBe('We met [Captain Varos](/.cf/npc/5) at the gate');
  });

  test('ArrowDown/Enter can select the second (not first) candidate, surviving the keyup every real keypress also fires', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Captain ');
    expect(screen.getByRole('listbox')).toBeTruthy();

    // A real browser keypress fires keydown THEN keyup for the same key — the keyup
    // must not re-detect the trigger from scratch and reset the active index to 0.
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    fireEvent.keyUp(textarea, { key: 'ArrowDown' });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    fireEvent.keyUp(textarea, { key: 'Enter' });

    expect(textarea.value).toContain('(/.cf/npc/6)'); // Captain Zell, the second match
  });

  test('Escape dismisses the picker without altering the text, and its own keyup does not reopen it', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Cap');
    expect(screen.getByRole('listbox')).toBeTruthy();

    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    // preventDefault() on keydown does not suppress the keyup that still follows —
    // that keyup must not re-probe the (unchanged) text and reopen the popup.
    fireEvent.keyUp(textarea, { key: 'Escape' });

    expect(screen.queryByRole('listbox')).toBeNull();
    expect(textarea.value).toBe('@Cap');
  });

  test('an ordinary email address never opens the picker', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, 'contact me at foo@bar.com');

    expect(screen.queryByRole('listbox')).toBeNull();
  });

  test('clicking an option commits it (pointer/touch path)', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, 'Visit @Luden');
    const option = screen.getByRole('option', { name: /Ludenvic Keep/ });
    fireEvent.mouseDown(option);

    expect(textarea.value).toBe('Visit [Ludenvic Keep](/.cf/location/12)');
  });

  test('Enter while an IME is composing confirms the composition instead of committing a mention', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Cap');
    expect(screen.getByRole('listbox')).toBeTruthy();

    fireEvent.compositionStart(textarea);
    // Chromium reports the real key with isComposing:true while composing.
    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });

    // The composing Enter must not have inserted a mention token.
    expect(textarea.value).toBe('@Cap');
    fireEvent.compositionEnd(textarea);

    // A later, ordinary (non-composing) Enter still commits normally.
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toContain('/.cf/npc/');
  });

  test('Enter reporting keyCode 229 (older composition signal) is also treated as a composition confirm', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Cap');
    expect(screen.getByRole('listbox')).toBeTruthy();

    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 });

    expect(textarea.value).toBe('@Cap');
  });

  test('typing a NEW "@" trigger refreshes the mention target list exactly once, not on every keystroke of the query', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Cap');
    typeInto(textarea, '@Capt');
    typeInto(textarea, '@Capta');

    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // Closing the trigger and opening a fresh one refreshes again.
    typeInto(textarea, 'done. @Lud');
    expect(refreshSpy).toHaveBeenCalledTimes(2);
  });

  test('Tab while an IME is composing confirms the composition instead of committing a mention', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Cap');
    expect(screen.getByRole('listbox')).toBeTruthy();

    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: 'Tab', isComposing: true });

    expect(textarea.value).toBe('@Cap');
  });

  test('a label containing brackets is escaped on insert, so the token still parses correctly on a later read', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, 'Saw @Zarkov');
    const option = screen.getByRole('option', { name: /Zarkov/ });
    fireEvent.mouseDown(option);

    expect(textarea.value).toBe('Saw [Zarkov \\[the Blade\\]](/.cf/npc/30)');
  });

  test('two entities sharing a name are each shown with a distinguishing id, so a DM is never guessing', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Mirela');

    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(2);
    expect(options.map((o) => o.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('#20'), expect.stringContaining('#21')]),
    );
  });

  test('a single, non-duplicated name shows no distinguishing id', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, 'We met @Varos');

    const [option] = screen.getAllByRole('option');
    expect(option.textContent).not.toContain('#');
  });

  test('a DM query matching only a hidden entity shows one plain, non-selectable hint, and never offers it as a candidate', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Shadow');

    expect(screen.queryAllByRole('option')).toHaveLength(0);
    const hint = screen.getByText('Hidden from players, so not offered here');
    expect(hint).toBeTruthy();

    // Enter must not commit anything — there is no selectable candidate.
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('@Shadow');
  });

  test('a query matching NOTHING at all (not even a hidden entity) opens no picker', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Nonexistent');

    expect(screen.queryByRole('listbox')).toBeNull();
  });

  test.each(['Enter', 'Tab'])('a bare "@" lists names but leaves %s alone until a letter or an arrow key', (key) => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, 'see you @');
    expect(screen.getAllByRole('option').length).toBeGreaterThan(1);
    expect(screen.queryByRole('option', { selected: true })).toBeNull();
    // fireEvent returns false when the page prevented the key's normal job.
    expect(fireEvent.keyDown(textarea, { key })).toBe(true);
    expect(textarea.value).toBe('see you @');

    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(fireEvent.keyDown(textarea, { key })).toBe(false);
    expect(textarea.value).toBe('see you [Captain Varos](/.cf/npc/5)');
  });

  test('"@" followed by a space is not a mention', () => {
    render(<Harness />);
    typeInto(getTextarea(), 'meet @ ludenvic');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  test.each(['shiftKey', 'ctrlKey', 'altKey', 'metaKey'])('Tab and Enter with %s are never captured', (modifier) => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Cap');
    expect(fireEvent.keyDown(textarea, { key: 'Tab', [modifier]: true })).toBe(true);
    expect(fireEvent.keyDown(textarea, { key: 'Enter', [modifier]: true })).toBe(true);
    expect(textarea.value).toBe('@Cap');
  });

  test('Escape keeps the list closed while the same mention is typed on, and a new "@" opens it again', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, 'Meet @Cap');
    fireEvent.keyDown(textarea, { key: 'Escape' });
    typeInto(textarea, 'Meet @Captain');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(fireEvent.keyDown(textarea, { key: 'Enter' })).toBe(true);

    typeInto(textarea, 'Meet @Captain and @Cap');
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  test('the list filters while the keyboard composes, without taking any key from it', () => {
    render(<Harness />);
    const textarea = getTextarea();

    fireEvent.compositionStart(textarea);
    typeInto(textarea, '@Lud');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('Ludenvic Keep')]);
    for (const key of ['Enter', 'Tab', 'ArrowDown', 'Escape']) {
      expect(fireEvent.keyDown(textarea, { key, isComposing: true })).toBe(true);
    }
    expect(textarea.value).toBe('@Lud');
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  test('a 200,000 character text of "@" or of spaces does not slow typing down', () => {
    render(<Harness />);
    const textarea = getTextarea();
    for (const text of ['@'.repeat(200_000), `@${' '.repeat(200_000)}`, `@${'a '.repeat(100_000)}`]) {
      const start = performance.now();
      typeInto(textarea, text);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});
