/**
 * Campaign @-mention link targets (issue #64). Fetched once per campaign and
 * shared so the Markdown renderer can auto-link known entity names, and the
 * search box / pickers can offer them. Best-effort: a failed fetch just means
 * no auto-linking (never a page error).
 *
 * `targets` is the SAME player-visible set regardless of the caller's role,
 * even for the DM (issue #2218 review redesign): the picker must never be
 * able to insert a mention of something a player can't already see, so a
 * hidden npc/quest/faction/timeline event, an unexplored location, or a
 * DM-only story arc/beat is never offered as a selectable suggestion.
 * `hiddenNames` is a DM-only hint (bare names, no id/type) for the picker's
 * "not offered here" message — omitted entirely for any other role.
 *
 * `refresh()`: the initial fetch happens once, when the campaign layout
 * mounts — a DM who creates or renames an entity AFTER that, then opens the
 * `@`-mention picker in the same visit, would otherwise keep offering the
 * stale list until a full reload. The mention picker calls this the moment a
 * `@` trigger starts, so it always offers the current roster without polling.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MentionsResponse, MentionTarget } from '@campfire/schema';
import { api, API } from '../lib/api';

type MentionsValue = {
  campaignId: number | undefined;
  targets: MentionTarget[];
  hiddenNames: string[];
  refresh: () => void;
};

const EMPTY: MentionsValue = { campaignId: undefined, targets: [], hiddenNames: [], refresh: () => {} };
const MentionsContext = createContext<MentionsValue>(EMPTY);

export function MentionsProvider({ campaignId, children }: { campaignId: number | undefined; children: ReactNode }) {
  const [targets, setTargets] = useState<MentionTarget[]>([]);
  const [hiddenNames, setHiddenNames] = useState<string[]>([]);
  // Bumped by refresh() to re-run the fetch effect without duplicating its body.
  const [nonce, setNonce] = useState(0);
  // Fetches started before the latest one must never win a race and overwrite
  // its fresher result with stale data.
  const latestRequestId = useRef(0);

  useEffect(() => {
    if (campaignId === undefined) {
      setTargets([]);
      setHiddenNames([]);
      return;
    }
    const requestId = ++latestRequestId.current;
    let cancelled = false;
    (async () => {
      try {
        const res = await api.get<MentionsResponse>(`${API}/campaigns/${campaignId}/mentions`);
        if (!cancelled && requestId === latestRequestId.current) {
          setTargets(res.targets);
          setHiddenNames(res.hiddenNames ?? []);
        }
      } catch {
        if (!cancelled && requestId === latestRequestId.current) {
          setTargets([]);
          setHiddenNames([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [campaignId, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  const value = useMemo(() => ({ campaignId, targets, hiddenNames, refresh }), [campaignId, targets, hiddenNames, refresh]);
  return <MentionsContext.Provider value={value}>{children}</MentionsContext.Provider>;
}

export function useMentions(): MentionsValue {
  return useContext(MentionsContext);
}
