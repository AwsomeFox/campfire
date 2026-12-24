/**
 * Campaign @-mention link targets (issue #64). Fetched once per campaign and
 * shared so the Markdown renderer can auto-link known entity names, and the
 * search box / pickers can offer them. Best-effort: a failed fetch just means
 * no auto-linking (never a page error).
 *
 * `targets` is every entity the caller's role may see. For a DM, those that
 * players cannot see are marked `hidden: true`; the `@` picker (MarkdownEditor.tsx)
 * leaves them out, while Markdown.tsx still resolves links to them.
 *
 * `refresh()` fetches again; the picker calls it when an `@` is typed, so an
 * entity created or renamed during this visit is offered without a reload. If
 * that fails, the list already loaded for this campaign stays.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { MentionTarget } from '@campfire/schema';
import { api, API } from '../lib/api';

type MentionsValue = {
  campaignId: number | undefined;
  targets: MentionTarget[];
  refresh: () => void;
};

const MentionsContext = createContext<MentionsValue>({ campaignId: undefined, targets: [], refresh: () => {} });

const NOTHING_LOADED = { campaignId: undefined, targets: [] as MentionTarget[] };

export function MentionsProvider({ campaignId, children }: { campaignId: number | undefined; children: ReactNode }) {
  const [loaded, setLoaded] = useState<{ campaignId: number | undefined; targets: MentionTarget[] }>(NOTHING_LOADED);
  const targets = loaded.campaignId === campaignId ? loaded.targets : NOTHING_LOADED.targets;
  const [refreshCount, setRefreshCount] = useState(0);

  useEffect(() => {
    if (campaignId === undefined) return;
    let cancelled = false;
    api
      .get<MentionTarget[]>(`${API}/campaigns/${campaignId}/mentions`)
      .then((rows) => {
        if (!cancelled) setLoaded({ campaignId, targets: rows });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [campaignId, refreshCount]);

  const refresh = useCallback(() => setRefreshCount((n) => n + 1), []);
  const value = useMemo(() => ({ campaignId, targets, refresh }), [campaignId, targets, refresh]);
  return <MentionsContext.Provider value={value}>{children}</MentionsContext.Provider>;
}

export function useMentions(): MentionsValue {
  return useContext(MentionsContext);
}
