/** The numbers in the steps to set up the AI (#519). The steps are in test/component/AiSetupChecklist.spec.tsx. */
import { expect, test } from '@playwright/test';
import { localizeDetailParams } from '../../src/features/ai-dm/aiReadiness';

test('numeric detail params are grouped for the active locale, strings pass through', () => {
  const out = localizeDetailParams({ total: 1234567, model: 'gpt-4o-mini' });
  expect(out.model).toBe('gpt-4o-mini');
  expect(out.total).toBe((1234567).toLocaleString());
  expect(localizeDetailParams(undefined)).toEqual({});
});
