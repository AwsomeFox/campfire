/**
 * "New campaign" wizard — full-screen overlay matching the design's dedicated
 * "New campaign" screen (design/claude-design/Campfire.dc.html ~117-180),
 * extended with a second step for rule-system selection per the BUILD spec:
 * step 1 (name/description) -> step 2 (pick a game, or "None / homebrew") ->
 * POST /campaigns with ruleSystem when selected (issue #539). A server admin can
 * install the rules of a missing game right here (issue #2322).
 * Rendered as an overlay rather than a route since Router/Layout are
 * orchestrator-owned; this keeps the flow reachable from the "+ New campaign"
 * tile on the hub without new route wiring.
 */
import { Card, ErrorNote } from '../../components/ui';
import { forwardRef, useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api, ApiError, API, translateApiError } from '../../lib/api';
import {
  isImporterOnlyRuleSystemSlug,
  type Campaign,
  type RulePackInstallJob,
} from '@campfire/schema';
import {
  capabilityStatusLabel,
  mechanicsForPackSlug,
  RULE_SYSTEMS,
  rulesetCapabilitiesForSelection,
  type RuleSystemMeta,
  type RulesetCapabilityProfile,
} from '../../lib/rules';
import { useAuth } from '../../app/auth';
import { adminRulesHref, NEW_CAMPAIGN_SETUP_PATH } from '../../lib/adminNavigation';
import { useAnnounce } from '../../components/Announcer';
import { buildFormDraftEnvelope, clearFormDraft, formDraftStorageKey, readFormDraft, writeFormDraft } from '../../lib/formDraftStorage';
import { isUnfinished, useServerRules } from './useServerRules';

type Step = 'details' | 'system';

const STEP_TITLES: Record<Step, string> = {
  details: 'Campaign details',
  system: 'Rule system',
};

const DEFAULT_DOCUMENT_TITLE = 'Campfire';
const HOMEBREW_RULE_SYSTEM_KEY = '__homebrew__';
const DEFAULT_GAME = RULE_SYSTEMS[0]!; // D&D 5e
const LONG_INSTALL_MS = 5 * 60_000;

/** Games a campaign can run on whose rules the server can download by itself. */
const DOWNLOADABLE_GAMES = RULE_SYSTEMS.filter(
  (game) => !game.requiresUrl && !isImporterOnlyRuleSystemSlug(game.packSlug, true),
);

function ruleSystemChoiceKey(value: string | null) {
  return value ?? HOMEBREW_RULE_SYSTEM_KEY;
}

