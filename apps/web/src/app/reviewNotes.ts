import { useCallback, useEffect, useState } from 'react';

/** What was typed on the Review page and not sent yet. Its tabs are pages that come and go; this stays. */
const kept = new Map<string, unknown>();

/** Like `useState`, but the value is still there when the DM comes back from another Review tab. */
export function useKeptInReview<T>(key: string, initial: T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => (kept.has(key) ? (kept.get(key) as T) : initial));
  const keep = useCallback((next: T) => {
    kept.set(key, next);
    setValue(next);
  }, [key]);
  return [value, keep];
}

/** Call when what is kept under `key` was sent. */
export function forgetInReview(key: string): void {
  kept.delete(key);
}

/** Forgets everything when the DM leaves the Review page of this campaign, or signs out. */
export function useForgetAfterReview(reviewCampaignId: number | undefined): void {
  useEffect(() => () => kept.clear(), [reviewCampaignId]);
}
