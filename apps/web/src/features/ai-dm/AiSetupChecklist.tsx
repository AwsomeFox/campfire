/**
 * AI-DM onboarding & discoverability (issue #343).
 *
 * A new DM has no way to discover the AI DM: a server admin must flip an experimental
 * flag, then the DM must configure a provider + mode + budget deep in campaign settings.
 * Nothing teaches that path. This module makes it obvious:
 *
 *   - {@link AiSetupChecklist} — a stepper that reads REAL state (the seat, the provider
 *     config, and — for admins — the server flag) and deep-links each unmet step to the
 *     exact control that fixes it, naming who can complete it (admin vs DM).
 *   - {@link AiGateExplainer} — renders the mapped explainer + deep link for a blocked AI
 *     action (see aiGate.ts), so a gate is never a bare 403 string.
 *   - {@link AiTransparencyNote} — the player-facing "what the AI sees" paragraph, reused
 *     by the mode badge and the checklist.
 *
 * All reads already exist; this is orchestration UI only (no new endpoints).
 */
import { useId } from 'react';
import { Link } from 'react-router-dom';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { AI_COST_BASIS_UNKNOWN, aiDmReadinessProgress, aiDmSetupComplete, type AiDmReadiness, type AiDmReadinessCheck } from '@campfire/schema';
import { api, API } from '../../lib/api';
import { formatNumber } from '../../lib/format';
import { queryKeys } from '../../lib/query';
import { hasLentDm, useAuth } from '../../app/auth';
import { classifyAiGate } from './aiGate';
import { serverStoryText } from './serverStoryText';
import { localizeDetailParams } from './aiReadiness';
import { CopyControl } from '../../components/CopyControl';
import { CostDisclosure } from './CostDisclosure';
import { formatUsdRangeValue } from './costEstimate';

/** One computed checklist step. `done: null` = state is unknown (e.g. flag, for a non-admin). */
interface Step {
  key: string;
  title: string;
  body: string;
  done: boolean | null;
  /** Who has to act. `table` = the players (e.g. support-note consent), not the DM. */
  actor: 'admin' | 'dm' | 'table';
  fix?: { label: string; to: string };
  /** A second way to repair it, after the fix or the request; without `to` it is somebody else's to do. */
  otherFix?: { label: string; to?: string };
  /** Extra node rendered under an unmet step (e.g. the copyable admin request). */
  extra?: React.ReactNode;
}

/**
 * The setup stepper. Rendered on the Table page's off/gated empty state and in the AI
 * settings. Reads the seat + provider config for real state; when the viewer is a
 * server admin it also reads the server flag so step ① shows a true on/off rather than a
 * "ask your admin" note.
 */
