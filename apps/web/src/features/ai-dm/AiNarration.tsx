import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { systemText } from './AiDmTranscriptUi';
import {
  formatNarrationLogAddition,
  hearStory,
  NARRATION_LOG_LIVE_REGION,
  NARRATION_STATUS_LIVE_REGION,
  nextComposerStatusAnnouncement,
  resolveComposerA11ySnapshot,
  type ComposerA11ySnapshot,
  type NarrationLogAddition,
  type NarrationLogCursor,
} from './narrationAccessibility';
import { resolveToolActivity } from './toolActivity';
import type { AiControlsState, AiStory } from './useAiControls';

/**
 * What a screen reader hears (#1077): each new line of the story once it is whole, and when the box
 * to write in closes and opens. The story on screen changes word by word and is not read out.
 */
export function AiNarration({ ai, story, loading, encounterId }: {
  ai: AiControlsState;
  story: AiStory;
  /** Until the story is here nobody knows which lines are old. */
  loading: boolean;
  encounterId: number | undefined;
}) {
  const { t } = useTranslation();
  const { campaignId, canAct, streaming, lockReason } = ai;
  const { news, transcript: { entries } } = story;
  const [heard, setHeard] = useState<NarrationLogAddition[]>([]);
  const [status, setStatus] = useState('');
  const cursorRef = useRef<NarrationLogCursor | null>(null);
  const composerRef = useRef<ComposerA11ySnapshot | null>(null);
  /** This was here while the story loaded, so what came in live meanwhile is news to its reader. */
  const waitedRef = useRef(false);

  // Before paint: nothing of another story, or of one that was erased, may be heard for a moment.
  useLayoutEffect(() => {
    cursorRef.current = null;
    setHeard([]);
  }, [news]);

  useEffect(() => {
    if (loading) {
      cursorRef.current = null;
      waitedRef.current = true;
      return;
    }
    const { cursor, additions } = hearStory(entries, cursorRef.current, {
      newIds: waitedRef.current ? news.newIds : new Set(),
      oldIds: news.oldIds,
    });
    waitedRef.current = false;
    cursorRef.current = cursor;
    if (additions.length > 0) setHeard((before) => [...before, ...additions]);
  }, [entries, loading, news]);

  useEffect(() => {
    const next = resolveComposerA11ySnapshot(streaming, lockReason);
    const message = nextComposerStatusAnnouncement(composerRef.current, next, {
      streaming: t('table.composerLockedStreaming'),
      // A viewer has no box to write in.
      ready: canAct ? t('table.composerUnlocked') : t('table.narrationReady'),
    });
    composerRef.current = next;
    if (message) setStatus(message);
  }, [streaming, lockReason, canAct, t]);

  /** In the words that stand in the story. */
  const words = (addition: NarrationLogAddition) =>
    addition.kind === 'tool' && addition.name
      ? {
          ...addition,
          text: resolveToolActivity({
            type: 'tool',
            campaignId,
            name: addition.name,
            isError: addition.isError === true,
            proposed: addition.proposed === true,
            encounterId: addition.encounterId,
            at: addition.at ?? '',
          }, { campaignId, encounterId }).label,
        }
      : addition;

  return (
    <>
      <div {...NARRATION_LOG_LIVE_REGION} aria-label={t('table.narrationLogLabel')} className="sr-only" data-testid="ai-narration-log">
        {heard.map((addition) => (
          <p key={addition.id}>
            {formatNarrationLogAddition(words(addition), {
              formatOutcome: (outcome) => t(`table.change.${outcome}`),
              formatDropped: () => t('table.unread.dropped'),
              dm: t('aiStory.dm'),
              formatPlayedBy: (character, name) => t('aiStory.playedBy', { character, name }),
              formatSystem: ({ id, variant, text, data }) => systemText({ id, kind: 'system', variant, text, data, at: '' }, t),
            })}
          </p>
        ))}
      </div>
      <div {...NARRATION_STATUS_LIVE_REGION} className="sr-only" data-testid="ai-narration-status">{status}</div>
    </>
  );
}
