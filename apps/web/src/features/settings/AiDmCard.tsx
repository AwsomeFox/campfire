/**
 * AI Dungeon Master settings — a DM-only card on the campaign settings page
 * (issue #311). Three rows first (#2325): who runs the game (PUT /campaigns/:id/ai-dm),
 * whether the AI is connected, with a live test, and the token limit. The rest is folded
 * away: instructions, style and language, privacy, and this campaign's own provider
 * (PUT /campaigns/:id/ai-provider, whose key is write-only and never displayed).
 *
 * Everything here is gated server-side on the experimental flag: writes 403 with a
 * clear reason when a server admin hasn't enabled the feature, and letting the AI run the
 * game 409s unless a budget + provider are set. We surface those server messages verbatim.
 *
 * i18n (#1579): every literal here routes through `t()`. Two errors intentionally do
 * NOT come from this file's own catalog keys: server 403/409 messages are surfaced
 * verbatim (see the class doc above), and `apps/web/src/features/ai-dm/aiGate.ts`
 * substring-matches specific server strings ('requires a positive token budget',
 * 'server-wide ai token cap') to classify those gates — those come from the server and
 * are out of scope for this card's localization.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation, Trans } from 'react-i18next';
import { formatNumber, formatDateTime } from '../../lib/format';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AiCostBasis,
  AiDmMode,
  AiDmReadiness,
  AiDmReadinessCheckKey,
  AiDmSeat,
  AiProviderConfigView,
  AiProviderTestResult,
  Campaign,
  NarrationLanguage,
} from '@campfire/schema';
import {
  AI_COST_BASIS_UNKNOWN,
  AI_DM_COMPREHENSION_PROFILE_AXES,
  AI_DM_COMPREHENSION_PROFILE_OPTIONS,
  AI_DM_STYLE_PRESET_AXES,
  AI_DM_STYLE_PRESET_OPTIONS,
  NARRATION_LANGUAGE_OPTIONS,
  type AiDmComprehensionProfile,
  type AiDmStylePresets,
} from '@campfire/schema';
import { api, ApiError, API } from '../../lib/api';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Card, SkeletonCard } from '../../components/ui';
import { AI_DM_BUDGET_INPUT_ID, AI_DM_BUDGET_SECTION_ID } from './aiDmBudgetIds';
import { AI_DM_STYLE_SECTION_ID, aiDmStyleSelectId } from './aiDmStyleIds';
import { AI_DM_COMPREHENSION_SECTION_ID, aiDmComprehensionSelectId } from './aiDmComprehensionIds';
import { ProviderForm } from './ProviderForm';
import { invalidateAiDm, queryKeys, useAiDmSeat } from '../../lib/query';
import { hasLentDm, useAuth } from '../../app/auth';
import { AiCheckNote, AiCheckWarning, AiTransparencyNote, ProviderRepair } from '../ai-dm/AiSetupChecklist';
import { gameRunner, type GameRunner } from '../ai-dm/aiRunsGame';
import { CostDisclosure } from '../ai-dm/CostDisclosure';
import { formatUsdRange } from '../ai-dm/costEstimate';
import { TermHelp } from '../../components/TermHelp';
import { useSaveFeedback } from '../../components/SaveFeedback';
import { AiProviderPrivacyNotice } from '../../components/AiProviderPrivacyNotice';
import { Fold, useFoldNote, useFoldSaveFailure } from './Fold';

const AI_DM_INSTRUCTIONS_SECTION_ID = 'ai-dm-instructions';
const AI_DM_INSTRUCTIONS_INPUT_ID = 'ai-dm-instructions-input';

/**
 * The answers to "who runs the game?", in display order: three ways to play, and no AI at all.
 * `seat` is what an answer saves, in one request. `label`/`blurb` are the English SOURCE
 * copy — also the fallback `t()` passes as `defaultValue` for
 * `settings.aiDm.modeOptions.<value>.{label,blurb}`, so a catalog miss degrades to this
 * text instead of a blank. Exported: `ai-trust-copy.unit.spec.ts` (#752) asserts the
 * canonical English copy directly against the policy manifest, independent
 * of which locale happens to be active.
 */
export const MODES: { value: GameRunner; seat: { mode: AiDmMode; approveChanges?: boolean }; label: string; blurb: string }[] = [
  {
    value: 'co_dm',
    seat: { mode: 'co_dm' },
    label: 'Me, with AI help',
    blurb:
      'You run the game; the AI only proposes, and nothing changes until you approve it. Recommended.',
  },
  {
    value: 'driver',
    seat: { mode: 'driver', approveChanges: true },
    label: 'The AI, and I approve every change',
    blurb:
      'The AI runs the game as the DM: it tells the story and plays the NPCs. HP, conditions, turns, the map and encounters change only after you approve it, and new NPCs, quests and locations wait as proposals. Apps and scripts that use a token can then only send suggestions too.',
  },
  {
    value: 'alone',
    seat: { mode: 'driver', approveChanges: false },
    label: 'The AI alone',
    blurb:
      'The AI runs the game as the DM: it narrates, rolls dice, applies HP and conditions, moves the turns on, plays the monsters, uncovers the map, and creates, starts and ends encounters, which players see from the moment they start. It also creates and changes quests, NPCs, locations and characters, and gives XP, money, items and levels, all without asking you. It deletes nothing, and the audit log shows every change. What is hidden from the players still waits for you.',
  },
  {
    value: 'off',
    seat: { mode: 'off' },
    label: 'Me, without AI',
    blurb: 'The AI takes no part in this campaign.',
  },
];

