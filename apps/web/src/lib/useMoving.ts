import { useCallback, useEffect, useState } from 'react';

/** A press on a decision counts only when the list has been the same for this long. */
export const SETTLE_MS = 700;

/**
 * True for a moment after a list has changed. Its buttons move then: the second tap of a double tap, or
 * a press already on its way, must not decide on something that has only just come under it (#2366).
 * `shown` names what the list shows, and is undefined until it is there. The function starts the moment
 * again without a change.
 */
export function useMoving(shown: string | undefined): [boolean, () => void] {
  const [settled, setSettled] = useState(shown);
  if (settled === undefined && shown !== undefined) setSettled(shown);
  useEffect(() => {
    if (settled === shown) return;
    const timer = setTimeout(() => setSettled(shown), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settled, shown]);
  return [settled !== shown, useCallback(() => setSettled(''), [])];
}
