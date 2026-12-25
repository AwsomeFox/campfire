import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { CampaignMember, CampaignSummary } from '@campfire/schema';
import { api, API, ApiError, translateApiError } from '../../lib/api';
import { queryKeys, useAiDmSeat } from '../../lib/query';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { useAnnounce } from '../../components/Announcer';
import { Card, Btn, ErrorNote } from '../../components/ui';
import { useSampleFight } from '../encounters/useSampleFight';
import { deriveCampaignOnboarding, type CampaignOnboardingStep } from './campaignOnboarding';
import {
  persistCampaignOnboardingPrefs,
  readCampaignOnboardingPrefs,
  type CampaignOnboardingPrefs,
} from './campaignOnboardingState';

/**
 * True for every failure: the server keeps what it made before an error, and a lost answer says
 * nothing about the result. Only an answer with a `code` is the server's own, not a proxy's.
 */
function describeSampleFailure(err: unknown, t: TFunction): string {
  const text = t('campaignOnboarding.sampleFailed');
  if (!(err instanceof ApiError && err.code)) return text;
  return `${text} ${t('campaignOnboarding.sampleFailedAnswer', { reason: translateApiError(err, t) })}`;
}

/** The DM's one setup card on Home (#2301): three steps, a sample fight, and the way to the AI setup. */
export function CampaignOnboardingCard({
  campaignId,
  summary,
  onChange,
}: {
  campaignId: number;
  summary: CampaignSummary;
  /** Loads the summary again. */
  onChange: () => void;
}) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const { canDmWrite } = useCampaignAccess();
  const [prefs, setPrefs] = useState<CampaignOnboardingPrefs>(() =>
    readCampaignOnboardingPrefs(typeof localStorage === 'undefined' ? null : localStorage, campaignId),
  );

  // Kept here, not in the sample box: the box and the card go away when a half-made fight is found.
  const [sampleError, setSampleError] = useState<string | null>(null);
  const { start: startSampleFight, loading: sampleLoading } = useSampleFight(
    campaignId,
    setSampleError,
    describeSampleFailure,
  );

  // Show at once what the failed request made. An effect, so that nothing loads after the DM left Home.
  useEffect(() => {
    if (sampleError) onChange();
  }, [sampleError, onChange]);

  useEffect(() => {
    setPrefs(readCampaignOnboardingPrefs(typeof localStorage === 'undefined' ? null : localStorage, campaignId));
  }, [campaignId]);

  const membersQuery = useQuery({
    queryKey: queryKeys.campaignMembers(campaignId),
    queryFn: () => api.get<CampaignMember[]>(`${API}/campaigns/${campaignId}/members`),
    enabled: canDmWrite,
  });
  const aiSeatQuery = useAiDmSeat(canDmWrite ? campaignId : undefined);
  const memberCount = membersQuery.data?.length;
  const aiSeat = aiSeatQuery.data;

  const updatePrefs = useCallback((patch: Partial<CampaignOnboardingPrefs>, announcement: string) => {
    setPrefs((current) => {
      const next = { ...current, ...patch };
      persistCampaignOnboardingPrefs(typeof localStorage === 'undefined' ? null : localStorage, campaignId, next);
      return next;
    });
    announce(announcement);
  }, [announce, campaignId]);

  const plan = useMemo(
    () => memberCount === undefined
      ? null
      : deriveCampaignOnboarding(summary, { campaignId, memberCount, soloMode: prefs.soloMode, aiSeat }),
    [aiSeat, campaignId, memberCount, prefs.soloMode, summary],
  );

  // Wait for both reads: a campaign that is already set up must not flash this card.
  if (!canDmWrite || !plan || aiSeatQuery.isPending || (plan.complete && !sampleError)) return null;

  const progress = t('campaignOnboarding.progress', { done: plan.doneCount, total: plan.totalCount });
  const sampleErrorNote = sampleError && (
    <ErrorNote
      message={sampleError}
      onDismiss={() => setSampleError(null)}
      dismissLabel={t('encounters.statblock.dismiss')}
      density="compact"
    />
  );

  if (prefs.skipped) {
    return (
      <Card density="compact" className="space-y-3" data-testid="campaign-onboarding-resume">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="text-sm font-bold text-[var(--color-text)]">{t('campaignOnboarding.pausedTitle')}</p>
            <p className="text-xs text-[var(--color-neutral-400)] mt-0.5">{progress}</p>
          </div>
          <Btn
            type="button"
            density="compact"
            className="w-full sm:w-auto"
            onClick={() => updatePrefs({ skipped: false }, t('campaignOnboarding.announcements.resumed'))}
          >
            {t('campaignOnboarding.actions.resume')}
          </Btn>
        </div>
        {sampleErrorNote}
      </Card>
    );
  }

  return (
    <Card density="default" className="space-y-4" data-testid="campaign-onboarding-card" aria-labelledby="campaign-onboarding-title">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="campaign-onboarding-title" className="font-bold text-[var(--color-text)]" style={{ fontSize: 15, margin: 0 }}>
            {t('campaignOnboarding.title')}
          </h2>
          <p className="text-xs text-[var(--color-neutral-400)] mt-0.5">{progress}</p>
        </div>
        <Btn
          type="button"
          density="compact"
          ghost
          className="text-xs shrink-0"
          onClick={() => updatePrefs({ skipped: true }, t('campaignOnboarding.announcements.skipped'))}
        >
          {t('campaignOnboarding.actions.skip')}
        </Btn>
      </div>

      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <ol className="space-y-4 min-w-0 flex-1" aria-labelledby="campaign-onboarding-title">
          {plan.steps.map((step, index) => (
            <StepRow
              key={step.id}
              step={step}
              number={index + 1}
              current={step.id === plan.nextStep?.id}
              onSolo={() => updatePrefs({ soloMode: true }, t('campaignOnboarding.announcements.soloEnabled'))}
            />
          ))}
        </ol>
        {plan.offerSampleFight && <SampleFight onStart={() => void startSampleFight()} loading={sampleLoading} />}
      </div>
      {sampleErrorNote}

      {plan.offerAiSetup && (
        <p className="text-sm text-[var(--color-neutral-400)]" data-testid="campaign-onboarding-ai">
          {t('campaignOnboarding.ai.body')}{' '}
          <Link to={`/c/${campaignId}/settings#ai-dm-mode`} className="font-semibold text-[var(--color-accent)] underline">
            {t('campaignOnboarding.ai.action')}
          </Link>
        </p>
      )}
    </Card>
  );
}