/** Field names as a DM would read them in the inherited-defaults notice (#1070). English fallback. */
const INHERITED_FIELD_LABEL: Record<string, string> = {
  instructions: 'instructions',
  tokenBudget: 'token budget',
  actionQueueDepth: 'action queue depth',
};

export default function AiDmCard({
  campaignId,
  campaign,
  onCampaignSaved,
}: {
  campaignId: number;
  campaign: Campaign;
  onCampaignSaved: (c: Campaign) => void;
}) {
  const { t } = useTranslation();
  const { isAdmin, me } = useAuth();
  const queryClient = useQueryClient();
  // The sections below save what readiness is worked out from (mode, budget, provider), so each
  // save reads it again; otherwise the connection row would show the answer from before (#519).
  const readinessQuery = useQuery({
    queryKey: queryKeys.aiDmReadiness(campaignId),
    queryFn: () => api.get<AiDmReadiness>(`${API}/campaigns/${campaignId}/ai-dm/readiness`),
  });
  const readiness = readinessQuery.data ?? null;
  // The seat is read again too: the menu and the AI table page show whether the AI is on.
  const refreshAi = useCallback(() => invalidateAiDm(queryClient, campaignId), [queryClient, campaignId]);
  const [seat, setSeat] = useState<AiDmSeat | null>(null);
  const [providerSaves, setProviderSaves] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setSeat(await api.get<AiDmSeat>(`${API}/campaigns/${campaignId}/ai-dm`));
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : t('settings.aiDm.errors.load'));
    } finally {
      setLoading(false);
    }
  }, [campaignId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // Another DM, or the AI table page, can change who runs the game while this page is open. Only that
  // is taken over: the other sections hold what is being typed.
  const { data: latest, dataUpdatedAt } = useAiDmSeat(campaignId);
  useEffect(() => {
    if (!latest) return;
    const { mode, enabled, approveChanges } = latest;
    setSeat((s) => s && { ...s, mode, enabled, approveChanges });
  }, [latest, dataUpdatedAt]);

  if (loading && !seat) {
    return <SkeletonCard sections={3} lines={2} label={t('settings.aiDm.loading')} />;
  }

  if (loadError && !seat) {
    return (
      <Card density="compact" elev="sm">
        <span className="card-kicker">{t('settings.aiDm.title')}</span>
        <p className="text-sm" style={{ color: '#f87171' }}>{loadError}</p>
        <button className="btn btn-secondary" style={{ fontSize: 12.5, alignSelf: 'flex-start' }} onClick={() => void load()}>
          {t('common.retry')}
        </button>
      </Card>
    );
  }

  if (!seat) return null;

  const committedTokens = seat.tokensUsed + seat.tokensReserved + seat.tokensUnknown;
  const rulesCheck = failedCheck(readiness, 'rulesContent');
  const consentCheck = failedCheck(readiness, 'supportConsent');
  const usagePct = seat.tokenBudget > 0 ? Math.min(100, Math.round((committedTokens / seat.tokenBudget) * 100)) : 0;

  return (
    <Card
      density="compact" elev="sm" className="settings-anchor"
      id="ai-dm"
      tabIndex={-1}
      aria-labelledby="ai-dm-heading"
    >
      <span id="ai-dm-heading" className="card-kicker" style={{ margin: 0 }}>{t('settings.aiDm.title')}</span>

      {/*
        #1070 — this campaign has never configured its seat, so these values are coming LIVE from
        the server-wide defaults. Shown BEFORE the mode/budget controls because enabling the seat
        is what lets it start spending: an inherited token budget has to be visible ahead of that
        decision, not discovered after it. Saving anything here detaches this campaign, seeded
        from what it is inheriting now, so nothing it currently shows will silently change.
      */}
      {seat.inheritedFields.length > 0 && (
        <p className="cf-inset p-3 text-muted" style={{ margin: 0, fontSize: 11.5 }} data-testid="ai-dm-inherited-notice">
          <Trans
            i18nKey="settings.aiDm.inheritedNotice"
            values={{
              fields: seat.inheritedFields
                .map((f) => t(`settings.aiDm.inheritedFieldLabels.${f}`, { defaultValue: INHERITED_FIELD_LABEL[f] ?? f }))
                .join(', '),
            }}
            components={[<strong key="f" />]}
          />
        </p>
      )}

      <ModeSection campaignId={campaignId} seat={seat} onChanged={(s) => { setSeat(s); refreshAi(); }} />
      <ConnectionSection
        key={providerSaves} // A test result belongs to the provider that was tested, not to the next one.
        campaignId={campaignId}
        mode={seat.mode}
        readiness={readiness}
        failed={readinessQuery.isError}
        onRetry={refreshAi}
        isAdmin={isAdmin}
      />
      <BudgetSection
        campaignId={campaignId}
        seat={seat}
        usagePct={usagePct}
        readiness={readiness}
        isAdmin={isAdmin}
        onChanged={(s) => { setSeat(s); refreshAi(); }}
      />
      {rulesCheck && <AiCheckNote check={rulesCheck} />}
      {consentCheck && <AiCheckNote check={consentCheck} />}

      <Fold
        id={AI_DM_INSTRUCTIONS_SECTION_ID}
        title={t('settings.aiDm.instructions.sectionTitle')}
        summary={t('settings.aiDm.instructions.body')}
      >
        <InstructionsSection campaignId={campaignId} seat={seat} onChanged={(s) => setSeat(s)} />
      </Fold>
      <Fold title={t('settings.aiDm.folds.style.title')} summary={t('settings.aiDm.folds.style.summary')}>
        <TableStyleSection campaignId={campaignId} seat={seat} onChanged={(s) => setSeat(s)} />
        <ComprehensionProfileSection campaignId={campaignId} seat={seat} onChanged={(s) => setSeat(s)} />
        <NarrationLanguageSection campaignId={campaignId} campaign={campaign} onSaved={onCampaignSaved} />
      </Fold>
      <Fold title={t('settings.aiDm.folds.privacy.title')} summary={t('settings.aiDm.folds.privacy.summary')}>
        <AiTransparencyNote />
        <AiProviderPrivacyNotice />
      </Fold>
      {hasLentDm(me, campaignId) ? (
        <Section id="ai-dm-provider" title={t('settings.aiDm.folds.provider.title')}>
          <p className="text-muted" style={{ margin: 0, fontSize: 11.5 }}>{t('settings.temporaryDm.aiProvider')}</p>
        </Section>
      ) : (
        <Fold
          id="ai-dm-provider"
          title={t('settings.aiDm.folds.provider.title')}
          summary={t('settings.aiDm.folds.provider.summary')}
        >
          <ProviderForm
            basePath={`/campaigns/${campaignId}/ai-provider`}
            scope="campaign"
            onChanged={() => { setProviderSaves((n) => n + 1); refreshAi(); }}
          />
        </Fold>
      )}
    </Card>
  );
}

