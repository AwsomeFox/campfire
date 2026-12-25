/**
 * Issue #751 — a settings link with a broken `%` in it must not break the page. That the budget
 * link finds its section, and that no id is there twice, is tested in the browser by
 * `ai-dm-budget-ids.spec.ts`.
 */
import { expect, test } from '@playwright/test';
import { decodeLocationHashId } from '../../src/lib/decodeLocationHashId';

test('decodeLocationHashId falls back when percent-encoding is malformed', () => {
  expect(decodeLocationHashId('#ai-dm-budget')).toBe('ai-dm-budget');
  expect(decodeLocationHashId('#ai-dm-%20budget')).toBe('ai-dm- budget');
  expect(decodeLocationHashId('#ai-dm-%')).toBe('ai-dm-%');
  expect(decodeLocationHashId('#ai-dm-%GG')).toBe('ai-dm-%GG');
});
