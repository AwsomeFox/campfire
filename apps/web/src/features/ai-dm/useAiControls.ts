import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Character, DriverLastUndoableCommit, EncounterWithCombatants } from '@campfire/schema';
import { useAuth } from '../../app/auth';
import { api, API, ApiError, translateApiError } from '../../lib/api';
import { invalidateAiDm, invalidateTableSafety, queryKeys, useAiDmSession, useTableSafety } from '../../lib/query';
import { aiDmPauseRequest } from './aiDmPause';
import { nextUndoLeverState, resolveUndoPostError } from './aiDmUndoLever';
import type { StoryNews } from './narrationAccessibility';
import { messageArrived, newClientRef, speakerPrefix, type TranscriptAction, type TranscriptState } from './transcript';
import { isTranscriptRememberEnabled, setTranscriptRemember } from './transcriptPrivacy';
import type { ConfirmationFailure } from './ToolConfirmationsPanel';

/** The story as the page that shows it holds it. */
export interface AiStory {
  transcript: TranscriptState;
  /** Another object whenever the story starts anew: the DM erased it, or it is another one. */
  news: StoryNews;
  dispatch: (action: TranscriptAction) => void;
}

/** Which form of `StuckLadder` is open and what was typed there, the press that runs, and why the last one failed. */
export interface ToolState {
  dialog: 'nudge' | 'flag' | 'vote' | 'rules' | null;
  text: string;
  busy: string | null;
  error: string | null;
}
export const NO_TOOL: ToolState = { dialog: null, text: '', busy: null, error: null };

export const turnName = (fight: EncounterWithCombatants | undefined) =>
  fight?.combatants.find((c) => c.id === fight.currentCombatantId)?.name;

/** The campaign on screen, so that an undo that answers after a switch says nothing in the next one. */
let lastOpened: number | undefined;

/**
 * Everything with which people steer the AI that runs the game: for the AI table page and for the
 * panel on the fight page, which show it with `AiControls.tsx`. Who may do what is the server's to
 * decide.
 *
 * Give the component that calls this a `key` of campaign, person and role: what one of them typed or
 * was answered must not reach the next.
 */