export function NewCampaignWizard({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (campaign: Campaign) => void | Promise<void>;
}) {
  const { isAdmin, me } = useAuth();
  const { t } = useTranslation();
  const announce = useAnnounce();
  const [step, setStep] = useState<Step>('details');
  // The typed text is kept for this browser tab, so a reload or a trip to another page
  // does not lose it (issue #2322). Campaign id 0: the campaign does not exist yet.
  const draftKey = formDraftStorageKey(me?.user.id ?? 0, 0, 'new-campaign');
  const [savedDraft] = useState(
    () => readFormDraft<{ name?: string; description?: string }>(draftKey, sessionStorage)?.data,
  );
  const [name, setName] = useState(savedDraft?.name ?? '');
  const [description, setDescription] = useState(savedDraft?.description ?? '');
  /** undefined until somebody picks a game; null is "None / homebrew". */
  const [pickedSystem, setRuleSystem] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const { packs, jobs, lookError, look, install } = useServerRules(isAdmin);
  const [starting, setStarting] = useState<RuleSystemMeta | null>(null);
  const [startError, setStartError] = useState<{ game: RuleSystemMeta; message: string } | null>(null);

  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const prevStepRef = useRef<Step | null>(null);
  const ruleSystemChoiceRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    if (name || description) {
      writeFormDraft(draftKey, buildFormDraftEnvelope({ name, description }, null), sessionStorage);
    } else {
      clearFormDraft(draftKey, sessionStorage);
    }
  }, [draftKey, name, description]);

  useEffect(() => {
    const previousTitle = document.title;
    return () => {
      document.title = previousTitle;
    };
  }, []);

  useEffect(() => {
    const stepTitle = STEP_TITLES[step];
    document.title = `New campaign — ${stepTitle} · ${DEFAULT_DOCUMENT_TITLE}`;
  }, [step]);

  useEffect(() => {
    const prev = prevStepRef.current;
    prevStepRef.current = step;
    const id = window.requestAnimationFrame(() => {
      stepHeadingRef.current?.focus({ preventScroll: true });
    });
    if (prev !== null && prev !== step) {
      announce(`${STEP_TITLES[step]}.`);
    }
    return () => window.cancelAnimationFrame(id);
  }, [step, announce]);

  function goToSystemStep(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) {
      setError('Give your campaign a name.');
      return;
    }
    setError(null);
    setStep('system');
  }

  async function createCampaign() {
    setSubmitting(true);
    setError(null);
    try {
      // The server refuses a game whose rules are not installed. They may have arrived since the last look.
      const rulesReady = !missingGame || (await look()).packs.some((pack) => pack.slug === ruleSystem);
      const campaign = await api.post<Campaign>(`${API}/campaigns`, {
        name: name.trim(),
        description: description.trim() || undefined,
        ...(ruleSystem && rulesReady ? { ruleSystem } : {}),
      });
      clearFormDraft(draftKey, sessionStorage);
      // Awaited so the button stays in its "Creating…" state while the parent
      // refreshes memberships/campaigns before navigating (issue #103) — no
      // flash back to the idle label mid-transition.
      await onCreated(campaign);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create campaign.');
    } finally {
      setSubmitting(false);
    }
  }

  const offersDefault = packs !== null && (isAdmin || packs.some((pack) => pack.slug === DEFAULT_GAME.packSlug));
  const ruleSystem = pickedSystem !== undefined ? pickedSystem : offersDefault ? DEFAULT_GAME.packSlug : null;
  const basePacks =
    packs?.filter((pack) => pack.kind === 'base' && !isImporterOnlyRuleSystemSlug(pack.slug, true)) ?? [];
  const missingGames = packs
    ? DOWNLOADABLE_GAMES.filter((game) => !packs.some((pack) => pack.slug === game.packSlug))
    : [];
  // Only a server admin can install rules, so only they are offered games that need it.
  const offeredGames = isAdmin ? missingGames : [];
  const missingGame = offeredGames.find((game) => game.packSlug === ruleSystem) ?? null;
  const downloading = DOWNLOADABLE_GAMES.filter(
    (game) => game === starting || jobs.some((job) => isUnfinished(job) && job.source === game.source),
  );
  const selectedProfile =
    packs === null || missingGame ? null : rulesetCapabilitiesForSelection(ruleSystem, packs);

  const focusRuleSystemChoice = useCallback((value: string | null) => {
    ruleSystemChoiceRefs.current[ruleSystemChoiceKey(value)]?.focus();
  }, []);

  async function installRules(game: RuleSystemMeta) {
    setStarting(game);
    setStartError(null);
    try {
      await install(game);
    } catch (err) {
      setStartError({ game, message: translateApiError(err, t) });
    } finally {
      setStarting(null);
    }
  }

  const unfinishedJobs = useRef<string[]>([]);
  useEffect(() => {
    for (const job of jobs) {
      const game = DOWNLOADABLE_GAMES.find((g) => g.source === job.source);
      if (game && job.status === 'completed' && unfinishedJobs.current.includes(job.id)) {
        announce(t('home.wizard.installed', { game: game.label }));
      }
    }
    unfinishedJobs.current = jobs.filter(isUnfinished).map((job) => job.id);
  }, [jobs, announce, t]);

  // The install button disappears when the rules arrive; do not leave keyboard users without a place.
  const rulesMissing = missingGame !== null;
  const rulesWereMissing = useRef(rulesMissing);
  useEffect(() => {
    if (rulesWereMissing.current && !rulesMissing && document.activeElement === document.body) {
      focusRuleSystemChoice(ruleSystem);
    }
    rulesWereMissing.current = rulesMissing;
  }, [rulesMissing, ruleSystem, focusRuleSystemChoice]);

  function onRuleSystemChoiceKeyDown(e: KeyboardEvent<HTMLButtonElement>, value: string | null) {
    const optionValues: Array<string | null> = [
      ...basePacks.map((pack) => pack.slug),
      ...offeredGames.map((game) => game.packSlug),
      null,
    ];
    const idx = optionValues.indexOf(value);
    if (idx === -1) return;

    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = (idx + 1) % optionValues.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = (idx - 1 + optionValues.length) % optionValues.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = optionValues.length - 1;
    if (nextIdx == null) return;

    e.preventDefault();
    const next = optionValues[nextIdx]!;
    setRuleSystem(next);
    focusRuleSystemChoice(next);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col"
      style={{ background: 'var(--color-bg)', overflowY: 'auto' }}
    >
      <header
        className="flex items-center gap-2.5"
        style={{ padding: '14px 22px', borderBottom: '1px solid var(--color-divider)' }}
      >
        <button className="btn btn-ghost" style={{ fontSize: 13 }} onClick={onClose}>
          ← Campaigns
        </button>
      </header>
      <section
        className="w-full mx-auto flex flex-col gap-4"
        style={{ maxWidth: 560, padding: '28px 20px 48px' }}
        aria-labelledby="new-campaign-title"
      >
        <div>
          <h1 id="new-campaign-title" style={{ margin: 0 }}>
            New campaign
          </h1>
          <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
            {step === 'details'
              ? "You'll be the DM. Invite players once it exists."
              : t('home.wizard.rulesIntro')}
          </p>
        </div>

        {step === 'details' && (
          <form onSubmit={goToSystemStep} className="flex flex-col gap-4" aria-labelledby="new-campaign-step-title">
            <h2
              id="new-campaign-step-title"
              ref={stepHeadingRef}
              tabIndex={-1}
              style={{ margin: 0, fontSize: 'inherit', fontWeight: 600 }}
            >
              {STEP_TITLES.details}
            </h2>
            <Card density="compact" elev="sm">
              <div className="field">
                <label htmlFor="cname">Name</label>
                <input
                  id="cname"
                  className="input"
                  placeholder="e.g. The Salt Road"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="cdesc">
                  Description <span className="text-muted" style={{ textTransform: 'none', letterSpacing: 0 }}>· optional</span>
                </label>
                <textarea
                  id="cdesc"
                  className="input"
                  style={{ minHeight: 60 }}
                  placeholder="One line for the campaign card"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
            </Card>
            {error && <p className="text-sm" style={{ color: '#f87171' }}>{error}</p>}
            <div className="flex gap-2 items-center">
              <button
                type="button"
                className="btn btn-ghost"
                style={{ fontSize: 13 }}
                onClick={() => {
                  clearFormDraft(draftKey, sessionStorage);
                  onClose();
                }}
              >
                Cancel
              </button>
              <div className="flex-1" />
              <button type="submit" className="btn btn-primary" style={{ minHeight: 42 }}>
                Next: rule system →
              </button>
            </div>
          </form>
        )}

        {step === 'system' && (
          <div className="flex flex-col gap-4" aria-labelledby="new-campaign-step-title">
            <h2
              id="new-campaign-step-title"
              ref={stepHeadingRef}
              tabIndex={-1}
              style={{ margin: 0, fontSize: 'inherit', fontWeight: 600 }}
            >
              {STEP_TITLES.system}
            </h2>
            <Card density="compact" elev="sm">
              {packs === null && lookError === null ? (
                <p className="text-muted" style={{ fontSize: 13 }}>{t('home.wizard.rulesLoading')}</p>
              ) : (
                <div className="flex flex-col gap-3">
                  {packs === null && lookError !== null && (
                    <ErrorNote message={lookError} onRetry={() => void look().catch(() => undefined)} />
                  )}
                  <div className="flex flex-col gap-2" role="radiogroup" aria-label={t('home.wizard.gamesLabel')}>
                    {basePacks.map((pack) => (
                      <RuleSystemChoice
                        key={pack.slug}
                        ref={(el) => {
                          ruleSystemChoiceRefs.current[ruleSystemChoiceKey(pack.slug)] = el;
                        }}
                        selected={ruleSystem === pack.slug}
                        onSelect={() => setRuleSystem(pack.slug)}
                        onKeyDown={(e) => onRuleSystemChoiceKeyDown(e, pack.slug)}
                        title={pack.name}
                        meta={`v${pack.version} · ${pack.license} · ${pack.entryCount} entries`}
                        description={mechanicsForPackSlug(pack.slug)}
                      />
                    ))}
                    {offeredGames.map((game) => (
                      <RuleSystemChoice
                        key={game.packSlug}
                        ref={(el) => {
                          ruleSystemChoiceRefs.current[ruleSystemChoiceKey(game.packSlug)] = el;
                        }}
                        selected={ruleSystem === game.packSlug}
                        onSelect={() => setRuleSystem(game.packSlug)}
                        onKeyDown={(e) => onRuleSystemChoiceKeyDown(e, game.packSlug)}
                        title={game.label}
                        meta={t(downloading.includes(game) ? 'home.wizard.downloading' : 'home.wizard.notInstalled')}
                        description={game === DEFAULT_GAME ? t('home.wizard.about5e') : undefined}
                      />
                    ))}
                    <RuleSystemChoice
                      ref={(el) => {
                        ruleSystemChoiceRefs.current[ruleSystemChoiceKey(null)] = el;
                      }}
                      selected={ruleSystem === null}
                      onSelect={() => setRuleSystem(null)}
                      onKeyDown={(e) => onRuleSystemChoiceKeyDown(e, null)}
                      title="None / homebrew"
                      meta="No installed compendium or rules text"
                      description="Sheets, dice and notes still work; combat and difficulty use disclosed fallback behavior."
                    />
                  </div>
                  {missingGame && (
                    <InstallRules
                      game={missingGame}
                      downloading={downloading}
                      job={
                        jobs.find((job) => job.source === missingGame.source && isUnfinished(job)) ??
                        jobs.find((job) => job.source === missingGame.source) ??
                        null
                      }
                      startError={startError?.game === missingGame ? startError.message : null}
                      connectionLost={lookError !== null}
                      onInstall={() => void installRules(missingGame)}
                    />
                  )}
                  <p className="text-muted" style={{ fontSize: 12, margin: 0 }}>
                    {t('home.wizard.ownBook')}{' '}
                    {isAdmin && (
                      <Link
                        to={adminRulesHref(NEW_CAMPAIGN_SETUP_PATH)}
                        style={{ color: 'var(--color-text)', textDecoration: 'underline' }}
                      >
                        {t('home.wizard.ownBookFile')}
                      </Link>
                    )}
                  </p>
                  {!isAdmin && missingGames.length > 0 && (
                    <p className="text-muted" style={{ fontSize: 12, margin: 0 }}>
                      {t('home.wizard.askAdmin')}
                    </p>
                  )}
                  {selectedProfile && (
                    <RulesetCapabilityDisclosure
                      profile={selectedProfile}
                      comparingAgainstInstalledPack={selectedProfile.isHomebrew && !!packs?.length}
                    />
                  )}
                </div>
              )}
            </Card>
            {error && <p className="text-sm" style={{ color: '#f87171' }}>{error}</p>}
            <div className="flex gap-2 items-center">
              <button type="button" className="btn btn-ghost" style={{ fontSize: 13 }} onClick={() => setStep('details')}>
                ← Back
              </button>
              <div className="flex-1" />
              <button
                type="button"
                className={missingGame ? 'btn btn-secondary' : 'btn btn-primary'}
                style={{ minHeight: 42 }}
                disabled={submitting}
                onClick={createCampaign}
              >
                {t(submitting ? 'home.wizard.creating' : missingGame ? 'home.wizard.createWithout' : 'home.wizard.create')}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

const RuleSystemChoice = forwardRef<HTMLButtonElement, {
  selected: boolean;
  onSelect: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
  title: string;
  meta: string;
  description?: string;
}>(function RuleSystemChoice({
  selected,
  onSelect,
  onKeyDown,
  title,
  meta,
  description,
}, ref) {
  const titleId = useId();
  const metaId = useId();
  const descriptionId = useId();

  return (
    <button
      ref={ref}
      type="button"
      role="radio"
      aria-checked={selected}
      aria-labelledby={titleId}
      aria-describedby={description ? `${metaId} ${descriptionId}` : metaId}
      tabIndex={selected ? 0 : -1}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      className="flex items-start gap-2.5 text-left"
      style={{
        padding: '11px 12px',
        border: `1px solid ${selected ? 'var(--color-accent)' : 'var(--color-divider)'}`,
        borderRadius: 'var(--radius-md)',
        background: selected ? 'color-mix(in srgb, var(--color-accent) 8%, transparent)' : 'transparent',
        font: 'inherit',
        color: 'var(--color-text)',
        cursor: 'pointer',
      }}
    >
      <span
        className="flex-none grid place-items-center"
        aria-hidden="true"
        style={{
          width: 15,
          height: 15,
          marginTop: 1,
          borderRadius: '50%',
          border: `1.5px solid ${selected ? 'var(--color-accent)' : 'var(--color-divider)'}`,
        }}
      >
        <span
          style={{
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: selected ? 'var(--color-accent)' : 'transparent',
          }}
        />
      </span>
      <span style={{ minWidth: 0 }}>
        <span id={titleId} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13.5 }}>
          {title}
        </span>
        <span id={metaId} className="text-muted" style={{ display: 'block', fontSize: 11.5, marginTop: 2 }}>
          {meta}
        </span>
        {description && (
          <span id={descriptionId} className="text-muted" style={{ display: 'block', fontSize: 11, marginTop: 2, opacity: 0.85 }}>
            {description}
          </span>
        )}
      </span>
    </button>
  );
});

/** Offer to install the rules of the chosen game, with progress and what went wrong. */
function InstallRules({
  game,
  downloading,
  job,
  startError,
  connectionLost,
  onInstall,
}: {
  game: RuleSystemMeta;
  /** All games that are being downloaded now, this one included. */
  downloading: RuleSystemMeta[];
  /** The latest job for this game since the wizard was opened or Install was pressed. */
  job: RulePackInstallJob | null;
  /** Why the server did not confirm the start, or null. */
  startError: string | null;
  connectionLost: boolean;
  onInstall: () => void;
}) {
  const { t } = useTranslation();
  const headingId = useId();
  const otherId = useId();
  const running = downloading.includes(game);
  const otherGame = running ? undefined : downloading[0];
  const blocked = downloading.length > 0;
  const failed = !running && (job?.status === 'failed' || job?.status === 'cancelled');
  const activeJob = job && isUnfinished(job) ? job : null;
  const total = activeJob?.totalSections ?? 0;
  const progressText = total
    ? t('home.wizard.installProgress', { done: activeJob?.completedSections ?? 0, total })
    : t('home.wizard.installStarting');
  const takesLong = activeJob !== null && Date.now() - Date.parse(activeJob.createdAt) > LONG_INSTALL_MS;
  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-2"
      style={{ border: '1px solid var(--color-accent)', borderRadius: 'var(--radius-md)', padding: 12, fontSize: 12.5 }}
    >
      <h3 id={headingId} style={{ margin: 0, fontSize: 13, fontWeight: 700 }}>
        {t('home.wizard.installTitle', { game: game.label })}
      </h3>
      <p className="text-muted" style={{ margin: 0 }}>{t('home.wizard.installBody')}</p>
      {running && (
        <div className="flex flex-col gap-1">
          <progress
            aria-label={t('home.wizard.installTitle', { game: game.label })}
            value={total ? activeJob?.completedSections : undefined}
            max={total || undefined}
            style={{ width: '100%', accentColor: 'var(--color-accent)' }}
          />
          <span className="text-muted">{progressText}</span>
          {takesLong && !connectionLost && <span role="status">{t('home.wizard.installLong')}</span>}
        </div>
      )}
      {otherGame && (
        <p id={otherId} style={{ margin: 0 }}>{t('home.wizard.otherDownloading', { game: otherGame.label })}</p>
      )}
      {connectionLost && <p role="status" style={{ margin: 0 }}>{t('home.wizard.connectionLost')}</p>}
      {failed && (
        <div role="alert">
          <p style={{ margin: 0, color: '#f87171' }}>{t('home.wizard.installFailed')}</p>
          {job?.error && (
            <p className="text-muted" style={{ margin: '4px 0 0', fontSize: 11.5, overflowWrap: 'anywhere' }}>
              {t('home.wizard.installFailedDetail', { message: job.error })}
            </p>
          )}
        </div>
      )}
      {/* Once the job list shows the download, the job says how it went. */}
      {startError !== null && !running && !job && !connectionLost && (
        <p role="alert" style={{ margin: 0, color: '#f87171', overflowWrap: 'anywhere' }}>
          {t('home.wizard.installNotConfirmed', { message: startError })}
        </p>
      )}
      {/* Not disabled while a download runs: that would drop the keyboard focus. */}
      <button
        type="button"
        className={`btn btn-primary${blocked ? ' cf-gated-disabled' : ''}`}
        style={{ alignSelf: 'flex-start' }}
        aria-disabled={blocked || undefined}
        aria-describedby={otherGame ? otherId : undefined}
        onClick={() => {
          if (!blocked) onInstall();
        }}
      >
        {t(running ? 'home.wizard.installing' : 'home.wizard.install')}
      </button>
    </section>
  );
}

