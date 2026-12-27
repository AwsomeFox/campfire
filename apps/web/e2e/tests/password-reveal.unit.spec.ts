import { expect, test } from '@playwright/test';
import {
  passwordInputType,
  passwordSpellCheck,
} from '../../src/components/PasswordInput';

/**
 * Issue #868 — the password-manager-safe type toggle of the shared PasswordInput. The names of
 * its button are pinned in `test/component/ArabicFirstPages.spec.tsx`.
 */

test.describe('password input type mapping (issue #868)', () => {
  test('stays masked until revealed, then uses a single text input', () => {
    expect(passwordInputType(false)).toBe('password');
    expect(passwordInputType(true)).toBe('text');
  });

  test('revealed text inputs default spellcheck off (credential safety)', () => {
    expect(passwordSpellCheck(undefined)).toBe(false);
    expect(passwordSpellCheck(true)).toBe(true);
    expect(passwordSpellCheck(false)).toBe(false);
  });
});
