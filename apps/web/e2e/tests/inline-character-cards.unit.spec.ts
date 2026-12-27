/**
 * Inline encounter character-card refresh (issue #421).
 *
 * Sheet edits in another tab must invalidate the campaign character query even
 * when the SSE frame has no encounterId. While the stream is down, click-to-roll
 * is disabled so obsolete modifiers are not trusted. What the page then reads again is in
 * test/component/RunSessionPage.liveFight.spec.tsx.
 */
import { expect, test } from '@playwright/test';
import type { CampaignEvent } from '@campfire/schema';
import { isCampaignEvent } from '../../src/lib/useCampaignEvents';
import {
  inlineCharacterSheetsInteractive,
  inlineCharacterSheetsStatusLabel,
  shouldInvalidateInlineCharacters,
} from '../../src/features/encounters/inlineCharacterCards';
import { enText as t } from '../lib/enText';

const at = '2026-07-23T12:00:00.000Z';

test.describe('inline character cards refresh (issue #421)', () => {
  test('character.updated and membership.revoked invalidate sheets; encounter frames do not', () => {
    const characterUpdated: CampaignEvent = {
      type: 'character.updated',
      campaignId: 1,
      characterId: 9,
      userId: 'dev:p-1',
      at,
    };
    const membership: CampaignEvent = {
      type: 'membership.revoked',
      campaignId: 1,
      userId: 'dev:p-1',
      memberId: 3,
      at,
    };
    const encounter: CampaignEvent = {
      type: 'encounter.updated',
      campaignId: 1,
      encounterId: 4,
      at,
    };
    expect(shouldInvalidateInlineCharacters(characterUpdated)).toBe(true);
    expect(shouldInvalidateInlineCharacters(membership)).toBe(true);
    expect(shouldInvalidateInlineCharacters(encounter)).toBe(false);
  });

  test('rolls stay enabled while connected; disabled while reconnecting/offline', () => {
    expect(inlineCharacterSheetsInteractive('connected')).toBe(true);
    expect(inlineCharacterSheetsInteractive('connecting')).toBe(true);
    expect(inlineCharacterSheetsInteractive(null)).toBe(true);
    expect(inlineCharacterSheetsInteractive('reconnecting')).toBe(false);
    expect(inlineCharacterSheetsInteractive('offline')).toBe(false);
    expect(inlineCharacterSheetsInteractive('stopped')).toBe(false);
  });

  test('status label covers reconnect and in-flight refetch', () => {
    expect(inlineCharacterSheetsStatusLabel(t, 'offline', false)).toMatch(/offline/i);
    expect(inlineCharacterSheetsStatusLabel(t, 'reconnecting', false)).toMatch(/out of date/i);
    expect(inlineCharacterSheetsStatusLabel(t, 'connected', true)).toMatch(/Refreshing/i);
    expect(inlineCharacterSheetsStatusLabel(t, 'connected', false)).toBeNull();
  });

  test('the live stream accepts character.updated frames', () => {
    expect(isCampaignEvent({ type: 'character.updated', campaignId: 1, characterId: 9, userId: 'dev:p-1', at })).toBe(true);
    expect(isCampaignEvent({ type: 'character.updated', campaignId: 1, userId: 'dev:p-1', at })).toBe(false);
  });
});