export function AiSetupChecklist({
  campaignId,
  isAdmin,
}: {
  campaignId: number;
  isAdmin: boolean;
}) {
  const { t } = useTranslation();
  const lentDm = hasLentDm(useAuth().me, campaignId);

  const readinessQuery = useQuery({
    queryKey: queryKeys.aiDmReadiness(campaignId),
    queryFn: () => api.get<AiDmReadiness>(`${API}/campaigns/${campaignId}/ai-dm/readiness`),
  });
  const readiness = readinessQuery.data ?? null;

  if (readinessQuery.isLoading) {
    return <p className="text-xs text-secondary">{t('aiOnboarding.checklist.loading')}</p>;
  }

  if (!readiness) {
    return <p className="text-xs text-secondary">{t('aiOnboarding.checklist.unavailable')}</p>;
  }

  const mode = readiness.mode;
  const readinessSteps = readiness.checks.map((check) => checkStep(t, check, readiness, isAdmin, lentDm));
  const steps: Step[] = readinessSteps.concat([
    {
      key: 'table',
      title: t('aiOnboarding.checklist.steps.table.title'),
      body: mode === 'driver' ? t('aiOnboarding.checklist.steps.table.driver') : t('aiOnboarding.checklist.steps.table.notYet'),
      done: mode === 'driver' ? true : null,
      actor: 'dm',
      fix: mode === 'driver' ? { label: t('aiOnboarding.checklist.openEncounters'), to: `/c/${campaignId}/encounters` } : undefined,
    },
  ]);

  // Progress counts BLOCKING checks only, so the tally reaches its total exactly when the
  // done-banner fires. Advisory `warning` checks (a campaign with no session-zero content)
  // are still rendered as suggestions, but counting them would strand a perfectly runnable
  // table at "10 of 11" next to a green "the AI DM is ready" — the same class of
  // self-contradiction this checklist exists to remove. The invariant is pinned in
  // apps/server/test/unit/ai-dm-readiness-rules.spec.ts.
  const { done: doneCount, total: gatingTotal } = aiDmReadinessProgress(readiness);
  const allDone = aiDmSetupComplete(readiness);

  return (
    <div className="text-left space-y-3">
      <div>
        <p className="font-bold text-[var(--color-text)]">{t('aiOnboarding.checklist.title')}</p>
        <p className="text-xs text-[var(--color-neutral-400)] mt-0.5">{t('aiOnboarding.checklist.intro')}</p>
      </div>

      {allDone && (
        <div className="cf-inset p-3 text-sm">
          <p className="font-semibold text-[var(--color-accent)]">{t('aiOnboarding.checklist.allDoneTitle')}</p>
          <p className="text-xs text-[var(--color-neutral-400)] mt-0.5">
            {mode === 'driver' ? t('aiOnboarding.checklist.allDoneDriver') : t('aiOnboarding.checklist.allDoneCoDm')}
          </p>
        </div>
      )}

      {/* #1065 — the token line stays: tokens are what the budget is actually denominated in,
          and the dollar figure is an interpretation of them, not a replacement. */}
      <div className="cf-inset p-3 text-xs text-[var(--color-neutral-300)]">
        <p className="font-semibold text-[var(--color-neutral-200)] m-0">{t('aiOnboarding.checklist.costTitle')}</p>
        {/* The prompt/completion breakdown appears only when the server actually has one to
            give. Metered turns record a total, so claiming a split there would be inventing
            the more specific half of the sentence. */}
        <p className="m-0 mt-1">
          {readiness.estimatedCost.estimatedPromptTokens === null ||
          readiness.estimatedCost.estimatedCompletionTokens === null
            ? t('aiOnboarding.checklist.costTokensTotal', {
                tokens: formatNumber(readiness.estimatedCost.estimatedTotalTokens),
              })
            : t('aiOnboarding.checklist.costTokens', {
                tokens: formatNumber(readiness.estimatedCost.estimatedTotalTokens),
                prompt: formatNumber(readiness.estimatedCost.estimatedPromptTokens),
                completion: formatNumber(readiness.estimatedCost.estimatedCompletionTokens),
              })}
        </p>
        <CostDisclosure
          className="mt-1.5"
          // `?? AI_COST_BASIS_UNKNOWN` matches BudgetSection. The schema default already
          // supplies it on a same-version response, so this is not defending against a gap —
          // it keeps the two sibling call sites reading the same, so the convention the next
          // reader copies is the one that also holds against an older or partial payload.
          basis={readiness.estimatedCost.basis ?? AI_COST_BASIS_UNKNOWN}
          amount={formatUsdRangeValue(readiness.estimatedCost.estimatedUsdRange)}
          scopeKey="aiOnboarding.cost.scopePerTurn"
        />
        {/* Server prose is the API/log rendering; localized clients prefer `noteKey` and fall
            back to it, so a server that grows a new variant never blanks this line (#629). */}
        <p className="m-0 mt-1 text-[11px] text-secondary">
          {readiness.estimatedCost.noteKey
            ? t(`aiOnboarding.runCost.notes.${readiness.estimatedCost.noteKey}`, {
                defaultValue: readiness.estimatedCost.note,
                ...readiness.estimatedCost.noteParams,
              })
            : readiness.estimatedCost.note}
        </p>
      </div>

      <p className="text-[11px] text-secondary">
        {t('aiOnboarding.checklist.progress', { done: doneCount, total: gatingTotal })}
      </p>

      <ol className="space-y-2.5">
        {steps.map((step) => (
          <StepRow key={step.key} step={step} />
        ))}
      </ol>

      <AiTransparencyNote />
      <AiPathGuide />
    </div>
  );
}

