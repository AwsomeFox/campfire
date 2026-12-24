/**
 * End-encounter ConfirmDialog copy (issue #475).
 *
 * The ended screen offers Reopen, so the End confirmation must not claim the action is
 * irreversible. It should spell out write-back, what Reopen resumes, and the re-end overwrite
 * hazard (#466). That the dialog shows this text is in
 * test/component/RunSessionPage.liveFight.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import encounters from '../../src/i18n/locales/en/encounters.json';

test('the End dialog explains write-back, Reopen, and re-end conflict, and does not say it is final', () => {
  const { body } = encounters.encounters.run.endDialog;

  expect(body.toLowerCase()).not.toMatch(/cannot be undone|irreversible/);
  expect(body).toMatch(/writes? .*HP/i);
  expect(body).toMatch(/temp HP/i);
  expect(body).toMatch(/death state/i);
  expect(body).toMatch(/Reopen/);
  expect(body).toMatch(/resume/i);
  // #466: End copy must say conflicts are resolved on Reopen, not silently overwritten.
  expect(body).toMatch(/conflict/i);
  expect(body).toMatch(/not silently overwrite/i);
});
