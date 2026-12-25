import { expect, test } from '@playwright/test';
import { entityHref } from '../../src/lib/entityLinks';

/**
 * Issue #1482 — Dashboard Catch up and SessionLog deep link routes.
 *
 * The addresses themselves. That the cards on the campaign home page use them is tested in
 * `test/component/CampaignHomeCards.spec.tsx`.
 */

test.describe('Dashboard session link routes (issue #1482)', () => {
  const campaignId = 42;

  test('entityHref generates correct deep links for session recaps and scheduled sessions', () => {
    expect(entityHref(campaignId, { type: 'session', id: 101 })).toBe(
      '/c/42/sessions?session=101#entity-session-101',
    );
    expect(entityHref(campaignId, { type: 'scheduled_session', id: 202 })).toBe(
      '/c/42/sessions?tab=schedule&schedule=202#entity-scheduled_session-202',
    );
  });
});
