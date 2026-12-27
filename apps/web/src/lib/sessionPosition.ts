/**
 * Campaign position vs recap volume labels (issue #841).
 *
 * `sessionCount` is a COUNT(*) of live recap rows. `latestSessionNumber` is the
 * highest canonical session `number` among those rows. When numbering has gaps
 * (imports, skipped numbers, deleted high sessions), labeling the count as
 * "Session N" mis-states where the campaign is — so surfaces use this helper.
 *
 * Scheduled upcoming game nights live in a separate table and never affect these
 * fields; only logged session recaps do.
 */

import type { TFunction } from 'i18next';

export type CampaignSessionPosition = {
  sessionCount?: number | null;
  latestSessionNumber?: number | null;
};

/**
 * Human-readable campaign session position for cards / status chrome.
 *
 * - No live recaps → "No sessions yet"
 * - Contiguous (count === latest) → "Session N"
 * - Gaps / non-contiguous → "Session N · M recaps" (count is useful when it
 *   diverges from the canonical session number)
 *
 * Nullish / missing fields coalesce to 0 before clamping so mixed-version
 * deploys and unvalidated payloads never produce "Session NaN".
 */
function nonNegativeInt(value: number | null | undefined): number {
  const n = value ?? 0;
  // Reject NaN / ±Infinity from unvalidated payloads (Math.max does not).
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.trunc(n));
}

export function formatCampaignSessionPosition(campaign: CampaignSessionPosition, t: TFunction): string {
  const count = nonNegativeInt(campaign.sessionCount);
  const latest = nonNegativeInt(campaign.latestSessionNumber);

  if (count === 0 && latest === 0) return t('home.position.none');

  if (latest > 0) {
    // Recap volume is useful when it disagrees with the session number (gaps,
    // deleted highs, imported sparse numbering). Otherwise "Session N" alone
    // already conveys both position and that N recaps exist.
    if (count > 0 && count !== latest) {
      return `${t('home.position.session', { number: latest })} · ${t('home.position.recaps', { count })}`;
    }
    return t('home.position.session', { number: latest });
  }

  // Defensive: count without a latest number shouldn't happen when stats are
  // recomputed together, but still label the count correctly as recaps.
  return count > 0 ? t('home.position.recaps', { count }) : t('home.position.none');
}