function failedCheck(readiness: AiDmReadiness | null, key: AiDmReadinessCheckKey) {
  return readiness?.checks.find((check) => check.key === key && !check.ok);
}

/**
 * Divider + subsection heading to keep the one card readable. The `id` is the
 * deep-link anchor the onboarding checklist (#343) targets (e.g. #ai-dm-budget);
 * `settings-anchor` keeps the heading clear of the sticky app header when jumped to.
 */
function Section({ title, id, children }: { title: string; id: string; children: React.ReactNode }) {
  const headingId = `${id}-heading`;
  return (
    <div
      id={id}
      className="flex flex-col gap-2 settings-anchor"
      style={{ borderTop: '1px solid var(--color-neutral-800, #2a2a2a)', paddingTop: 12, marginTop: 4 }}
      tabIndex={-1}
      aria-labelledby={headingId}
    >
      <h3 id={headingId} style={{ margin: 0, fontSize: 12, fontWeight: 700, color: 'var(--color-neutral-200)' }}>{title}</h3>
      {children}
    </div>
  );
}

function NarrationLanguageSection({
  campaignId,
  campaign,
  onSaved,
}: {
  campaignId: number;
  campaign: Campaign;
  onSaved: (c: Campaign) => void;
}) {
  const { t } = useTranslation();
  const [narrationLanguage, setNarrationLanguage] = useState<NarrationLanguage>(campaign.narrationLanguage);
  useFoldNote(
    campaign.narrationLanguage === 'en'
      ? null
      : t('settings.aiDm.folds.notes.language', { language: t(`settings.aiDm.narrationLanguage.options.${campaign.narrationLanguage}`) }),
  );
  const feedback = useSaveFeedback(t('settings.aiDm.narrationLanguage.feedbackSubject'));
  useFoldSaveFailure(feedback.failure);
  const saving = feedback.state === 'saving';
  const dirty = narrationLanguage !== campaign.narrationLanguage;

  useEffect(() => {
    setNarrationLanguage(campaign.narrationLanguage);
  }, [campaign.id, campaign.narrationLanguage]);

  async function save() {
    if (saving) return;
    feedback.begin();
    try {
      const updated = await api.patch<Campaign>(`${API}/campaigns/${campaignId}`, { narrationLanguage });
      onSaved(updated);
      feedback.succeed();
    } catch (err) {
      if (err instanceof ApiError) {
        feedback.fail(err.message);
      } else {
        feedback.fail();
      }
    }
  }

  return (
    <Section title={t('settings.aiDm.narrationLanguage.sectionTitle')} id="ai-dm-narration-language">
      <p className="text-muted" style={{ margin: 0, fontSize: 11.5 }}>
        {t('settings.aiDm.narrationLanguage.body')}
      </p>
      <div className="field" style={{ maxWidth: 320 }}>
        <label htmlFor="ai-dm-narration-language-select">{t('settings.aiDm.narrationLanguage.label')}</label>
        <select
          id="ai-dm-narration-language-select"
          className="input"
          value={narrationLanguage}
          disabled={saving}
          aria-describedby={feedback.statusId}
          onChange={(e) => { const value = e.target.value as NarrationLanguage; setNarrationLanguage(value); feedback.syncDirty(value !== campaign.narrationLanguage); }}
        >
          {NARRATION_LANGUAGE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {t(`settings.aiDm.narrationLanguage.options.${opt.value}`, { defaultValue: opt.label })}
            </option>
          ))}
        </select>
      </div>
      <div className="flex gap-2 items-center">
        <button className="btn btn-primary" style={{ fontSize: 12.5 }} disabled={saving || !dirty} onClick={() => void save()}>
          {saving ? t('common.saving') : t('settings.aiDm.narrationLanguage.save')}
        </button>
        {feedback.announcement}
      </div>
    </Section>
  );
}

