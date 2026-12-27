/**
 * The controls of the AI that runs the game, for both places that have them: the AI table page and
 * the panel on the fight page. `useAiControls` holds what they do.
 */
import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAiDmGoOn, useAiDmToolConfirmations, useAiTurnProposals } from '../../lib/query';
import { AI_TABLE_FIELD, AI_TABLE_PREFIX } from '../../components/formFieldLabels';
import { Field } from '../../components/Field';
import { Toggle } from '../../components/Toggle';
import { Btn, Chip, Dialog, type ChipVariant } from '../../components/ui';
import { UndoSnackbar } from '../../components/UndoSnackbar';
import { AiTableWaiting, type WaitingItem } from './AiTableWaiting';
import { GoOnOffer } from './GoOnOffer';
import { appendQuickRequest } from './quickRequest';
import { StuckLadder } from './StuckLadder';
import { ToolConfirmationsPanel } from './ToolConfirmationsPanel';
import type { AiControlsState } from './useAiControls';

type Props = { ai: AiControlsState };

function AiStatusChip({ ai: { session, streaming, paused, humanControl, waitingForDm, isDm } }: Props) {
  const { t } = useTranslation();
  const [variant, label]: [ChipVariant, string] = streaming
    ? ['active', 'table.seatNarrating']
    : paused
      ? ['private', 'table.seatPaused']
      : humanControl
        ? ['dm', 'table.seatHumanControl']
        // A player learns that something waits, and no more. A DM has the changes themselves on the page.
        : waitingForDm && !isDm
          ? ['dm', 'table.waitingForDm']
          : session?.state === 'collaborative'
            ? ['dm', 'table.seatCollaborative']
            : ['available', 'table.seatIdle'];
  return <Chip variant={variant}>{t(label)}</Chip>;
}

/** Who holds the seat, and the controls that must never be more than a press away. The rest is behind More. */
export function AiBar({ ai, children }: Props & { children?: ReactNode }) {
  const { t } = useTranslation();
  const heldId = useId();
  const { session, isDm, canAct, paused, humanControl, busy, resumeHeld, toolsOpen } = ai;
  return (
    <div className={`cf-ai-table__bar${ai.small ? ' cf-ai-table__bar--small' : ''}`} role="group" aria-label={t('table.barLabel')}>
      <AiStatusChip ai={ai} />
      <p className="cf-ai-table__scene" title={session?.scene ?? undefined}>
        <span className="sr-only">{t('table.scene')}: </span>
        {session?.scene || t('table.noScene')}
      </p>
      {isDm && (
        <Btn
          ghost
          density="compact"
          onClick={ai.togglePause}
          disabled={busy.pause || resumeHeld}
          aria-describedby={resumeHeld ? heldId : undefined}
        >
          {paused ? t('table.resume') : t('table.pause')}
        </Btn>
      )}
      {/* For the button's description only: the pause banner of the app says it on screen. */}
      {resumeHeld && <span id={heldId} className="sr-only">{t('table.resumeHeld')}</span>}
      {/* A request, for a DM too: a DM then grants it. */}
      {canAct && !humanControl && session?.levers?.includes('request_takeover') && (
        <Btn ghost density="compact" onClick={ai.askToTakeOver} disabled={busy.takeover}>
          {t('table.takeOver')}
        </Btn>
      )}
      <Btn
        ghost
        density="compact"
        onClick={() => ai.setToolsOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={toolsOpen}
        aria-label={t('table.moreLabel')}
        data-testid="ai-table-more"
      >
        {t('table.more')}
      </Btn>
      {children}
    </div>
  );
}

/** What went wrong with the last press, until it is pressed again. */
export function AiProblems({ ai, also }: Props & { also?: string | null }) {
  return [...new Set([...ai.problems, also])].map((line) => line && (
    <p key={line} role="alert" className="text-xs text-rose-400 m-0">{line}</p>
  ));
}

function useLadder({ campaignId, session, isDm, canAct, myUserId, addRulesAnswer }: AiControlsState) {
  return session && { campaignId, session, isDm, canAct, myUserId, onRulesAnswer: addRulesAnswer };
}

/** What waits for an answer, most urgent first. The server can hold several of these at once. */
export function AiWaiting({ ai, fightOnScreen }: Props & { fightOnScreen?: number }) {
  const { t } = useTranslation();
  const { campaignId, session, isDm, humanControl, approvalFailures } = ai;
  const changes = useAiDmToolConfirmations(campaignId, isDm).data?.length ?? 0;
  const changesWaiting = changes + (useAiTurnProposals(campaignId, isDm).data?.length ?? 0);
  const canGoOn = useAiDmGoOn(campaignId, isDm);
  const ladder = useLadder(ai);

  const waiting: WaitingItem[] = [];
  if (ladder && (humanControl || (session?.state === 'awaiting_players' && session.stuck))) {
    waiting.push({
      key: 'stopped',
      label: humanControl ? t('table.waiting.human') : t('table.waiting.stopped'),
      panel: <StuckLadder section="stopped" {...ladder} />,
    });
  }
  // An answer that failed is still said when it was the last one waiting (#2292).
  if (isDm && (changesWaiting || approvalFailures.some((failure) => failure.campaignId === campaignId))) {
    waiting.push({
      key: 'approvals',
      label: t('table.waiting.approvals'),
      count: changesWaiting || undefined,
      panel: (
        <ToolConfirmationsPanel
          campaignId={campaignId}
          isDm={isDm}
          fightOnScreen={fightOnScreen}
          failures={approvalFailures}
          onFailures={ai.setApprovalFailures}
        />
      ),
    });
  }
  if (ladder && isDm && !humanControl && session?.takeoverRequestedBy) {
    waiting.push({ key: 'takeover', label: t('table.waiting.takeover'), panel: <StuckLadder section="takeover" {...ladder} /> });
  }
  if (ladder && session?.vote && !session.vote.resolved) {
    waiting.push({ key: 'vote', label: t('table.waiting.vote'), panel: <StuckLadder section="vote" {...ladder} /> });
  }
  // Last, because nothing is held up by it.
  if (canGoOn) {
    waiting.push({ key: 'go-on', label: t('table.goOn.button'), panel: <GoOnOffer key={campaignId} campaignId={campaignId} /> });
  }
  return <AiTableWaiting items={waiting} small={ai.small} />;
}

/** In the other states the server refuses. The whole table being paused pauses the AI too. */
const canChangePhase = ({ canAct, phase, paused, humanControl, waitingForDm }: AiControlsState) =>
  canAct && phase !== 'greeting' && phase !== 'wrap_up' && !paused && !humanControl && !waitingForDm;

function StartButton({ ai, ...look }: Props & { ghost?: boolean; density?: 'compact' }) {
  const { t } = useTranslation();
  return <Btn {...look} onClick={() => ai.changePhase('start-session')} disabled={ai.busy.phase || ai.streaming}>{t('table.startSession')}</Btn>;
}

/** The session opens, wraps up, or has ended. */
export function AiPhaseNote({ ai }: Props) {
  const { t } = useTranslation();
  if (ai.phase === 'active') return null;
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <p className="text-xs text-secondary m-0 flex-1 min-w-0" data-testid="ai-phase-note">
        {t(`table.phaseNote.${ai.phase}`)}
      </p>
      {/* An ended session has one way forward, so it is not folded away. */}
      {canChangePhase(ai) && ai.phase === 'ended' && <StartButton ai={ai} density="compact" />}
    </div>
  );
}

