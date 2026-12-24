import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { SafetyHoldRecovery, TableSafetyHold } from '@campfire/schema';
import { api, API } from '../lib/api';
import { invalidateTableSafety, queryKeys, useTableSafety } from '../lib/query';
import { UI_ICON_SIZE } from '../lib/uiIcons';
import { useCampaignAccess } from '../app/CampaignAccessContext';
import { useAnnounce } from './Announcer';
import { GameIcon } from './GameIcon';
import { useKeyboardCommandHint, useKeyboardGuardedAction } from './KeyboardCommandProvider';
import { Btn, Dialog, ErrorNote, TextArea, TextInput } from './ui';

const RECOVERIES: readonly SafetyHoldRecovery[] = ['resume', 'rewind', 'veil', 'scene_change', 'end'];

const SAFETY_BANNER_ID = 'cf-safety-banner';

/** After this long without an answer, tell the person to stop the game out loud. */
const STALLED_AFTER_MS = 5_000;

/**
 * Raise the campaign's hold, and say how the last try is going.
 *
 * The state lives in the mutation cache, so the buttons, the dialog and the keyboard shortcut
 * share it. That matters when the server is slow: the person can close the dialog, the pause
 * still goes through, and the bar below reports a problem that comes after the dialog is gone.
 *
 * `sending` ends when the request counts as stalled: from then on a new press sends a new one.
 * The server treats a repeat as harmless.
 */
function useRaiseSafetyHold(campaignId: number) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const mutationKey = useMemo(() => ['raise-safety-hold', campaignId], [campaignId]);

  const { mutate } = useMutation({
    mutationKey,
    // Offline, fail now and say so. The default waits silently for the connection to return.
    networkMode: 'always',
    mutationFn: (anonymous: boolean) =>
      api.post<TableSafetyHold>(`${API}/campaigns/${campaignId}/safety/hold`, { anonymous }),
    // A late answer can be older than what the page knows: a DM may have resumed play since.
    onSuccess: (hold) => queryClient.setQueryData<TableSafetyHold>(
      queryKeys.tableSafety(campaignId),
      (known) => (known && known.updatedAt >= hold.updatedAt ? known : hold),
    ),
    onSettled: () => { invalidateTableSafety(queryClient, campaignId); },
  });

  const last = useMutationState({
    filters: { mutationKey },
    select: ({ state }) => ({ status: state.status, submittedAt: state.submittedAt }),
  }).at(-1);
  const pending = last?.status === 'pending';
  const stalled = useStalled(pending ? last.submittedAt : null);

  const raise = useCallback((anonymous: boolean) => {
    // Read from the cache, not from this render, so that a quick double press sends one.
    const sending = queryClient.getMutationCache().findAll({ mutationKey, status: 'pending' })
      .some(({ state }) => Date.now() - state.submittedAt < STALLED_AFTER_MS);
    if (!sending) mutate(anonymous);
  }, [mutate, mutationKey, queryClient]);

  /** Stop reporting every try so far. One still under way goes on, but no longer matters here. */
  const forget = useCallback(() => {
    const cache = queryClient.getMutationCache();
    for (const attempt of cache.findAll({ mutationKey })) cache.remove(attempt);
  }, [mutationKey, queryClient]);

  // The messages are intentionally about what to do next, not about the HTTP status. Someone
  // reading this has already decided the table needs to stop; a stack of jargon does not
  // help them, "say it out loud" does.
  const failed = last?.status === 'error';
  const problem = failed ? t('safety.activateFailed') : stalled ? t('safety.activateStalled') : null;

  return { raise, forget, pending, sending: pending && !stalled, failed, problem };
}