function ModeSection({
  campaignId,
  seat,
  onChanged,
}: {
  campaignId: number;
  seat: AiDmSeat;
  onChanged: (s: AiDmSeat) => void;
}) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [askAlone, setAskAlone] = useState(false);
  const current = gameRunner(seat);

  async function save(choice: (typeof MODES)[number]) {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.put<AiDmSeat>(`${API}/campaigns/${campaignId}/ai-dm`, {
        ...choice.seat,
        // Switching on can start spending, so it takes the inherited limit shown here, not one
        // the server admin has changed since.
        ...(seat.inheritedFields.includes('tokenBudget') ? { tokenBudget: seat.tokenBudget } : {}),
      });
      onChanged(updated);
    } catch (err) {
      // 409 = the AI cannot run the game yet; 403 = feature disabled. Surface verbatim.
      setError(err instanceof ApiError ? err.message : t('settings.aiDm.errors.saveMode'));
    } finally {
      setSaving(false);
      setAskAlone(false);
    }
  }

  return (
    <Section title={t('settings.aiDm.mode.sectionTitle')} id="ai-dm-mode">
      <div className="flex flex-col gap-2">
        {MODES.map((m) => {
          const inputId = `ai-dm-mode-${m.value}`;
          return (
            <div key={m.value} className="flex gap-2" style={{ alignItems: 'flex-start' }}>
              <input
                id={inputId}
                type="radio"
                name="ai-dm-mode"
                checked={current === m.value}
                disabled={saving}
                onChange={() => (m.value === 'alone' ? setAskAlone(true) : void save(m))}
                style={{ marginTop: 2 }}
              />
              <span className="flex flex-col">
                <span className="inline-flex items-center gap-1 flex-wrap" style={{ fontSize: 13, fontWeight: 600 }}>
                  <label htmlFor={inputId} style={{ cursor: saving ? 'wait' : 'pointer' }}>
                    {t(`settings.aiDm.modeOptions.${m.value}.label`, { defaultValue: m.label })}
                  </label>
                  {m.value === 'co_dm' && <TermHelp termId="coDm" />}
                  {m.value === 'driver' && <TermHelp termId="driver" />}
                </span>
                <label
                  htmlFor={inputId}
                  className="text-muted"
                  style={{ cursor: saving ? 'wait' : 'pointer', fontSize: 11.5 }}
                >
                  {t(`settings.aiDm.modeOptions.${m.value}.blurb`, { defaultValue: m.blurb })}
                </label>
              </span>
            </div>
          );
        })}
      </div>
      {error && <p className="text-sm" style={{ color: '#f87171' }}>{error}</p>}
      {askAlone && (
        <ConfirmDialog
          title={t('settings.aiDm.mode.aloneTitle')}
          body={
            <>
              <p className="m-0">{t('settings.aiDm.mode.aloneAtOnce')}</p>
              <p className="m-0 mt-2">{t('settings.aiDm.mode.aloneWaits')}</p>
              <p className="m-0 mt-2">{t('settings.aiDm.mode.aloneBack')}</p>
            </>
          }
          confirmLabel={t('settings.aiDm.mode.aloneConfirm')}
          pendingLabel={t('common.saving')}
          cancelLabel={t('common.cancel')}
          danger={false}
          busy={saving}
          onConfirm={() => void save(MODES.find((m) => m.value === 'alone')!)}
          onCancel={() => setAskAlone(false)}
        />
      )}
    </Section>
  );
}

/** The checks that decide whether the AI can answer at all, in the order to repair them. */
const CONNECTION_CHECKS: AiDmReadinessCheckKey[] = ['serverFlag', 'provider', 'model'];

/**
 * Is the AI connected, and if not, the one next step (#2325). The provider and its key belong to
 * the server admin or to this campaign's own provider below; nothing secret is shown here (#399).
 */