/** The dialog behind More; each page puts in it what it has. */
export function AiMore({ ai, children }: Props & { children: ReactNode }) {
  const { t } = useTranslation();
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const close = () => ai.setToolsOpen(false);
  if (!ai.toolsOpen) return null;
  return (
    <Dialog
      title={t('table.moreLabel')}
      titleId={titleId}
      titleAs="h2"
      onBackdropClick={close}
      initialFocusRef={closeRef}
      dialogTestId="ai-table-tools"
      style={{ width: 'min(560px, 100%)' }}
      afterBody={<div className="flex flex-col gap-4 min-h-0 overflow-y-auto">{children}</div>}
      actions={<Btn ref={closeRef} ghost onClick={close}>{t('common.close')}</Btn>}
    />
  );
}

export function AiScene({ ai: { session } }: Props) {
  const { t } = useTranslation();
  return (
    <div className="min-w-0 flex-1">
      <p className="text-[10px] font-bold uppercase tracking-widest text-secondary m-0">{t('table.scene')}</p>
      <p className="text-sm m-0 mt-1">{session?.scene || t('table.noScene')}</p>
      {session !== undefined && (
        <p className="text-[11px] text-secondary m-0 mt-0.5">{t('table.turnCount', { count: session.turnCount })}</p>
      )}
    </div>
  );
}

export function AiSceneField({ ai }: Props) {
  const { t } = useTranslation();
  if (!ai.isDm) return null;
  return (
    <Field
      idPrefix={AI_TABLE_PREFIX}
      name={AI_TABLE_FIELD.scene}
      label={t('table.sceneFieldLabel')}
      value={ai.scene}
      onChange={(e) => ai.setScene(e.target.value)}
      placeholder={t('table.sceneFieldPlaceholder')}
      help={t('table.sceneFieldHelp')}
      disabled={ai.submitting}
      optional
    />
  );
}

/** Start, wrap up, undo; then hint, dispute, vote and rules. Each is there only while it can work. */
export function AiTools({ ai }: Props) {
  const { t } = useTranslation();
  const ladder = useLadder(ai);
  const phase = canChangePhase(ai);
  const canUndo = ai.isDm && ai.session?.lastUndoableCommit;
  return (
    <>
      {(phase || canUndo) && (
        <div className="flex gap-2 flex-wrap">
          {phase && <StartButton ai={ai} ghost />}
          {phase && ai.isDm && ai.phase !== 'ended' && (
            <Btn ghost onClick={() => ai.changePhase('wrap-up')} disabled={ai.busy.phase || ai.streaming}>{t('table.wrapUp')}</Btn>
          )}
          {canUndo && (
            <Btn ghost onClick={() => void ai.undo().catch(() => { /* the page says it */ })} disabled={ai.busy.undo}>
              {t('table.undoAiAction')}
            </Btn>
          )}
        </div>
      )}
      {ladder && <StuckLadder section="tools" kept={[ai.tool, ai.setTool]} onDone={ai.toolDone} {...ladder} />}
    </>
  );
}

