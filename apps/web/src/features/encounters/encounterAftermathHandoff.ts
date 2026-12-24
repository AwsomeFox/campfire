/**
 * Cross-page hand-off for encounter aftermath recap drafts (issue #473).
 * The aftermath panel stores a draft before navigating to Sessions. The recap
 * editor clears it only once the draft is in the editor or the DM declined it.
 * The key names the user, so the next person to sign in on this tab never gets it.
 */
const PREFIX = 'cf.encounterAftermathRecap.v2';

export function encounterAftermathRecapStorageKey(userId: number, campaignId: number, encounterId: number): string {
  return `${PREFIX}:${userId}:${campaignId}:${encounterId}`;
}

export function storeEncounterAftermathRecap(userId: number, campaignId: number, encounterId: number, recap: string): void {
  if (!recap.trim()) return;
  try {
    sessionStorage.setItem(encounterAftermathRecapStorageKey(userId, campaignId, encounterId), recap);
  } catch {
    /* storage blocked — the deep link still opens the recap form */
  }
}

export function readEncounterAftermathRecap(userId: number, campaignId: number, encounterId: number): string | null {
  try {
    return sessionStorage.getItem(encounterAftermathRecapStorageKey(userId, campaignId, encounterId));
  } catch {
    return null;
  }
}

export function clearEncounterAftermathRecap(userId: number, campaignId: number, encounterId: number): void {
  try {
    sessionStorage.removeItem(encounterAftermathRecapStorageKey(userId, campaignId, encounterId));
  } catch {
    /* storage blocked — nothing was stored */
  }
}
