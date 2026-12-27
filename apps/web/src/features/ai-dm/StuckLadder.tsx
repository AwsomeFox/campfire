/**
 * AI-DM stuck-recovery UI (issue #340) — the player-facing surface for the stuck ladder
 * (#314). `AiControls` mounts its parts on the AI table and in the fight page's panel.
 *
 * It reads the THIN server truth (useAiDmSession → state/stuck/levers/vote/actingDm/
 * takeoverRequestedBy, #338) and drives the eight recovery endpoints on
 * ai-driver.controller.ts. Nothing here invents state: a lever is rendered only while the
 * server offers it in `session.levers[]`, and every mutation refetches the session so the
 * banner/vote/takeover surfaces reconcile live off server truth (the SSE stuck/recovered/
 * vote/takeover signals already invalidate the session query — see AiTablePage).
 *
 * Gating mirrors the server's role matrix (all enforced server-side; the client just hides
 * affordances a player can't use):
 *   - nudge/retry, flag, vote (open+cast), rules-lookup, handback → player+
 *   - grant-takeover → DM only
 *   - viewers → read-only (banners/vote render, no action controls)
 *
 * Recovery is automatic: a `recovered`/`state` SSE signal invalidates the session, so when
 * the seat leaves `awaiting_players`/`human_control` the banner simply unmounts, and the
 * transcript reducer drops the matching divider line.
 */
