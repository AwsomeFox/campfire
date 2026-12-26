/** The live message "somebody rolled" (#1899). What the log makes of it is in test/component/SharedDiceLog.spec.tsx. */
import { expect, test } from '@playwright/test';
import { isCampaignEvent } from '../../src/lib/useCampaignEvents';

test('isCampaignEvent accepts thin dice.rolled frames and rejects malformed ones', () => {
  expect(isCampaignEvent({
    type: 'dice.rolled',
    campaignId: 5,
    rollId: 101,
    encounterId: 12,
    at: '2026-08-05T00:00:00.000Z',
  })).toBe(true);
  expect(isCampaignEvent({
    type: 'dice.rolled',
    campaignId: 5,
    rollId: 102,
    at: '2026-08-05T00:00:00.000Z',
  })).toBe(true);
  expect(isCampaignEvent({
    type: 'dice.rolled',
    campaignId: 5,
    rollId: 'invalid-id',
    at: '2026-08-05T00:00:00.000Z',
  })).toBe(false);
  expect(isCampaignEvent({
    type: 'dice.rolled',
    campaignId: 5,
    at: '2026-08-05T00:00:00.000Z',
  })).toBe(false);
});
