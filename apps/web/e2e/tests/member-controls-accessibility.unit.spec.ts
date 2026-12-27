import { expect, test } from '@playwright/test';
import { memberCharacterOptionLabel, memberDisplayName } from '../../src/features/admin/memberControlsA11y';
import en from '../../src/i18n/locales/en/members.json';
import ar from '../../src/i18n/locales/ar/members.json';

/** Issue #451 — member-specific accessible names, in both languages. */
for (const [language, { members: { seat, add } }] of Object.entries({ en, ar })) {
  test(`${language}: names and messages of a member row name the member`, () => {
    for (const text of [seat.roleFor, seat.characterFor, seat.removeFor, seat.roleSaved, seat.characterSaved, seat.characterCleared, add.added]) {
      expect(text).toContain('{{name}}');
    }
    // Issue #819: a transfer names both players and the character.
    for (const part of ['{{character}}', '{{from}}', '{{to}}']) expect(seat.transferTitle).toContain(part);
  });
}

test('character linkage help distinguishes ownership from seat closure', () => {
  const { linkHelp, transferBody } = en.members.seat;
  expect(linkHelp).toMatch(/exclusive seat.*owner.*transfer.*keeps their character/i);
  expect(transferBody).toMatch(/loses sheet edit rights/i);
});

test('a character option names the other seat holder', () => {
  expect(memberCharacterOptionLabel('Aria', 'Alice')).toBe('Aria (Alice)');
  expect(memberCharacterOptionLabel('Aria', null)).toBe('Aria');
});

test('memberDisplayName prefers display name then username', () => {
  expect(memberDisplayName({ displayName: 'Aria', username: 'aria' })).toBe('Aria');
  expect(memberDisplayName({ displayName: '', username: 'player' })).toBe('player');
});