function ConnectionSection({
  campaignId,
  mode,
  readiness,
  failed,
  onRetry,
  isAdmin,
}: {
  campaignId: number;
  mode: AiDmMode;
  readiness: AiDmReadiness | null;
  failed: boolean;
  onRetry: () => void;
  isAdmin: boolean;
}) {
  const { t } = useTranslation();
  const lentDm = hasLentDm(useAuth().me, campaignId);
  const [testing, setTesting] = useState(false);
  // What the provider last answered. It counts until the provider answers again.
  const [answer, setAnswer] = useState<{ outcome: 'ok' | 'noTools' | 'failed'; reason?: string } | null>(null);
  const [notReached, setNotReached] = useState(false);
  const provider = readiness?.provider;

  async function test() {
    if (!provider?.providerType || !provider.model) return;
    setTesting(true);
    setNotReached(false);
    try {
      const basePath = `${API}/campaigns/${campaignId}/ai-provider`;
      // A campaign key must be tried at the campaign's own address, which only this read has.
      const own = provider.source === 'campaign' ? await api.get<AiProviderConfigView | null>(basePath) : null;
      const r = await api.post<AiProviderTestResult>(`${basePath}/test`, {
        providerType: own?.providerType ?? provider.providerType,
        model: provider.model,
        ...(own?.baseUrl ? { baseUrl: own.baseUrl } : {}),
      });
      if (!r.ok) setAnswer({ outcome: 'failed', reason: r.error ?? '' });
      else setAnswer({ outcome: r.actions === 'failed' ? 'noTools' : 'ok' });
    } catch (err) {
      // Campfire refuses what is set up here, such as the model, with a 400. Anything else (offline,
      // too many tests in a minute) says nothing about the provider.
      if (err instanceof ApiError && err.status === 400) setAnswer({ outcome: 'failed', reason: err.message });
      else setNotReached(true);
    } finally {
      setTesting(false);
    }
  }

  const problem =
    CONNECTION_CHECKS.map((key) => failedCheck(readiness, key)).find(Boolean) ??
    (mode === 'driver' ? failedCheck(readiness, 'driverTools') : undefined);

  // Only an AI that runs the game needs tools; one that helps just writes proposals.
  const testFailed = answer?.outcome === 'failed' || (answer?.outcome === 'noTools' && mode === 'driver');
  const answerText = answer && {
    ok: t('settings.aiDm.connection.testOk'),
    noTools: mode === 'driver'
      ? `${t('settings.providerForm.actionsFailed')}. ${t('settings.providerForm.actionsFailedHelp')}`
      : t('settings.aiDm.connection.testOkNoTools'),
    failed: t('settings.aiDm.connection.testFailed', { reason: answer.reason }),
  }[answer.outcome];
  const source = provider?.source === 'campaign' ? 'Campaign' : 'Server';

  return (
    <Section title={t('settings.aiDm.connection.sectionTitle')} id="ai-dm-connection">
      {!readiness ? (
        <div className="flex gap-2 items-center flex-wrap">
          <span className="text-muted" style={{ fontSize: 11.5 }}>
            {failed ? t('settings.aiDm.connection.unavailable') : t('common.loading')}
          </span>
          {failed && <button className="btn btn-secondary" style={{ fontSize: 12.5 }} onClick={onRetry}>{t('common.retry')}</button>}
        </div>
      ) : problem ? (
        <AiCheckWarning check={problem} readiness={readiness} isAdmin={isAdmin} />
      ) : (
        <>
          <div className="flex gap-2 items-center flex-wrap" style={{ fontSize: 13 }}>
            <span>
              {t(`settings.aiDm.connection.${testFailed ? 'notReady' : 'ready'}${source}`, {
                provider: provider?.providerType,
                model: provider?.model,
              })}
            </span>
            {/* The server lets only a permanent DM test the provider. */}
            {!lentDm && (
              <button className="btn btn-secondary" style={{ fontSize: 12.5 }} disabled={testing} onClick={() => void test()}>
                {testing ? t('settings.aiDm.connection.testing') : t('settings.aiDm.connection.test')}
              </button>
            )}
          </div>
          <p role="status" className="text-sm" style={{ margin: 0, color: notReached ? undefined : testFailed ? '#f87171' : 'var(--color-accent)' }}>
            {!testing && (notReached ? t('settings.aiDm.connection.testNotReached') : answerText)}
          </p>
          {testFailed && <ProviderRepair readiness={readiness} isAdmin={isAdmin} />}
        </>
      )}
    </Section>
  );
}

