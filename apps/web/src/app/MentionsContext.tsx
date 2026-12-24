/**
 * Campaign @-mention link targets (issue #64). Fetched once per campaign and
 * shared so the Markdown renderer can auto-link known entity names, and the
 * search box / pickers can offer them. Best-effort: a failed fetch just means
 * no auto-linking (never a page error).
 *
 * `targets` is every entity the caller's role may see — a non-DM's response
 * already excludes a hidden npc/quest/faction/timeline event, an unexplored
 * location, or a story arc/beat entirely. A DM's response additionally marks
 * such a target `hidden: true`. Two different consumers read this with two
 * different rules (issue #2218 review): `Markdown.tsx` uses the full list,
 * `hidden` and all, to resolve/auto-link a mention in content the caller can
 * already see. The `@`-mention PICKER (MarkdownEditor.tsx) must additionally
 * exclude every `hidden` target from what it offers as a selectable
 * suggestion, even for the DM, since a recap is party-visible text — see
 * that component's own filtering of `targets` for the details.
 *
 * `refresh()`: the initial fetch happens once, when the campaign layout
 * mounts — a DM who creates or renames an entity AFTER that, then opens the
 * `@`-mention picker in the same visit, would otherwise keep offering the
 * stale list until a full reload. The mention picker calls this the moment a
 * `@` trigger starts, so it always offers the current roster without polling.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MentionTarget } from '@campfire/schema';
import { api, API } from '../lib/api';

type MentionsValue = {
  campaignId: number | undefined;
  targets: MentionTarget[];
  refresh: () => void;
};

const MentionsContext = createContext<MentionsValue>({ campaignId: undefined, targets: [], refresh: () => {} });

export function MentionsProvider({ campaignId, children }: { campaignId: number | undefined; children: ReactNode }) {
  const [targets, setTargets] = useState<MentionTarget[]>([]);
  // Bumped by refresh() to re-run the fetch effect without duplicating its body.
  const [nonce, setNonce] = useState(0);
  // Fetches started before the latest one must never win a race and overwrite
  // its fresher result with stale data.
  const latestRequestId = useRef(0);

  useEffect(() => {
    if (campaignId === undefined) {
      setTargets([]);
      return;
    }
    const requestId = ++latestRequestId.current;
    let cancelled = false;
    (async () => {
      try {
        const rows = await api.get<MentionTarget[]>(`${API}/campaigns/${campaignId}/mentions`);
        if (!cancelled && requestId === latestRequestId.current) setTargets(rows);
      } catch {
        if (!cancelled && requestId === latestRequestId.current) setTargets([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [campaignId, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  const value = useMemo(() => ({ campaignId, targets, refresh }), [campaignId, targets, refresh]);
  return <MentionsContext.Provider value={value}>{children}</MentionsContext.Provider>;
}

export function useMentions(): MentionsValue {
  return useContext(MentionsContext);
}
