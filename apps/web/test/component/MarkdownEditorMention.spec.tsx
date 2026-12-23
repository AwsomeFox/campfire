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
];

vi.mock('../../src/app/MentionsContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/app/MentionsContext')>();
  return {
    ...actual,
    useMentions: () => ({ campaignId: 1, targets: FAKE_TARGETS }),
  };
});

afterEach(() => cleanup());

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

  test('ArrowDown/Enter can select the second (not first) candidate', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Captain ');
    expect(screen.getByRole('listbox')).toBeTruthy();

    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(textarea.value).toContain('(/.cf/npc/6)'); // Captain Zell, the second match
  });

  test('Escape dismisses the picker without altering the text', () => {
    render(<Harness />);
    const textarea = getTextarea();

    typeInto(textarea, '@Cap');
    expect(screen.getByRole('listbox')).toBeTruthy();

    fireEvent.keyDown(textarea, { key: 'Escape' });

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
});