/**
 * The check's text, localized off its `detailKey` (a stable id) with the server's live values
 * interpolated; the server's English `detail` is only the fallback for an id this build does not
 * carry, so a newer server never blanks a row (#629 keeps the checklist translatable rather than
 * pinned to the server's English).
 */
function checkBody(t: TFunction, check: AiDmReadinessCheck, detailKey: string): string {
  const { source, credentialSource, reason, ...values } = localizeDetailParams(check.detailParams);
  const from = (place?: string) => place && t(`aiOnboarding.checklist.sources.${place}`, { defaultValue: place });
  return t(`aiOnboarding.checklist.checkDetails.${detailKey}`, {
    defaultValue: check.detail,
    ...values,
    source: from(source),
    credentialSource: from(credentialSource),
    reason: reason && serverStoryText(t, reason),
  });
}

/** One readiness check as a step: localized text, and the link or request that repairs it. */
function checkStep(t: TFunction, check: AiDmReadinessCheck, readiness: AiDmReadiness, isAdmin: boolean, lentDm: boolean): Step {
  // Only a server admin can repair the server's provider: one that is missing or has no key, or,
  // once it has a key, one whose model is refused.
  const serverProviderFails = !check.ok && readiness.provider.source !== 'campaign' &&
    (check.key === 'provider' || (check.key === 'model' && readiness.provider.ready));
  // Without a provider there is no model or tool use to repair yet; the provider step comes first.
  const needsProvider = !check.ok && !readiness.provider.configured && (check.key === 'model' || check.key === 'driverTools');
  const canRepair = !!check.fixHref && !check.ok && !needsProvider;
  // The server refuses a temporary DM who wants to choose the provider.
  const asksDm = canRepair && lentDm && (check.key === 'provider' || check.key === 'model' || check.key === 'driverTools');
  const detailKey = serverProviderFails && check.detailKey === 'provider.noCredential'
    ? 'provider.noServerCredential'
    : check.detailKey;
  return {
    key: check.key,
    // Titles and CTA labels are stable per check KEY, so they stay localized here.
    title: t(`aiOnboarding.checklist.checkTitles.${check.key}`, { defaultValue: check.title }),
    body: checkBody(t, check, detailKey),
    done: check.status === 'unknown' ? null : check.ok,
    actor: serverProviderFails || needsProvider ? 'admin' : check.actor,
    fix: check.fixHref && canRepair && !asksDm
      ? {
          label: t(`aiOnboarding.checklist.fixLabels.${check.key}`, {
            defaultValue: t('aiOnboarding.checklist.fixLabels.fallback'),
          }),
          to: check.fixHref,
        }
      : undefined,
    otherFix: asksDm ? { label: t('aiOnboarding.checklist.providerRepair.askDm') } : undefined,
    extra: check.key === 'serverFlag' && !isAdmin && !check.ok
      ? <CopyRequest text={t('aiOnboarding.checklist.steps.flag.copyRequest')} />
      : undefined,
    ...(serverProviderFails ? providerRepair(t, readiness, isAdmin, lentDm) : {}),
  };
}

/** Who repairs a provider that does not work: this campaign's DM if it is its own, else the server admin. */
function providerRepair(
  t: TFunction, readiness: AiDmReadiness, isAdmin: boolean, lentDm: boolean,
): Pick<Step, 'fix' | 'otherFix' | 'extra'> {
  const ownProvider = `/c/${readiness.campaignId}/settings#ai-dm-provider`;
  if (readiness.provider.source === 'campaign') {
    return { fix: { label: t('aiOnboarding.checklist.providerRepair.changeOwn'), to: ownProvider } };
  }
  return {
    fix: isAdmin ? { label: t('aiOnboarding.checklist.fixLabels.serverFlag'), to: '/admin/ai' } : undefined,
    extra: isAdmin ? undefined : (
      <>
        <p className="text-xs text-[var(--color-neutral-400)] mt-0.5">{t('aiOnboarding.checklist.providerRepair.askAdmin')}</p>
        <CopyRequest text={t('aiOnboarding.checklist.providerRepair.request')} />
      </>
    ),
    otherFix: lentDm
      ? { label: t('aiOnboarding.checklist.providerRepair.askDmOwn') }
      : { label: t('aiOnboarding.checklist.providerRepair.useOwn'), to: ownProvider },
  };
}

