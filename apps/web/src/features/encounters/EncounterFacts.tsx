import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { DifficultyBand, EncounterDifficulty, EncounterWithCombatants } from '@campfire/schema';
import { GameIcon } from '../../components/GameIcon';
import { useDisclosure } from '../../components/useDisclosure';
import { api, API, translateApiError } from '../../lib/api';
import { entityHref } from '../../lib/entityLinks';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { difficultyExplanation, difficultyLabel } from './difficultyText';

// Band colors live as --cf-difficulty-* tokens in index.css (issue #668) so a
// theme or dark/light swap can reach them; difficulty wants a green→red ramp
// distinct from the accent-colored status chips and from the destructive family.
const DIFFICULTY_STYLE: Record<DifficultyBand, { background: string; color: string }> = {
  trivial: { background: 'var(--cf-difficulty-trivial-bg)', color: 'var(--cf-difficulty-trivial-fg)' },
  easy: { background: 'var(--cf-difficulty-easy-bg)', color: 'var(--cf-difficulty-easy-fg)' },
  medium: { background: 'var(--cf-difficulty-medium-bg)', color: 'var(--cf-difficulty-medium-fg)' },
  hard: { background: 'var(--cf-difficulty-hard-bg)', color: 'var(--cf-difficulty-hard-fg)' },
  deadly: { background: 'var(--cf-difficulty-deadly-bg)', color: 'var(--cf-difficulty-deadly-fg)' },
};
const DIFFICULTY_NEUTRAL_STYLE = {
  background: 'var(--color-neutral-800)',
  color: 'var(--color-neutral-200)',
};

/**
 * Difficulty badge shown in the encounter header (issues #58 + #429, #476). Reads
 * GET /encounters/:id/difficulty. Hidden when there are no monsters. Zero-data
 * fights show the adapter's "Unknown—add XP/CR" label (never a fake Trivial);
 * unsupported rulesets explain the limitation. A focusable details control exposes
 * the XP math and warnings visibly (not hover-title-only).
 */