/** Off by default (#573): the server keeps the story, and a copy here can be read by whoever uses this device next. */
export function AiRememberSwitch({ ai }: Props) {
  const { t } = useTranslation();
  return (
    <div className="flex items-start gap-2 px-1">
      <Toggle
        checked={ai.remember}
        disabled={ai.viewerId === null}
        onChange={ai.toggleRemember}
        label={t('table.rememberTranscript')}
        title={t('table.rememberTranscriptHelp')}
        size={15}
        className="mt-0.5"
      />
      <div className="min-w-0">
        <span className="text-xs text-[var(--color-neutral-200)]">{t('table.rememberTranscript')}</span>
        <p className="text-[11px] text-secondary">{t('table.rememberTranscriptHelp')}</p>
      </div>
    </div>
  );
}

/** The moment the AI has acted. The button behind More covers the case where this is dismissed. */
export function AiUndoMessage({ ai: { isDm, undo, undoOffer, setUndoOffer } }: Props) {
  const { t } = useTranslation();
  if (!isDm || !undoOffer) return null;
  return (
    <UndoSnackbar
      key={undoOffer.chainId}
      message={t('table.undoAiSnackbar', { action: undoOffer.actionName || t('table.undoAiAction') })}
      onUndo={undo}
      onExpire={() => setUndoOffer(null)}
      successMessage={t('table.undoAiDone')}
    />
  );
}

export function AiComposer({ ai }: Props) {
  const { t } = useTranslation();
  const [quickOpen, setQuickOpen] = useState(false);
  const { session, fight, lockReason, closed, input, setInput, scene, submitting, submit } = ai;
  if (!ai.canAct) return <p className="text-xs text-center text-secondary py-2">{t('table.viewerHint')}</p>;

  // The AI stopped. With no budget left, a message cannot help.
  const awaiting = session?.state === 'awaiting_players' && session.stuck?.reason !== 'budget_exhausted';
  const quick = !ai.small && !lockReason;
  return (
    <form onSubmit={submit} className="cf-ai-table__composer" data-testid="ai-table-composer">
      {ai.isDm && scene.trim() && (
        <p className="text-xs text-secondary m-0 truncate" data-testid="ai-table-scene-queued">
          {t('table.sceneQueued', { scene: scene.trim() })}
        </p>
      )}
      {/* #874 — shortcuts into the box below: they add their words to it, and only Send sends. */}
      {quick && (
        <div
          id="ai-table-quick"
          className="cf-ai-table__quick"
          data-open={quickOpen}
          role="group"
          aria-label={t('table.quickActions.groupLabel')}
        >
          {(['simplify', 'recap', 'repeatCue', 'explain'] as const).map((action) => (
            <button
              key={action}
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 11.5, padding: '2px 8px' }}
              disabled={submitting}
              onClick={() => setInput((current) => appendQuickRequest(current, t(`table.quickActions.${action}Text`)))}
            >
              {t(`table.quickActions.${action}`)}
            </button>
          ))}
        </div>
      )}
      <div className="flex items-end gap-2">
        <Field
          idPrefix={AI_TABLE_PREFIX}
          name={AI_TABLE_FIELD.action}
          as="textarea"
          label={t('table.composerLabel')}
          className="field flex-1 min-w-0"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit(e as unknown as FormEvent);
          }}
          help={lockReason ?? t(awaiting ? 'table.composerHelpAwaiting' : 'table.composerHelp')}
          placeholder={lockReason ?? (fight
            ? fight.turn ? t('table.composerPlaceholderTurn', { name: fight.turn }) : t('table.composerPlaceholderCombat')
            : t('table.composerPlaceholder'))}
          disabled={closed}
          rows={2}
          minHeight={56}
          error={ai.submitError}
          style={{ resize: 'none' }}
        />
        {/* Where the row of quick requests would cost the story its height (small windows),
            this opens it; elsewhere CSS shows the row and hides this. */}
        {quick && (
          <button
            type="button"
            className="btn btn-secondary cf-ai-table__quick-toggle"
            aria-expanded={quickOpen}
            aria-controls="ai-table-quick"
            aria-label={t('table.quickActions.groupLabel')}
            title={t('table.quickActions.groupLabel')}
            onClick={() => setQuickOpen((open) => !open)}
          >
            <span aria-hidden="true">⋯</span>
          </button>
        )}
        <Btn type="submit" disabled={closed || !input.trim()}>
          {submitting ? t('table.sending') : t('table.send')}
        </Btn>
      </div>
    </form>
  );
}