/** The way to repair the provider in use, after it failed a test, which a temporary DM cannot run. */
export function ProviderRepair({ readiness, isAdmin }: { readiness: AiDmReadiness; isAdmin: boolean }) {
  const { t } = useTranslation();
  return <div><StepActions step={providerRepair(t, readiness, isAdmin, false)} /></div>;
}

/** One failed advisory check as a single line with its link. */
export function AiCheckNote({ check }: { check: AiDmReadinessCheck }) {
  const { t } = useTranslation();
  return (
    <p className="text-xs text-secondary" style={{ margin: '8px 0 0' }} data-testid={`ai-check-${check.key}`}>
      {checkBody(t, check, check.detailKey)}{' '}
      {check.fixHref && (
        <Link to={check.fixHref} className="underline">{t(`aiOnboarding.checklist.fixLabels.${check.key}`)}</Link>
      )}
    </p>
  );
}

/** One failed readiness check on its own, with its fix: shown beside the setting it is about. */
export function AiCheckWarning({ check, readiness, isAdmin }: {
  check: AiDmReadinessCheck;
  readiness: AiDmReadiness;
  isAdmin: boolean;
}) {
  const { t } = useTranslation();
  const lentDm = hasLentDm(useAuth().me, readiness.campaignId);
  return (
    <div className="cf-inset p-3" data-testid={`ai-check-${check.key}`}>
      <StepBody step={checkStep(t, check, readiness, isAdmin, lentDm)} />
    </div>
  );
}

function StepBody({ step }: { step: Step }) {
  return (
    <>
      <p className="text-xs text-[var(--color-neutral-400)] mt-0.5">{step.body}</p>
      <StepActions step={step} />
    </>
  );
}

function StepActions({ step }: { step: Pick<Step, 'fix' | 'otherFix' | 'extra'> }) {
  return (
    <>
      {step.extra}
      {step.fix && (
        <Link to={step.fix.to} className="cf-btn cf-btn-ghost cf-density-compact text-xs mt-1.5 inline-flex no-underline">
          {step.fix.label} →
        </Link>
      )}
      {step.otherFix && (
        <p className="text-xs" style={{ margin: '8px 0 0' }}>
          {step.otherFix.to
            ? <Link to={step.otherFix.to} className="underline">{step.otherFix.label}</Link>
            : step.otherFix.label}
        </p>
      )}
    </>
  );
}

function StepRow({ step }: { step: Step }) {
  const { t } = useTranslation();
  const actorLabel =
    step.actor === 'admin'
      ? t('aiOnboarding.checklist.actorAdmin')
      : step.actor === 'table'
        ? t('aiOnboarding.checklist.actorTable')
        : t('aiOnboarding.checklist.actorDm');
  const marker = step.done === true ? '✓' : step.done === null ? '•' : '○';
  const markerColor = step.done === true ? 'var(--color-accent)' : 'var(--color-neutral-600)';
  return (
    <li className="flex gap-2.5">
      <span className="shrink-0 mt-0.5 text-sm font-bold" style={{ color: markerColor }} aria-hidden>
        {marker}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-sm font-semibold text-[var(--color-neutral-200)]">{step.title}</span>
          <span className="text-[10px] text-secondary">
            {step.done === true
              ? t('aiOnboarding.checklist.completedBy', { actor: actorLabel })
              : t('aiOnboarding.checklist.todoBy', { actor: actorLabel })}
          </span>
        </div>
        <StepBody step={step} />
      </div>
    </li>
  );
}