export function useAiControls({ campaignId, isDm, canAct, streaming, story, fight, small = false, showAnswer, saveCopy }: {
  campaignId: number;
  isDm: boolean;
  /** Player or DM. A viewer only reads. */
  canAct: boolean;
  /** A turn of the AI runs. */
  streaming: boolean;
  story: AiStory;
  /** The fight that runs, and whose turn it is. */
  fight?: { turn?: string };
  /** There is little room: one waiting thing open at a time, and no row of quick requests. */
  small?: boolean;
  /** Something that was asked for is there now: in the story, or among what waits. */
  showAnswer?: (inStory: boolean) => void;
  /** Keep what is on screen on this device. */
  saveCopy: () => void;
}) {
  const { t } = useTranslation();
  const { me, ready } = useAuth();
  const queryClient = useQueryClient();
  const sessionQuery = useAiDmSession(campaignId);
  const session = sessionQuery.data;
  const latestStory = useRef(story);
  latestStory.current = story;
  const onScreen = useRef(false);
  useLayoutEffect(() => {
    lastOpened = campaignId;
    onScreen.current = true;
    return () => { onScreen.current = false; };
  }, [campaignId]);

  // The controls a table reaches for now and then, folded away so the story keeps the page.
  const [toolsOpen, setToolsOpen] = useState(false);
  // Here, so that closing what shows them does not lose a failure, nor what was typed.
  const [approvalFailures, setApprovalFailures] = useState<ConfirmationFailure[]>([]);
  const [tool, setTool] = useState(NO_TOOL);
  // What a tool answered was about the turn that had stopped then, not about the next one.
  const stoppedAt = session?.stuck?.since;
  useEffect(() => setTool((old) => ({ ...old, error: null })), [stoppedAt]);
  const toolsStillOpen = useRef(false);
  toolsStillOpen.current = toolsOpen;
  const answered = (inStory: boolean) => {
    if (onScreen.current) showAnswer?.(inStory);
  };
  /** Whoever closed More meanwhile is looking at something else, so nothing scrolls then. */
  const toolDone = (press?: string) => {
    answered(toolsStillOpen.current && press !== 'vote-open');
    setToolsOpen(false);
  };

  // ---- What the AI is doing ---------------------------------------------------------------------

  const paused = session?.state === 'paused';
  const humanControl = session?.state === 'human_control';
  // Until the session is read, its controls stand as in play instead of flickering.
  const phase = session?.phase ?? 'active';
  const ended = phase === 'ended';
  // #2452 — the AI takes no new turn while its changes wait for a DM.
  const waitingForDm = session?.waitingForDm === true;
  // While the whole table is paused the server refuses to resume the AI alone.
  const tableHeld = useTableSafety(isDm ? campaignId : undefined).data?.active === true;

  // ---- One press, one request ---------------------------------------------------------------------

  type Press = 'pause' | 'takeover' | 'phase' | 'undo';
  const [busy, setBusy] = useState<Partial<Record<Press, boolean>>>({});
  const [problems, setProblems] = useState<Partial<Record<Press, string | null>>>({});
  const say = useCallback((press: Press, problem: string | null) => setProblems((old) => ({ ...old, [press]: problem })), []);
  useEffect(() => say('pause', null), [say, tableHeld]);

  /** Rejects when the server did not do it, after saying so on the page. */
  async function send(press: Press, path: string, explain: (err: unknown) => string | null, body?: unknown) {
    setBusy((old) => ({ ...old, [press]: true }));
    say(press, null);
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/${path}`, body);
      invalidateAiDm(queryClient, campaignId);
    } catch (err) {
      say(press, explain(err));
      throw err;
    } finally {
      setBusy((old) => ({ ...old, [press]: false }));
    }
  }
  const shown = () => { /* the page says it */ };

  const togglePause = () => {
    // #1501 — the strict /pause DTO needs { paused }; see aiDmPauseRequest.
    const { action, body } = aiDmPauseRequest(paused);
    // It may have been refused because someone has just paused the whole table.
    void send('pause', action, () => t('table.pauseFailed'), body).catch(() => invalidateTableSafety(queryClient, campaignId));
  };
  const askToTakeOver = () => void send('takeover', 'request-takeover', (err) => translateApiError(err, t), {})
    .then(() => answered(!isDm), shown);
  /** Each runs a turn of the AI. The server refuses a second one while the first runs. */
  const changePhase = (path: 'start-session' | 'wrap-up') =>
    void send('phase', path, (err) => translateApiError(err, t, { fallbackKey: 'table.lifecycleFailed' }))
      .then(() => toolDone(), shown);

  // ---- Undoing what the AI did last (#1501) -----------------------------------------------------

  const [undoOffer, setUndoOffer] = useState<DriverLastUndoableCommit | null>(null);
  // What was there to undo when the page opened is not offered again; see `nextUndoLeverState`.
  const undoSeen = useRef<{ seeded: boolean; seenChainId: string | null }>({ seeded: false, seenChainId: null });
  useEffect(() => {
    const { pop, ...seen } = nextUndoLeverState({
      sessionFetched: sessionQuery.isFetched,
      commit: session?.lastUndoableCommit ?? null,
      ...undoSeen.current,
    });
    undoSeen.current = seen;
    if (pop) setUndoOffer(pop);
  }, [session?.lastUndoableCommit, sessionQuery.isFetched]);

  /** Rejects unless this press undid the action: UndoSnackbar says "done" when this resolves. */
  async function undo(): Promise<void> {
    if (busy.undo) throw new Error('Another undo is still running.');
    // A newer action's message can appear while this runs; only the one shown now may close.
    const closing = undoOffer?.chainId;
    const closeOffer = () => setUndoOffer((now) => (now?.chainId === closing ? null : now));
    await send('undo', 'undo', (err) => {
      const outcome = resolveUndoPostError(
        err instanceof ApiError ? err.status : undefined,
        translateApiError(err, t) || t('table.undoAiFailed'),
      );
      if (outcome.dismissSnackbar) closeOffer();
      if (outcome.invalidateSession) invalidateAiDm(queryClient, campaignId);
      return outcome.errorMessage;
    });
    if (lastOpened !== campaignId) throw new Error('The campaign is no longer on screen.');
    closeOffer();
    setToolsOpen(false);
  }

  // ---- Writing to the AI ----------------------------------------------------------------------

  const characterId = me?.memberships.find((m) => m.campaignId === campaignId)?.characterId ?? undefined;
  const { data: characters, isError: charactersUnread } = useQuery({
    queryKey: queryKeys.campaignCharacters(campaignId),
    queryFn: () => api.get<Character[]>(`${API}/campaigns/${campaignId}/characters`),
    enabled: canAct && characterId !== undefined,
  });
  const memberName = me?.user.displayName || me?.user.username || t('table.you');
  const characterName = characters?.find((c) => c.id === characterId)?.name;
  // A player never speaks under another name because their character has not been read.
  const speakerUnknown = canAct && !isDm && characterId !== undefined && !characters;

  // An AI problem never closes the box (#2232): a new message also gets the AI going again.
  const lockReason = streaming
    ? t('table.composerLockedStreaming')
    : paused
      ? t('table.composerLockedPaused')
      : humanControl
        ? t('table.composerLockedHuman')
        : ended
          ? t('table.composerLockedEnded')
          : waitingForDm
            ? t(isDm ? 'table.composerLockedApproval' : 'table.waitingForDm')
            : speakerUnknown && charactersUnread
              ? t('table.composerNoCharacter')
              : null;

  const [input, setInput] = useState('');
  const [scene, setScene] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const closed = lockReason !== null || speakerUnknown || submitting;

  async function submit(e: FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || closed) return;
    setSubmitting(true);
    setSubmitError(null);
    // #572: the server's own line replaces this page's copy by this token, not by its words, which
    // two players may both type.
    const clientRef = newClientRef();
    const { news } = story;
    news.newIds.add(clientRef);
    const empty = () => {
      setInput('');
      setScene('');
    };
    try {
      await api.post(`${API}/campaigns/${campaignId}/ai-dm/message`, {
        // `input` is what the AI reads, with the speaker's name (#317); `displayText` is what the table reads.
        input: `${speakerPrefix(memberName, characterName)} ${text}`,
        characterId,
        clientRef,
        characterName,
        displayText: text,
        ...(isDm && scene.trim() ? { scene: scene.trim() } : {}),
      });
      // Not into a story that was erased meanwhile, nor into another person's.
      if (onScreen.current && latestStory.current.news === news) {
        story.dispatch({ type: 'localPlayer', memberName, characterName, text, clientRef });
      }
      empty();
    } catch (err) {
      if (messageArrived(latestStory.current.transcript, clientRef, err)) empty();
      else setSubmitError(translateApiError(err, t));
    } finally {
      setSubmitting(false);
    }
  }

  const addRulesAnswer = (query: string, answer: string) => {
    const id = newClientRef();
    story.news.newIds.add(id);
    story.dispatch({ type: 'localSystem', variant: 'rules', text: answer, data: { query }, id });
  };

  // ---- The copy on this device (#573) -----------------------------------------------------------

  const viewerId = ready ? me?.user.id ?? null : null;
  const [remember, setRemember] = useState(false);
  useEffect(() => setRemember(isTranscriptRememberEnabled(viewerId)), [viewerId]);
  const toggleRemember = () => {
    // Switching it off also erases the copy.
    setTranscriptRemember(viewerId, !remember);
    setRemember(!remember);
    if (!remember) saveCopy();
  };

  return {
    campaignId, isDm, canAct, small, session, streaming, fight,
    myUserId: me ? String(me.user.id) : null,
    toolsOpen, setToolsOpen, tool, setTool, toolDone, approvalFailures, setApprovalFailures,
    paused, humanControl, phase, waitingForDm, resumeHeld: tableHeld && paused,
    // More says beside the form what went wrong with a tool.
    busy, problems: [...Object.values(problems), toolsOpen ? null : tool.error].filter((problem) => problem != null),
    togglePause, askToTakeOver, changePhase, undo, undoOffer, setUndoOffer,
    lockReason, closed, input, setInput, scene, setScene, submitting, submitError, submit, addRulesAnswer,
    viewerId, remember, toggleRemember,
  };
}

export type AiControlsState = ReturnType<typeof useAiControls>;