function BudgetSection({
  campaignId,
  seat,
  usagePct,
  readiness,
  isAdmin,
  onChanged,
}: {
  campaignId: number;
  seat: AiDmSeat;
  usagePct: number;
  readiness: AiDmReadiness | null;
  isAdmin: boolean;
  onChanged: (s: AiDmSeat) => void;
}) {
  const { t } = useTranslation();
  const [tokenBudget, setTokenBudget] = useState(String(seat.tokenBudget));
  const feedback = useSaveFeedback(t('settings.aiDm.budget.feedbackSubject'));
  const saving = feedback.state === 'saving';

  // #1065 — until readiness has loaded the basis is `unknown`, which renders the disclosure:
  // the honest state to be in while we do not know.
  const costBasis: AiCostBasis = readiness?.estimatedCost.basis ?? AI_COST_BASIS_UNKNOWN;
  const serverCap = failedCheck(readiness, 'serverCap');
  // Price the number being TYPED when it is valid, otherwise the saved one. A BLANK field is
  // not a valid zero: `Number('')` is 0, so clearing the box to retype it made the estimate
  // read "≈$0.00" — an answer to a question the DM had not finished asking, and the one
  // number in this feature that must never appear without a basis behind it. Whitespace is
  // handled the same way, and `Number(' ')` is 0 too.
  const trimmedBudget = tokenBudget.trim();
  const typedBudget = trimmedBudget === '' ? Number.NaN : Number(trimmedBudget);
  const budgetForEstimate = Number.isFinite(typedBudget) && typedBudget >= 0 ? typedBudget : seat.tokenBudget;

  async function save() {
    const n = Number(tokenBudget);
    if (!Number.isFinite(n) || n < 0) {
      feedback.fail(t('settings.aiDm.errors.invalidBudget'));
      return;
    }
    if (saving) return;
    feedback.begin();
    try {
      const updated = await api.put<AiDmSeat>(`${API}/campaigns/${campaignId}/ai-dm`, { tokenBudget: Math.floor(n) });
      onChanged(updated);
      feedback.succeed();
    } catch (err) {
      if (err instanceof ApiError) {
        feedback.fail(err.message);
      } else {
        feedback.fail();
      }
    }
  }

  return (
    <Section title={t('settings.aiDm.budget.sectionTitle')} id={AI_DM_BUDGET_SECTION_ID}>
      <p className="text-muted" style={{ margin: 0, fontSize: 11.5 }}>
        {t('settings.aiDm.budget.body')}
        {readiness && ` ${t('settings.aiDm.budget.perTurn', { tokens: formatNumber(readiness.estimatedCost.estimatedTotalTokens) })}`}
      </p>
      {seat.mode !== 'off' && seat.budgetRemaining <= 0 && (
        <p className="cf-inset p-3 text-xs" style={{ margin: 0 }} data-testid="ai-budget-empty">
          {t('settings.aiDm.budget.empty')}
        </p>
      )}
      {serverCap && readiness && <AiCheckWarning check={serverCap} readiness={readiness} isAdmin={isAdmin} />}
      <div className="field" style={{ maxWidth: 200 }}>
        <label htmlFor={AI_DM_BUDGET_INPUT_ID}>{t('settings.aiDm.budget.label')}</label>
        <input
          id={AI_DM_BUDGET_INPUT_ID}
          className="input"
          type="number"
          min={0}
          value={tokenBudget}
          disabled={saving}
          aria-describedby={feedback.statusId}
          onChange={(e) => { const value = e.target.value; setTokenBudget(value); feedback.syncDirty(value !== String(seat.tokenBudget)); }}
        />
      </div>
      {/* #1065 — what that budget is worth in real money, or an explicit statement that we
          cannot say. Tracks the TYPED value rather than the saved one: this is the moment a
          DM is choosing a number, so showing the consequence of the number under the cursor
          is the entire point. A token cap nobody can price is not a spending limit, and
          until now nothing on this screen said so. */}
      <CostDisclosure
        className="text-xs text-[var(--color-neutral-300)]"
        basis={costBasis}
        amount={formatUsdRange(budgetForEstimate, costBasis)}
        scopeKey="aiOnboarding.cost.scopeBudget"
      />
      {/* Usage meter */}
      <div className="flex flex-col gap-1">
        <div style={{ height: 8, borderRadius: 4, background: 'var(--color-neutral-800, #2a2a2a)', overflow: 'hidden' }}>
          <div
            style={{
              width: `${usagePct}%`,
              height: '100%',
              background: usagePct >= 100 ? '#f87171' : 'var(--color-accent, #6366f1)',
              transition: 'width 200ms',
            }}
          />
        </div>
        <span className="text-muted" style={{ fontSize: 11 }}>
          {t('settings.aiDm.budget.usageLine', {
            used: formatNumber(seat.tokensUsed),
            remaining: formatNumber(seat.budgetRemaining),
            turns:
              seat.turnCount === 1
                ? t('settings.aiDm.budget.turnsOne')
                : t('settings.aiDm.budget.turnsSome', { n: seat.turnCount }),
          })}
          {seat.lastTurnAt
            ? t('settings.aiDm.budget.lastTurnSuffix', { when: formatDateTime(seat.lastTurnAt) })
            : ''}
        </span>
        {(seat.tokensReserved > 0 || seat.tokensUnknown > 0) && (
          <span className="text-muted" style={{ fontSize: 11 }}>
            {t('settings.aiDm.budget.heldLine', {
              reserved: formatNumber(seat.tokensReserved),
              unknown: formatNumber(seat.tokensUnknown),
            })}
          </span>
        )}
        {(seat.tokensRefunded > 0 || seat.tokensOverage > 0) && (
          <span className="text-muted" style={{ fontSize: 11 }}>
            {t('settings.aiDm.budget.refundedLine', { refunded: formatNumber(seat.tokensRefunded) })}
            {seat.tokensOverage > 0
              ? t('settings.aiDm.budget.overageSuffix', { overage: formatNumber(seat.tokensOverage) })
              : ''}
          </span>
        )}
      </div>
      <div className="flex gap-2 items-center">
        <button className="btn btn-primary" style={{ fontSize: 12.5 }} disabled={saving} onClick={() => void save()}>
          {saving ? t('common.saving') : t('settings.aiDm.budget.save')}
        </button>
        {feedback.announcement}
      </div>
    </Section>
  );
}