function StepRow({
  step,
  number,
  current,
  onSolo,
}: {
  step: CampaignOnboardingStep;
  number: number;
  current: boolean;
  onSolo: () => void;
}) {
  const { t } = useTranslation();
  return (
    <li
      className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
      aria-current={current ? 'step' : undefined}
      data-testid={`campaign-onboarding-step-${step.id}`}
      data-done={step.done ? 'true' : 'false'}
    >
      <div className="flex gap-2.5 min-w-0">
        <span
          className="shrink-0 text-sm font-bold"
          style={{ inlineSize: '1rem', color: step.done || current ? 'var(--color-accent)' : 'var(--color-neutral-400)' }}
          aria-hidden
        >
          {step.done ? '✓' : number}
        </span>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-[var(--color-text)]">
            {t(step.titleKey)}
            {step.done && (
              <span className="text-xs font-normal text-secondary" style={{ marginInlineStart: 8 }}>
                {t('campaignOnboarding.done')}
              </span>
            )}
          </p>
          <p className="text-xs text-[var(--color-neutral-400)] mt-0.5">{t(step.bodyKey, step.bodyParams)}</p>
        </div>
      </div>
      <div className="flex gap-2 sm:shrink-0">
        {step.id === 'invite' && !step.done && (
          <Btn type="button" density="compact" ghost className="text-xs flex-1 sm:flex-none" onClick={onSolo}>
            {t('campaignOnboarding.actions.solo')}
          </Btn>
        )}
        <Link
          to={step.href}
          className={`cf-btn ${current ? '' : 'cf-btn-ghost'} cf-density-compact text-xs no-underline flex-1 sm:flex-none`}
        >
          {t(step.actionKey)}
        </Link>
      </div>
    </li>
  );
}

function SampleFight({ onStart, loading }: { onStart: () => void; loading: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="cf-inset p-3 space-y-2 lg:w-64 lg:shrink-0" data-testid="campaign-onboarding-sample">
      <Btn type="button" density="compact" ghost className="text-xs w-full" onClick={onStart} busy={loading}>
        {loading ? t('encounters.empty.sampleFightLoading') : t('encounters.empty.sampleFight')}
      </Btn>
      <p className="text-xs text-[var(--color-neutral-400)]">{t('campaignOnboarding.sampleBody')}</p>
    </div>
  );
}