import { useEffect, useId, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { CampaignMember } from '@campfire/schema';
import { api, API, translateApiError } from '../../lib/api';
import { queryKeys, invalidateAiDm, type AiDmSession } from '../../lib/query';
import { formatTime } from '../../lib/format';
import { Btn, TextArea, TextInput } from '../../components/ui';
import { GameIcon } from '../../components/GameIcon';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { NoteAction } from './NoteAction';
import { serverStoryText } from './serverStoryText';
import { NO_TOOL, type ToolState } from './useAiControls';

/** The levers of the server that stand here. Pausing and asking to take over are in `AiBar`. */
type Lever = 'retry' | 'continue_without_ai' | 'nudge' | 'flag' | 'vote' | 'rules_lookup';

/** Recovery that has to stay in sight while the table is stopped; the rest are tools. */
const URGENT_LEVERS: Lever[] = ['retry', 'continue_without_ai'];
const TOOL_LEVERS: Lever[] = ['flag', 'vote', 'rules_lookup'];

type WaitingSection = 'stopped' | 'takeover' | 'vote';

interface StuckLadderProps {
  /**
   * Which part to render: something that needs an answer (`stopped` is a stopped turn or a human in
   * the seat), or the `tools` behind the More button.
   */
  section: 'tools' | WaitingSection;
  /** The state of the tools, held where it outlives the dialog they stand in. */
  kept?: [ToolState, Dispatch<SetStateAction<ToolState>>];
  /** Called after an action succeeds, so the surface that opened the tools can close them. */
  onDone?: (press?: string) => void;
  campaignId: number;
  session: AiDmSession;
  isDm: boolean;
  /** Player or DM — the server's `player+` bar for the shared levers. */
  canAct: boolean;
  /** This viewer's user id as the server keys it (String(users.id)); null for none. */
  myUserId: string | null;
  /** Inject a rules-lookup answer inline into the transcript as a system entry. */
  onRulesAnswer: (query: string, answer: string) => void;
}

export function StuckLadder({ section, kept, onDone, campaignId, session, isDm, canAct, myUserId, onRulesAnswer }: StuckLadderProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const own = useState(NO_TOOL);
  const [{ dialog, text, busy, error }, setState] = kept ?? own;
  const set = (change: Partial<ToolState>) => setState((old) => ({ ...old, ...change }));
  const closeForm = () => set({ dialog: null, text: '', error: null });
  // What a lever answered was about the turn that had stopped then, not about the next one.
  const stoppedAt = session.stuck?.since;
  const setOwn = own[1];
  useEffect(() => setOwn((old) => ({ ...old, error: null })), [setOwn, stoppedAt]);

  // Roster resolves the acting-DM / requester user ids to display names for the banners.
  const membersQuery = useQuery({
    queryKey: queryKeys.campaignMembers(campaignId),
    queryFn: () => api.get<CampaignMember[]>(`${API}/campaigns/${campaignId}/members`),
    enabled: canAct || session.state === 'human_control' || session.takeoverRequestedBy !== null,
  });
  const nameFor = useMemo(() => {
    const byUser = new Map<string, string>();
    for (const m of membersQuery.data ?? []) {
      byUser.set(String(m.userId), m.displayName || m.username || `#${m.userId}`);
    }
    return (userId: string | null | undefined): string => (userId ? byUser.get(userId) ?? userId : '');
  }, [membersQuery.data]);

  const stuck = session.state === 'awaiting_players' && session.stuck !== null;
  const humanControl = session.state === 'human_control';
  const vote = session.vote && !session.vote.resolved ? session.vote : null;

  /** Run a lever mutation: refetch the session on success, surface a 4xx verbatim. */
  async function run(key: string, fn: () => Promise<unknown>, onOk?: () => void) {
    set({ busy: key, error: null });
    try {
      await fn();
      invalidateAiDm(queryClient, campaignId);
      onOk?.();
      onDone?.(key);
    } catch (err) {
      set({ error: translateApiError(err, t) });
    } finally {
      set({ busy: null });
    }
  }

  const post = (path: string, body?: unknown) => api.post(`${API}/campaigns/${campaignId}/ai-dm/${path}`, body);

  function openDialog(d: ToolState['dialog']) {
    // A DM reads there who will get the words.
    if (isDm) void queryClient.invalidateQueries({ queryKey: queryKeys.aiDmSession(campaignId) });
    set({ dialog: dialog === d ? null : d, text: '', error: null });
  }

  // ---- Individual lever actions -----------------------------------------
  const doRetry = () => run('retry', () => post('nudge', {}));
  const doContinueWithoutAi = () => run('continue_without_ai', () => post('continue-without-ai'));
  const doNudge = (hint: string) =>
    run('nudge', () => post('nudge', hint.trim() ? { hint: hint.trim() } : {}), closeForm);
  const doFlag = (objection: string) =>
    run('flag', () => post('flag', { objection: objection.trim() }), closeForm);
  const doOpenVote = (kind: 'override' | 'pause') =>
    run('vote-open', () => post('vote', { action: 'open', kind }), closeForm);
  const doCastVote = (choice: boolean) => run(`cast-${choice}`, () => post('vote', { action: 'cast', choice }));
  /** Granting the seat or handing it back; its own dialog reports a failure. */
  const passSeat = (path: 'grant-takeover' | 'handback') => async (note: string) => {
    await post(path, note ? { note } : {});
    invalidateAiDm(queryClient, campaignId);
    onDone?.();
  };
  const doRulesLookup = (query: string) =>
    run('rules', async () => {
      const res = await api.post<{ query: string; result: string }>(
        `${API}/campaigns/${campaignId}/ai-dm/rules-lookup`,
        { query: query.trim() },
      );
      onRulesAnswer(res.query, res.result);
    }, closeForm);

  const offered = (levers: Lever[]) => levers.filter((lever) => session.levers?.includes(lever));
  // A hint is for a turn that stopped; there is no other to try again.
  const tools = canAct ? offered(stuck ? ['nudge', ...TOOL_LEVERS] : TOOL_LEVERS) : [];
  const showToolbar = section === 'tools' && tools.length > 0;
  const showStopped = section === 'stopped' && (stuck || humanControl);
  const showVote = section === 'vote' && vote !== null;
  const showTakeover = section === 'takeover' && isDm && !humanControl && !!session.takeoverRequestedBy;
  if (!showStopped && !showVote && !showTakeover && !showToolbar) return null;

  return (
    <div className="flex flex-col gap-2">
      {/* ---- Human-control banner (full-width, seat frozen) ---- */}
      {showStopped && humanControl && (
        <div
          className="cf-inset p-4 flex flex-col gap-2"
          style={{ borderColor: 'var(--color-accent)', background: 'color-mix(in srgb, var(--color-accent) 8%, transparent)' }}
          role="status"
        >
          <div className="flex items-center gap-2">
            <span className="flex text-lg"><GameIcon slug="microphone" size={UI_ICON_SIZE.md} /></span>
            <p className="text-sm font-semibold text-[var(--color-text)]">
              {t('ladder.humanControlTitle', { name: nameFor(session.actingDm?.memberId) })}
            </p>
          </div>
          {canAct && (
            <div className="cf-ai-table__need">
              <NoteAction
                key={session.actingDm?.grantedAt}
                label={t('ladder.handback')}
                placeholder={t('ladder.handbackNotePlaceholder')}
                submitLabel={t('ladder.handbackConfirm')}
                disabled={busy !== null}
                onSubmit={passSeat('handback')}
              />
            </div>
          )}
          <p className="text-xs text-[var(--color-neutral-400)]">{t('ladder.humanControlHint')}</p>
          {session.actingDm?.note && (
            <p className="text-xs text-[var(--color-neutral-400)] italic">
              {t('ladder.grantNoteLabel')} {session.actingDm.note}
            </p>
          )}
        </div>
      )}

      {/* ---- Stuck banner ---- */}
      {showStopped && stuck && session.stuck && (
        <div
          className="cf-inset p-4 flex flex-col gap-3"
          style={{ borderColor: 'var(--color-amber, #f59e0b)', background: 'color-mix(in srgb, var(--color-amber, #f59e0b) 8%, transparent)' }}
          role="alert"
        >
          <div className="flex items-start gap-2">
            <span className="flex text-lg"><GameIcon slug="hazard-sign" size={UI_ICON_SIZE.md} /></span>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-[var(--color-text)]">
                {t(`ladder.reason.${session.stuck.reason}`, { defaultValue: t('ladder.stuckTitle') })}
              </p>
              {/* The way out comes before the explanation, which may be cut off. */}
              <div className="cf-ai-table__need my-2">
                {canAct ? (
                  <LeverBar levers={offered(URGENT_LEVERS)} busy={busy} onLever={onLever} />
                ) : (
                  <p className="text-xs text-secondary">{t('ladder.viewerStuckHint')}</p>
                )}
                {canAct && session.stuck.reason !== 'budget_exhausted' && (
                  <p className="cf-ai-table__carry-on text-xs m-0">{t('ladder.stuckCarryOn')}</p>
                )}
              </div>
              <p className="text-sm text-[var(--color-neutral-200)] mt-0.5">{serverStoryText(t, session.stuck.detail)}</p>
              <p className="text-[11px] text-secondary mt-1">
                {t('ladder.stuckSince', { time: formatTime(session.stuck.since), turn: session.stuck.turn })}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ---- Open table vote ---- */}
      {showVote && vote && (
        <VoteCard
          vote={vote}
          myUserId={myUserId}
          canAct={canAct}
          busy={busy}
          onCast={doCastVote}
        />
      )}

      {/* ---- DM: pending human-takeover request → grant affordance ---- */}
      {showTakeover && (
        <div className="cf-inset p-3 flex flex-wrap items-center gap-2">
          <span className="text-sm"><GameIcon slug="hand" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" />{t('ladder.takeoverRequested', { name: nameFor(session.takeoverRequestedBy) })}</span>
          <div className="ms-auto cf-ai-table__need">
            <NoteAction
              key={session.takeoverRequestedBy}
              label={t('ladder.grantTakeover')}
              placeholder={t('ladder.grantNotePlaceholder')}
              submitLabel={t('ladder.grantConfirm')}
              disabled={busy !== null}
              onSubmit={passSeat('grant-takeover')}
            />
          </div>
        </div>
      )}

      {/* ---- Table tools ---- */}
      {showToolbar && (
        <div className="cf-inset p-2 flex flex-wrap items-center gap-2">
          <span className="text-[10px] font-bold uppercase tracking-widest text-secondary px-1">
            {t('ladder.tableTools')}
          </span>
          <LeverBar levers={tools} busy={busy} onLever={onLever} compact />
        </div>
      )}

      {/* ---- Dialogs shared by both bars ---- */}
      {dialog === 'nudge' && (
        <NoteDialog
          text={text}
          onText={(next) => set({ text: next })}
          placeholder={t('ladder.nudgeHintPlaceholder')}
          submitLabel={t('ladder.nudgeConfirm')}
          busy={busy === 'nudge'}
          forDms={isDm && session.leverForDms === true}
          onCancel={closeForm}
          onSubmit={doNudge}
          required={false}
        />
      )}
      {dialog === 'flag' && (
        <NoteDialog
          text={text}
          onText={(next) => set({ text: next })}
          placeholder={t('ladder.flagObjectionPlaceholder')}
          submitLabel={t('ladder.flagConfirm')}
          busy={busy === 'flag'}
          forDms={isDm && session.leverForDms === true}
          onCancel={closeForm}
          onSubmit={doFlag}
          required
        />
      )}
      {dialog === 'rules' && (
        <RulesDialog
          query={text}
          onQuery={(query) => set({ text: query })}
          busy={busy === 'rules'}
          onCancel={closeForm}
          onSubmit={doRulesLookup}
        />
      )}
      {dialog === 'vote' && (
        <div className="cf-inset p-3 flex flex-col gap-2">
          <p className="text-xs text-[var(--color-neutral-400)]">{t('ladder.voteOpenPrompt')}</p>
          <div className="flex flex-wrap gap-2">
            <Btn onClick={() => doOpenVote('override')} disabled={busy !== null}>
              {t('ladder.voteOpenOverride')}
            </Btn>
            <Btn onClick={() => doOpenVote('pause')} disabled={busy !== null}>
              {t('ladder.voteOpenPause')}
            </Btn>
            <Btn ghost onClick={closeForm} disabled={busy !== null}>
              {t('common.cancel', { defaultValue: 'Cancel' })}
            </Btn>
          </div>
        </div>
      )}

      {error && <p role="alert" className="text-xs text-rose-400 px-1">{error}</p>}
    </div>
  );

  // Route a lever button to its action / dialog.
  function onLever(lever: Lever) {
    switch (lever) {
      case 'retry':
        return void doRetry();
      case 'continue_without_ai':
        return void doContinueWithoutAi();
      case 'nudge':
        return openDialog('nudge');
      case 'flag':
        return openDialog('flag');
      case 'vote':
        return openDialog('vote');
      case 'rules_lookup':
        return openDialog('rules');
    }
  }
}

function LeverBar({
  levers,
  busy,
  onLever,
  compact = false,
}: {
  levers: Lever[];
  busy: string | null;
  onLever: (l: Lever) => void;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap gap-2">
      {levers.map((l) => (
        <Btn key={l} ghost={compact} onClick={() => onLever(l)} disabled={busy !== null}>
          {t(`ladder.lever.${l}`)}
        </Btn>
      ))}
    </div>
  );
}

/** Live open-vote card: kind, tally vs threshold, your ballot, cast yes/no. */
function VoteCard({
  vote,
  myUserId,
  canAct,
  busy,
  onCast,
}: {
  vote: NonNullable<AiDmSession['vote']>;
  myUserId: string | null;
  canAct: boolean;
  busy: string | null;
  onCast: (choice: boolean) => void;
}) {
  const { t } = useTranslation();
  const ballots = Object.values(vote.ballots);
  const yes = ballots.filter(Boolean).length;
  const no = ballots.length - yes;
  const myBallot = myUserId != null ? vote.ballots[myUserId] : undefined;
  const pct = vote.threshold > 0 ? Math.min(100, (yes / vote.threshold) * 100) : 0;

  return (
    <div className="cf-inset p-4 flex flex-col gap-2" role="group">
      <div className="flex items-center gap-2">
        <span className="flex text-lg"><GameIcon slug="vote" size={UI_ICON_SIZE.md} /></span>
        <p className="text-sm font-semibold text-[var(--color-text)]">
          {t(`ladder.voteTitle.${vote.kind}`)}
        </p>
      </div>
      {canAct && (
        <div className="flex gap-2 cf-ai-table__need">
          <Btn onClick={() => onCast(true)} disabled={busy !== null}>
            {t('ladder.voteCastYes')}
          </Btn>
          <Btn ghost onClick={() => onCast(false)} disabled={busy !== null}>
            {t('ladder.voteCastNo')}
          </Btn>
        </div>
      )}
      <div
        className="rounded-full overflow-hidden"
        style={{ height: 6, background: 'var(--color-neutral-800)' }}
        role="progressbar"
        aria-valuenow={yes}
        aria-valuemin={0}
        aria-valuemax={vote.threshold}
      >
        <div style={{ width: `${pct}%`, height: '100%', background: 'var(--color-accent)' }} />
      </div>
      <p className="text-[11px] text-secondary">
        {t('ladder.voteTally', { yes, threshold: vote.threshold, no })}
      </p>
      {myBallot !== undefined && (
        <p className="text-[11px] text-[var(--color-neutral-400)]">
          {t('ladder.voteYourBallot', { choice: myBallot ? t('ladder.voteYes') : t('ladder.voteNo') })}
        </p>
      )}
    </div>
  );
}

/** A one-field note/objection/hint dialog. `required` gates the submit on non-empty text. */
function NoteDialog({
  text,
  onText,
  placeholder,
  submitLabel,
  busy,
  forDms,
  required,
  onCancel,
  onSubmit,
}: {
  text: string;
  onText: (text: string) => void;
  placeholder: string;
  submitLabel: string;
  busy: boolean;
  /** Only DMs will read the words. */
  forDms: boolean;
  required: boolean;
  onCancel: () => void;
  onSubmit: (text: string) => void;
}) {
  const { t } = useTranslation();
  const readersId = useId();
  const canSubmit = !busy && (!required || text.trim().length > 0);
  return (
    <div className="cf-inset p-3 flex flex-col gap-2">
      <TextArea
        value={text}
        onChange={(e) => onText(e.target.value)}
        placeholder={placeholder}
        rows={2}
        disabled={busy}
        aria-describedby={readersId}
        autoFocus
      />
      <p id={readersId} className="text-xs text-secondary m-0">{t(forDms ? 'ladder.onlyDmsRead' : 'ladder.everybodyReads')}</p>
      <div className="flex gap-2">
        <Btn onClick={() => onSubmit(text)} disabled={!canSubmit}>
          {busy ? t('ladder.working') : submitLabel}
        </Btn>
        <Btn ghost onClick={onCancel} disabled={busy}>
          {t('common.cancel', { defaultValue: 'Cancel' })}
        </Btn>
      </div>
    </div>
  );
}

/** Rules-lookup dialog: a single question that routes to the compendium (no model budget). */
function RulesDialog({
  query,
  onQuery,
  busy,
  onCancel,
  onSubmit,
}: {
  query: string;
  onQuery: (query: string) => void;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (query: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="cf-inset p-3 flex flex-col gap-2">
      <p className="text-xs text-[var(--color-neutral-400)]">{t('ladder.rulesHint')}</p>
      <TextInput
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        placeholder={t('ladder.rulesPlaceholder')}
        disabled={busy}
        autoFocus
      />
      <div className="flex gap-2">
        <Btn onClick={() => onSubmit(query)} disabled={busy || query.trim().length === 0}>
          {busy ? t('ladder.working') : t('ladder.rulesConfirm')}
        </Btn>
        <Btn ghost onClick={onCancel} disabled={busy}>
          {t('common.cancel', { defaultValue: 'Cancel' })}
        </Btn>
      </div>
    </div>
  );
}
