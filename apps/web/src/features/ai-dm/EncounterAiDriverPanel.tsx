/**
 * The AI that runs the game, on the fight page (issue #427): its story and its controls, so that a
 * table does not have to leave the fight to steer it.
 *
 * The story is the app-wide one from `useAiDmLiveActivity` (no second SSE connection), and the
 * controls are the AI table's (`AiControls.tsx`).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EncounterWithCombatants } from '@campfire/schema';
import { useAuth } from '../../app/auth';
import { saveTranscript } from './transcript';
import { AiPathGuide } from './AiSetupChecklist';
import {
  AiBar, AiComposer, AiMore, AiPhaseNote, AiProblems, AiRememberSwitch, AiScene, AiSceneField, AiTools, AiUndoMessage, AiWaiting,
} from './AiControls';
import { AiNarration } from './AiNarration';
import { GroundingPanel } from './GroundingPanel';
import { TranscriptRow } from './AiDmTranscriptUi';
import { turnName, useAiControls } from './useAiControls';
import { useAiDmLiveActivity } from './useAiDmLiveActivity';
import {
  followLatestAfterUserScroll,
  isFeedNearBottom,
  shouldScrollTranscriptToTailOnMount,
  unreadAfterFeedGrowth,
} from './feedScrollFollow';
import { NARRATION_VISUAL_TRANSCRIPT } from './narrationAccessibility';
import { useDisclosure } from '../../components/useDisclosure';
import { Btn, Card, EmptyState } from '../../components/ui';
import { GameIcon } from '../../components/GameIcon';
import { UI_ICON_SIZE } from '../../lib/uiIcons';

export const ENCOUNTER_DRIVER_PANEL_ID = 'encounter-ai-driver-panel';

interface PanelProps {
  campaignId: number;
  encounterId: number;
  encounter: EncounterWithCombatants;
  isDm: boolean;
  canCompose: boolean;
}

export function EncounterAiDriverPanel(props: PanelProps) {
  const { t } = useTranslation();
  const { me, roleIn } = useAuth();
  const { mode } = useAiDmLiveActivity();
  const disclosure = useDisclosure({
    id: ENCOUNTER_DRIVER_PANEL_ID,
    regionLabel: t('encounters.driver.panelLabel'),
    focusManagement: true,
  });
  if (mode !== 'driver') return null;
  // Each person, role and campaign gets a panel of its own; only that it is open is the same.
  return <Panel key={`${me?.user.id}:${roleIn(props.campaignId)}:${props.campaignId}`} {...props} disclosure={disclosure} />;
}

function Panel({ campaignId, encounterId, encounter, isDm, canCompose, disclosure: { open, setOpen, buttonProps, regionProps } }: PanelProps & {
  disclosure: ReturnType<typeof useDisclosure>;
}) {
  const { t } = useTranslation();
  const { me, roleIn } = useAuth();
  const [answers, setAnswers] = useState(0);
  const { transcript, transcriptFetched, storyNews, dispatchTranscript, turnActive: streaming } = useAiDmLiveActivity();
  const story = { transcript, news: storyNews, dispatch: dispatchTranscript };
  const ai = useAiControls({
    campaignId,
    isDm,
    canAct: canCompose,
    streaming,
    story,
    fight: encounter.status === 'running' ? { turn: turnName(encounter) } : undefined,
    small: true,
    // Folded, the panel shows neither the story nor what waits. Whoever pressed may be back in the fight.
    showAnswer: (inStory) => {
      setOpen(true, false);
      if (inStory) setAnswers((n) => n + 1);
    },
    // Under the role it was made for, as the provider keeps it from then on.
    saveCopy: () => saveTranscript(me?.user.id ?? null, campaignId, transcript, 'activity', roleIn(campaignId) ?? undefined),
  });

  const transcriptRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const followLatestRef = useRef(true);
  const [followLatest, setFollowLatest] = useState(true);
  const [unreadBelow, setUnreadBelow] = useState(0);
  const prevEntryCountRef = useRef(transcript.entries.length);
  const transcriptMountScrollDoneRef = useRef(false);
  const ignoreScrollUnpinRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    transcriptMountScrollDoneRef.current = false;
    followLatestRef.current = true;
    setFollowLatest(true);
    setUnreadBelow(0);
    prevEntryCountRef.current = transcript.entries.length;
  }, [open, campaignId, encounterId, transcript.entries.length]);

  useEffect(() => {
    followLatestRef.current = followLatest;
  }, [followLatest]);

  const transcriptRevision = useMemo(() => {
    const last = transcript.entries[transcript.entries.length - 1];
    return `${transcript.entries.length}:${last?.id ?? ''}`;
  }, [transcript.entries]);

  useEffect(() => {
    if (!open) return;
    const prev = prevEntryCountRef.current;
    const next = transcript.entries.length;
    prevEntryCountRef.current = next;
    setUnreadBelow((unread) => unreadAfterFeedGrowth(unread, followLatestRef.current, prev, next));
  }, [open, transcript.entries.length]);

  const handleTranscriptScroll = useCallback(() => {
    if (ignoreScrollUnpinRef.current) return;
    const el = transcriptRef.current;
    if (!el) return;
    const near = isFeedNearBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
    const pin = followLatestAfterUserScroll(near);
    followLatestRef.current = pin;
    setFollowLatest((prev) => (prev === pin ? prev : pin));
    if (pin) setUnreadBelow(0);
  }, []);

  const pinTranscriptToTail = useCallback((el: HTMLDivElement) => {
    ignoreScrollUnpinRef.current = true;
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        ignoreScrollUnpinRef.current = false;
        const node = transcriptRef.current;
        if (node && followLatestRef.current) {
          node.scrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
        }
      });
    });
  }, []);

  const syncTranscriptTailScroll = useCallback(() => {
    const el = transcriptRef.current;
    if (!el || transcript.entries.length === 0) return;
    const canScroll = el.scrollHeight > el.clientHeight + 1;
    if (!transcriptMountScrollDoneRef.current) {
      if (!canScroll) return;
      transcriptMountScrollDoneRef.current = true;
      if (
        shouldScrollTranscriptToTailOnMount(
          transcript.entries.length,
          el.scrollTop,
          el.scrollHeight,
          el.clientHeight,
        )
      ) {
        pinTranscriptToTail(el);
        followLatestRef.current = true;
        setFollowLatest(true);
        setUnreadBelow(0);
      }
      return;
    }
    if (!canScroll) return;
    if (followLatestRef.current) {
      setUnreadBelow(0);
      pinTranscriptToTail(el);
    }
  }, [pinTranscriptToTail, transcript.entries.length]);

  // The story can stand below the window, also right after the panel opened.
  useEffect(() => {
    if (answers > 0) transcriptRef.current?.scrollIntoView({ block: 'nearest' });
  }, [answers]);

  const jumpToLatest = useCallback(() => {
    followLatestRef.current = true;
    setFollowLatest(true);
    setUnreadBelow(0);
    const el = transcriptRef.current;
    if (el) pinTranscriptToTail(el);
    else bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [pinTranscriptToTail]);

  useLayoutEffect(() => {
    if (!open) return;
    const el = transcriptRef.current;
    if (!el) return;
    const sync = () => syncTranscriptTailScroll();
    sync();
    const raf = window.requestAnimationFrame(() => window.requestAnimationFrame(sync));
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [open, transcriptRevision, syncTranscriptTailScroll]);

  return (
    <Card density="default" className="flex flex-col gap-0 overflow-hidden" data-testid="encounter-ai-driver-panel">
      <div className="flex flex-col items-start gap-2 p-3 pb-2">
        <Btn
          type="button"
          ghost
          density="compact"
          className="text-sm font-semibold flex items-center gap-2"
          data-testid="encounter-ai-driver-toggle"
          {...buttonProps}
        >
          <GameIcon slug="campfire" size={UI_ICON_SIZE.sm} />
          {t('encounters.driver.toggle')}
        </Btn>
        <AiBar ai={ai} />
        {!ai.toolsOpen && <AiProblems ai={ai} />}
      </div>

      {open && (
        <div {...regionProps} className="flex flex-col gap-3 px-3 pb-3 min-h-0 border-t border-[var(--color-divider)] pt-3">
          <AiWaiting ai={ai} fightOnScreen={encounterId} />
          <AiPhaseNote ai={ai} />
          <GroundingPanel campaignId={campaignId} isDm={isDm} />

          <AiPathGuide compact />

          <Card density="comfortable" flush className="relative flex flex-col min-h-[12rem] max-h-[min(40vh,22rem)] overflow-hidden">
            <div
              ref={transcriptRef}
              {...NARRATION_VISUAL_TRANSCRIPT}
              onScroll={handleTranscriptScroll}
              className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2"
              aria-label={t('encounters.driver.transcriptLabel')}
              aria-busy={streaming || undefined}
              tabIndex={0}
            >
              {transcript.entries.length === 0 ? (
                <EmptyState icon="campfire" title={t('table.emptyTitle')} hint={t('table.emptyHint')} />
              ) : (
                transcript.entries.map((entry) => (
                  <TranscriptRow
                    key={entry.id}
                    entry={entry}
                    campaignId={campaignId}
                    encounterId={encounterId}
                  />
                ))
              )}
              <div ref={bottomRef} />
            </div>
            {!followLatest && (
              <div className="absolute bottom-2 left-1/2 -translate-x-1/2 z-10">
                <Btn type="button" onClick={jumpToLatest} data-testid="encounter-driver-jump-latest">
                  {unreadBelow > 0
                    ? t('table.jumpToLatestUnread', { count: unreadBelow })
                    : t('table.jumpToLatest')}
                </Btn>
              </div>
            )}
          </Card>

          <AiComposer ai={ai} />
        </div>
      )}
      <AiNarration ai={ai} story={story} loading={!transcriptFetched} encounterId={encounterId} />
      <AiMore ai={ai}>
        <AiProblems ai={ai} />
        <AiScene ai={ai} />
        <AiSceneField ai={ai} />
        <AiTools ai={ai} />
        <AiRememberSwitch ai={ai} />
      </AiMore>
      <AiUndoMessage ai={ai} />
    </Card>
  );
}
