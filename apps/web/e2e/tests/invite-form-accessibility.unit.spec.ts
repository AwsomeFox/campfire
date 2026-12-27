import { expect, test } from '@playwright/test';
import { INVITE_ROLES } from '../../src/features/admin/inviteRoleOptions';
import en from '../../src/i18n/locales/en/members.json';
import ar from '../../src/i18n/locales/ar/members.json';

/** Issue #516 — invite form accessible names, in both languages. */
for (const [language, { members: { invite } }] of Object.entries({ en, ar })) {
  test(`${language}: every role an invite can give says what it means`, () => {
    expect(INVITE_ROLES).toEqual(['player', 'viewer']);
    for (const role of INVITE_ROLES) expect(invite[role as 'player' | 'viewer']).toContain('—');
  });

  test(`${language}: link field and copy button name the role and the invite`, () => {
    for (const name of [invite.linkName, invite.copyName]) {
      expect(name).toContain('{{role}}');
      // Two invites with the same role must stay distinguishable.
      expect(name).toContain('{{id}}');
    }
  });
}

test('only the field says that it is read-only', () => {
  expect(en.members.invite.linkName).toContain('read-only');
  expect(en.members.invite.copyName).not.toContain('read-only');
});