function useStalled(since: number | null): boolean {
  const [stalledSince, setStalledSince] = useState<number | null>(null);
  useEffect(() => {
    if (since === null) return;
    const timer = setTimeout(() => setStalledSince(since), Math.max(0, since + STALLED_AFTER_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [since]);
  return since !== null && stalledSince === since;
}

/** Not a live region: `SafetyHoldBar` announces the message, or it would be read twice. */
function PauseProblem({ message, onClose }: { message: string; onClose?: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="cf-inset cf-density-default cf-safety-problem" data-testid="safety-problem">
      <span>{message}</span>
      {onClose && <Btn ghost density="compact" onClick={onClose}>{t('safety.close')}</Btn>}
    </div>
  );
}

/**
 * "Pause the table" — how any member stops play, from any campaign page (issue #599).
 *
 * Layout puts it in the desktop sidebar and the phone top bar. The encounter cockpit covers
 * the sidebar, so it carries a copy in its own header. None of those spots takes a row away
 * from the page, which is why the control had once been cut back to the AI Table.
 *
 *  - It never asks for a reason, and it does not check your role: viewers can press it.
 *  - It asks once before pausing. On a phone the button is only an icon next to Search and
 *    Notifications, and only a DM can undo a pause. "Pause the table" has the focus, so it is
 *    two taps, or Enter twice.
 *  - Nobody is told who pressed it unless that person ticks the box.
 *  - It does not wait for the hold to load. If that read fails, the button is still there.
 */
export function PauseTableButton({
  campaignId,
  iconOnly = false,
  className = '',
}: {
  campaignId: number;
  iconOnly?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const { data: hold } = useTableSafety(campaignId);
  const shortcut = useKeyboardCommandHint('safetyHold');
  const [confirming, setConfirming] = useState(false);
  const active = hold?.active === true;

  // Paused, by this person or by someone else while they were deciding. This button is about
  // to disappear and could not take the focus back from the dialog, so the banner gets it.
  useEffect(() => {
    if (!active || !confirming) return;
    setConfirming(false);
    requestAnimationFrame(() => document.getElementById(SAFETY_BANNER_ID)?.focus());
  }, [active, confirming]);

  if (active) return null;

  return (
    <>
      <button
        type="button"
        className={`cf-pause-table ${iconOnly ? 'cf-pause-table-icon' : ''} ${className}`.trim()}
        onClick={() => setConfirming(true)}
        aria-haspopup="dialog"
        aria-label={iconOnly ? t('safety.hold') : undefined}
        aria-keyshortcuts={shortcut.ariaKeyshortcuts}
        title={`${t('safety.holdTitle')}${shortcut.titleSuffix}`}
        data-testid="safety-hold-btn"
      >
        <GameIcon slug="hand" size={UI_ICON_SIZE.sm} />
        {!iconOnly && t('safety.hold')}
      </button>
      {confirming && <PauseTableDialog campaignId={campaignId} onClose={() => setConfirming(false)} />}
    </>
  );
}

function PauseTableDialog({ campaignId, onClose }: { campaignId: number; onClose: () => void }) {
  const { t } = useTranslation();
  const { raise, pending, sending, problem } = useRaiseSafetyHold(campaignId);
  const [anonymous, setAnonymous] = useState(true);
  const titleId = useId();
  const bodyId = useId();
  const pauseRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog
      title={t('safety.confirmTitle')}
      titleId={titleId}
      titleAs="h2"
      bodyId={bodyId}
      descId={bodyId}
      // Always closable: a request can wait for minutes, and closing does not cancel it.
      onBackdropClick={onClose}
      ariaBusy={sending}
      initialFocusRef={pauseRef}
      dialogTestId="safety-confirm"
      afterBody={
        <>
          <label className="cf-safety-anon">
            <input
              type="checkbox"
              checked={!anonymous}
              disabled={sending}
              onChange={(e) => setAnonymous(!e.target.checked)}
              data-testid="safety-attribute"
            />
            {t('safety.attribute')}
          </label>
          {problem && <PauseProblem message={problem} />}
        </>
      }
      actions={
        <>
          <Btn ghost onClick={onClose}>{t(pending ? 'safety.close' : 'safety.cancel')}</Btn>
          {/* Not Btn's `busy`, which disables the button: that drops the keyboard focus, and after a
              failure the next Enter has to press this button again. */}
          <Btn
            danger
            ref={pauseRef}
            aria-disabled={sending || undefined}
            className={sending ? 'cf-gated-disabled' : ''}
            // Enter still held down from opening the dialog must not confirm it.
            onKeyDown={(e) => { if (e.repeat && e.key === 'Enter') e.preventDefault(); }}
            onClick={() => raise(anonymous)}
            data-testid="safety-confirm-submit"
          >
            {t('safety.hold')}
          </Btn>
        </>
      }
    >
      {t('safety.confirmBody')}
    </Dialog>
  );
}

/**
 * The "table is paused" banner (issue #599). Layout mounts it once, for every campaign page,
 * inside its sticky top strip, so it stays on screen while a page scrolls. It takes no room
 * while the table is running.
 *
 * It reads the same for everyone except for the last sentence, which says who can resume. It
 * names the person who paused only if they chose to be named.
 *
 * It also owns the keyboard shortcut, because it is the one part that is always mounted. The
 * shortcut pauses at once, also while typing, so a slipped key can pause the table. That is a
 * choice: stopping fast matters more, and a DM can resume.
 *
 * Resuming is the slow direction on purpose: the DM opens a dialog and picks how play goes on.
 */
export function SafetyHoldBar({ campaignId }: { campaignId: number }) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const { isDm, writable } = useCampaignAccess();
  const { data: hold } = useTableSafety(campaignId);
  const { raise, forget, failed, problem } = useRaiseSafetyHold(campaignId);
  const [releasing, setReleasing] = useState(false);

  const active = hold?.active === true;

  useKeyboardGuardedAction('safetyHold', {
    // Always taken, so the browser never acts on the keys instead.
    canExecute: () => true,
    execute: () => { if (!active) raise(true); },
  });

  const who = hold?.activatedByName
    ? t('safety.pausedByNamed', { name: hold.activatedByName })
    : t('safety.pausedByAnyone');
  // The server refuses to lift a hold on an archived campaign, so do not offer it there.
  const next = !isDm ? t('safety.resumeHintMember') : writable ? t('safety.resumeHintDm') : t('safety.resumeHintArchived');
  const message = `${t('safety.paused')} ${who} ${next}`;

  // Announce both changes. The banner itself is not a live region, or it would be read twice.
  const wasActive = useRef(false);
  useEffect(() => {
    if (active === wasActive.current) return;
    wasActive.current = active;
    announce(active ? message : t('safety.resumed'), { assertive: active });
  }, [active, announce, message, t]);

  // The same goes for a problem. The announcer is also heard while a dialog is open.
  useEffect(() => {
    if (problem && !active) announce(problem, { assertive: true });
  }, [active, announce, problem]);

  useEffect(() => {
    if (!active) setReleasing(false);
  }, [active]);

  // The table has been paused, by the last try or by someone else, so that try is settled
  // whatever its answer turns out to be. The count also catches a pause that was over before
  // this page heard of it, for example while it was offline.
  const count = hold?.activationCount;
  const seenCount = useRef(count);
  useEffect(() => {
    if (active || (seenCount.current !== undefined && count !== seenCount.current)) forget();
    seenCount.current = count;
  }, [active, count, forget]);

  if (!active) {
    return problem ? (
      <div className="cf-safety-bar cf-print-chrome" data-testid="safety-bar">
        <PauseProblem message={problem} onClose={failed ? forget : undefined} />
      </div>
    ) : null;
  }

  return (
    <div className="cf-safety-bar cf-print-chrome" data-testid="safety-bar">
      <div
        id={SAFETY_BANNER_ID}
        className="cf-safety-banner"
        role="region"
        aria-label={t('safety.paused')}
        tabIndex={-1}
        data-testid="safety-banner"
      >
        <p>
          <strong>{t('safety.paused')}</strong> {who} {next}
        </p>
        {isDm && writable && (
          <Btn density="compact" onClick={() => setReleasing(true)} data-testid="safety-release-open">
            {t('safety.resolve')}
          </Btn>
        )}
      </div>
      {releasing && isDm && (
        <SafetyReleaseDialog campaignId={campaignId} onClose={() => setReleasing(false)} />
      )}
    </div>
  );
}

/**
 * The facilitator's recovery dialog. `recovery` is required — there is no "just unpause"
 * button — because the acceptance criteria list five distinct recoveries and collapsing them
 * into one would turn a conversation the table needs to have into a click.
 */
function SafetyReleaseDialog({ campaignId, onClose }: { campaignId: number; onClose: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [recovery, setRecovery] = useState<SafetyHoldRecovery>('resume');
  const [note, setNote] = useState('');
  const [veil, setVeil] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const firstRef = useRef<HTMLSelectElement>(null);

  const submit = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      await api.post(`${API}/campaigns/${campaignId}/safety/release`, {
        recovery,
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(recovery === 'veil' && veil.trim() ? { veil: veil.trim() } : {}),
      });
      onClose();
    } catch {
      setError(t('safety.releaseFailed'));
    } finally {
      setSaving(false);
      invalidateTableSafety(queryClient, campaignId);
    }
  }, [campaignId, note, onClose, queryClient, recovery, t, veil]);

  // `Dialog` renders into <body>. The banner sits in Layout's sticky strip, whose stacking
  // order would otherwise put this dialog behind the phone tab bar.
  return (
    <Dialog
      title={t('safety.resolveTitle')}
      titleId={titleId}
      titleAs="h2"
      onBackdropClick={saving ? undefined : onClose}
      ariaBusy={saving}
      initialFocusRef={firstRef}
      actions={
        <>
          <Btn ghost onClick={onClose} disabled={saving}>{t('safety.cancel')}</Btn>
          <Btn busy={saving} onClick={() => void submit()} data-testid="safety-release-submit">
            {t('safety.resolveSubmit')}
          </Btn>
        </>
      }
      afterBody={
        <div className="cf-safety-release-fields">
          <label htmlFor={`${titleId}-recovery`}>{t('safety.recovery')}</label>
          <select
            id={`${titleId}-recovery`}
            ref={firstRef}
            className="cf-input"
            value={recovery}
            onChange={(e) => setRecovery(e.target.value as SafetyHoldRecovery)}
            data-testid="safety-recovery"
          >
            {RECOVERIES.map((r) => (
              <option key={r} value={r}>{t(`safety.recoveryOption.${r}`)}</option>
            ))}
          </select>
          {recovery === 'veil' && (
            <>
              <label htmlFor={`${titleId}-veil`}>{t('safety.veilLabel')}</label>
              <TextInput
                id={`${titleId}-veil`}
                value={veil}
                maxLength={500}
                onChange={(e) => setVeil(e.target.value)}
                placeholder={t('safety.veilPlaceholder')}
                data-testid="safety-veil"
              />
            </>
          )}
          <label htmlFor={`${titleId}-note`}>{t('safety.noteLabel')}</label>
          <TextArea
            id={`${titleId}-note`}
            value={note}
            maxLength={500}
            rows={3}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t('safety.notePlaceholder')}
          />
          {/* Only `resume` restarts the AI seat; the others leave it paused on purpose. Saying so
              here stops a facilitator picking "scene change" and then waiting for a narration
              that is never coming. */}
          {recovery !== 'resume' && <p className="text-muted">{t('safety.stillPaused')}</p>}
          {error && <ErrorNote message={error} />}
        </div>
      }
    >
      {t('safety.resolveHint')}
    </Dialog>
  );
}