/** A copy-to-clipboard chip carrying the exact ask a DM can send their server admin. */
function CopyRequest({ text }: { text: string }) {
  const { t } = useTranslation();
  const textId = useId();
  return (
    <div className="cf-inset p-2 mt-1.5 space-y-1">
      <p className="text-[11px] text-[var(--color-neutral-400)] italic">
        “<span id={textId}>{text}</span>”
      </p>
      <CopyControl
        text={text}
        selectTargetId={textId}
        label={t('aiOnboarding.checklist.steps.flag.copy')}
        copiedLabel={t('aiOnboarding.checklist.steps.flag.copied')}
        ghost
        density="compact"
        className="text-[11px]"
      />
    </div>
  );
}

/**
 * Player-facing transparency paragraph: what data the AI sees, that canon changes need DM
 * approval, and where the pause/takeover levers live. Content only — reused by the mode
 * badge disclosure and the checklist.
 */
export function AiTransparencyNote({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <div className={`cf-inset p-3 ${className}`}>
      <p className="text-[11px] font-bold uppercase tracking-widest text-[var(--color-neutral-400)]">
        {t('aiOnboarding.transparency.title')}
      </p>
      <p className="text-xs text-[var(--color-neutral-400)] mt-1">{t('aiOnboarding.transparency.body')}</p>
    </div>
  );
}

/**
 * Names the three separate AI paths in one place. In particular, an external MCP
 * connection can use Campfire tools but it cannot drive the built-in Driver transcript.
 */
export function AiPathGuide({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className={`cf-inset p-3 ${compact ? 'space-y-1.5' : 'space-y-2'}`} data-testid="ai-path-guide">
      <p className="text-[11px] font-bold uppercase tracking-widest text-[var(--color-neutral-400)]">
        {t('aiOnboarding.paths.title')}
      </p>
      <p className="text-xs text-[var(--color-neutral-400)] m-0">
        <strong className="text-[var(--color-neutral-200)]">{t('aiOnboarding.paths.coDm.label')}:</strong>{' '}
        {t('aiOnboarding.paths.coDm.body')}
      </p>
      <p className="text-xs text-[var(--color-neutral-400)] m-0">
        <strong className="text-[var(--color-neutral-200)]">{t('aiOnboarding.paths.driver.label')}:</strong>{' '}
        {t('aiOnboarding.paths.driver.body')}
      </p>
      <p className="text-xs text-[var(--color-neutral-400)] m-0">
        <strong className="text-[var(--color-neutral-200)]">{t('aiOnboarding.paths.mcp.label')}:</strong>{' '}
        {t('aiOnboarding.paths.mcp.body')}
      </p>
    </div>
  );
}

/**
 * Maps a blocked AI action (or a session state) to a friendly explainer + deep link.
 * Callers pass a rejected {@link import('../../lib/api').ApiError} or a session `state`
 * string; the fix link is shown only when the current viewer can act on it.
 */
export function AiGateExplainer({
  err,
  campaignId,
  canFix = true,
  className = '',
}: {
  err: unknown;
  campaignId: number | undefined;
  /** Whether to show the deep link (e.g. hide the admin fix from a non-admin). */
  canFix?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const info = classifyAiGate(err);
  const to = info.to && campaignId !== undefined ? info.to(campaignId) : null;
  const { me } = useAuth();
  // The server refuses a temporary DM who wants to choose the provider.
  const asksDm = !!to?.endsWith('#ai-dm-provider') && hasLentDm(me, campaignId!);
  return (
    <div className={`space-y-1.5 ${className}`}>
      <p className="font-semibold text-[var(--color-text)]">{t(info.titleKey)}</p>
      <p className="text-sm text-[var(--color-neutral-400)]">{t(info.bodyKey)}</p>
      {canFix && asksDm && (
        <p className="text-sm text-[var(--color-neutral-400)]">{t('aiOnboarding.checklist.providerRepair.askDm')}</p>
      )}
      {canFix && to && !asksDm && (
        <Link to={to} className="cf-btn cf-btn-ghost cf-density-compact text-xs inline-flex no-underline">
          {t('aiOnboarding.gate.openFix')} →
        </Link>
      )}
    </div>
  );
}