function InstructionsSection({
  campaignId,
  seat,
  onChanged,
}: {
  campaignId: number;
  seat: AiDmSeat;
  onChanged: (s: AiDmSeat) => void;
}) {
  const { t } = useTranslation();
  const [instructions, setInstructions] = useState(seat.instructions ?? '');
  useFoldNote(seat.instructions ? t('settings.aiDm.folds.notes.instructions') : null);
  const feedback = useSaveFeedback(t('settings.aiDm.instructions.feedbackSubject'));
  useFoldSaveFailure(feedback.failure);
  const saving = feedback.state === 'saving';

  async function save() {
    if (saving) return;
    feedback.begin();
    try {
      const updated = await api.put<AiDmSeat>(`${API}/campaigns/${campaignId}/ai-dm`, { instructions });
      onChanged(updated);
      feedback.succeed();
    } catch (err) {
      if (err instanceof ApiError) {
        feedback.fail(err.message);
      } else {
        feedback.fail();
      }
    }
  }

  return (
    <>
      <div className="field">
        <label htmlFor={AI_DM_INSTRUCTIONS_INPUT_ID} className="sr-only">{t('settings.aiDm.instructions.sectionTitle')}</label>
        <textarea
          id={AI_DM_INSTRUCTIONS_INPUT_ID}
          className="input"
          style={{ minHeight: 96 }}
          value={instructions}
          disabled={saving}
          aria-describedby={feedback.statusId}
          onChange={(e) => { const value = e.target.value; setInstructions(value); feedback.syncDirty(value !== (seat.instructions ?? '')); }}
          placeholder={t('settings.aiDm.instructions.placeholder')}
        />
      </div>
      <div className="flex gap-2 items-center">
        <button className="btn btn-primary" style={{ fontSize: 12.5 }} disabled={saving} onClick={() => void save()}>
          {saving ? t('common.saving') : t('settings.aiDm.instructions.save')}
        </button>
        {feedback.announcement}
      </div>
    </>
  );
}


/**
 * Structured table style (#1049).
 *
 * The steering textarea above already accepts anything, but a blank box gives no hint that
 * pacing or NPC depth were dials at all. These dropdowns make the common axes discoverable
 * without replacing the freeform field — the two are complementary, and both feed the same
 * part of the system prompt.
 *
 * The copy says "asks the AI to" rather than "makes the AI", because that is the truth: each
 * choice adds a line of guidance to the prompt. It is a request to a language model, not a
 * setting the server enforces, and nothing checks the narration that comes back against it.
 */
