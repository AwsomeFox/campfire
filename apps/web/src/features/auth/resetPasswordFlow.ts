import type { TFunction } from 'i18next';
import type { AuthErrorState } from './authFormA11y';

export type ResetStep = 'request' | 'redeem';

/** A nonblank reset code is the only deep-link signal that selects redemption. */
export function resetStepForCode(code: string | null | undefined): ResetStep {
  return code?.trim() ? 'redeem' : 'request';
}

/** Client-side checks keep reset credentials out of a failing network request. */
export function validateResetPassword(
  input: { code: string; newPassword: string; confirmNewPassword: string },
  t: TFunction,
): AuthErrorState | null {
  if (!input.code.trim()) {
    return { kind: 'fields', fields: { code: t('auth.errors.resetCodeMissing') }, focus: 'code' };
  }
  if (input.newPassword.length < 8) {
    return {
      kind: 'fields',
      fields: { newPassword: t('auth.errors.passwordLength') },
      focus: 'newPassword',
    };
  }
  if (input.newPassword !== input.confirmNewPassword) {
    return {
      kind: 'fields',
      fields: { confirmNewPassword: t('auth.errors.passwordMismatch') },
      focus: 'confirmNewPassword',
    };
  }
  return null;
}