export function DifficultyBadge({ difficulty }: { difficulty: EncounterDifficulty | null }) {
  const { t } = useTranslation();
  const { open, buttonProps, regionProps } = useDisclosure({
    focusManagement: true,
    regionLabel: t('fightList.difficulty.regionLabel'),
  });

  if (!difficulty) return null;
  if (difficulty.monsterCount === 0) return null;

  const explanation = difficultyExplanation(t, difficulty);
  const style =
    difficulty.status === 'unsupported' || difficulty.status === 'unknown' || difficulty.band === null
      ? DIFFICULTY_NEUTRAL_STYLE
      : DIFFICULTY_STYLE[difficulty.band];
  const { onClick: toggleDetails, ...detailsButtonProps } = buttonProps;

  return (
    <div
      className="inline-flex flex-col items-start gap-1"
      data-testid="difficulty-badge"
      style={{ maxWidth: 'min(100%, 24rem)' }}
    >
      <div className="inline-flex items-center gap-1">
        <span className="tag" style={style}>
          <GameIcon slug="crossed-swords" size={UI_ICON_SIZE.xs} className="inline align-text-bottom me-1" />
          {difficultyLabel(t, difficulty)}
        </span>
        <button
          type="button"
          className="btn btn-ghost cf-target-24"
          style={{ fontSize: 11, padding: '0 4px', lineHeight: 1 }}
          data-testid="difficulty-help-toggle"
          aria-label={t('fightList.difficulty.show')}
          {...detailsButtonProps}
          onClick={(e) => toggleDetails?.(e)}
        >
          <GameIcon slug="info" size={UI_ICON_SIZE.xs} aria-hidden="true" />
        </button>
      </div>
      {open && (
        <div
          {...regionProps}
          className="cf-inset"
          data-testid="difficulty-help-panel"
          style={{ padding: '8px 12px', fontSize: 12, width: '100%' }}
        >
          <p style={{ margin: 0, fontWeight: 600 }}>{explanation.headline}</p>
          {explanation.detail.length > 0 && (
            <ul style={{ margin: '6px 0 0', paddingInlineStart: 18 }}>
              {explanation.detail.map((line, i) => (
                <li key={i} className="text-muted" style={{ fontSize: 11 }}>
                  {line}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

type LinkRow = { id: number; name?: string; title?: string; number?: number };
function linkLabel(kind: 'location' | 'quest' | 'session', row: LinkRow): string {
  if (kind === 'session') return row.title || `Session ${row.number ?? row.id}`;
  return row.title ?? row.name ?? `#${row.id}`;
}

/**
 * Encounter location/quest/session links (issue #126, #480). Shows the current attachments as
 * chips with server-resolved labels so every role sees navigable names in read mode; the DM can
 * expand an inline editor to (re)attach or clear each link, persisted via PATCH /encounters/:id.
 */
export function EncounterLinks({
  campaignId,
  encounter,
  canEdit,
  onSave,
}: {
  campaignId: number;
  encounter: EncounterWithCombatants;
  canEdit: boolean;
  onSave: (patch: Record<string, number | null>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { open: editing, buttonProps, regionProps } = useDisclosure({
    focusManagement: false,
    regionLabel: 'Encounter links',
  });
  const [locations, setLocations] = useState<LinkRow[]>([]);
  const [quests, setQuests] = useState<LinkRow[]>([]);
  const [sessions, setSessions] = useState<LinkRow[]>([]);
  const [linkListsLoaded, setLinkListsLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasLink = encounter.locationId != null || encounter.questId != null || encounter.sessionId != null;

  useEffect(() => {
    if (!editing || linkListsLoaded) return;
    let cancelled = false;
    void Promise.all([
      api.get<LinkRow[]>(`${API}/campaigns/${campaignId}/locations`).catch(() => []),
      api.get<LinkRow[]>(`${API}/campaigns/${campaignId}/quests`).catch(() => []),
      api.get<LinkRow[]>(`${API}/campaigns/${campaignId}/sessions`).catch(() => []),
    ]).then(([locs, qs, sess]) => {
      if (cancelled) return;
      setLocations(locs);
      setQuests(qs);
      setSessions(sess);
      setLinkListsLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [editing, campaignId, linkListsLoaded]);

  const locLabel =
    encounter.locationLink?.label ??
    (editing ? locations.find((l) => l.id === encounter.locationId) : undefined);
  const questLabelResolved =
    encounter.questLink?.label ??
    (editing ? quests.find((q) => q.id === encounter.questId) : undefined);
  const sessLabelResolved =
    encounter.sessionLink?.label ??
    (editing ? sessions.find((s) => s.id === encounter.sessionId) : undefined);

  const locDisplay =
    typeof locLabel === 'string'
      ? locLabel
      : locLabel
        ? linkLabel('location', locLabel)
        : null;
  const questDisplay =
    typeof questLabelResolved === 'string'
      ? questLabelResolved
      : questLabelResolved
        ? linkLabel('quest', questLabelResolved)
        : null;
  const sessDisplay =
    typeof sessLabelResolved === 'string'
      ? sessLabelResolved
      : sessLabelResolved
        ? linkLabel('session', sessLabelResolved)
        : null;

  async function save(patch: Record<string, number | null>) {
    setSaving(true);
    setError(null);
    try {
      await onSave(patch);
    } catch (err) {
      setError(translateApiError(err, t, { fallbackKey: 'encounters.errors.updateLinks' }));
    } finally {
      setSaving(false);
    }
  }

  const showLoc = encounter.locationId != null && (canEdit || locDisplay != null);
  const showQuest = encounter.questId != null && (canEdit || questDisplay != null);
  const showSess = encounter.sessionId != null && (canEdit || sessDisplay != null);
  const hasVisibleLink = showLoc || showQuest || showSess;

  if (!canEdit && !hasVisibleLink) return null;

  return (
    <div className="flex items-center gap-2 flex-wrap" style={{ fontSize: 'var(--type-meta)' }}>
      {showLoc && (
        locDisplay ? <Link
          to={entityHref(campaignId, { type: 'location', id: encounter.locationId })}
          className="tag tag-outline hover:border-accent"
        >
          <GameIcon slug="treasure-map" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" />
          {locDisplay}
        </Link> : <span className="tag tag-outline text-muted">
          <GameIcon slug="treasure-map" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" />
          Location #{encounter.locationId} (unavailable)
        </span>
      )}
      {showQuest && (
        questDisplay ? <Link
          to={entityHref(campaignId, { type: 'quest', id: encounter.questId })}
          className="tag tag-outline hover:border-accent"
        >
          <GameIcon slug="scroll-unfurled" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" />
          {questDisplay}
        </Link> : <span className="tag tag-outline text-muted">
          <GameIcon slug="scroll-unfurled" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" />
          Quest #{encounter.questId} (unavailable)
        </span>
      )}
      {showSess && (
        sessDisplay ? <Link
          to={entityHref(campaignId, { type: 'session', id: encounter.sessionId })}
          className="tag tag-outline hover:border-accent"
        >
          <GameIcon slug="book-cover" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" />
          {sessDisplay}
        </Link> : <span className="tag tag-outline text-muted">
          <GameIcon slug="book-cover" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" />
          Session #{encounter.sessionId} (unavailable)
        </span>
      )}
      {!hasLink && canEdit && !editing && <span className="text-muted">No location / quest / session linked.</span>}
      {canEdit && (
        <button
          type="button"
          className="btn btn-ghost"
          style={{ fontSize: 'var(--type-label)' }}
          {...buttonProps}
        >
          {editing ? 'Done' : hasLink ? 'Edit links' : '+ Link'}
        </button>
      )}
      {error && <span className="text-rose-400">{error}</span>}
      {editing && canEdit && (
        <div {...regionProps} className="flex gap-2 flex-wrap w-full mt-1">
          <select
            className="cf-select text-xs cf-density-xs"
            aria-label="Location"
            value={encounter.locationId ?? ''}
            disabled={saving}
            onChange={(e) => void save({ locationId: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">— no location —</option>
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {linkLabel('location', l)}
              </option>
            ))}
          </select>
          <select
            className="cf-select text-xs cf-density-xs"
            aria-label="Quest"
            value={encounter.questId ?? ''}
            disabled={saving}
            onChange={(e) => void save({ questId: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">— no quest —</option>
            {quests.map((q) => (
              <option key={q.id} value={q.id}>
                {linkLabel('quest', q)}
              </option>
            ))}
          </select>
          <select
            className="cf-select text-xs cf-density-xs"
            aria-label="Session"
            value={encounter.sessionId ?? ''}
            disabled={saving}
            onChange={(e) => void save({ sessionId: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">— no session —</option>
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {linkLabel('session', s)}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  );
}