function TableStyleSection({
  campaignId,
  seat,
  onChanged,
}: {
  campaignId: number;
  seat: AiDmSeat;
  onChanged: (seat: AiDmSeat) => void;
}) {
  const { t } = useTranslation();
  const [presets, setPresets] = useState<AiDmStylePresets>(seat.stylePresets);
  const changed = Object.values(seat.stylePresets).some((value) => value !== 'default');
  useFoldNote(changed ? t('settings.aiDm.folds.notes.style') : null);
  const feedback = useSaveFeedback(t('settings.aiDm.tableStyle.feedbackSubject'));
  useFoldSaveFailure(feedback.failure);
  const saving = feedback.state === 'saving';

  // Deliberately NOT re-synced from `seat`, matching InstructionsSection above.
  // Every section on this card shares one `seat` object in the parent, so saving the
  // mode, budget or instructions replaces it wholesale — and `stylePresets` comes back
  // as a NEW object reference even when its values are identical. An effect keyed on
  // that reference would fire on every sibling save and overwrite dropdown choices the
  // DM had picked but not yet saved, with no warning. The parent doesn't mount this
  // section until the seat has loaded, so seeding once in useState is sufficient.

  async function save() {
    if (saving) return;
    feedback.begin();
    try {
      const updated = await api.put<AiDmSeat>(`${API}/campaigns/${campaignId}/ai-dm`, { stylePresets: presets });
      onChanged(updated);
      feedback.succeed();
    } catch (e) {
      if (e instanceof ApiError) {
        feedback.fail(e.message);
      } else {
        feedback.fail();
      }
    }
  }

  return (
    <Section title={t('settings.aiDm.tableStyle.sectionTitle')} id={AI_DM_STYLE_SECTION_ID}>
      <p className="text-muted" style={{ margin: 0, fontSize: 11.5 }}>
        {t('settings.aiDm.tableStyle.body')}
      </p>
      <div className="flex gap-2 flex-wrap">
        {AI_DM_STYLE_PRESET_AXES.map((axis) => (
          <div className="field" style={{ maxWidth: 260 }} key={axis.key}>
            <label htmlFor={aiDmStyleSelectId(axis.key)}>
              {t(`settings.aiDm.tableStyle.axes.${axis.key}`, { defaultValue: axis.label })}
            </label>
            <select
              id={aiDmStyleSelectId(axis.key)}
              className="input"
              value={presets[axis.key]}
              disabled={saving}
              aria-describedby={feedback.statusId}
              onChange={(e) => { const value = e.target.value; const next = { ...presets, [axis.key]: value }; setPresets(next); feedback.syncDirty(JSON.stringify(next) !== JSON.stringify(seat.stylePresets)); }}
            >
              {AI_DM_STYLE_PRESET_OPTIONS[axis.key].map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(`settings.aiDm.tableStyle.options.${axis.key}.${opt.value}`, { defaultValue: opt.label })}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
      <div className="flex gap-2 items-center">
        <button className="btn btn-primary" style={{ fontSize: 12.5 }} disabled={saving} onClick={() => void save()}>
          {saving ? t('common.saving') : t('settings.aiDm.tableStyle.save')}
        </button>
        {feedback.announcement}
      </div>
    </Section>
  );
}

/**
 * Comprehension profile (#874).
 *
 * A DIFFERENT axis from the table style above: style is a voice/taste preference, this is an
 * ACCESSIBILITY preference — how readable a turn's narration is for the humans at this table.
 * Same shape as {@link TableStyleSection} on purpose (closed dropdowns beside the freeform
 * textarea, never replacing it), and the same honesty about what it is: each choice adds a line
 * of guidance to the prompt, never a rule the server enforces. Unlike table style, some of this
 * feature's behaviour — chunked narration, a "What changed"/"What can you do" ending, and
 * support for Simplify/Recap/Explain — is always on regardless of these dropdowns; the copy
 * below says so rather than implying every default here is a no-op the way an all-default style
 * preset is.
 */
function ComprehensionProfileSection({
  campaignId,
  seat,
  onChanged,
}: {
  campaignId: number;
  seat: AiDmSeat;
  onChanged: (seat: AiDmSeat) => void;
}) {
  const { t } = useTranslation();
  const [profile, setProfile] = useState<AiDmComprehensionProfile>(seat.comprehensionProfile);
  const changed = Object.values(seat.comprehensionProfile).some((value) => value !== 'default');
  useFoldNote(changed ? t('settings.aiDm.folds.notes.comprehension') : null);
  const feedback = useSaveFeedback(t('settings.aiDm.comprehension.feedbackSubject'));
  useFoldSaveFailure(feedback.failure);
  const saving = feedback.state === 'saving';

  // Deliberately NOT re-synced from `seat` — same reasoning as TableStyleSection above.

  async function save() {
    if (saving) return;
    feedback.begin();
    try {
      const updated = await api.put<AiDmSeat>(`${API}/campaigns/${campaignId}/ai-dm`, { comprehensionProfile: profile });
      onChanged(updated);
      feedback.succeed();
    } catch (e) {
      if (e instanceof ApiError) {
        feedback.fail(e.message);
      } else {
        feedback.fail();
      }
    }
  }

  return (
    <Section title={t('settings.aiDm.comprehension.sectionTitle')} id={AI_DM_COMPREHENSION_SECTION_ID}>
      <p className="text-muted" style={{ margin: 0, fontSize: 11.5 }}>
        {t('settings.aiDm.comprehension.body')}
      </p>
      <div className="flex gap-2 flex-wrap">
        {AI_DM_COMPREHENSION_PROFILE_AXES.map((axis) => (
          <div className="field" style={{ maxWidth: 260 }} key={axis.key}>
            <label htmlFor={aiDmComprehensionSelectId(axis.key)}>
              {t(`settings.aiDm.comprehension.axes.${axis.key}`, { defaultValue: axis.label })}
            </label>
            <select
              id={aiDmComprehensionSelectId(axis.key)}
              className="input"
              value={profile[axis.key]}
              disabled={saving}
              aria-describedby={feedback.statusId}
              onChange={(e) => { const value = e.target.value; const next = { ...profile, [axis.key]: value }; setProfile(next); feedback.syncDirty(JSON.stringify(next) !== JSON.stringify(seat.comprehensionProfile)); }}
            >
              {AI_DM_COMPREHENSION_PROFILE_OPTIONS[axis.key].map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(`settings.aiDm.comprehension.options.${axis.key}.${opt.value}`, { defaultValue: opt.label })}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
      <div className="flex gap-2 items-center">
        <button className="btn btn-primary" style={{ fontSize: 12.5 }} disabled={saving} onClick={() => void save()}>
          {saving ? t('common.saving') : t('settings.aiDm.comprehension.save')}
        </button>
        {feedback.announcement}
      </div>
    </Section>
  );
}
