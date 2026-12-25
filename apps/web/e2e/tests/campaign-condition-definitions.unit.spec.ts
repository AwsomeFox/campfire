import { expect, test } from '@playwright/test';
import { isCampaignEvent } from '../../src/lib/useCampaignEvents';

test('campaign.updated is an accepted live event (issue #1505)', () => {
  expect(isCampaignEvent({ type: 'campaign.updated', campaignId: 5, at: '2026-08-09T00:00:00.000Z' })).toBe(true);
});