/**
 * Presentational "the table is paused" overlay markup, shared by the authed and cast-token
 * Player Display (issue #1908). Split out so both routes render the identical DOM/strings —
 * the only difference is where `active` comes from: a member-scoped `useTableSafety` query
 * for the authed route, or a poll against the anonymous `/cast/:token/safety` capability for
 * a cast client, which has no member identity and cannot call the member endpoint at all.
 */
export function SafetyHoldOverlayView({ active }: { active: boolean }) {
  const { t } = useTranslation();
  // Render directly from the prop — no local state/effect copy. That
  // indirection delayed visibility by one render cycle in both directions
  // (raising the curtain, and lifting it), with no animation depending on the
  // intermediate state to justify it. On the cast route (issue #1908) it also
  // undermined the fail-safe "show the curtain until the first poll confirms
  // no hold" guarantee: `active` can be `true` on this component's very
  // first render (parent passes `castSafetyActive || !castSafetyKnown`), but
  // rendering from a `visible` state that only starts reflecting `active`
  // after a post-mount effect painted the scene underneath for that first
  // frame regardless.
  if (!active) return null;
  return (
    <div className="cf-safety-display" role="status" data-testid="safety-display-overlay">
      <div className="cf-safety-display-inner">
        <strong>{t('safety.paused')}</strong>
        <span>{t('safety.displayHint')}</span>
      </div>
    </div>
  );
}

/**
 * Read-only "the table is paused" overlay for the AUTHED shared display (issue #599).
 *
 * The cast screen is a television in the corner of a room. It has no keyboard, and on the
 * `/cast/:id/:token` route no member identity either, so it CANNOT raise a hold. What it must
 * do is stop showing the fiction: a monitor still cheerfully rendering the initiative order of
 * the fight everyone just stopped is the single most visible way this feature could fail. It
 * therefore carries the acknowledgment and nothing else — no actor, no reason, and no control.
 *
 * Cast-token clients cannot use this component (no membership to back `useTableSafety`'s
 * `GET /campaigns/:id/safety`); `PlayerDisplayPage` renders `SafetyHoldOverlayView` directly
 * for that route, fed from a poll against the anonymous `/cast/:token/safety` capability.
 */
export function SafetyHoldDisplayOverlay({ campaignId }: { campaignId: number }) {
  const { data: hold } = useTableSafety(campaignId);
  return <SafetyHoldOverlayView active={hold?.active === true} />;
}