function RulesetCapabilityDisclosure({
  profile,
  comparingAgainstInstalledPack,
}: {
  profile: RulesetCapabilityProfile;
  comparingAgainstInstalledPack: boolean;
}) {
  return (
    <section
      aria-labelledby="ruleset-capability-heading"
      className="flex flex-col gap-2"
      style={{
        border: '1px solid var(--color-divider)',
        borderRadius: 'var(--radius-md)',
        padding: '12px',
        fontSize: 11.5,
      }}
    >
      <div className="flex flex-col gap-1">
        <h3 id="ruleset-capability-heading" style={{ margin: 0, fontSize: 13, fontWeight: 700 }}>
          {profile.isHomebrew ? 'Before you create with None / homebrew' : `Before you create with ${profile.name}`}
        </h3>
        <p className="text-muted" style={{ margin: 0 }}>
          {profile.mechanicsSummary}
        </p>
        {comparingAgainstInstalledPack && (
          <p className="text-muted" style={{ margin: 0 }}>
            Compared with selecting an installed pack, these capabilities are missing, limited, or using fallbacks:
          </p>
        )}
      </div>

      <ul className="flex flex-col gap-1.5" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {profile.capabilities.map((capability) => (
          <li
            key={capability.key}
            className="flex gap-2"
            style={{
              borderTop: '1px solid color-mix(in srgb, var(--color-divider) 70%, transparent)',
              paddingTop: 6,
            }}
          >
            <span
              className="tag tag-neutral"
              style={{ fontSize: 10, height: 'fit-content', minWidth: 72, justifyContent: 'center' }}
            >
              {capabilityStatusLabel(capability.status)}
            </span>
            <span>
              <strong style={{ color: 'var(--color-text)' }}>{capability.label}:</strong>{' '}
              <span className="text-muted">{capability.summary}</span>
            </span>
          </li>
        ))}
      </ul>

      <div
        style={{
          borderTop: '1px solid color-mix(in srgb, var(--color-divider) 70%, transparent)',
          paddingTop: 8,
        }}
      >
        <p style={{ margin: '0 0 4px', color: 'var(--color-text)', fontWeight: 600 }}>
          Change later in Settings
        </p>
        <ul className="text-muted" style={{ margin: 0, paddingLeft: '1rem' }}>
          {profile.migrationPreview.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}
