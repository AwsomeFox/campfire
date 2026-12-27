/**
 * Character sheet — mirrors the Claude Design template
 * `templates/character-sheet/CharacterSheet.dc.html` ("Character sheet — play surface").
 *
 * Layout: back link + identity header + tab bar across the top, then a three-pane play
 * surface — a persistent vitals rail (HP, temp HP, death saves, defenses/initiative/
 * speed/proficiency, conditions, rests), the Play/Build tabpanels, and the table's shared
 * roll feed. The template's `position:fixed` full-viewport shell maps onto the same
 * sticky-rail grid RunSessionPage already uses, so the sheet stays inside the app chrome
 * and still reads as a document when printed or narrowed.
 *
 * The vitals rail sits OUTSIDE both tabpanels on purpose (as it does in the template):
 * HP, conditions and rests stay reachable while you are reading Build. `?focus=hp` and
 * `?focus=conditions` still select Play — the sections they point at are simply always
 * mounted.
 *
 * Owner or DM can edit everything (HP, conditions, stats, saves, skills, actions,
 * spell slots, story, portrait); everyone else gets a read-only view.
 *
 * Sheet depth (issue #1): saving throws (toggle proficiency per ability), skills
 * (cycle none → proficient → expertise), actions (attack/spell/feature rows), and
 * spell slots (per-level pips; spend/restore via POST /characters/:id/spell-slots,
 * maxima via PATCH spellSlots) are all backed by the Character schema now.
 *
 * Inventory (issue #454): character pack items are loaded from the campaign
 * inventory API and filtered by characterId — see CharacterInventorySection.
 *
 * D&D Beyond provenance (issue #720): the schema carries `ddbId` for characters
 * imported once from a public DDB sheet (issue #18 — a one-time import, not a live
 * link). The Player card's provenance row now branches on `ddbId`: imported sheets
 * show "Imported from D&D Beyond" + a copyable source id (no "sync" overclaim),
 * while manually-created sheets get honest guidance instead of "soon".
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useLiveEncounterState } from '../../lib/useLiveEncounterState';
import { DetailPageWayfinding } from '../../components/DetailPageWayfinding';
import { UIIcon } from '../../components/UIIcon';
import { CharacterSheetNav } from './CharacterSheetNav';
import { characterSheetSectionId } from './characterSheetTabs';
import { useCharacterSheetTab } from './useCharacterSheetTab';
import type {
  AbilityKey,
  ActionSpec,
  Attachment,
  Character,
  CampaignMember,
  InventoryItem,
  CharacterStatus,
  SkillRank,
  ProficiencyRank,
  LeveledConditionTrack,
  AdapterResourceDef,
  CriticalDamageRule,
} from '@campfire/schema';
import { formatNumber, useFormattingLocale } from '../../lib/format';
import {
  abilityLabelForAdapter,
  CharacterAction,
  xpProgressForCharacter,
  PF1E_ADAPTER_ID,
  ruleSystemAdapter,
  PROFICIENCY_RANKS,
  normalizeProficiencyRank,
  type RuleSystemAdapter,
  type RollCheckDefinition,
  checkCatalogForAdapter,
  checkRollExpr,
  criticalDamageRuleForAdapter,
  hasCriticalHitsForAdapter,
  hasDegreesOfSuccessForAdapter,
  hasAdapterOwnedAttackRoll,
  sortCheckCatalog,
  filterCheckCatalog,
  DND5E_ABILITY_KEYS,
  DND5E_SKILLS,
  formatCheckBreakdown,
  restOptionsForAdapter,
  inferActionSpecFromText,
  isResolvableSpec,
  hasDeathSavesForAdapter,
  resolveStatStrip,
} from '@campfire/schema';
import { DeathSaveTracker } from '../encounters/combat/DeathSaves';
import { SharedDiceLog } from '../dice/SharedDiceLog';
import { findLeveledConditionTrack, conditionLevel } from './leveledCondition';
import { CHARACTER_STATUSES, StatusTag } from './status';
import { isAmbiguousOutcome } from '../../lib/ambiguousMutation';
import { api, API, ApiError } from '../../lib/api';
import { ChangedElsewhereError, sheetSaverFor, useSheetPresses, type SaveSheet, type SheetChange } from './sheetSaves';
import { StaleWriteConflict } from '../../components/StaleWriteConflict';
import {
  compositionSafeEscapeHandler,
  compositionSafeFormSubmit,
  createCompositionSubmitGate,
  isImeComposing,
} from '../../lib/compositionSafeSubmit';
import { useAuth } from '../../app/auth';
import { useProtectedForm } from '../../lib/useProtectedForm';
import {
  characterSheetDraftFrom,
  characterSheetDraftsEqual,
  hasTwoArmorClasses,
  isCharacterSheetDirty,
  restoreOnSheet,
  snapshotCharacterSheetDraft,
  type KeptSheetDraft,
} from './characterSheetFormState';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { useCampaign } from '../../app/CampaignContext';
import { Card, Chip, Btn, TextInput, TextArea, ErrorNote, HpBar } from '../../components/ui';
import { useTranslation } from 'react-i18next';
import { CharacterDetailLoadingSkeleton } from './CharacterDetailLoadingSkeleton';
import { Field } from '../../components/Field';
import {
  CHARACTER_ACTION_FIELD,
  CHARACTER_ACTION_PREFIX,
  CHARACTER_CONDITION_PREFIX,
  CHARACTER_DEFENSE_PREFIX,
  CHARACTER_EDIT_PREFIX,
  CHARACTER_FIELD,
  CHARACTER_STORY_PREFIX,
} from '../../components/formFieldLabels';
import { NotFoundState } from '../../components/NotFoundState';
import { Markdown } from '../../components/Markdown';
import { PrintControl } from '../../components/PrintControl';
import { RollContextMenu, type RollMode } from '../../components/RollContextMenu';
import { EntityDiscussion } from '../comments/EntityDiscussion';
import { SessionBacklinksCard } from '../../components/SessionBacklinksCard';
import { NotesRail } from '../../components/NotesRail';
import { ImageUpload, attachmentFileUrl } from '../../components/ImageUpload';
import { AiPortraitButton } from '../ai-portrait/AiPortraitWizard';
import { initials } from './avatar';
import { GameIcon } from '../../components/GameIcon';
import { entityTargetProps } from '../../lib/entityLinks';
import {
  type Ability,
  SPELL_LEVELS,
  profBonus,
  abilityScore,
  abilityFieldsForCharacter,
  signed,
  toHitExpr,
  damageExpr, critDamageExpr,
  rollPreview,
} from '../../lib/characterStats';
import { RollModeChooser } from './RollModeChooser';
import { allowsCriticalDamageRoll, rollModeForClick, showsInitiativeTile, toCheckRollMode, rollModeSummary } from './rollMode';
import { useRoller, type Roller } from '../../lib/useRoller';
import { UndoSnackbar } from '../../components/UndoSnackbar';
import { useAnnounce } from '../../components/Announcer';
import { CopyControl } from '../../components/CopyControl';
import { CharacterTrashMenu } from './CharacterTrashMenu';
import { CharacterCompletionBanner } from './CharacterCompletionBanner';
import { CharacterInventorySection } from './CharacterInventorySection';
import { parseLocalizedInteger } from '../../lib/i18nNumbers';
import {
  hpDeltaLabel,
  hpFullHealLabel,
  saveProficiencyLabel,
  skillProficiencyLabel,
  type SkillProficiencyRank,
} from './characterSheetA11y';
import {
  canAdjustSpecialResource,
  findSpecialResource,
  resourceAvailability,
  specialResourceAdjustBody,
} from './specialCharacterResource';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { actionSpecEffects, actionSpecFacts, actionSourceText } from './actionSpecFacts';
import { adapterConditionLabel, adapterResourceLabel } from '../../lib/adapterVocabularyLabel';
import { PageHeader } from '../../components/PageHeader';

export default function CharacterPage() {
  const { t } = useTranslation();
  const { campaignId, characterId } = useParams<{ campaignId: string; characterId: string }>();
  const cid = Number(campaignId);
  const id = Number(characterId);
  const navigate = useNavigate();
  const { me } = useAuth();
  const { isDm, canDmWrite, canPlayerWrite, canAnyMemberWrite } = useCampaignAccess();
  const activeCampaign = useCampaign(Number.isFinite(cid) ? cid : undefined);
  // Rule-system adapter resolved from the active campaign (issue #234, #2003): drives ability
  // modifiers and the condition vocabulary instead of a call-site 5e default.
  const adapter = ruleSystemAdapter(activeCampaign?.ruleSystem, activeCampaign?.customMechanicsProfile);

  const [character, setCharacter] = useState<Character | null>(null);
  const [members, setMembers] = useState<CampaignMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [actionError, showActionError] = useState<string | null>(null);
  const [editingSheet, setEditingSheet] = useState(false);
  // Move-to-Trash (issue #716): soft-delete is reversible, so the sheet offers the
  // action for owners + the DM, shows an immediate Undo snackbar, and only redirects
  // to the roster once that snackbar expires (or is dismissed).
  const [trashing, setTrashing] = useState(false);
  const [pendingUndo, setPendingUndo] = useState(false);
  const [markingActive, setMarkingActive] = useState(false);
  // This character's pack, used to surface the actions their EQUIPPED gear grants
  // (`InventoryItem.equippedAction`, issue #1326/#1791) in the Actions card, as the design
  // template does with its 🎒 chips. Those actions are already usable in an encounter, so a
  // sheet that omits them hides half of what a geared character can do.
  //
  // Published by CharacterInventorySection rather than fetched again here: that section is
  // mounted for both tabs and already reads `/inventory`, so this is one campaign-inventory
  // read per sheet, and the Actions card cannot drift from the Inventory list it describes.
  const [packItems, setPackItems] = useState<InventoryItem[]>([]);
  // A save can end after one went on to another character: what comes of it is not for this page.
  const shownIdRef = useRef(id);
  shownIdRef.current = id;
  const setActionError = useCallback((message: string | null) => {
    if (id === shownIdRef.current) showActionError(message);
  }, [id]);
  // Shared dice-log roller for click-to-roll saves/skills/attacks (issue #258).
  const roller = useRoller(cid, setActionError);
  const { liveEncounter } = useLiveEncounterState(Number.isFinite(cid) ? cid : undefined);
  const announce = useAnnounce();
  const { tab, setTab, tabRefs, onTabKeyDown } = useCharacterSheetTab({
    campaignId: cid,
    characterId: id,
    canViewDmSecret: isDm,
  });
  const xpProgress = useMemo(
    () => (character ? xpProgressForCharacter(adapter, character.level, character.xp) : null),
    [adapter, character],
  );

  /**
   * Bumped every time the sheet is replaced with a fresh server read.
   *
   * `TempHpControl` applies its PATCH's own response rather than awaiting a refresh, which is
   * correct until something else writes the SAME field while that request is in flight: Long
   * Rest clears `hpTemp` and refreshes, and the older PATCH response then merged its value back
   * in — leaving the stepper reading an absolute number the server no longer held, so the next
   * click restored temp HP the rest had cleared (Codex review on #2115). The control captures
   * this counter before its request and the merge is dropped if it moved, so a superseded
   * response is rejected instead of overwriting the state that superseded it. The stepper is
   * also held disabled while a refresh is in flight — rejecting the merge stops the stale
   * number being written back to state, but only an inert control stops the user sending a
   * new ABSOLUTE value computed from a display the pending refresh is about to replace.
   */
  const characterEpochRef = useRef(0);

  const saver = useMemo(() => sheetSaverFor(id), [id]);
  useEffect(
    // An answer to a save leaves out some fields that only a load brings.
    () => saver.watch((sheet) => setCharacter((prev) => (prev?.id === sheet.id ? { ...prev, ...sheet } : sheet))),
    [saver],
  );

  const load = useCallback(async () => {
    if (id !== shownIdRef.current) return;
    // Bumped when the refresh STARTS, not when it lands. A Long Rest commits its clear and
    // then calls `load()` without awaiting it, so a temp-HP response arriving while that GET
    // is still in flight would otherwise pass an epoch check that had not moved yet and
    // restore the value the rest cleared (#2115 review). Anything already in flight when a
    // refresh begins is superseded by definition.
    characterEpochRef.current += 1;
    setLoading(true);
    setError(null);
    setNotFound(false);
    try {
      saver.take(await api.get<Character>(`${API}/characters/${id}`));
    } catch (err) {
      if (id !== shownIdRef.current) return;
      if (err instanceof ApiError && err.status === 404) {
        setNotFound(true);
      } else {
        setError(err instanceof ApiError ? err.message : t('characterSheet.loadFailed'));
      }
    } finally {
      if (id === shownIdRef.current) setLoading(false);
    }
  }, [id, saver]);

  // Drop stale sheet data immediately when the route id changes so reload and
  // character-to-character navigation never flash the previous character.
  useEffect(() => {
    if (!Number.isFinite(id)) return;
    setCharacter(null);
    showActionError(null);
  }, [id]);

  useEffect(() => {
    if (Number.isFinite(id)) void load();
  }, [id, load]);

  // Members list to resolve ownerUserId (a raw userId string) to a display name;
  // available to every campaign role, not just the DM.
  useEffect(() => {
    if (!Number.isFinite(cid)) return;
    let cancelled = false;
    (async () => {
      try {
        const list = await api.get<CampaignMember[]>(`${API}/campaigns/${cid}/members`);
        if (!cancelled) setMembers(list);
      } catch {
        if (!cancelled) setMembers([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cid]);

  function ownerLabel(ownerUserId: string | null): string {
    if (!ownerUserId) return t('characterSheet.dmManaged');
    const member = members.find((m) => String(m.userId) === ownerUserId);
    return member?.displayName || member?.username || t('characterSheet.unknownPlayer');
  }

  if (!Number.isFinite(cid) || !Number.isFinite(id)) {
    return (
      <div className="max-w-5xl cf-page">
        <ErrorNote message={t('characterSheet.notFound')} />
      </div>
    );
  }

  if (loading && !character) {
    return <CharacterDetailLoadingSkeleton />;
  }

  if (notFound && !character) {
    return (
      <div className="max-w-5xl cf-page">
        <NotFoundState title={t('characterSheet.notFoundTitle')} backTo={`/c/${cid}/party`} backLabel={t('characterSheet.back')} />
      </div>
    );
  }

  if (error && !character) {
    return (
      <div className="max-w-5xl cf-page">
        <ErrorNote message={error} onRetry={load} />
      </div>
    );
  }

  if (!character) return null;

  const myUserId = me?.user.id;
  const isOwner = character.ownerUserId != null && myUserId != null && character.ownerUserId === String(myUserId);
  const canEdit = canDmWrite || (canPlayerWrite && isOwner);
  const classVisible = adapter.characterSheet?.classField?.visible ?? true;
  const classSummary = classVisible ? `${character.className.trim() || t('characterSheet.noClass')} · ` : '';
  const showSavingThrowEditor = adapter.characterSheet?.supportsSavingThrowEditor ?? true;
  const showSkillEditor = adapter.characterSheet?.supportsSkillEditor ?? true;
  const showSpellSlotEditor = adapter.characterSheet?.supportsSpellSlotEditor ?? true;
  // Issue #1643: whichever leveled condition track (if any) THIS campaign's adapter
  // declares — 5e Exhaustion, or nothing for a system with none (PF2e). Never assumed.
  const leveledConditionTrack = findLeveledConditionTrack(adapter);
  // Issue #1642: whichever of the two special counted resources THIS campaign's adapter
  // actually declares (5e `inspiration`, PF2e `heroPoints`, or neither) — never assumed.
  // A system declaring neither renders nothing here; see specialCharacterResource.ts.
  const specialResource = findSpecialResource(adapter);

  async function savePortrait(attachment: Attachment) {
    setActionError(null);
    try {
      // Issue #498: embed the authorization-aware version token in the stored portrait
      // URL so a later content/hidden change invalidates any cached copy.
      await api.patch(`${API}/characters/${id}`, {
        portraitUrl: attachmentFileUrl(attachment.id, { hidden: attachment.hidden, updatedAt: attachment.updatedAt }),
      });
      await load();
      announce(t('characterSheet.portraitSaved'));
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : t('characterSheet.portraitFailed'));
    }
  }

  // Soft-delete (issue #716/#116) — reversible. The sheet stays mounted so the Undo
  // snackbar can restore in place; the redirect to the roster happens when the
  // snackbar expires or is dismissed (onExpire), not on delete itself.
  async function trash() {
    setTrashing(true);
    setActionError(null);
    try {
      await api.delete(`${API}/characters/${id}`);
      setPendingUndo(true);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : t('characterSheet.trashFailed'));
    } finally {
      setTrashing(false);
    }
  }

  async function undoTrash() {
    await api.post(`${API}/characters/${id}/restore`);
    setPendingUndo(false);
    await load();
    announce(t('characterSheet.restored'));
  }

  async function markActive() {
    setMarkingActive(true);
    setActionError(null);
    try {
      await api.patch(`${API}/characters/${id}`, { status: 'active' });
      await load();
      announce(t('characterSheet.madeActive'));
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : t('characterSheet.madeActiveFailed'));
    } finally {
      setMarkingActive(false);
    }
  }

  return (
    <div className="cf-character-sheet-root reading-surface max-w-7xl cf-page space-y-4 pb-20 md:pb-10" {...entityTargetProps('character', character.id)}>
      <div className="cf-print-hide">
        <DetailPageWayfinding
          campaignId={cid}
          defaultPath={`/c/${cid}/party`}
          defaultLabel={t('characterSheet.back')}
        />
      </div>

      {(error || actionError) && <ErrorNote message={actionError ?? error ?? ''} onRetry={() => { setActionError(null); void load(); }} />}

      <PageHeader
        title={character.name}
        picture={character.portraitUrl ? (
          <img
            src={character.portraitUrl}
            alt=""
            className="h-14 w-14 shrink-0 rounded-full object-cover border border-[var(--color-neutral-700)]"
          />
        ) : (
          <div className="cf-print-paper h-14 w-14 shrink-0 rounded-full bg-[var(--color-accent-900)] text-[var(--color-accent-200)] flex items-center justify-center text-[17px] font-semibold">
            {initials(character.name)}
          </div>
        )}
        subtitle={
          <>
            {t('characterSheet.subtitle', {
              class: classSummary,
              level: character.level,
              player: character.ownerUserId ? ownerLabel(character.ownerUserId) : t('characterSheet.dm'),
            })}
            {xpProgress?.ready && (
              <span className="cf-print-hide" aria-hidden="true">
                {' · '}
                <span className="tag tag-accent text-[9px]" aria-label={t('characterSheet.levelUpReady')}>
                  {t('characterSheet.levelUpReady')}
                </span>
              </span>
            )}
          </>
        }
      >
        {character.status !== 'active' && <StatusTag status={character.status} />}
        {isOwner && <Chip variant="dm" className="cf-print-hide">{t('characterSheet.youCanEdit')}</Chip>}
        <div className="flex items-center gap-1 ml-auto">
          {!editingSheet && (
            <PrintControl
              resetKey={character.id}
              allowSecrets={isDm && Boolean(character.dmSecret)}
            />
          )}
          {canEdit && !editingSheet && (
            <Btn density="xs" ghost className="cf-print-hide text-xs" onClick={() => setEditingSheet(true)}>
              {t('characterSheet.edit')}
            </Btn>
          )}
          {canEdit && (
            <span className="cf-print-hide">
              <CharacterTrashMenu characterName={character.name} busy={trashing} onTrash={trash} />
            </span>
          )}
        </div>
      </PageHeader>

      <CharacterCompletionBanner
        character={character}
        adapter={adapter}
        canEdit={canEdit}
        onMarkActive={() => void markActive()}
        markingActive={markingActive}
      />

      {editingSheet && (
        <Card className="space-y-3">
          <SheetEditForm
            character={character}
            adapter={adapter}
            save={saver.save}
            onCancel={() => setEditingSheet(false)}
            onSaved={() => {
              setEditingSheet(false);
              void load();
            }}
            onError={setActionError}
          />
        </Card>
      )}

      <CharacterSheetNav
        tab={tab}
        setTab={setTab}
        tabRefs={tabRefs}
        onTabKeyDown={onTabKeyDown}
        liveEncounter={liveEncounter != null}
        levelUpReady={xpProgress?.ready}
      />

      {/*
        Three-pane play surface from the design template: vitals rail | tabpanels |
        roll feed. The panes appear as the width to hold them does — rail at xl, roll feed
        at 2xl — because the centre pane's own grids (six ability tiles, six save tiles)
        stop being tappable long before they stop fitting. Below xl everything stacks, rail
        first, since HP and conditions are what a player reaches for at the table; that is
        also the print order.
      */}
      <div className="cf-character-play-surface grid gap-4 min-w-0 items-start xl:grid-cols-[16rem_minmax(0,1fr)] 2xl:grid-cols-[16rem_minmax(0,1fr)_19rem]">
        <CharacterVitalsRail
          character={character}
          adapter={adapter}
          canEdit={canEdit}
          onChange={load}
          save={saver.save}
          refreshing={loading}
          onTempHp={(sheet, epoch) => {
            if (epoch !== characterEpochRef.current) return false;
            saver.take(sheet);
            return true;
          }}
          readCharacterEpoch={() => characterEpochRef.current}
          onError={setActionError}
          roller={roller}
          leveledConditionTrack={leveledConditionTrack}
        />

        <div className="min-w-0 space-y-4">
          {/*
            Play vs Build/Profile IA (issue #646): at-table controls live in Play;
            advancement, story, portrait, and DM admin live in Build. Both panels stay
            mounted (WAI-ARIA tabpanels) so deep links and aria-controls resolve; the
            inactive panel is hidden to cut mobile scroll depth.
          */}
          <div
            id="character-sheet-panel-play"
            role="tabpanel"
            aria-labelledby="character-sheet-tab-play"
            tabIndex={0}
            data-testid="character-sheet-panel-play"
            className={tab === 'play' ? 'space-y-4 min-w-0' : 'cf-character-sheet-panel-hidden space-y-4 min-w-0'}
            aria-hidden={tab !== 'play'}
          >
            <section
              id={characterSheetSectionId('abilities')}
              aria-labelledby={`${characterSheetSectionId('abilities')}-heading`}
              className="cf-sheet-section"
            >
              <AbilityScoresCard character={character} adapter={adapter} roller={roller} canRoll={canEdit} />
            </section>

            <section
              id={characterSheetSectionId('actions')}
              aria-labelledby={`${characterSheetSectionId('actions')}-heading`}
              className="cf-sheet-section"
            >
              <ActionsCard
                character={character}
                canEdit={canEdit}
                save={saver.save}
                onError={setActionError}
                roller={roller}
                adapter={adapter}
                canRoll={canAnyMemberWrite}
                packItems={packItems}
                onShowInventory={() => setTab('build', { focus: 'inventory' })}
              />
            </section>

            {showSavingThrowEditor && (
              <section
                id={characterSheetSectionId('saves')}
                aria-labelledby={`${characterSheetSectionId('saves')}-heading`}
                className="cf-sheet-section"
              >
                <SavingThrowsCard character={character} canEdit={canEdit} save={saver.save} onError={setActionError} adapter={adapter} roller={roller} />
              </section>
            )}

            {showSkillEditor && (
              <section
                id={characterSheetSectionId('skills')}
                aria-labelledby={`${characterSheetSectionId('skills')}-heading`}
                className="cf-sheet-section"
              >
                <SkillsCard character={character} canEdit={canEdit} save={saver.save} onError={setActionError} adapter={adapter} roller={roller} />
                <WeaponTrainingCard character={character} canEdit={canEdit} save={saver.save} onError={setActionError} adapter={adapter} />
              </section>
            )}

            {showSpellSlotEditor ? (
              <section
                id={characterSheetSectionId('slots')}
                aria-labelledby={`${characterSheetSectionId('slots')}-heading`}
                className="cf-sheet-section"
              >
                <SpellSlotsCard character={character} canEdit={canEdit} onChange={load} save={saver.save} onError={setActionError} />
              </section>
            ) : adapter.characterSheet?.genericModeDescription ? (
              <Card className="space-y-1.5">
                <h2 id="character-rules-native-heading" className="card-kicker mb-0">{t('characterSheet.nativeMode')}</h2>
                <p className="text-xs text-secondary">{adapter.characterSheet.genericModeDescription}</p>
              </Card>
            ) : null}

            {specialResource && (
              <section
                id={characterSheetSectionId('resources')}
                aria-labelledby={`${characterSheetSectionId('resources')}-heading`}
                className="cf-sheet-section"
              >
                <AdapterResourceCard character={character} canEdit={canEdit} onChange={load} onError={setActionError} def={specialResource} />
              </section>
            )}
          </div>

          <div
            id="character-sheet-panel-build"
            role="tabpanel"
            aria-labelledby="character-sheet-tab-build"
            tabIndex={0}
            data-testid="character-sheet-panel-build"
            className={tab === 'build'
              ? 'grid grid-cols-1 md:grid-cols-[1fr_280px] gap-4 items-start min-w-0'
              : 'cf-character-sheet-panel-hidden grid grid-cols-1 md:grid-cols-[1fr_280px] gap-4 items-start min-w-0'}
            aria-hidden={tab !== 'build'}
          >
            <div className="space-y-4 min-w-0">
              <section
                id={characterSheetSectionId('xp')}
                aria-labelledby={`${characterSheetSectionId('xp')}-heading`}
                className="cf-sheet-section"
              >
                <XpCard character={character} adapter={adapter} canEdit={canEdit} onChange={load} onError={setActionError} />
              </section>

              <section
                id={characterSheetSectionId('background')}
                aria-labelledby={`${characterSheetSectionId('background')}-heading`}
                className="cf-sheet-section"
              >
                <Card className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 id={`${characterSheetSectionId('background')}-heading`} className="card-kicker mb-0">{t('characterSheet.background')}</h2>
                  </div>
                  <div className="space-y-1.5 text-[13px]">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted">{t('characterSheet.species')}</span>
                      <span>{character.species || '—'}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-muted">{t('characterSheet.background')}</span>
                      <span>{character.background || '—'}</span>
                    </div>
                  </div>
                  <StoryBody character={character} canEdit={canEdit} save={saver.save} onError={setActionError} />
                </Card>
              </section>

              <section
                id={characterSheetSectionId('inventory')}
                aria-labelledby={`${characterSheetSectionId('inventory')}-heading`}
                className="cf-sheet-section"
              >
                <Card>
                  {/* Equipping here changes what the Actions card can offer, so this
                      section publishes the pack it fetched straight back to the sheet. */}
                  <CharacterInventorySection
                    campaignId={cid}
                    character={character}
                    onPackLoaded={setPackItems}
                  />
                </Card>
              </section>

              {isDm && (
                <section
                  id={characterSheetSectionId('dm-secret')}
                  aria-labelledby={`${characterSheetSectionId('dm-secret')}-heading`}
                  className="cf-sheet-section cf-print-secret"
                >
                  <DmSecretCard character={character} save={saver.save} onError={setActionError} />
                </section>
              )}
            </div>

            <div className="space-y-4 min-w-0">
              <section
                id={characterSheetSectionId('portrait')}
                aria-labelledby={`${characterSheetSectionId('portrait')}-heading`}
                className="cf-sheet-section"
              >
                <Card className="items-center text-center py-6 space-y-1.5">
                  {canEdit ? (
                    <>
                      <div className="cf-print-hide">
                        <ImageUpload
                          campaignId={cid}
                          kind="portrait"
                          shape="circle"
                          previewUrl={character.portraitUrl ?? undefined}
                          label={t('characterSheet.portrait')}
                          onUploaded={savePortrait}
                          onError={setActionError}
                        />
                      </div>
                      {character.portraitUrl ? (
                        <img
                          src={character.portraitUrl}
                          alt=""
                          className="cf-print-only h-24 w-24 rounded-full object-cover border border-[var(--color-neutral-700)]"
                        />
                      ) : (
                        <span className="cf-print-only h-24 w-24 rounded-full border border-dashed border-[var(--color-neutral-700)] flex items-center justify-center text-[length:var(--type-label)] text-secondary">
                          {t('characterSheet.portrait')}
                        </span>
                      )}
                      <span className="text-[length:var(--type-label)] text-secondary cf-print-hide">{t('characterSheet.portraitHint')}</span>
                      <div className="cf-print-hide pt-1">
                        <AiPortraitButton campaignId={cid} target={{ type: 'character', id: character.id }} onAttached={load} />
                      </div>
                    </>
                  ) : character.portraitUrl ? (
                    <img
                      src={character.portraitUrl}
                      alt=""
                      className="h-24 w-24 rounded-full object-cover border border-[var(--color-neutral-700)]"
                    />
                  ) : (
                    <span className="h-24 w-24 rounded-full border border-dashed border-[var(--color-neutral-700)] flex items-center justify-center text-[length:var(--type-label)] text-secondary">
                      {t('characterSheet.portrait')}
                    </span>
                  )}
                </Card>
              </section>
              <section
                id={characterSheetSectionId('player')}
                aria-labelledby={`${characterSheetSectionId('player')}-heading`}
                className="cf-sheet-section"
              >
                <Card className="space-y-2">
                  <h2 id={`${characterSheetSectionId('player')}-heading`} className="card-kicker mb-0">{t('characterSheet.player')}</h2>
                  <div className="space-y-1.5 text-[13px]">
                    <div className="flex justify-between">
                      <span className="text-muted">{t('characterSheet.owner')}</span>
                      <span>{ownerLabel(character.ownerUserId)}</span>
                    </div>
                    <DdbProvenanceRow ddbId={character.ddbId} canEdit={canEdit} />
                  </div>
                </Card>
              </section>
            </div>
          </div>
        </div>

        {/*
          The template's right-hand "Roll feed — shared with the table" rail. This is the
          SAME campaign-scoped shared log the encounter screen and the dashboard show
          (SharedDiceLog), including its quick d4–d20 tray, so a save rolled here and a
          save rolled in the encounter land in one feed rather than two.
        */}
        <aside
          className="min-w-0 cf-print-hide xl:col-span-2 2xl:col-span-1"
          aria-label={t('characterSheet.rollFeed')}
          data-testid="character-roll-feed"
        >
          <SharedDiceLog campaignId={cid} />
        </aside>
      </div>

      <div className="cf-print-hide">
        <SessionBacklinksCard campaignId={cid} sessions={character.referencedInSessions ?? []} />
        <EntityDiscussion campaignId={cid} entityType="character" entityId={character.id} />
        {isOwner && <NotesRail campaignId={cid} entityType="character" entityId={character.id} />}
      </div>

      {pendingUndo && (
        <UndoSnackbar
          message={t('characterSheet.movedToTrash', { name: character.name })}
          onUndo={undoTrash}
          onExpire={() => navigate(`/c/${cid}/party`)}
        />
      )}
    </div>
  );
}

function SheetEditForm({
  character,
  adapter,
  save: saveSheet,
  onCancel,
  onSaved,
  onError,
}: {
  character: Character;
  adapter: RuleSystemAdapter;
  save: SaveSheet;
  onCancel: () => void;
  onSaved: () => void;
  onError: (msg: string | null) => void;
}) {
  const { me } = useAuth();
  const { t } = useTranslation();
  const baseline = useMemo(() => characterSheetDraftFrom(character, adapter), [adapter, character]);
  // The sheet as it was when the form opened. Only what one changed since then is sent, so that
  // saving a new name does not bring back an old level.
  const [opened] = useState(baseline);
  // Fields that were sent in a save whose answer got lost. The server may have them, so they are sent
  // again, also when one has typed the old value back.
  const unsureRef = useRef<string[]>([]);
  // A save can end after one left the form: what is open by then is not its own.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [name, setName] = useState(baseline.name);
  const [species, setSpecies] = useState(baseline.species);
  const [className, setClassName] = useState(baseline.className);
  const [background, setBackground] = useState(baseline.background);
  const [level, setLevel] = useState(baseline.level);
  const [ac, setAc] = useState(baseline.ac);
  const [eac, setEac] = useState(baseline.eac);
  const [speed, setSpeed] = useState(baseline.speed);
  const [hpMax, setHpMax] = useState(baseline.hpMax);
  const [chosenStatus, setChosenStatus] = useState(baseline.chosenStatus);
  const [stats, setStats] = useState<Record<string, string>>(baseline.stats);
  const [saving, setSaving] = useState(false);
  // Per-field parse errors (issue #633): level/AC/HP/stats are parsed in the
  // viewer's locale; an unparseable value keeps the field's current text and
  // surfaces a message here rather than silently coercing to 0/1.
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const formatLocale = useFormattingLocale();
  const announce = useAnnounce();
  const clearPersistedDraftRef = useRef<() => void>(() => {});
  const classField = adapter.characterSheet?.classField;
  const classFieldVisible = classField?.visible ?? true;
  const twoArmorClasses = hasTwoArmorClasses(adapter);
  const defenseLabel = adapter.presentation?.defense.short ?? adapter.presentation?.defense.full ?? t('characterSheet.fields.ac');
  const statFields = Object.keys(stats).map((key) => ({ key, label: abilityLabelForAdapter(adapter, key) }));

  const draft = snapshotCharacterSheetDraft({
    name,
    species,
    className,
    background,
    level,
    ac,
    eac,
    speed,
    hpMax,
    chosenStatus,
    stats,
  });
  const dirty = isCharacterSheetDirty(draft, baseline);

  const save = useCallback(async (): Promise<boolean> => {
    if (!name.trim()) return false;
    const sent: string[] = [];
    const changed = (key: string, now: string, before: string) => {
      const send = now !== before || unsureRef.current.includes(key);
      if (send) sent.push(key);
      return send;
    };
    // What one left alone is not sent, so it is not checked either: a sheet made with only a name has
    // no hit points and no scores yet.
    const errs: Record<string, string> = {};
    const levelMax = Number.isFinite(adapter.maxLevel) ? adapter.maxLevel : undefined;
    const levelParsed = parseLocalizedInteger(level, formatLocale, levelMax ? { min: 1, max: levelMax } : { min: 1 });
    if (!levelParsed.ok && changed('level', level, opened.level)) errs.level = levelParsed.error;
    let acValue: number | null = null;
    if (ac.trim() !== '') {
      const acParsed = parseLocalizedInteger(ac, formatLocale);
      if (!acParsed.ok) errs.ac = acParsed.error;
      else acValue = acParsed.value;
    }
    let eacValue: number | null = null;
    if (twoArmorClasses && eac.trim() !== '') {
      const eacParsed = parseLocalizedInteger(eac, formatLocale);
      if (!eacParsed.ok) errs.eac = eacParsed.error;
      else eacValue = eacParsed.value;
    }
    // Issue #1910: optional, locale-parsed like AC. min:0 mirrors the schema's
    // speed.min(0) — no upper bound, unlike AC's implicit sanity ceiling.
    let speedValue: number | null = null;
    if (speed.trim() !== '') {
      const speedParsed = parseLocalizedInteger(speed, formatLocale, { min: 0 });
      if (!speedParsed.ok) errs.speed = speedParsed.error;
      else speedValue = speedParsed.value;
    }
    const hpMaxParsed = parseLocalizedInteger(hpMax, formatLocale, { min: 1 });
    if (!hpMaxParsed.ok && changed('hpMax', hpMax, opened.hpMax)) errs.hpMax = hpMaxParsed.error;
    const typedStats: Record<string, number> = {};
    for (const [k, value] of Object.entries(stats)) {
      if (!changed(`stats.${k}`, value, opened.stats[k])) continue;
      const parsed = parseLocalizedInteger(value, formatLocale);
      if (!parsed.ok) errs[k] = parsed.error;
      else typedStats[k] = parsed.value;
    }
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      return false;
    }
    setFieldErrors({});
    const levelNum = (levelParsed as { ok: true; value: number }).value;
    const hpMaxNum = (hpMaxParsed as { ok: true; value: number }).value;
    setSaving(true);
    onError(null);
    try {
      const typed: Partial<Character> = {
        ...(changed('name', name, opened.name) ? { name: name.trim() } : {}),
        ...(changed('species', species, opened.species) ? { species: species.trim() } : {}),
        ...(changed('className', className, opened.className) ? { className: className.trim() } : {}),
        ...(changed('background', background, opened.background) ? { background: background.trim() } : {}),
        ...(changed('level', level, opened.level) ? { level: levelNum } : {}),
        // `ac` stays the same number: parts of the app that know one armor class read that one.
        ...(changed('ac', ac, opened.ac) ? { ac: acValue, ...(twoArmorClasses ? { kac: acValue } : {}) } : {}),
        ...(twoArmorClasses && changed('eac', eac, opened.eac) ? { eac: eacValue } : {}),
        ...(changed('speed', speed, opened.speed) ? { speed: speedValue } : {}),
        ...(changed('hpMax', hpMax, opened.hpMax) ? { hpMax: hpMaxNum } : {}),
        // Only a status the person changed: the server makes a finished draft active (issue #2323).
        ...(chosenStatus ? { status: chosenStatus } : {}),
      };
      await saveSheet((sheet) => {
        // A sheet from before the form knew both has its KAC only in `ac`; see `characterSheetDraftFrom`.
        const kac = twoArmorClasses && sheet.kac === null && sheet.ac !== null ? { kac: sheet.ac } : {};
        // The server changes only the scores that are sent.
        const statsLeft = Object.entries(typedStats).some(([key, score]) => abilityScore(sheet, key) !== score);
        return { ...kac, ...typed, ...(statsLeft ? { stats: typedStats } : {}) };
      });
      if (!mountedRef.current) return true;
      clearPersistedDraftRef.current();
      onSaved();
      announce(t('characterSheet.saved', { name: name.trim() }));
      return true;
    } catch (err) {
      if (isAmbiguousOutcome(err)) unsureRef.current.push(...sent);
      onError(err instanceof ApiError ? err.message : t('characterSheet.saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  }, [
    ac,
    announce,
    background,
    chosenStatus,
    className,
    classFieldVisible,
    adapter,
    eac,
    formatLocale,
    hpMax,
    level,
    name,
    onError,
    onSaved,
    opened,
    saveSheet,
    species,
    speed,
    stats,
    twoArmorClasses,
  ]);

  const protectedSheet = useProtectedForm<KeptSheetDraft>({
    formId: `character-sheet:${character.id}`,
    userId: me?.user.id,
    campaignId: character.campaignId,
    active: true,
    dirty,
    draft: { ...draft, opened },
    baseline,
    serverUpdatedAt: character.updatedAt,
    isDraftEqual: characterSheetDraftsEqual,
    // Issue #1910 review (Devin, PR #1980): readFormDraft only validates the
    // envelope (v: 1) + that `data` exists, not the field set — a draft
    // persisted before `speed` joined CharacterSheetDraft restores with
    // `data.speed === undefined`. Feeding that straight into setSpeed puts a
    // non-string into state typed `string`, and save()'s later `speed.trim()`
    // throws inside the async handler — an unhandled rejection (the handler
    // is `void save()`), so the Save button silently does nothing.
    // normalizeRestoredDraft fills every field defensively, not just the one
    // reported line — see its own doc comment for why the rest of this shape
    // has no CURRENT equivalent gap, but could gain one the next time a field
    // is added here.
    onRestoreDraft: (restored) => {
      const safe = restoreOnSheet(restored, opened);
      setName(safe.name);
      setSpecies(safe.species);
      setClassName(safe.className);
      setBackground(safe.background);
      setLevel(safe.level);
      setAc(safe.ac);
      setEac(safe.eac);
      setSpeed(safe.speed);
      setHpMax(safe.hpMax);
      setChosenStatus(safe.chosenStatus);
      setStats(safe.stats);
    },
    onDiscard: onCancel,
    onSave: save,
  });
  clearPersistedDraftRef.current = protectedSheet.clearPersistedDraft;

  const cardLabel = 'text-[10px] text-slate-300 font-bold uppercase tracking-wide';

  return (
    <div className="space-y-3" data-testid="character-sheet-edit">
      {protectedSheet.restorePrompt}
      {protectedSheet.leavePrompt}
      <Field
        idPrefix={CHARACTER_EDIT_PREFIX}
        name={CHARACTER_FIELD.name}
        label={t('characterSheet.fields.name')}
        labelClassName={cardLabel}
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t('characterSheet.fields.name')}
        required
      />
      <div className={classFieldVisible ? 'grid grid-cols-2 gap-2.5' : 'grid grid-cols-1 gap-2.5'}>
        <Field
          idPrefix={CHARACTER_EDIT_PREFIX}
          name={CHARACTER_FIELD.species}
          label={t('characterSheet.species')}
          labelClassName={cardLabel}
          value={species}
          onChange={(e) => setSpecies(e.target.value)}
          placeholder={t('characterSheet.species')}
          optional
        />
        {classFieldVisible && (
          <Field
            idPrefix={CHARACTER_EDIT_PREFIX}
            name={CHARACTER_FIELD.className}
            label={t('characterSheet.class')}
            labelClassName={cardLabel}
            value={className}
            onChange={(e) => setClassName(e.target.value)}
            placeholder={t('characterSheet.class')}
            optional={!(classField?.required ?? true)}
          />
        )}
      </div>
      <div className="grid grid-cols-3 gap-2.5">
        <Field
          idPrefix={CHARACTER_EDIT_PREFIX}
          name={CHARACTER_FIELD.background}
          label={t('characterSheet.background')}
          labelClassName={cardLabel}
          value={background}
          onChange={(e) => setBackground(e.target.value)}
          placeholder={t('characterSheet.background')}
          optional
        />
        {/* type="text" + inputMode="numeric" (issue #633): a type="number" field
            silently strips locale grouping (en "1,000" → "", de "1.000" → "1")
            before the parser sees it, so the localized path is bypassed. */}
        <Field
          idPrefix={CHARACTER_EDIT_PREFIX}
          name={CHARACTER_FIELD.level}
          label={t('characterSheet.fields.level')}
          labelClassName={cardLabel}
          type="text"
          inputMode="numeric"
          min={1}
          max={Number.isFinite(adapter.maxLevel) ? adapter.maxLevel : undefined}
          value={level}
          error={fieldErrors.level || null}
          onChange={(e) => {
            setLevel(e.target.value);
            setFieldErrors((fe) => ({ ...fe, level: '' }));
          }}
          placeholder={t('characterSheet.fields.level')}
        />
        {twoArmorClasses && (
          <Field
            idPrefix={CHARACTER_EDIT_PREFIX}
            name="eac"
            label="EAC"
            labelClassName={cardLabel}
            type="text"
            inputMode="numeric"
            value={eac}
            error={fieldErrors.eac || null}
            onChange={(e) => {
              setEac(e.target.value);
              setFieldErrors((fe) => ({ ...fe, eac: '' }));
            }}
            placeholder="EAC"
            optional
          />
        )}
        <Field
          idPrefix={CHARACTER_EDIT_PREFIX}
          name={CHARACTER_FIELD.ac}
          label={defenseLabel}
          labelClassName={cardLabel}
          type="text"
          inputMode="numeric"
          value={ac}
          error={fieldErrors.ac || null}
          onChange={(e) => {
            setAc(e.target.value);
            setFieldErrors((fe) => ({ ...fe, ac: '' }));
          }}
          placeholder={defenseLabel}
          optional
        />
        <Field
          idPrefix={CHARACTER_EDIT_PREFIX}
          name={CHARACTER_FIELD.speed}
          label={t('characterSheet.fields.speed')}
          labelClassName={cardLabel}
          type="text"
          inputMode="numeric"
          min={0}
          value={speed}
          error={fieldErrors.speed || null}
          onChange={(e) => {
            setSpeed(e.target.value);
            setFieldErrors((fe) => ({ ...fe, speed: '' }));
          }}
          placeholder={t('characterSheet.fields.speed')}
          optional
        />
      </div>
      <div className="grid grid-cols-3 gap-2.5">
        <Field
          idPrefix={CHARACTER_EDIT_PREFIX}
          name={CHARACTER_FIELD.hpMax}
          label={t('characterSheet.fields.maxHp')}
          labelClassName={cardLabel}
          type="text"
          inputMode="numeric"
          min={1}
          value={hpMax}
          error={fieldErrors.hpMax || null}
          help={t('characterSheet.fields.maxHpHelp')}
          onChange={(e) => {
            setHpMax(e.target.value);
            setFieldErrors((fe) => ({ ...fe, hpMax: '' }));
          }}
          placeholder={t('characterSheet.fields.maxHp')}
        />
        <Field
          idPrefix={CHARACTER_EDIT_PREFIX}
          name={CHARACTER_FIELD.status}
          as="select"
          label={t('characterSheet.fields.status')}
          labelClassName={cardLabel}
          className="field col-span-2"
          value={chosenStatus ?? character.status}
          onChange={(e) => {
            const next = e.target.value as CharacterStatus;
            setChosenStatus(next === character.status ? null : next);
          }}
          help={t('characters.statusHelp')}
        >
          {CHARACTER_STATUSES.map((s) => (
            <option key={s} value={s}>
              {t(`characters.statusWord.${s}`)}
            </option>
          ))}
        </Field>
      </div>
      <div className="grid grid-cols-3 gap-2.5">
        {statFields.map(({ key, label }) => (
          <Field
            key={key}
            idPrefix={CHARACTER_EDIT_PREFIX}
            name={key}
            label={label}
            labelClassName={cardLabel}
            type="text"
            inputMode="numeric"
            value={stats[key]}
            error={fieldErrors[key] || null}
            onChange={(e) => {
              setStats((s) => ({ ...s, [key]: e.target.value }));
              setFieldErrors((fe) => ({ ...fe, [key]: '' }));
            }}
          />
        ))}
      </div>
      <div className="flex gap-2 justify-end items-center">
        {protectedSheet.saveStatusLabel ? (
          <span className="text-xs text-slate-400 mr-auto" role="status" aria-live="polite">
            {protectedSheet.saveStatusLabel}
          </span>
        ) : null}
        <Btn
          ghost
          type="button"
          onClick={() => {
            protectedSheet.clearPersistedDraft();
            onCancel();
          }}
          disabled={saving}
        >
          {t('common.cancel')}
        </Btn>
        <Btn type="button" onClick={() => void save()} disabled={saving || !name.trim()}>
          {saving ? t('common.saving') : t('common.save')}
        </Btn>
      </div>
    </div>
  );
}

/**
 * Experience card — XP total, optional progress toward the next threshold (when the
 * campaign's rule-system adapter models XP), a quick-award input, and the guided
 * level-up flow (issue #14). The threshold is advisory only: "Level up" always works
 * so milestone campaigns aren't blocked, but the card calls out when the XP qualifies.
 */
function XpCard({
  character,
  adapter,
  canEdit,
  onChange,
  onError,
}: {
  character: Character;
  adapter: RuleSystemAdapter;
  canEdit: boolean;
  onChange: () => void;
  onError: (msg: string | null) => void;
}) {
  const { t } = useTranslation();
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const announce = useAnnounce();
  const [levellingUp, setLevellingUp] = useState(false);
  const [newHpMax, setNewHpMax] = useState(String(character.hpMax));
  // Per-field parse errors (issue #633): XP award and level-up HP are parsed in
  // the viewer's locale; an unparseable value keeps the field's current text and
  // surfaces a message here rather than being silently dropped.
  const [amountError, setAmountError] = useState<string | null>(null);
  const [hpMaxError, setHpMaxError] = useState<string | null>(null);
  const formatLocale = useFormattingLocale();
  // XP award field a11y (issue #448): persistent label + help/error association.
  const xpFieldId = useId();
  const xpHelpId = `${xpFieldId}-help`;
  const xpErrorId = `${xpFieldId}-error`;
  const xpDescribedBy = amountError ? `${xpHelpId} ${xpErrorId}` : xpHelpId;
  // Level-up celebration (issue #67): the level a confirm just reached; the
  // banner clears itself after a beat (timeout, not animationEnd, so it also
  // clears under prefers-reduced-motion where no animation fires).
  const [celebratedLevel, setCelebratedLevel] = useState<number | null>(null);
  useEffect(() => {
    if (celebratedLevel == null) return;
    const t = setTimeout(() => setCelebratedLevel(null), 2600);
    return () => clearTimeout(t);
  }, [celebratedLevel]);

  const progress = xpProgressForCharacter(adapter, character.level, character.xp);
  const { supported, atCap, nextThreshold, ready, pct } = progress;
  const usesXp = adapter.usesExperiencePoints !== false;
  const capLabel =
    adapter.maxLevel === Infinity
      ? t('characterSheet.xp.noCap')
      : t('characterSheet.xp.atCap', { level: adapter.maxLevel });

  async function addXp() {
    if (busy) return;
    // Issue #633: parse the XP amount in the viewer's locale. On failure,
    // surface a field error and keep the current text — do NOT silently drop
    // the award (the old `Number(amount)` path returned early on NaN, hiding
    // the problem from the user).
    const parsed = parseLocalizedInteger(amount, formatLocale);
    if (!parsed.ok) {
      setAmountError(parsed.error);
      return;
    }
    if (parsed.value === 0) {
      setAmountError(t('characterSheet.xp.notZero'));
      return;
    }
    setAmountError(null);
    setBusy(true);
    onError(null);
    try {
      await api.post(`${API}/characters/${character.id}/xp`, { delta: parsed.value });
      setAmount('');
      onChange();
      announce(t('characterSheet.xp.awarded', { xp: parsed.value, name: character.name }));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characterSheet.xp.failed'));
    } finally {
      setBusy(false);
    }
  }

  async function confirmLevelUp() {
    if (busy) return;
    // Issue #633: parse the new max HP in the viewer's locale; surface a field
    // error instead of silently no-op'ing on unparseable input.
    const parsed = parseLocalizedInteger(newHpMax, formatLocale, { min: 1 });
    if (!parsed.ok) {
      setHpMaxError(parsed.error);
      return;
    }
    setHpMaxError(null);
    const hpMaxNum = parsed.value;
    setBusy(true);
    onError(null);
    try {
      await api.post(`${API}/characters/${character.id}/level-up`, hpMaxNum !== character.hpMax ? { hpMax: hpMaxNum } : {});
      setLevellingUp(false);
      setCelebratedLevel(character.level + 1);
      onChange();
      announce(t('characterSheet.xp.reached', { name: character.name, level: character.level + 1 }));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characterSheet.xp.levelFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-3" data-testid="character-xp">
      <div className="flex items-baseline gap-2.5 flex-wrap">
        <h2 id={`${characterSheetSectionId('xp')}-heading`} className="card-kicker mb-0">
          {usesXp ? t('characterSheet.xp.title') : t('characters.xp.levelTitle')}
        </h2>
        {supported && ready && (
          <span className="tag tag-accent cf-anim-ready">
            {t('characterSheet.levelUpReady')}
          </span>
        )}
      </div>
      {celebratedLevel != null && (
        <div
          className="cf-anim-levelup cf-inset flex items-center gap-2.5 px-3.5 py-2.5"
          role="status"
          style={{
            background: 'linear-gradient(90deg, color-mix(in srgb, var(--cf-crit) 20%, transparent), color-mix(in srgb, var(--color-accent) 22%, transparent))',
            border: '1px solid color-mix(in srgb, var(--cf-crit) 45%, transparent)',
          }}
        >
          <span aria-hidden="true" style={{ fontSize: 22, position: 'relative' }}>
            🎉
            <span className="cf-sparkle" aria-hidden="true" style={{ position: 'absolute', top: -6, right: -8, fontSize: 12 }}>✨</span>
          </span>
          <span className="font-heading" style={{ fontSize: 15, color: 'var(--cf-crit)' }}>
            {t('characterSheet.xp.celebrate', { level: celebratedLevel })}
          </span>
        </div>
      )}
      {usesXp && (
        <div className="flex items-center gap-3.5 flex-wrap">
          <span className="font-heading text-[34px] leading-none">
            {formatNumber(character.xp)}
            <span className="text-base text-secondary">
              {' '}
              {supported && nextThreshold != null ? t('characterSheet.xp.ofNext', { xp: formatNumber(nextThreshold) }) : t('characterSheet.xp.unit')}
            </span>
          </span>
          {supported && (
            <div className="flex-1 min-w-[120px] h-[7px] rounded bg-[var(--color-neutral-800)] overflow-hidden">
              <div className="h-full bg-[var(--color-accent)]" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      )}
      <p className="text-xs text-secondary">
        {!usesXp
          ? t(atCap ? 'characters.xp.noneAtCap' : 'characters.xp.none', { level: character.level })
          : atCap
          ? capLabel
          : !supported
            ? t('characterSheet.xp.dmDecides')
            : ready
              ? t('characterSheet.xp.enough', { level: character.level + 1 })
              : t('characterSheet.xp.toNext', { xp: formatNumber(nextThreshold! - character.xp), level: character.level + 1 })}
      </p>
      {adapter.id === PF1E_ADAPTER_ID && !atCap && (
        <p className="text-xs text-secondary">{t('characters.xp.mediumTable')}</p>
      )}
      {canEdit && (
        <div className="flex gap-2 flex-wrap items-end cf-print-hide">
          {usesXp && (
            <>
              {/* Labeled XP award (issue #448): associated label/help/error so the
                  control is not an unnamed spinbutton/textbox. type="text" +
                  inputMode="numeric" (issue #633) preserves locale digits. */}
              <div className="space-y-1">
                <label htmlFor={xpFieldId} className="block text-[10px] font-bold uppercase tracking-wide text-secondary">
                  {t('characterSheet.xp.amount')}
                </label>
                <input
                  id={xpFieldId}
                  type="text"
                  inputMode="numeric"
                  value={amount}
                  aria-invalid={amountError != null}
                  aria-describedby={xpDescribedBy}
                  onChange={(e) => {
                    setAmount(e.target.value);
                    setAmountError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !isImeComposing(e)) void addXp();
                  }}
                  placeholder={t('characterSheet.xp.placeholder')}
                  className="cf-input !w-24 text-sm"
                  style={{ minHeight: 44, padding: '4px 10px' }}
                />
                <p id={xpHelpId} className="text-[11px] text-secondary m-0 max-w-[16rem]">
                  {t('characterSheet.xp.amountHelp')}
                </p>
                {amountError && (
                  <p id={xpErrorId} role="alert" className="text-xs text-rose-400 m-0">
                    {amountError}
                  </p>
                )}
              </div>
              <Btn className="" style={{ minHeight: 44 }} disabled={busy || !amount.trim()} onClick={addXp}>
                {t('characterSheet.xp.award')}
              </Btn>
            </>
          )}
          {!atCap && !levellingUp && (
            <Btn
              ghost={!ready}
              className="ml-auto"
              style={{ minHeight: 44 }}
              disabled={busy}
              onClick={() => {
                setNewHpMax(String(character.hpMax));
                setLevellingUp(true);
              }}
            >
              {t('characterSheet.xp.levelUp')}
            </Btn>
          )}
        </div>
      )}
      {canEdit && levellingUp && (
        <div className="cf-inset p-3 space-y-2.5 cf-print-hide">
          <p className="text-sm font-bold text-white">
            {t('characterSheet.xp.fromTo', { from: character.level, to: character.level + 1 })}
          </p>
          <p className="text-xs text-secondary">
            {t('characterSheet.xp.newMaxHelp', { max: character.hpMax })}
          </p>
          <div className="flex gap-2 items-center flex-wrap">
            <div className="w-32">
              <TextInput
                type="text"
                inputMode="numeric"
                min={1}
                value={newHpMax}
                aria-invalid={hpMaxError != null}
                onChange={(e) => {
                  setNewHpMax(e.target.value);
                  setHpMaxError(null);
                }}
                placeholder={t('characterSheet.xp.newMax')}
              />
            </div>
            {hpMaxError && <span className="text-xs text-rose-400">{hpMaxError}</span>}
            <div className="flex-1" />
            <Btn density="xs" ghost className="text-xs" disabled={busy} onClick={() => setLevellingUp(false)}>
              {t('common.cancel')}
            </Btn>
            <Btn density="xs"
              className="text-xs"
              disabled={busy || !newHpMax.trim()}
              onClick={confirmLevelUp}
            >
              {busy ? t('characterSheet.xp.levelling') : t('characterSheet.xp.confirm', { level: character.level + 1 })}
            </Btn>
          </div>
        </div>
      )}
    </Card>
  );
}

type SheetCardProps = {
  character: Character;
  canEdit: boolean;
  onChange: () => void | Promise<void>;
  onError: (msg: string | null) => void;
};

/** A card that changes entries of a record or a list; see `sheetSaves.ts`. */
type SheetEntriesProps = Omit<SheetCardProps, 'onChange'> & { save: SaveSheet };

/** A small dice-roll button that posts a roll to the shared dice log. */
function RollChip({
  label,
  title,
  onClick,
  disabled,
  allowCrit = true,
  allowAdvantage = true,
}: {
  label: string;
  title: string;
  /** `event` is forwarded verbatim: its presence is what marks a plain click. */
  onClick: (mode: RollMode, event?: MouseEvent) => void;
  disabled: boolean;
  /**
   * Damage chips pass false: this handler treats advantage and disadvantage exactly like a
   * normal roll and only labels the log entry, so offering them rolled unchanged damage
   * under a name that claimed otherwise. An attack chip keeps them — a to-hit really is
   * roll-two-keep.
   */
  allowAdvantage?: boolean;
  /**
   * Only a DAMAGE chip doubles dice on a crit. A TO-HIT chip has no critical variant here —
   * its handler maps advantage/disadvantage and lets anything else fall through to the flat
   * expression, so offering the command produced an ordinary attack roll labelled "(crit)".
   */
  allowCrit?: boolean;
}) {
  return (
    <RollContextMenu type="button" className="btn btn-ghost btn-xs text-xs" style={{ minHeight: 32 }} onRoll={onClick} disabled={disabled} title={title} allowCrit={allowCrit} allowAdvantage={allowAdvantage}>
      <GameIcon slug="rolling-dices" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" />{label}
    </RollContextMenu>
  );
}

/**
 * Ability scores — click to roll (design template, "Ability scores — click to roll a
 * check"). The modifier and the roll both come from the campaign adapter's check catalog
 * via `roller.rollCheck`, exactly as Skills and Saving throws already do, so the sheet
 * never invents ability math client-side. An adapter whose catalog carries no `ability`
 * entry for a field still renders the score read-only rather than a dead button.
 */
function AbilityScoresCard({
  character,
  adapter,
  roller,
  canRoll,
}: {
  character: Character;
  adapter: RuleSystemAdapter;
  roller: Roller;
  /**
   * POST /characters/:id/checks/roll requires the DM or the OWNING player on a writable
   * campaign (issue #1479). A reader who is neither sees the scores, not a button that
   * only ever 403s.
   */
  canRoll: boolean;
}) {
  const { t } = useTranslation();
  const abilityFields = useMemo(() => abilityFieldsForCharacter(adapter, character), [adapter, character]);
  // A system with its OWN attribute roll cannot be represented by the neutral catalog's
  // `1d20 + modifier`: Open Legend rolls an exploding attribute dice pool (score 5 is
  // 1d20 + 2d6, not 1d20+5), and the server resolves that same neutral definition, so a
  // button here would persist a materially wrong result to the shared log. Those scores
  // stay read-only until the catalog can express the adapter's native roll.
  const nativeAttributeRoll = typeof adapter.attributeDicePool === 'function';
  const abilityChecks = useMemo(() => {
    if (nativeAttributeRoll) return new Map<string, RollCheckDefinition>();
    const catalog = checkCatalogForAdapter(adapter, character).filter((c) => c.category === 'ability');
    const byAbility = new Map<string, RollCheckDefinition>();
    for (const def of catalog) {
      const key = (def.ability ?? def.id.replace('ability:', '')).toUpperCase();
      if (!byAbility.has(key)) byAbility.set(key, def);
    }
    return byAbility;
  }, [adapter, character, nativeAttributeRoll]);

  // An unset score is NOT a 10. The catalog defaults a missing stat to 10 (see
  // `readAbilityScore`), so trusting `def.modifier` there would print "— / +0" and
  // roll a check for a score the sheet never had. A draft ability stays read-only
  // until someone actually fills it in.
  const checkFor = (key: string) =>
    abilityScore(character, key) === null ? null : abilityChecks.get(key.toUpperCase()) ?? null;
  const canTapAScore = canRoll && abilityFields.some(({ key }) => checkFor(key));

  return (
    <Card className="space-y-3">
      <div className="flex items-baseline gap-2 flex-wrap">
        <h2 id={`${characterSheetSectionId('abilities')}-heading`} className="card-kicker mb-0">{t('characterSheet.abilities.title')}</h2>
        {canTapAScore && <span className="text-[11px] text-secondary cf-print-hide">{t('characterSheet.abilities.hint')}</span>}
      </div>
      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(84px, 1fr))' }}>
        {abilityFields.map(({ key, label }) => {
          const score = abilityScore(character, key);
          const def = checkFor(key);
          const mod = def ? def.modifier : score === null ? null : adapter.abilityModifier(score);
          const body = (
            <>
              <p className="text-[length:var(--type-label)] tracking-wide text-secondary">{label}</p>
              <p className="text-xl font-heading my-0.5">{score ?? '—'}</p>
              <p dir="ltr" className="text-[length:var(--type-meta)]" style={{ color: 'var(--color-accent-300)' }}>
                {mod === null ? '—' : signed(mod)}
              </p>
            </>
          );
          if (!def || !canRoll) {
            return (
              <div key={key} className="cf-inset text-center py-2.5 px-1.5">
                {body}
              </div>
            );
          }
          const breakdownStr = formatCheckBreakdown(def);
          return (
            <div key={key} className="cf-inset text-center py-2.5 px-1.5">
              <RollContextMenu
                allowAdvantage={def.supportsAdvantage}
                allowCrit={false}
                className="w-full h-full block"
                onRoll={(m) => {
                  const resolved = toCheckRollMode(def.supportsAdvantage ? m : 'normal');
                  void roller.rollCheck(character.id, def.id, resolved, undefined, checkRollExpr(def, resolved));
                }}
                disabled={roller.rolling}
                style={{ background: 'transparent', border: 0, padding: 0, font: 'inherit', color: 'inherit', cursor: roller.rolling ? 'default' : 'pointer' }}
                title={t('characterSheet.abilities.rollHint', { ability: label, modifier: signed(def.modifier), parts: breakdownStr })}
                aria-label={t('characterSheet.abilities.roll', { ability: label, modifier: signed(def.modifier) })}
              >
                {body}
              </RollContextMenu>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

/**
 * The design template's left vitals rail. Everything a player reaches for mid-turn —
 * HP + temp HP, death saves, the defenses/initiative/speed/proficiency block, conditions
 * and rests — in one column that stays put while the centre pane switches between Play
 * and Build.
 *
 * The HP and Conditions sections keep their `character-section-*` ids and `<h2>` text so
 * `?focus=hp` / `?focus=conditions` deep links and the sheet's heading outline are
 * unchanged by the move out of the Play tabpanel.
 */
function CharacterVitalsRail({
  character,
  adapter,
  canEdit,
  onChange,
  save,
  onTempHp,
  readCharacterEpoch,
  refreshing,
  onError,
  roller,
  leveledConditionTrack,
}: {
  character: Character;
  adapter: RuleSystemAdapter;
  canEdit: boolean;
  /** Reloads the sheet. Returns a promise so TempHpControl can await it — see its note. */
  onChange: () => void | Promise<void>;
  save: SaveSheet;
  /**
   * Applies a temp-HP write's own response, but only while `epoch` still matches. Returns
   * whether it was applied.
   */
  onTempHp: (sheet: Character, epoch: number) => boolean;
  /** Reads the sheet's current refresh epoch, captured before a write. */
  readCharacterEpoch: () => number;
  /** A sheet refresh is in flight — absolute-value controls must not act on a stale display. */
  refreshing: boolean;
  onError: (msg: string | null) => void;
  roller: Roller;
  leveledConditionTrack: LeveledConditionTrack | null | undefined;
}) {
  const { t } = useTranslation();
  // See `showsInitiativeTile`: the catalog decides whether the roll may HAPPEN, this decides
  // whether the tile appears at all — an absent entry would otherwise render "Initiative —".
  const showInitiative = showsInitiativeTile(adapter);
  const initiative = useMemo(() => {
    const def = checkCatalogForAdapter(adapter, character).find((c) => c.category === 'initiative') ?? null;
    if (!def) return null;
    // Same reason the ability tiles gate on a stored score: the catalog defaults a missing
    // stat to 10, so a draft sheet would show a plausible initiative and let it be rolled
    // from a DEX (5e) / WIS (PF2e) the character never had. An adapter whose initiative
    // depends on no ability at all (`ability: null`) is untouched by this.
    // The CATALOG decides whether this was computed from data the character has: it can see
    // the ability-derived component separately from a level term, which neither an
    // ability-presence check nor a total-based one here could. See `initiativeIncomplete`.
    if (def.incomplete) return null;
    return def;
  }, [adapter, character]);
  // Only a system that actually models death saves gets the tracker; PF2e (dying/wounded)
  // and the neutral adapters simply show "down" via HP 0 (see hasDeathSavesForAdapter).
  const showDeathSaves =
    hasDeathSavesForAdapter(adapter) &&
    (character.deathState !== 'none' || (character.hpMax > 0 && character.hpCurrent <= 0));

  return (
    <div
      className="cf-sheet-rail min-w-0 space-y-4"
      data-testid="character-vitals-rail"
    >
      <section
        id={characterSheetSectionId('hp')}
        aria-labelledby={`${characterSheetSectionId('hp')}-heading`}
        className="cf-sheet-section"
      >
        <Card className="space-y-3">
          <div className="flex items-baseline gap-2.5 flex-wrap justify-between">
            <h2 id={`${characterSheetSectionId('hp')}-heading`} className="card-kicker mb-0">{t('characterSheet.hp.title')}</h2>
          </div>
          <div className="flex items-center gap-3.5 flex-wrap">
            <span className="font-heading text-[34px] leading-none">
              {character.hpMax > 0 ? (
                <>
                  {character.hpCurrent}
                  <span className="text-base text-secondary"> {t('characterSheet.hp.ofMax', { max: character.hpMax })}</span>
                  {character.hpTemp > 0 && (
                    <span className="text-base" style={{ color: 'var(--color-accent-300)' }}> +{character.hpTemp}</span>
                  )}
                </>
              ) : (
                <span className="text-base text-secondary">{t('characterSheet.hp.notSet')}</span>
              )}
            </span>
            {character.hpMax > 0 && (
              <div className="flex-1 min-w-[120px]">
                <HpBar current={character.hpCurrent} max={character.hpMax} />
              </div>
            )}
          </div>
          {(character.spMax > 0 || character.rpMax > 0) && (
            <div className="space-y-2 pt-2 border-t border-slate-800">
              {character.spMax > 0 && (
                <div className="space-y-1">
                  <div className="flex justify-between text-xs text-slate-400 font-medium">
                    <span>{t('characterSheet.hp.stamina')}</span>
                    <span className="text-white">{character.spCurrent} / {character.spMax}</span>
                  </div>
                  <HpBar current={character.spCurrent} max={character.spMax} />
                </div>
              )}
              {character.rpMax > 0 && (
                <div className="flex items-center justify-between text-xs text-slate-400 font-medium">
                  <span>{t('characterSheet.hp.resolve')}</span>
                  <span className="text-white font-semibold">{character.rpCurrent} / {character.rpMax}</span>
                </div>
              )}
            </div>
          )}
          {canEdit && (
            <div className="space-y-2 cf-print-hide">
              <HpEditor character={character} onChange={onChange} onError={onError} />
              <TempHpControl
                character={character}
                onTempHp={onTempHp}
                readCharacterEpoch={readCharacterEpoch}
                refreshing={refreshing}
                onChange={onChange}
                onError={onError}
              />
              <RestControls character={character} onChange={onChange} onError={onError} adapter={adapter} />
            </div>
          )}
          {showDeathSaves && <DeathSavesPanel character={character} />}
        </Card>
      </section>

      <VitalsBlock
        character={character}
        adapter={adapter}
        roller={roller}
        initiative={showInitiative ? initiative : null}
        showInitiative={showInitiative}
        canRoll={canEdit}
      />

      <section
        id={characterSheetSectionId('conditions')}
        aria-labelledby={`${characterSheetSectionId('conditions')}-heading`}
        className="cf-sheet-section"
      >
        <Card className="space-y-2.5">
          <h2 id={`${characterSheetSectionId('conditions')}-heading`} className="card-kicker mb-0">{t('characterSheet.conditions.title')}</h2>
          {leveledConditionTrack && (
            <ConditionLevelRow
              character={character}
              canEdit={canEdit}
              onChange={onChange}
              onError={onError}
              track={leveledConditionTrack}
            />
          )}
          <ConditionsRow
            character={character}
            canEdit={canEdit}
            onChange={onChange}
            onError={onError}
            adapter={adapter}
            excludeName={leveledConditionTrack?.name}
          />
        </Card>
        <DamageDefensesCard character={character} canEdit={canEdit} save={save} onError={onError} adapter={adapter} />
      </section>
    </div>
  );
}

/**
 * The template's 2×2 vitals tiles — now adapter-declared (issue #2159). The SHAPE (which tiles,
 * in what order) comes from `statStripForAdapter`: 5e declares PB / Speed / Initiative / AC, and
 * every other system inherits the neutral AC / Initiative / Speed / Level block — never a
 * hardcoded 5e row, because a single level-derived proficiency number IS a 5e concept (PF2e's is
 * level plus a per-rank bonus; Starforged / Open Legend have none). The VALUES are sourced by
 * `resolveStatStrip` from the catalog and the character's own fields; initiative stays a catalog
 * check like any other, so it rolls from here through the same server-resolved path Skills/Saves
 * use. Starfinder's EAC/KAC pair still replaces the single defense tile when set.
 */
function VitalsBlock({
  character,
  adapter,
  roller,
  initiative,
  showInitiative,
  canRoll,
}: {
  character: Character;
  adapter: RuleSystemAdapter;
  roller: Roller;
  initiative: RollCheckDefinition | null;
  /** False for a group-initiative system, where initiative is not a per-character stat. */
  showInitiative: boolean;
  /** Whether this viewer may roll at all — see AbilityScoresCard's `canRoll`. */
  canRoll: boolean;
}) {
  const { t } = useTranslation();
  // The strip is adapter-declared (issue #2159); values are sourced from the catalog and the
  // character's own fields. `initiative` is the catalog check (already null when the character
  // has no initiative source — see CharacterVitalsRail), passed in so this stays a pure render.
  const cells = useMemo(() => resolveStatStrip(adapter, character, initiative), [adapter, character, initiative]);
  // A group-initiative system shows no per-character initiative tile (see `showsInitiativeTile`).
  const visible = showInitiative ? cells : cells.filter((c) => c.kind !== 'initiative');
  const tile = 'cf-inset text-center py-2 px-1.5';
  const tileLabel = 'text-[length:var(--type-label)] tracking-wide text-secondary';
  const tileValue = 'text-[17px] font-heading mt-0.5';
  return (
    <Card className="space-y-2.5" data-testid="character-vitals">
      <span className="card-kicker mb-0">{t('characterSheet.vitals.title')}</span>
      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(84px, 1fr))' }}>
        {visible.map((cell, index) => {
          if (cell.kind === 'initiative' && cell.rollCheck && canRoll) {
            const check = cell.rollCheck;
            return (
              <div className={tile} key={`${cell.kind}-${index}`} data-testid="character-vitals-initiative">
                <RollContextMenu
                  allowAdvantage={check.supportsAdvantage}
                  allowCrit={false}
                  className="w-full h-full block"
                  onRoll={(m) => {
                    const resolved = toCheckRollMode(check.supportsAdvantage ? m : 'normal');
                    void roller.rollCheck(character.id, check.id, resolved, undefined, checkRollExpr(check, resolved));
                  }}
                  disabled={roller.rolling}
                  style={{ background: 'transparent', border: 0, padding: 0, font: 'inherit', color: 'inherit', cursor: roller.rolling ? 'default' : 'pointer' }}
                  title={t('characterSheet.vitals.initiativeHint', { modifier: signed(check.modifier), parts: formatCheckBreakdown(check) })}
                  aria-label={t('characterSheet.vitals.initiative', { modifier: signed(check.modifier) })}
                >
                  <p className={tileLabel}>{cell.label}</p>
                  <p dir="ltr" className={tileValue}>{cell.value}</p>
                </RollContextMenu>
              </div>
            );
          }
          return (
            <div
              className={tile}
              key={`${cell.kind}-${index}`}
              data-testid={`character-vitals-${cell.label.toLowerCase()}`}
              {...(cell.title ? { title: cell.title } : {})}
            >
              <p className={tileLabel}>{cell.label}</p>
              <p dir="ltr" className={tileValue}>{cell.value}</p>
            </div>
          );
        })}
      </div>
      <p className="text-[11px] text-secondary cf-print-hide">
        {t('characterSheet.vitals.help', { defense: adapter.presentation?.defense.full ?? t('characterSheet.vitals.defense') })}
      </p>
    </Card>
  );
}

/**
 * Temp HP stepper (design template's "Temp HP − n +" row). `hpTemp` is a plain sheet
 * field, so this PATCHes the character rather than going through POST /hp — that endpoint
 * moves real hit points, and temporary hit points are a separate pool the damage path
 * spends first.
 *
 * Unlike `HpEditor`, which posts commutative DELTAS, this writes an ABSOLUTE value read
 * off the current character — so the displayed value must be current before the controls
 * re-enable, or two quick `+` taps both PATCH 1 and the second adjustment vanishes with no
 * error (Codex review on #2115).
 *
 * The PATCH response IS the post-write character, so it is applied directly rather than
 * awaiting a follow-up GET. Awaiting the parent refresh was not enough: `load()` catches
 * its own fetch failure and resolves anyway, so a failed refresh looked identical to a
 * successful one and re-enabled the controls over a stale value. Reading the write's own
 * result cannot drift that way — and costs one request fewer.
 *
 * A `?proposed=true`-style 202 (a proposal, not a write) has no `hpTemp`, so anything that
 * is not a character falls back to the refresh instead of being trusted.
 *
 * The sheet's other controls stay enabled while this request is in flight, so a change that lands
 * first makes this response the older one; the saver then leaves it out by its version.
 */
function TempHpControl({
  character,
  onTempHp,
  readCharacterEpoch,
  refreshing,
  onChange,
  onError,
}: {
  character: Character;
  /**
   * Applies the PATCH response, but only if the sheet has not been refreshed since `epoch`.
   * Returns whether it was applied.
   */
  onTempHp: (sheet: Character, epoch: number) => boolean;
  /** Reads the sheet's refresh epoch. Captured BEFORE the request, compared after. */
  readCharacterEpoch: () => number;
  /** A refresh is in flight, so the displayed number this control writes from is provisional. */
  refreshing: boolean;
  /** Fallback refresh, awaited, for a response that is not a character. */
  onChange: () => void | Promise<void>;
  onError: (msg: string | null) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const announce = useAnnounce();

  async function set(next: number) {
    if (busy || next === character.hpTemp || next < 0) return;
    setBusy(true);
    onError(null);
    // Captured BEFORE the request: anything that refreshes the sheet while this is in flight
    // moves it, and the response is then older than what the user is looking at.
    const epoch = readCharacterEpoch();
    try {
      const updated = await api.patch<Character>(`${API}/characters/${character.id}`, { hpTemp: next });
      let applied = true;
      if (updated && typeof updated.hpTemp === 'number') applied = onTempHp(updated, epoch);
      else await onChange();
      // Superseded writes stay silent: `next` is no longer what the sheet holds, and announcing
      // it would tell a screen-reader user a number the server has already moved past.
      if (applied) announce(t('characterSheet.hp.tempIs', { name: character.name, count: next }));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characterSheet.hp.tempFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-2 cf-print-hide" role="group" aria-label={t('characterSheet.hp.tempFor', { name: character.name })} data-testid="character-temp-hp">
      {/* `mr-auto`, not `flex-1`: as a growing item the label pushed the −/value/+ triple
          apart across the whole card, so what should read as one stepper read as three
          unrelated controls. */}
      <span className="mr-auto text-[length:var(--type-label)] text-secondary">{t('characterSheet.hp.temp')}</span>
      <Btn
        density="xs"
        ghost
        style={{ minWidth: 44, minHeight: 44 }}
        disabled={busy || refreshing || character.hpTemp <= 0}
        aria-label={t('characterSheet.hp.tempDown', { name: character.name })}
        onClick={() => void set(character.hpTemp - 1)}
      >
        −
      </Btn>
      <span className="min-w-[2.5rem] text-center font-heading text-[15px]" data-testid="character-temp-hp-value">
        {character.hpTemp}
      </span>
      <Btn
        density="xs"
        ghost
        style={{ minWidth: 44, minHeight: 44 }}
        disabled={busy || refreshing}
        aria-label={t('characterSheet.hp.tempUp', { name: character.name })}
        onClick={() => void set(character.hpTemp + 1)}
      >
        +
      </Btn>
    </div>
  );
}

/**
 * Death saves on the sheet (design template's "Death saves — you are dying" panel).
 * Reuses the encounter tracker so the pips look and announce identically in both places.
 *
 * READ-ONLY, deliberately — neither the roll nor the counters are editable here.
 *
 * The 5e death lifecycle lives on the server, in the encounter: both
 * POST /encounters/:id/combatants/:cid/death-save and the combatant PATCH route counter
 * changes through `applyCombatantHp`, which DERIVES `deathState` from them (three failures
 * is dead, three successes is stable). `PATCH /characters/:id` has no such derivation — it
 * writes the counters verbatim and mirrors them into any live combatant. Marking a third
 * failure from here would therefore produce `deathSaveFailures: 3` still sitting at
 * `deathState: 'dying'`, on the sheet AND in the fight (Codex review on #2115).
 *
 * So the sheet shows the state and names where it is changed, rather than writing half of
 * a lifecycle transition it cannot complete.
 */
function DeathSavesPanel({ character }: { character: Character }) {
  const { t } = useTranslation();
  return (
    <div className="cf-inset px-3 py-2 space-y-1" data-testid="character-death-saves">
      <p className="text-[length:var(--type-label)] tracking-wide" style={{ color: 'var(--color-danger, #e5484d)' }}>
        {character.deathState === 'dead'
          ? t('characterSheet.death.dead')
          : character.deathState === 'stable'
            ? t('characterSheet.death.stable')
            : t('characterSheet.death.dying')}
      </p>
      <DeathSaveTracker
        successes={character.deathSaveSuccesses}
        failures={character.deathSaveFailures}
        canEditPermission={false}
        canRoll={false}
        busy={false}
        syncBlocked={false}
        onSet={() => undefined}
        onRoll={() => undefined}
      />
      <p className="text-[11px] text-secondary">
        {t('characterSheet.death.help')}
      </p>
    </div>
  );
}

/**
 * The rank of a save or a skill in a system with the full ladder (Pathfinder 2e, Starfinder 2e).
 * A tap goes to the next rank, and after legendary back to `lowest`.
 */
function RankButton({ name, rank, lowest, canEdit, onPick }: {
  name: string;
  rank: ProficiencyRank;
  lowest: 'untrained' | 'trained';
  canEdit: boolean;
  onPick: (next: ProficiencyRank) => void;
}) {
  const { t } = useTranslation();
  const next = PROFICIENCY_RANKS[PROFICIENCY_RANKS.indexOf(rank) + 1] ?? lowest;
  const style = { fontSize: 11, lineHeight: 1, color: rank === 'untrained' ? 'var(--color-text-disabled)' : 'var(--color-accent-300)' };
  const mark = t(`characterSheet.ranks.mark.${rank}`);
  const label = t('characterSheet.ranks.current', { name, rank: t(`characterSheet.ranks.${rank}`) });
  if (!canEdit) {
    return <span className="w-4 shrink-0 text-center" role="img" aria-label={label} title={label} style={style}>{mark}</span>;
  }
  const change = t('characterSheet.ranks.change', { name, rank: t(`characterSheet.ranks.${rank}`), next: t(`characterSheet.ranks.${next}`) });
  return (
    <>
      <button
        type="button"
        onClick={() => onPick(next)}
        aria-label={change}
        title={change}
        className="cf-target-44 shrink-0 text-center cf-print-hide"
        style={{ ...style, background: 'transparent', border: 0, padding: 0, cursor: 'pointer' }}
      >
        <span aria-hidden="true">{mark}</span>
      </button>
      <span className="w-4 shrink-0 text-center cf-print-only" aria-hidden style={style}>{mark}</span>
    </>
  );
}

function SavingThrowsCard({ character: stored, canEdit, save, onError, adapter, roller }: SheetEntriesProps & { adapter: RuleSystemAdapter; roller: Roller }) {
  const { t } = useTranslation();
  const { shown: character, press } = useSheetPresses(stored, save, onError);
  const announce = useAnnounce();
  const [mode, setMode] = useState<RollMode>('normal');
  const pb = profBonus(character.level);
  const profs = new Set<string>(character.saveProficiencies);
  // Fortitude, Reflex and Will in a system that names its saves; elsewhere the ability itself.
  const saveName = (k: Ability): string => {
    const named = adapter.saves?.find((save) => save.ability === k);
    return named ? t(`characterSheet.saves.names.${k}`, { defaultValue: named.name }) : k?.toUpperCase();
  };

  const catalog = useMemo(() => sortCheckCatalog(checkCatalogForAdapter(adapter, character)), [adapter, character]);
  // Canonical ability order (STR, DEX, CON, INT, WIS, CHA), not the catalog's shared
  // favorites-then-alphabetical order. `sortCheckCatalog` is right for the check PICKER,
  // where a proficient save should surface first; on the sheet it put the six saves in
  // CHA, CON, DEX, INT, STR, WIS directly beneath an ability-score row in canonical
  // order, and floated proficient saves out of sequence. The design shows all six in
  // fixed order and marks proficiency with a dot instead. Non-5e adapters' extra saves
  // keep their catalog order after the six.
  const saves = useMemo(() => {
    const order = new Map<string, number>((adapter.saves?.map((save) => save.ability) ?? DND5E_ABILITY_KEYS).map((k, i) => [k.toLowerCase(), i]));
    const rank = (c: RollCheckDefinition) =>
      order.get((c.ability ?? c.id.replace('save:', '')).toLowerCase()) ?? DND5E_ABILITY_KEYS.length;
    return catalog.filter((c) => c.category === 'save').sort((a, b) => rank(a) - rank(b));
  }, [catalog, adapter]);
  // The chooser needs BOTH a system that can honour it and a viewer who can roll: PF2e's
  // saves are not roll-two-keep, and a reader (archived campaign, non-owner) gets static
  // tiles — either way an enabled chooser would only move a status label, driving nothing.
  const supportsAdvantage = useMemo(
    () => canEdit && saves.some((c) => c.supportsAdvantage),
    [canEdit, saves],
  );

  function toggle(k: Ability) {
    const removing = profs.has(k);
    void press(
      k,
      ({ saveProficiencies }) => {
        const others = saveProficiencies.filter((a) => a !== k);
        return { saveProficiencies: removing ? others : [...others, k as AbilityKey] };
      },
      t('characterSheet.saves.failed'),
      () => announce(t(removing ? 'characterSheet.saves.cleared' : 'characterSheet.saves.gained', { ability: abilityLabelForAdapter(adapter, k) })),
    );
  }

  function setRank(k: Ability, rank: ProficiencyRank) {
    void press(
      k,
      ({ saveRanks }) => ({ saveRanks: { ...saveRanks, [k]: rank } }),
      t('characterSheet.saves.failed'),
      () => announce(t('characterSheet.ranks.current', { name: saveName(k), rank: t(`characterSheet.ranks.${rank}`) })),
    );
  }

  return (
    <Card className="space-y-2" data-testid="character-saving-throws">
      <div className="flex items-center gap-2 flex-wrap">
        <h2 id={`${characterSheetSectionId('saves')}-heading`} className="card-kicker mb-0">{t('characterSheet.saves.title')}</h2>
        {!adapter.saves && <span className="text-[11px] text-secondary">{t('characterSheet.saves.proficiency', { bonus: signed(pb) })}</span>}
        {supportsAdvantage && (
          <span className="ml-auto cf-roll-mode-status cf-print-hide" role="status" aria-live="polite" style={{ fontSize: 11, color: 'var(--color-accent-300)' }}>
            {rollModeSummary(t, mode)}
          </span>
        )}
      </div>
      {supportsAdvantage && (
        <div className="cf-print-hide">
          <RollModeChooser
            value={mode}
            onChange={setMode}
            disabled={roller.rolling}
            aria-label={t('characterSheet.saves.mode')}
          />
        </div>
      )}
      <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(auto-fit, minmax(${adapter.saves ? 110 : 84}px, 1fr))` }}>
        {saves.map((def) => {
          const k = (def.ability ?? def.id.replace('save:', '')) as Ability;
          const proficient = def.favorite || (def.proficiency != null && def.proficiency !== 'untrained') || profs.has(k);
          const mod = def.modifier;
          const breakdownStr = formatCheckBreakdown(def);
          const name = saveName(k);
          return (
            <div key={def.id} className={`cf-inset text-center py-2 px-1.5 relative ${adapter.saves ? 'flex items-center' : ''}`}>
              {adapter.saves && (
                <RankButton
                  name={name}
                  rank={normalizeProficiencyRank(def.proficiency)}
                  lowest="trained"
                  canEdit={canEdit}
                  onPick={(rank) => setRank(k, rank)}
                />
              )}
              {canEdit ? (
                <RollContextMenu
                  allowAdvantage={def.supportsAdvantage}
                  allowCrit={false}
                  className="w-full h-full block"
                  onRoll={(m, e) => {
                    const resolved = toCheckRollMode(def.supportsAdvantage ? rollModeForClick(m, mode, e) : 'normal');
                    void roller.rollCheck(character.id, def.id, resolved, undefined, checkRollExpr(def, resolved));
                  }}
                  disabled={roller.rolling}
                  style={{ background: 'transparent', border: 0, padding: 0, font: 'inherit', color: 'inherit', cursor: roller.rolling ? 'default' : 'pointer' }}
                  title={t(k ? 'characterSheet.saves.rollHint' : 'characterSheet.saves.rollPlainHint', { ability: name, modifier: signed(mod), parts: breakdownStr })}
                  aria-label={t(k ? 'characterSheet.saves.roll' : 'characterSheet.saves.rollPlain', { ability: name, modifier: signed(mod) })}
                >
                  <p className="text-[10px] tracking-wide text-secondary">{name || def.label}</p>
                  <p dir="ltr" className="text-[15px] mt-0.5 font-semibold">{signed(mod)}</p>
                </RollContextMenu>
              ) : (
                <div className="flex-1" title={breakdownStr}>
                  <p className="text-[10px] tracking-wide text-secondary">{name || def.label}</p>
                  <p dir="ltr" className="text-[15px] mt-0.5 font-semibold">{signed(mod)}</p>
                </div>
              )}
              {/* Proficiency toggle LEADS its item, matching the skills list below, where the
                  ○/●/★ sits before the skill name. It used to sit top-right here and left
                  there — the same control mirrored between two adjacent cards, so the eye
                  had to relearn the pattern moving from saves to skills. `start-*` rather
                  than `left-*` so it follows the writing direction in the ar locale. */}
              {adapter.saves ? null : canEdit ? (
                <>
                  <button
                    type="button"
                    onClick={() => toggle(k)}
                    aria-pressed={proficient}
                    aria-label={saveProficiencyLabel(t, k, proficient)}
                    className="cf-target-44 absolute top-0.5 start-0.5 cf-print-hide"
                    style={{ background: 'transparent', border: 0, padding: 0, lineHeight: 1, fontSize: 10, cursor: 'pointer', color: proficient ? 'var(--color-accent-300)' : 'var(--color-text-disabled)' }}
                    title={proficient ? t('characterSheet.saves.remove', { ability: k }) : t('characterSheet.saves.add', { ability: k })}
                  >
                    <span aria-hidden="true">{proficient ? '●' : '○'}</span>
                  </button>
                  {proficient && (
                    <span className="cf-print-only absolute top-1 start-1" aria-hidden style={{ fontSize: 10, color: 'var(--color-accent-300)' }}>
                      ●
                    </span>
                  )}
                </>
              ) : (
                proficient && (
                  <span className="absolute top-1 start-1" aria-hidden style={{ fontSize: 10, color: 'var(--color-accent-300)' }}>
                    ●
                  </span>
                )
              )}
            </div>
          );
        })}
      </div>
      <p className="text-[11px] text-secondary cf-print-hide">
        {t(!canEdit ? 'characterSheet.saves.hint' : adapter.saves ? 'characterSheet.ranks.savesHint' : 'characterSheet.saves.hintEdit')}
      </p>
    </Card>
  );
}

/** The skills with one of them at another rank. Without a rank, that skill is off the sheet. */
function withSkillRank(skills: Character['skills'], name: string, rank?: SkillRank): Character['skills'] {
  // A stored name that differs only in its capitals is the same skill.
  const others = Object.entries(skills).filter(([stored]) => stored.trim().toLowerCase() !== name.trim().toLowerCase());
  return Object.fromEntries(rank ? [...others, [name, rank]] : others);
}

function SkillsCard({ character: stored, canEdit, save, onError, adapter, roller }: SheetEntriesProps & { adapter: RuleSystemAdapter; roller: Roller }) {
  const { t } = useTranslation();
  const { shown: character, press } = useSheetPresses(stored, save, onError);
  const announce = useAnnounce();

  const catalog = useMemo(() => checkCatalogForAdapter(adapter, character), [adapter, character]);
  // A skill that the game does not list, such as an own Lore, is off the sheet without a rank. Its
  // row stays until one leaves, so that one tap too many does not lose it.
  const [removed, setRemoved] = useState<RollCheckDefinition[]>([]);
  const { skillChecks, gone } = useMemo(() => {
    const listed = catalog.filter((c) => c.category === 'skill');
    const gone = removed.filter((c) => !listed.some((l) => l.id === c.id));
    // By name alone: with trained skills first, a row would move away under the next tap.
    return { skillChecks: [...listed, ...gone].sort((a, b) => a.label.localeCompare(b.label)), gone };
  }, [catalog, removed]);

  // Issue #2154: a long skill list is searchable, mirroring the encounter card's
  // `CharacterStatCard` skill search — same shared `filterCheckCatalog`, same
  // `check-search` testid — so a player/DM can narrow a full catalog without scrolling.
  const [skillQuery, setSkillQuery] = useState('');
  const skills = useMemo(() => filterCheckCatalog(skillChecks, skillQuery), [skillChecks, skillQuery]);

  // Names from D&D 5e that this system does not have. They stay until someone removes them.
  const otherGame = adapter.skills
    ? skillChecks.filter((c) => !gone.includes(c) && !adapter.skills!.some((s) => s.name === c.label) && DND5E_SKILLS.some((s) => s.name.toLowerCase() === c.label.toLowerCase()))
    : [];

  function setRank(def: RollCheckDefinition, rank: SkillRank | undefined, changed: string) {
    if (!rank) setRemoved((rows) => [...rows.filter((c) => c.id !== def.id), { ...def, proficiency: null }]);
    void press(
      def.id,
      ({ skills }) => ({ skills: withSkillRank(skills, def.label, rank) }),
      t('characterSheet.skills.failed'),
      () => announce(changed),
    );
  }

  /** In a game without the full ladder: not proficient, proficient, expertise. */
  function cycle(def: RollCheckDefinition, rank: SkillRank | undefined) {
    setRank(def, rank, t('characterSheet.skills.changed', { skill: def.label, rank: t(`characterSheet.skills.rank.${rank ?? 'removed'}`) }));
  }

  return (
    <Card className="space-y-2" data-testid="character-skills">
      <div className="flex items-center gap-2 flex-wrap">
        <h2 id={`${characterSheetSectionId('skills')}-heading`} className="card-kicker mb-0">{t('characterSheet.skills.title')}</h2>
        <span className="text-[11px] text-secondary cf-print-hide">
          {t(!canEdit ? 'characterSheet.skills.hint' : adapter.skills ? 'characterSheet.ranks.skillsHint' : 'characterSheet.skills.hintEdit')}
        </span>
      </div>
      <input
        type="search"
        value={skillQuery}
        onChange={(e) => setSkillQuery(e.target.value)}
        placeholder={t('characterSheet.skills.search')}
        aria-label={t('characterSheet.skills.searchFor', { name: character.name })}
        data-testid="check-search"
        className="input cf-print-hide"
        style={{ fontSize: 12, minHeight: 32, maxWidth: 220 }}
      />
      <div className="grid gap-x-4 gap-y-0.5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' }}>
        {skills.map((def) => {
          const name = def.label;
          const ability = def.ability;
          const rank = character.skills[name] ?? (def.proficiency as SkillRank | null);
          const mod = def.modifier;
          const breakdownStr = formatCheckBreakdown(def);
          const isProf = rank != null && rank !== ('untrained' as any);
          const marker = rank === 'expertise' ? '★' : isProf ? '●' : '○';
          return (
            <div key={def.id} className={`flex items-center gap-1.5 text-[13px] min-h-11 ${gone.includes(def) ? 'cf-print-hide' : ''}`}>
              {adapter.skills ? (
                <RankButton
                  name={name}
                  rank={normalizeProficiencyRank(def.proficiency)}
                  lowest={name === 'Perception' ? 'trained' : 'untrained'}
                  canEdit={canEdit}
                  onPick={(next) => setRank(
                    def,
                    next === 'untrained' ? undefined : next,
                    t('characterSheet.ranks.current', { name, rank: t(`characterSheet.ranks.${next}`) }),
                  )}
                />
              ) : canEdit ? (
                <>
                  <button
                    type="button"
                    onClick={() => cycle(def, !isProf ? 'proficient' : rank === 'proficient' ? 'expertise' : undefined)}
                    aria-label={skillProficiencyLabel(t, name, (character.skills[name] as SkillProficiencyRank) ?? (rank as SkillProficiencyRank) ?? 'none')}
                    aria-pressed={isProf}
                    className="cf-target-44 shrink-0 text-center cf-print-hide"
                    style={{ background: 'transparent', border: 0, padding: 0, font: 'inherit', cursor: 'pointer', color: isProf ? 'var(--color-accent-300)' : 'var(--color-text-disabled)' }}
                    title={!isProf ? t('characterSheet.skills.markProficient', { skill: name }) : rank === 'proficient' ? t('characterSheet.skills.markExpertise', { skill: name }) : t('characterSheet.skills.clear', { skill: name })}
                  >
                    <span aria-hidden="true">{marker}</span>
                  </button>
                  <span
                    className="w-4 shrink-0 text-center cf-print-only"
                    style={{ color: isProf ? 'var(--color-accent-300)' : 'var(--color-text-disabled)' }}
                    aria-hidden
                  >
                    {marker}
                  </span>
                </>
              ) : (
                <span
                  className="w-4 shrink-0 text-center"
                  style={{ color: isProf ? 'var(--color-accent-300)' : 'var(--color-text-disabled)' }}
                  aria-hidden
                >
                  {marker}
                </span>
              )}
              {gone.includes(def) ? (
                <span className="flex-1 text-start truncate text-secondary">{name}</span>
              ) : canEdit ? (
                <RollContextMenu
                  allowAdvantage={def.supportsAdvantage}
                  allowCrit={false}
                  className="flex-1 flex items-center gap-1.5 min-w-0"
                  onRoll={(m) => {
                    const resolved = toCheckRollMode(def.supportsAdvantage ? m : 'normal');
                    void roller.rollCheck(character.id, def.id, resolved, undefined, checkRollExpr(def, resolved));
                  }}
                  disabled={roller.rolling}
                  style={{ background: 'transparent', border: 0, padding: 0, font: 'inherit', color: 'inherit', cursor: roller.rolling ? 'default' : 'pointer' }}
                  title={t('characterSheet.skills.rollHint', { skill: name, modifier: signed(mod), parts: breakdownStr })}
                  aria-label={t('characterSheet.skills.roll', { skill: name, modifier: signed(mod) })}
                >
                  <span className="flex-1 text-start truncate">{name}</span>
                  {ability && <span className="text-[10px] text-secondary">{ability}</span>}
                  <span dir="ltr" className="w-8 text-right font-semibold">{signed(mod)}</span>
                </RollContextMenu>
              ) : (
                <span className="flex-1 flex items-center gap-1.5 min-w-0" title={breakdownStr}>
                  <span className="flex-1 text-start truncate">{name}</span>
                  {ability && <span className="text-[10px] text-secondary">{ability}</span>}
                  <span dir="ltr" className="w-8 text-right font-semibold">{signed(mod)}</span>
                </span>
              )}
            </div>
          );
        })}
        {skills.length === 0 && skillQuery.trim() !== '' && (
          <span className="text-[12px] text-secondary">
            {t('characterSheet.skills.none', { query: skillQuery })}
          </span>
        )}
      </div>
      {gone.length > 0 && (
        <p className="text-[11px] text-secondary cf-print-hide" data-testid="skills-removed">
          {t('characterSheet.skills.removed', { skills: gone.map((c) => c.label).join(', ') })}
        </p>
      )}
      {otherGame.length > 0 && (
        <p className="text-[11px] text-secondary cf-print-hide" data-testid="skills-of-another-game">
          {t('characterSheet.skills.otherGame', { game: adapter.label, skills: otherGame.map((c) => c.label).join(', ') })}
        </p>
      )}
    </Card>
  );
}

/**
 * Weapon training (issue #2144) — the term an equipped weapon's derived attack needs and the
 * sheet had nowhere to record.
 *
 * The rank vocabulary is DERIVED FROM THE ADAPTER rather than branched on the rule system:
 * a rank is offered only when it prices differently from the one below it at this character's
 * level. 5e's weapon proficiency is binary, so its sheet shows one rung; PF2e's runs +2 to +8,
 * so its sheet shows all four. Nothing here knows which system it is looking at, which is the
 * point — a future adapter that declares its own curve gets the right controls for free.
 *
 * Rendered only for a system that HAS a curve. Starfinder 1e and Pathfinder 1e compute to-hit
 * from a per-class BAB table with nothing on the sheet to look up, so their weapons carry an
 * editable blank to-hit instead and a training control would promise something it cannot pay.
 */
function WeaponTrainingCard({ character: stored, canEdit, save, onError, adapter }: SheetEntriesProps & { adapter: RuleSystemAdapter }) {
  const { t } = useTranslation();
  const { shown: character, press } = useSheetPresses(stored, save, onError);
  const [adding, setAdding] = useState('');
  const price = adapter.weaponProficiencyBonus;

  // One entry per DISTINCT bonus, so a 5e sheet does not offer four rungs that all pay +3.
  const ranks = useMemo(() => {
    if (!price) return [];
    const seen = new Set<number>();
    return PROFICIENCY_RANKS.filter((rank) => {
      if (rank === 'untrained') return false;
      const bonus = price(character.level, rank);
      if (seen.has(bonus)) return false;
      seen.add(bonus);
      return true;
    });
  }, [price, character.level]);

  // Untrained (and anything unreadable, which normalizes to untrained) is NOT rendered: the
  // contract everywhere else is "absent key = untrained", and the rank picker below offers no
  // untrained option — so such a row would render a <select> whose value matches nothing,
  // silently displaying the first rank instead of what is stored (issue #2144 review, Copilot).
  const entries = useMemo(
    () =>
      Object.entries(character.weaponProficiencies)
        .filter(([, raw]) => normalizeProficiencyRank(raw) !== 'untrained')
        .sort(([a], [b]) => a.localeCompare(b)),
    [character.weaponProficiencies],
  );

  if (!price) return null;

  function setRank(key: string, rank: ProficiencyRank | 'remove') {
    void press(key, ({ weaponProficiencies }) => {
      const next: Record<string, ProficiencyRank> = {};
      for (const [k, v] of Object.entries(weaponProficiencies)) {
        const normalized = normalizeProficiencyRank(v);
        // Writing back drops untrained rows rather than preserving them, so the stored shape
        // converges on the documented one instead of accumulating entries that mean "nothing"
        // (issue #2144 review, Copilot). Selecting "remove" is the same operation.
        if (normalized !== 'untrained') next[k] = normalized;
      }
      if (rank === 'remove' || rank === 'untrained') delete next[key];
      else next[key] = rank;
      return { weaponProficiencies: next };
    }, t('characterSheet.weapons.failed'));
  }

  return (
    <Card className={`space-y-2${entries.length === 0 ? ' cf-print-hide' : ''}`} data-testid="character-weapon-training">
      <div className="flex items-center gap-2 flex-wrap">
        <h2 className="card-kicker mb-0">{t('characterSheet.weapons.title')}</h2>
        <span className="text-[11px] text-secondary">
          {t(ranks.length > 1 ? 'characterSheet.weapons.helpAdvanced' : 'characterSheet.weapons.help')}
        </span>
      </div>
      {entries.length === 0 && <p className="text-[12px] text-secondary">{t('characterSheet.weapons.empty')}</p>}
      <div className="grid gap-1.5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
        {entries.map(([key, raw]) => {
          const rank = normalizeProficiencyRank(raw);
          return (
            <div key={key} className="flex items-center gap-1.5 text-[13px] min-h-11" data-testid={`weapon-training-${key}`}>
              <span className="flex-1 truncate" title={key}>{key}</span>
              {canEdit ? (
                <>
                  <select
                    value={rank}
                    aria-label={t('characterSheet.weapons.trainingFor', { weapon: key })}
                    onChange={(e) => setRank(key, e.target.value as ProficiencyRank | 'remove')}
                    className="cf-input text-[12px] py-0.5 cf-print-hide"
                  >
                    {ranks.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                    <option value="remove">{t('characterSheet.weapons.remove')}</option>
                  </select>
                  <span className="tag tag-neutral cf-print-only">{rank}</span>
                </>
              ) : (
                <span className="tag tag-neutral">{rank}</span>
              )}
            </div>
          );
        })}
      </div>
      {canEdit && (
        <form
          className="flex items-center gap-1.5 cf-print-hide"
          onSubmit={(e) => {
            e.preventDefault();
            const key = adding.trim();
            if (!key) return;
            setAdding('');
            setRank(key, ranks[0] ?? 'trained');
          }}
        >
          <input
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
            placeholder={t('characterSheet.weapons.placeholder')}
            aria-label={t('characterSheet.weapons.addLabel')}
            maxLength={60}
            list="cf-weapon-training-suggestions"
            className="cf-input flex-1 text-[13px]"
          />
          <datalist id="cf-weapon-training-suggestions">
            {['simple', 'martial', 'advanced', 'unarmed'].map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          <button type="submit" className="btn btn-ghost text-[12px]" disabled={adding.trim().length === 0}>
            {t('characterSheet.add')}
          </button>
        </form>
      )}
    </Card>
  );
}

const sameAction = (a: CharacterAction | undefined, b: CharacterAction) => JSON.stringify(a) === JSON.stringify(b);

/** Where an action is in a list that may have changed; -1 when it is no longer there as it was. */
function findAction(actions: readonly CharacterAction[], action: CharacterAction, index: number): number {
  return sameAction(actions[index], action) ? index : actions.findIndex((other) => sameAction(other, action));
}

function countAction(actions: readonly CharacterAction[], action: CharacterAction): number {
  return actions.filter((other) => sameAction(other, action)).length;
}

function ActionsCard({
  character,
  canEdit,
  save,
  onError,
  roller,
  adapter,
  canRoll,
  packItems,
  onShowInventory,
}: SheetEntriesProps & {
  roller: Roller;
  adapter: RuleSystemAdapter;
  /**
   * Membership + writability, VIEWERS INCLUDED — `POST /campaigns/:id/roll` runs
   * `requireMemberOnWritableCampaign`, which asserts no role floor. A viewer-role member who
   * owns this sheet may still roll, so this must not be the stricter `canMemberWrite`.
   */
  canRoll: boolean;
  packItems: InventoryItem[];
  onShowInventory: () => void;
}) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  // Two reasons a printed to-hit must NOT become a roll chip:
  //
  //  - `POST /campaigns/:id/roll` needs a writable campaign and campaign MEMBERSHIP — not
  //    character-edit rights (`CampaignRollController.roll` calls
  //    `requireMemberOnWritableCampaign`). Gating on `canEdit` would have taken these chips
  //    away from a member who may legitimately roll them, e.g. a viewer-role member who
  //    still owns this sheet; `canRoll` is the endpoint's own authority.
  //  - `toHitExpr` builds `1d20 + bonus`. That matches what the resolver would do only while
  //    the adapter has no attack maths of its own; once it declares `resolveAttack` (Open
  //    Legend rolls an exploding attribute pool), the SAME action rolled here and rolled in
  //    the encounter would produce materially different numbers.
  //
  // Either way the value still reads as text — the number is real, the roll is not offered.
  const criticalDamage = criticalDamageRuleForAdapter(adapter);
  const allowCritDamage = allowsCriticalDamageRoll(adapter);
  const hasCriticalHits = hasCriticalHitsForAdapter(adapter);
  const hasDegreesOfSuccess = hasDegreesOfSuccessForAdapter(adapter);
  const adapterOwnsAttack = hasAdapterOwnedAttackRoll(adapter);
  const canRollAttack = canRoll && !adapterOwnsAttack;
  const canRollDamage = canRoll;

  // Which row's details disclosure is open (design template's "Details ▾ / Hide ▴").
  // A sheet action is keyed by index, an equipped-gear action by `item:<id>`.
  const [openDetails, setOpenDetails] = useState<string | null>(null);
  // Every pack item that authored an action, equipped or not: an unequipped one still
  // renders, locked, so "why can't I use this?" is answerable without leaving the tab —
  // the same reason the encounter only merges the EQUIPPED ones into a turn's options.
  const grantedActions = useMemo(
    () => packItems.filter((item) => item.equippedAction != null),
    [packItems],
  );
  const [busy, setBusy] = useState(false);
  const announce = useAnnounce();
  const [name, setName] = useState('');
  const [kind, setKind] = useState('');
  const [toHit, setToHit] = useState('');
  const [damage, setDamage] = useState('');
  const [targetAc, setTargetAc] = useState('');
  const [notes, setNotes] = useState('');
  // Roll-mode chooser (issue #713): the attack "to hit" roll mode. Applies to
  // every action's attack roll in this card — sheet-authored and gear-granted alike;
  // a shift/alt-click or the long-press menu still overrides once (rollModeForClick),
  // so the desktop shortcut keeps working and the chooser is untouched by it.
  const [mode, setMode] = useState<RollMode>('normal');
  // In-place edit (issue #718): the action as it was when its form opened, or null when not
  // editing an existing row. The row collapses into the same form Add uses.
  const [editing, setEditing] = useState<{ action: CharacterAction; index: number } | null>(null);
  const editingIndex = editing ? findAction(character.actions, editing.action, editing.index) : null;

  async function saveActions(change: SheetChange, failMsg: string, successMsg: string) {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      await save(change);
      announce(successMsg);
      return true;
    } catch (err) {
      onError(err instanceof ChangedElsewhereError ? t('characterSheet.actions.changedElsewhere') : err instanceof ApiError ? err.message : failMsg);
      return false;
    } finally {
      setBusy(false);
    }
  }

  // What the open form has sent so far, newest first, and the actions before it. The answer to a
  // save can get lost, so the next one first looks whether the sheet already has it.
  const sentRef = useRef<{ action: CharacterAction; index: number; before: readonly CharacterAction[] }[]>([]);

  /** Puts what is in the form in the place of the edited action, or at the end of the list. */
  function putAction(draft: CharacterAction): SheetChange {
    // As the server keeps it, to find it there again.
    const next = CharacterAction.safeParse(draft).data ?? draft;
    return (sheet) => {
      const { actions } = sheet;
      const saved = sentRef.current.find(({ action, before }) => countAction(actions, action) > countAction(before, action));
      if (saved && sameAction(saved.action, next)) return null;
      const old = saved ?? editing;
      const index = old ? findAction(actions, old.action, old.index) : actions.length;
      if (index < 0) throw new ChangedElsewhereError(sheet);
      sentRef.current = [{ action: next, index, before: actions }, ...sentRef.current];
      return { actions: [...actions.slice(0, index), next, ...actions.slice(index + 1)] };
    };
  }

  function resetForm() {
    sentRef.current = [];
    setName('');
    setKind('');
    setToHit('');
    setDamage('');
    setTargetAc('');
    setNotes('');
    setEditing(null);
  }

  async function add() {
    if (!name.trim()) return;
    const inferredSpec = inferActionSpecFromText(toHit.trim(), damage.trim(), kind.trim());
    const action: CharacterAction = {
      name: name.trim(),
      kind: kind.trim(),
      toHit: toHit.trim(),
      damage: damage.trim(),
      targetAc: targetAc.trim(),
      notes: notes.trim(),
      ...(inferredSpec ? { spec: inferredSpec } : {}),
    };
    const ok = await saveActions(putAction(action), t('characterSheet.actions.addFailed'), t('characterSheet.actions.added', { name: action.name }));
    if (ok) {
      resetForm();
      setAdding(false);
    }
  }

  async function saveEdit() {
    if (!editing || !name.trim()) return;
    const existingAction = editing.action;
    const nextToHit = toHit.trim();
    const nextDamage = damage.trim();
    const nextKind = kind.trim();

    let nextSpec: ActionSpec | undefined = existingAction.spec;

    if (!existingAction.spec) {
      nextSpec = inferActionSpecFromText(nextToHit, nextDamage, nextKind);
    } else if (existingAction.spec.provenance?.source === 'sheet-inferred') {
      const toHitChanged = nextToHit !== (existingAction.toHit ?? '');
      const damageChanged = nextDamage !== (existingAction.damage ?? '');
      const kindChanged = nextKind !== (existingAction.kind ?? '');
      if (toHitChanged || damageChanged || kindChanged) {
        nextSpec = inferActionSpecFromText(nextToHit, nextDamage, nextKind);
      }
    } else {
      nextSpec = existingAction.spec;
    }

    const action: CharacterAction = {
      ...existingAction,
      name: name.trim(),
      kind: nextKind,
      toHit: nextToHit,
      damage: nextDamage,
      targetAc: targetAc.trim(),
      notes: notes.trim(),
      spec: nextSpec,
    };
    const ok = await saveActions(putAction(action), t('characterSheet.actions.saveFailed'), t('characterSheet.actions.updated', { name: action.name }));
    if (ok) resetForm();
  }

  function startEdit(index: number) {
    const a = character.actions[index];
    if (!a) return;
    setName(a.name);
    setKind(a.kind);
    setToHit(a.toHit);
    setDamage(a.damage);
    setTargetAc(a.targetAc ?? '');
    setNotes(a.notes);
    sentRef.current = [];
    setEditing({ action: a, index });
    setAdding(false);
  }

  function remove(action: CharacterAction, index: number) {
    const shown = character.actions;
    void saveActions(
      (sheet) => {
        const { actions } = sheet;
        // Already removed, perhaps by a save whose answer got lost. With something new in the
        // list, someone may have changed it instead.
        if (countAction(actions, action) < countAction(shown, action) && actions.every((other) => countAction(shown, other) > 0)) return null;
        const at = findAction(actions, action, index);
        if (at < 0) throw new ChangedElsewhereError(sheet);
        return { actions: actions.filter((_, i) => i !== at) };
      },
      t('characterSheet.actions.removeFailed'),
      t('characterSheet.actions.removed', { name: action.name }),
    );
  }

  // Only surface the chooser when at least one action carries a "to hit" roll — a list of
  // feature-only actions has nothing to take with advantage.
  //
  // Gear counts, and only while EQUIPPED: the chooser has to appear exactly when a rollable
  // attack chip does, or a character whose only attack comes from an equipped item gets the
  // chip with no way to set advantage but the one-shot context menu (Codex review on #2115).
  const hasAttackRoll = useMemo(
    () =>
      // `canRollAttack` first: with no rollable to-hit chip on screen — a read-only campaign,
      // or a system whose adapter owns its attack maths — the chooser would announce mode
      // changes that drive nothing at all.
      canRollAttack &&
      (character.actions.some((a) => a.toHit && toHitExpr(a.toHit, 'flat')) ||
        grantedActions.some((item) => item.equipped && item.equippedAction?.toHit && toHitExpr(item.equippedAction.toHit, 'flat'))),
    [canRollAttack, character.actions, grantedActions],
  );

  const editForm = (
    <ActionForm
      key="edit"
      busy={busy}
      name={name}
      kind={kind}
      toHit={toHit}
      damage={damage}
      targetAc={targetAc}
      notes={notes}
      setName={setName}
      setKind={setKind}
      setToHit={setToHit}
      setDamage={setDamage}
      setTargetAc={setTargetAc}
      setNotes={setNotes}
      onCancel={resetForm}
      onSave={saveEdit}
      saveLabel={t('common.save')}
      autoFocusName
    />
  );

  return (
    <Card className="space-y-2.5">
      <div className="flex items-center gap-2 flex-wrap">
        <h2 id={`${characterSheetSectionId('actions')}-heading`} className="card-kicker mb-0">{t('characterSheet.actions.title')}</h2>
        {hasAttackRoll && (
          <span className="cf-roll-mode-status cf-print-hide" role="status" aria-live="polite" style={{ fontSize: 11, color: 'var(--color-accent-300)' }}>
            {rollModeSummary(t, mode)}
          </span>
        )}
        {canEdit && !adding && !editing && (
          <Btn density="xs" ghost className="text-xs ml-auto cf-print-hide" onClick={() => { resetForm(); setAdding(true); }}>
            {t('characterSheet.actions.addShort')}
          </Btn>
        )}
      </div>
      {hasAttackRoll && (
        <div className="cf-print-hide">
          <RollModeChooser
            value={mode}
            onChange={setMode}
            disabled={roller.rolling}
            aria-label={t('characterSheet.actions.mode')}
          />
        </div>
      )}
      {/* "No actions yet" would be a lie once gear grants some — the "From your gear"
          group below is still a list of actions, authored on the items instead of here. */}
      {character.actions.length === 0 && !adding && grantedActions.length === 0 && (
        <p className="text-xs text-secondary">
          {t('characterSheet.actions.none')}{canEdit ? <span className="cf-print-hide"> {t('characterSheet.actions.noneHelp')}</span> : ''}.
        </p>
      )}
      {character.actions.map((action, i) => {
        // Editing this row: render the inline form in place of the read view.
        if (editingIndex === i) {
          return editForm;
        }
        const attackExpr = action.toHit ? toHitExpr(action.toHit, 'flat') : null;
        const dmgExpr = action.damage ? damageExpr(action.damage) : null;
        const isResolvable = action.spec != null && isResolvableSpec(action.spec);
        const detailsKey = `action-${i}`;
        return (
          <div key={`${action.name}-${i}`} className="cf-inset px-3 py-2 flex items-start gap-2.5 flex-wrap">
            <div className="flex-1 min-w-0">
              <p className="text-[13px] font-semibold flex items-center gap-1.5 flex-wrap">
                {action.name}
                {action.kind && (
                  <span className="tag tag-neutral">
                    {action.kind}
                  </span>
                )}
                {action.targetAc && (
                  <span className="tag tag-neutral text-[10px]" title={t('characterSheet.actions.targetAc')}>
                    {t('characterSheet.actions.versus', { ac: action.targetAc })}
                  </span>
                )}
                {isResolvable ? (
                  <span className="tag tag-neutral text-[10px]" data-testid="action-one-tap-badge">
                    {t('characters.actions.oneTapReady')}
                  </span>
                ) : (
                  <span className="text-[10px] text-slate-400" data-testid="action-text-only-hint">
                    {t('characters.actions.textOnly')}
                  </span>
                )}
              </p>
              {(action.toHit || action.damage) && (
                <div className="flex gap-2 flex-wrap items-center mt-1">
                  {action.toHit &&
                    (attackExpr && canRollAttack ? (
                      <RollChip
                        label={t('characterSheet.actions.toHit', { bonus: action.toHit })}
                        title={t('characterSheet.actions.attackHint', { name: action.name, dice: attackExpr, mode: rollModeSummary(t, mode) })}
                        disabled={roller.rolling}
                        allowCrit={false}
                        onClick={(m, e) => {
                          const resolvedMode = rollModeForClick(m, mode, e);
                          void roller.roll(toHitExpr(action.toHit, resolvedMode === 'advantage' ? 'adv' : resolvedMode === 'disadvantage' ? 'dis' : 'flat')! , `${character.name} · ${action.name} to hit${resolvedMode !== 'normal' ? ` (${resolvedMode})` : ''}`);
                        }}
                      />
                    ) : (
                      <span
                        className="text-xs text-slate-400"
                        title={
                          adapterOwnsAttack
                            ? t('characterSheet.actions.useInFight')
                            : !canRoll
                              ? t('characterSheet.actions.readOnly')
                              : t('characterSheet.actions.notRollable')
                        }
                      >
                        {t('characterSheet.actions.toHit', { bonus: action.toHit })}
                      </span>
                    ))}
                  {action.damage &&
                    (dmgExpr && canRollDamage ? (
                      <RollChip
                        label={action.damage}
                        title={t('characterSheet.actions.damageHint', { name: action.name, dice: dmgExpr })}
                        disabled={roller.rolling}
                        allowAdvantage={false}
                        allowCrit={allowCritDamage}
                        onClick={(m) => void roller.roll(m === 'crit' ? critDamageExpr(dmgExpr) || dmgExpr : dmgExpr, `${character.name} · ${action.name} damage${m !== 'normal' ? ` (${m})` : ''}`)}
                      />
                    ) : (
                      <span className="text-xs text-slate-400" title={t('characterSheet.actions.flatDamage')}>
                        {t('characterSheet.actions.flat', { damage: action.damage })}
                      </span>
                    ))}
                </div>
              )}
              {action.notes && <p className="text-[11px] text-secondary mt-0.5">{action.notes}</p>}
              <ActionDetails
                action={action}
                open={openDetails === detailsKey}
                onToggle={() => setOpenDetails((prev) => (prev === detailsKey ? null : detailsKey))}
                criticalDamage={criticalDamage}
                hasCriticalHits={hasCriticalHits}
                hasDegreesOfSuccess={hasDegreesOfSuccess}
              />
            </div>
            {canEdit && (
              <div className="flex items-center gap-1 shrink-0 cf-print-hide">
                <button
                  type="button"
                  className="cf-target-44"
                  aria-label={t('characterSheet.actions.edit', { name: action.name })}
                  onClick={() => startEdit(i)}
                  disabled={busy}
                  style={{
                    cursor: busy ? 'default' : 'pointer',
                    opacity: 0.7,
                    background: 'transparent',
                    border: 0,
                    padding: 0,
                    font: 'inherit',
                    color: 'inherit',
                  }}
                >
                  ✎
                </button>
                <button
                  type="button"
                  className="cf-target-44"
                  aria-label={t('characterSheet.actions.remove', { name: action.name })}
                  onClick={() => remove(action, i)}
                  disabled={busy}
                  style={{
                    cursor: busy ? 'default' : 'pointer',
                    opacity: 0.7,
                    background: 'transparent',
                    border: 0,
                    padding: 0,
                    font: 'inherit',
                    color: 'inherit',
                  }}
                >
                  <UIIcon name="close" size="xs" />
                </button>
              </div>
            )}
          </div>
        );
      })}
      {/* Someone else changed or removed that action: the typed text stays, below the list. */}
      {editingIndex === -1 && editForm}
      {adding && (
        <ActionForm
          busy={busy}
          name={name}
          kind={kind}
          toHit={toHit}
          damage={damage}
          targetAc={targetAc}
          notes={notes}
          setName={setName}
          setKind={setKind}
          setToHit={setToHit}
          setDamage={setDamage}
          setTargetAc={setTargetAc}
          setNotes={setNotes}
          onCancel={() => { resetForm(); setAdding(false); }}
          onSave={add}
          saveLabel={t('characterSheet.actions.add')}
          autoFocusName
        />
      )}

      {grantedActions.length > 0 && (
        <div className="space-y-2.5 pt-1" data-testid="character-granted-actions">
          <p className="card-kicker mb-0">{t('characterSheet.actions.fromGear')}</p>
          {grantedActions.map((item) => {
            const granted = item.equippedAction!;
            const detailsKey = `item-${item.id}`;
            const attackExpr = granted.toHit ? toHitExpr(granted.toHit, 'flat') : null;
            const dmgExpr = granted.damage ? damageExpr(granted.damage) : null;
            return (
              <div key={detailsKey} className="cf-inset px-3 py-2 flex items-start gap-2.5 flex-wrap">
                <div className="flex-1 min-w-0">
                  <p className="text-[13px] font-semibold flex items-center gap-1.5 flex-wrap">
                    {granted.name}
                    {granted.kind && <span className="tag tag-neutral">{granted.kind}</span>}
                  </p>
                  <button
                    type="button"
                    className="tag tag-accent text-[10px] mt-1 cf-print-hide"
                    onClick={onShowInventory}
                    style={{ cursor: 'pointer', border: 0, font: 'inherit', minHeight: 32 }}
                    title={t('characterSheet.actions.showItem', { name: item.name })}
                  >
                    <GameIcon slug="backpack" size={UI_ICON_SIZE.xs} className="inline align-text-bottom mr-1" />
                    {item.name} →
                  </button>
                  {item.equipped ? (
                    (granted.toHit || granted.damage) && (
                      // A value with no dice in it is still the item's real number, so it
                      // reads as text rather than vanishing — same as a sheet action's row.
                      <div className="flex gap-2 flex-wrap items-center mt-1">
                        {granted.toHit &&
                          (attackExpr && canRollAttack ? (
                            <RollChip
                              label={t('characterSheet.actions.toHit', { bonus: granted.toHit })}
                              title={t('characterSheet.actions.itemAttackHint', { name: granted.name, dice: attackExpr })}
                              disabled={roller.rolling}
                              allowCrit={false}
                              onClick={(m, e) => {
                                const resolved = rollModeForClick(m, mode, e);
                                void roller.roll(
                                  toHitExpr(granted.toHit, resolved === 'advantage' ? 'adv' : resolved === 'disadvantage' ? 'dis' : 'flat')!,
                                  `${character.name} · ${granted.name} to hit${resolved !== 'normal' ? ` (${resolved})` : ''}`,
                                );
                              }}
                            />
                          ) : (
                            <span
                              className="text-xs text-slate-400"
                              title={
                                adapterOwnsAttack
                                  ? t('characterSheet.actions.useItemInFight')
                                  : !canRoll
                                    ? t('characterSheet.actions.readOnly')
                                    : t('characterSheet.actions.itemNotRollable')
                              }
                            >
                              {t('characterSheet.actions.toHit', { bonus: granted.toHit })}
                            </span>
                          ))}
                        {granted.damage &&
                          (dmgExpr && canRollDamage ? (
                            <RollChip
                              label={granted.damage}
                              title={t('characterSheet.actions.damageHint', { name: granted.name, dice: dmgExpr })}
                              disabled={roller.rolling}
                              allowAdvantage={false}
                              allowCrit={allowCritDamage}
                              onClick={(m) => void roller.roll(m === 'crit' ? critDamageExpr(dmgExpr) || dmgExpr : dmgExpr, `${character.name} · ${granted.name} damage${m !== 'normal' ? ` (${m})` : ''}`)}
                            />
                          ) : (
                            <span className="text-xs text-slate-400" title={t('characterSheet.actions.flatDamage')}>
                              {t('characterSheet.actions.flat', { damage: granted.damage })}
                            </span>
                          ))}
                      </div>
                    )
                  ) : (
                    <p className="text-[11px] text-secondary mt-1">
                      🔒 {t('inventory.equip.equipToUse', { name: item.name })}
                    </p>
                  )}
                  {granted.notes && <p className="text-[11px] text-secondary mt-0.5">{granted.notes}</p>}
                  <ActionDetails
                    action={granted}
                    open={openDetails === detailsKey}
                    onToggle={() => setOpenDetails((prev) => (prev === detailsKey ? null : detailsKey))}
                    criticalDamage={criticalDamage}
                hasCriticalHits={hasCriticalHits}
                hasDegreesOfSuccess={hasDegreesOfSuccess}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

/**
 * The design template's per-action disclosure: the facts, effects and citation the
 * structured `spec` carries, hidden until asked for so the Actions list stays scannable.
 * Renders nothing at all for a text-only action — no empty toggle to nowhere.
 */
function ActionDetails({
  action,
  open,
  onToggle,
  criticalDamage,
  hasCriticalHits,
  hasDegreesOfSuccess,
}: {
  action: CharacterAction;
  open: boolean;
  onToggle: () => void;
  /** This campaign's critical rule — see `actionSpecEffects`. */
  criticalDamage: CriticalDamageRule;
  /** False for a system whose attack resolution has no critical tier — see `actionSpecEffects`. */
  hasCriticalHits: boolean;
  /** True for a system that reports degrees of success — see `actionSpecEffects`. */
  hasDegreesOfSuccess: boolean;
}) {
  const { t } = useTranslation();
  const facts = useMemo(() => actionSpecFacts(action.spec), [action.spec]);
  const effects = useMemo(
    () => actionSpecEffects(action.spec, criticalDamage, hasCriticalHits, hasDegreesOfSuccess),
    [action.spec, criticalDamage, hasCriticalHits, hasDegreesOfSuccess],
  );
  const source = actionSourceText(action.spec);
  if (facts.length === 0 && effects.length === 0 && !source) return null;
  return (
    <div className="mt-1.5">
      {/* The visible label is bare "Details" to keep the list scannable, so the name a
          screen reader announces has to carry the action — otherwise a sheet with eight
          actions offers eight identically-named buttons in the rotor. */}
      <button
        type="button"
        className="btn btn-ghost btn-xs text-[11px] cf-print-hide"
        aria-expanded={open}
        aria-label={open ? t('characterSheet.actions.hideDetailsOf', { name: action.name }) : t('characterSheet.actions.showDetailsOf', { name: action.name })}
        onClick={onToggle}
        style={{ minHeight: 32 }}
      >
        {open ? t('characterSheet.actions.hideDetails') : t('characterSheet.actions.details')}
      </button>
      {/* Always mounted, so paper carries the facts/effects/source of every structured
          action. On screen a collapsed panel is hidden; `cf-print-only` reveals it when
          printing, which the toggle itself (cf-print-hide) could never do. */}
      <div className={open ? 'mt-2 pt-2 border-t border-slate-800 space-y-2' : 'cf-print-only mt-2 pt-2 border-t border-slate-800 space-y-2'}>
        {facts.length > 0 && (
          <div className="grid gap-1.5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))' }}>
            {facts.map((fact) => (
              <div key={fact.label}>
                <p className="text-[length:var(--type-label)] tracking-wide text-secondary">{fact.label}</p>
                <p className="text-[11px]">{fact.value}</p>
              </div>
            ))}
          </div>
        )}
        {effects.length > 0 && (
          <div className="space-y-1.5">
            {/* Named per branch: a save's success and failure consequences are mutually
                exclusive, and one merged list would read as though both applied. */}
            {effects.map((group) => (
              <div key={group.outcome}>
                <p className="text-[length:var(--type-label)] tracking-wide text-secondary">{group.label}</p>
                <ul className="text-[11px] space-y-0.5 mt-0.5">
                  {group.lines.map((line) => (
                    <li key={line}>· {line}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
        {source && <p className="text-[10px] text-muted">{source}</p>}
      </div>
    </div>
  );
}

/**
 * Shared add/edit form for a character action (issue #718). Renders a live
 * "Campfire will roll …" preview from the to-hit/damage fields so the author can
 * see — before saving — exactly how the sheet will interpret them. Empty fields
 * are explained rather than silently dropped.
 */
function ActionForm({
  busy,
  name,
  kind,
  toHit,
  damage,
  targetAc: _targetAc,
  notes,
  setName,
  setKind,
  setToHit,
  setDamage,
  setTargetAc: _setTargetAc,
  setNotes,
  onCancel,
  onSave,
  saveLabel,
  autoFocusName,
}: {
  busy: boolean;
  name: string;
  kind: string;
  toHit: string;
  damage: string;
  targetAc: string;
  notes: string;
  setName: (v: string) => void;
  setKind: (v: string) => void;
  setToHit: (v: string) => void;
  setDamage: (v: string) => void;
  setTargetAc: (v: string) => void;
  setNotes: (v: string) => void;
  onCancel: () => void;
  onSave: () => void;
  saveLabel: string;
  autoFocusName?: boolean;
}) {
  const { t } = useTranslation();
  const preview = rollPreview(toHit, damage);
  const cardLabel = 'text-[10px] text-slate-300 font-bold uppercase tracking-wide';
  const toHitError =
    toHit.trim() !== '' && preview.hit == null
      ? t('characterSheet.actions.noDiceHere')
      : null;
  return (
    <div className="cf-inset px-3 py-2.5 space-y-2" data-testid="character-action-edit">
      <div className="grid grid-cols-2 gap-2.5">
        <Field
          idPrefix={CHARACTER_ACTION_PREFIX}
          name={CHARACTER_ACTION_FIELD.name}
          label={t('characterSheet.actions.fields.name')}
          labelClassName={cardLabel}
          autoFocus={autoFocusName}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t('characterSheet.actions.namePlaceholder')}
          required
        />
        <Field
          idPrefix={CHARACTER_ACTION_PREFIX}
          name={CHARACTER_ACTION_FIELD.kind}
          label={t('characterSheet.actions.fields.kind')}
          labelClassName={cardLabel}
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          placeholder={t('characterSheet.actions.kindPlaceholder')}
          optional
        />
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        <Field
          idPrefix={CHARACTER_ACTION_PREFIX}
          name={CHARACTER_ACTION_FIELD.toHit}
          label={t('characterSheet.actions.fields.toHit')}
          labelClassName={cardLabel}
          value={toHit}
          onChange={(e) => setToHit(e.target.value)}
          placeholder={t('characterSheet.actions.toHitPlaceholder')}
          help={t('characterSheet.actions.fields.toHitHelp')}
          error={toHitError}
          optional
        />
        <Field
          idPrefix={CHARACTER_ACTION_PREFIX}
          name={CHARACTER_ACTION_FIELD.damage}
          label={t('characterSheet.actions.fields.damage')}
          labelClassName={cardLabel}
          value={damage}
          onChange={(e) => setDamage(e.target.value)}
          placeholder={t('characterSheet.actions.damagePlaceholder')}
          help={t('characterSheet.actions.fields.damageHelp')}
          optional
        />
      </div>
      <Field
        idPrefix={CHARACTER_ACTION_PREFIX}
        name={CHARACTER_ACTION_FIELD.notes}
        label={t('characterSheet.actions.fields.notes')}
        labelClassName={cardLabel}
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        placeholder={t('characterSheet.actions.notesPlaceholder')}
        optional
      />
      {(toHit.trim() || damage.trim()) && (
        <p className="text-[11px] text-slate-400">
          {preview.hit == null && preview.dmg == null ? (
            <>{t('characterSheet.actions.textOnly')}</>
          ) : (
            <>{t('characterSheet.actions.willRoll', { dice: [preview.hit, preview.dmg].filter(Boolean).join(', ') })}</>
          )}
        </p>
      )}
      <div className="flex gap-2 justify-end">
        <Btn density="xs" ghost className="text-xs" onClick={onCancel} disabled={busy}>
          {t('common.cancel')}
        </Btn>
        <Btn density="xs" className="text-xs" onClick={onSave} disabled={busy || !name.trim()}>
          {busy ? t('common.saving') : saveLabel}
        </Btn>
      </div>
    </div>
  );
}

function SpellSlotsCard({ character, canEdit, onChange, save, onError }: SheetCardProps & { save: SaveSheet }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const announce = useAnnounce();
  const [editing, setEditing] = useState(false);
  const [maxima, setMaxima] = useState<Record<string, string>>({});
  /** The maxima as they were when the form opened: only a level with another number is saved. */
  const [openedMaxima, setOpenedMaxima] = useState(maxima);
  // Per-level parse errors (issue #633): a slot maximum that can't be parsed in
  // the viewer's locale surfaces a message here rather than silently coercing
  // to 0 (which would erase the configured maximum on save).
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const formatLocale = useFormattingLocale();

  const levels = SPELL_LEVELS.filter((lvl) => (character.spellSlots[lvl]?.max ?? 0) > 0);

  async function adjust(level: string, delta: number) {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      await api.post(`${API}/characters/${character.id}/spell-slots`, { level: Number(level), delta });
      onChange();
      announce(t('characterSheet.slots.changed', { level, change: t(delta > 0 ? 'characterSheet.slots.used' : 'characterSheet.slots.restored') }));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characterSheet.slots.failed'));
    } finally {
      setBusy(false);
    }
  }

  function startEdit() {
    const init: Record<string, string> = {};
    for (const lvl of SPELL_LEVELS) init[lvl] = String(character.spellSlots[lvl]?.max ?? 0);
    setMaxima(init);
    setOpenedMaxima(init);
    setFieldErrors({});
    setEditing(true);
  }

  async function saveMaxima() {
    if (busy) return;
    // Issue #633: parse each level's maximum in the viewer's locale. On any
    // failure, surface the per-field errors and keep the current values — do
    // NOT silently coerce to 0, which would erase configured slots on save.
    const errs: Record<string, string> = {};
    const changed: Record<string, number> = {};
    for (const lvl of SPELL_LEVELS) {
      const parsed = parseLocalizedInteger(maxima[lvl] ?? '0', formatLocale, { min: 0, max: 20 });
      if (!parsed.ok) {
        errs[lvl] = parsed.error;
        continue;
      }
      if (maxima[lvl] !== openedMaxima[lvl]) changed[lvl] = parsed.value;
    }
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      return;
    }
    setFieldErrors({});
    setBusy(true);
    onError(null);
    try {
      await save(({ spellSlots }) => {
        const next = { ...spellSlots };
        for (const [lvl, max] of Object.entries(changed)) {
          if (max > 0) next[lvl] = { max, used: Math.min(spellSlots[lvl]?.used ?? 0, max) };
          else delete next[lvl];
        }
        return { spellSlots: next };
      });
      setEditing(false);
      announce(t('characterSheet.slots.saved'));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characterSheet.slots.saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-2.5">
      <div className="flex items-center gap-2">
        <h2 id={`${characterSheetSectionId('slots')}-heading`} className="card-kicker mb-0">{t('characterSheet.slots.title')}</h2>
        {canEdit && !editing && (
          <Btn density="xs" ghost className="text-xs ml-auto cf-print-hide" onClick={startEdit}>
            {t('characterSheet.slots.edit')}
          </Btn>
        )}
      </div>
      {editing ? (
        <div className="space-y-2">
          <div className="grid gap-2.5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(64px, 1fr))' }}>
            {SPELL_LEVELS.map((lvl) => (
              <div key={lvl} className="space-y-1">
                <label className="text-[10px] text-secondary font-bold uppercase">{t('characterSheet.slots.level', { level: lvl })}</label>
                {/* type="text" + inputMode="numeric" (issue #633): preserves
                    locale grouping for the localized parser. */}
                <TextInput
                  type="text"
                  inputMode="numeric"
                  min={0}
                  max={20}
                  value={maxima[lvl] ?? '0'}
                  aria-invalid={fieldErrors[lvl] != null}
                  onChange={(e) => {
                    setMaxima((m) => ({ ...m, [lvl]: e.target.value }));
                    setFieldErrors((fe) => ({ ...fe, [lvl]: '' }));
                  }}
                />
                {fieldErrors[lvl] && <span className="block text-[10px] text-rose-400">{fieldErrors[lvl]}</span>}
              </div>
            ))}
          </div>
          <div className="flex gap-2 justify-end">
            <Btn density="xs" ghost className="text-xs" onClick={() => setEditing(false)} disabled={busy}>
              {t('common.cancel')}
            </Btn>
            <Btn density="xs" className="text-xs" onClick={saveMaxima} disabled={busy}>
              {busy ? t('common.saving') : t('common.save')}
            </Btn>
          </div>
        </div>
      ) : levels.length === 0 ? (
        <p className="text-xs text-secondary">
          {t('characterSheet.slots.none')}{canEdit ? <span className="cf-print-hide"> {t('characterSheet.slots.noneHelp')}</span> : ''}.
        </p>
      ) : (
        <div className="space-y-1.5">
          {levels.map((lvl) => {
            const slot = character.spellSlots[lvl]!;
            const available = Math.max(0, slot.max - slot.used);
            return (
              <div key={lvl} className="flex items-center gap-2.5 flex-wrap">
                <span className="text-[11px] text-secondary font-bold uppercase min-w-9 whitespace-nowrap">{t('characterSheet.slots.level', { level: lvl })}</span>
                <span className="tracking-[3px] text-[15px] leading-none" aria-label={t('characterSheet.slots.available', { left: available, max: slot.max })}>
                  {Array.from({ length: slot.max }, (_, i) => (
                    <span key={i} style={{ color: i < available ? 'var(--color-accent-300)' : 'var(--color-text-disabled)' }}>
                      {i < available ? '●' : '○'}
                    </span>
                  ))}
                </span>
                <span className="text-[11px] text-secondary">
                  {available}/{slot.max}
                </span>
                {canEdit && (
                  <span className="inline-flex gap-1 ml-auto cf-print-hide">
                    <Btn density="xs" ghost className="text-xs" disabled={busy || available === 0} onClick={() => adjust(lvl, 1)}>
                      {t('characterSheet.slots.use')}
                    </Btn>
                    <Btn density="xs" ghost className="text-xs" disabled={busy || slot.used === 0} onClick={() => adjust(lvl, -1)}>
                      {t('characterSheet.slots.restore')}
                    </Btn>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

/**
 * Issue #1642 — surfaces ONE adapter-declared special counted resource (5e inspiration or
 * PF2e hero points; `def` is whichever one `CharacterPage` found, or the section isn't
 * rendered at all). Deliberately mirrors `SpellSlotsCard`'s pip UI (issue #422's own
 * "togglable or counted resource" language) rather than inventing a second widget style —
 * for `defaultMax: 1` (inspiration) a single pip reads as a toggle; for `defaultMax: 3`
 * (hero points) it reads as a counted pool. Both are the SAME component, driven entirely by
 * `def.name` / `def.defaultMax` / `def.recharge` — no 5e- or PF2e-shaped branch anywhere in
 * here, so a third adapter that declares a similarly-shaped `special`-recharge resource
 * would render correctly with no code change.
 */
function AdapterResourceCard({
  character,
  canEdit,
  onChange,
  onError,
  def,
}: SheetCardProps & { def: AdapterResourceDef }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const announce = useAnnounce();

  const { max, available } = resourceAvailability(def, character);
  // Issue #2053 — display only. `def.name` itself keeps flowing to the server (see the
  // POST below) unchanged: the stored resource record is domain data, not presentation.
  const resourceLabel = adapterResourceLabel(t, def);

  // Issue #1944: the payload shape (first-touch creation vs. plain delta) now lives in
  // `specialResourceAdjustBody` — shared with the encounter screen's DM-award and
  // player-spend controls so the two surfaces cannot fork on what "spend"/"award" means.
  // `canAdjustSpecialResource` mirrors the SAME gating the button `disabled` props below use.
  async function adjust(direction: 'spend' | 'award') {
    if (busy || !canAdjustSpecialResource(def, character, direction)) return;
    setBusy(true);
    onError(null);
    try {
      await api.post(`${API}/characters/${character.id}/resources`, specialResourceAdjustBody(def, character, direction));
      onChange();
      announce(
        direction === 'spend'
          ? t('characters.resources.announceSpent', { name: resourceLabel })
          : t('characters.resources.announceRestored', { name: resourceLabel }),
      );
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characters.resources.updateError', { name: resourceLabel }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-2.5">
      <h3 id={`${characterSheetSectionId('resources')}-heading`} className="card-kicker mb-0">{resourceLabel}</h3>
      <div className="flex items-center gap-2.5 flex-wrap">
        <span
          className="tracking-[3px] text-[15px] leading-none"
          aria-label={t('characters.resources.available', { available, max, name: resourceLabel })}
        >
          {Array.from({ length: max }, (_, i) => (
            <span key={i} style={{ color: i < available ? 'var(--color-accent-300)' : 'var(--color-text-disabled)' }}>
              {i < available ? '●' : '○'}
            </span>
          ))}
        </span>
        <span className="text-[11px] text-secondary">{t('characters.resources.count', { available, max })}</span>
        {canEdit && (
          <span className="inline-flex gap-1 ml-auto cf-print-hide">
            <Btn density="xs" ghost className="text-xs" disabled={busy || !canAdjustSpecialResource(def, character, 'spend')} onClick={() => void adjust('spend')}>
              {t('characters.resources.spend')}
            </Btn>
            <Btn density="xs" ghost className="text-xs" disabled={busy || !canAdjustSpecialResource(def, character, 'award')} onClick={() => void adjust('award')}>
              {t('characters.resources.restore')}
            </Btn>
          </span>
        )}
      </div>
    </Card>
  );
}

function HpEditor({
  character,
  onChange,
  onError,
}: {
  character: Character;
  onChange: () => void;
  onError: (msg: string | null) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const announce = useAnnounce();

  async function applyDelta(delta: number) {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      await api.post(`${API}/characters/${character.id}/hp`, { delta });
      onChange();
      announce(hpDeltaLabel(t, character.name, delta, character.hpCurrent, character.hpMax));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characterSheet.hp.failed'));
    } finally {
      setBusy(false);
    }
  }

  async function fullHeal() {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      await api.post(`${API}/characters/${character.id}/hp`, { set: character.hpMax });
      onChange();
      announce(hpFullHealLabel(t, character.name, character.hpMax));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characterSheet.hp.fullFailed'));
    } finally {
      setBusy(false);
    }
  }

  function click(delta: number, e: MouseEvent) {
    void applyDelta(e.shiftKey ? delta * 5 : delta);
  }

  // Contextual HP labels (issue #448): announce character + current/max, not bare deltas.
  const { name, hpCurrent, hpMax } = character;
  return (
    // A 4-up grid with "Full heal" on its own row underneath, rather than one wrapping
    // flex row. The vitals rail is 16rem, so five 52px+ controls never fit a line: the
    // wrap landed 3 + 2, which reads as two unrelated groups. The grid keeps the four
    // deltas together at every rail width and lets them shrink instead of breaking.
    <div
      className="flex flex-col gap-2 cf-print-hide"
      role="group"
      aria-label={t('characterSheet.hp.for', { name })}
      data-testid="character-hp-editor"
    >
      <div className="grid grid-cols-4 gap-1.5">
        {/* No density prop (issue #1683 review): a fixed 44-tall HP-delta control
            cluster, sized to match its sibling "Full heal" button below (also no
            density, also inline minHeight: 44) — deliberately NOT dense. xs would
            be a no-op (inline style governs) and misleadingly suggest a 24px floor. */}
        {([-5, -1, 1, 5] as const).map((step) => (
          <Btn
            key={step}
            className=""
            dir="ltr"
            style={{ minWidth: 0, minHeight: 44, paddingInline: 0 }}
            disabled={busy}
            aria-label={hpDeltaLabel(t, name, step, hpCurrent, hpMax)}
            onClick={(e) => click(step, e)}
          >
            {step > 0 ? `+${step}` : `−${Math.abs(step)}`}
          </Btn>
        ))}
      </div>
      <Btn
        style={{ minHeight: 44 }}
        disabled={busy}
        aria-label={hpFullHealLabel(t, name, hpMax)}
        onClick={fullHeal}
      >
        {t('characterSheet.hp.full')}
      </Btn>
    </div>
  );
}

/**
 * Issue #1643 — the campaign's leveled condition track (5e Exhaustion, levels 1-6), shown
 * as a level with +/- controls rather than a plain add/remove chip (`ConditionsRow` below,
 * which drops this name from its own list once this renders — see its `excludeName` doc
 * comment). Only rendered at all when `findLeveledConditionTrack` found one for this
 * campaign's adapter — a system with none (PF2e) never reaches this component.
 */
function ConditionLevelRow({
  character,
  canEdit,
  onChange,
  onError,
  track,
}: SheetCardProps & { track: LeveledConditionTrack }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const announce = useAnnounce();
  const level = conditionLevel(track, character);
  // Issue #2053 — display only. `track.name` itself keeps flowing to the server (see
  // the POST below) unchanged: it identifies which stored track to adjust.
  const conditionLabel = adapterConditionLabel(t, track.name);

  async function adjust(delta: number) {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      await api.post(`${API}/characters/${character.id}/conditions/level`, { name: track.name, delta });
      onChange();
      announce(
        delta > 0
          ? t('characters.conditionLevel.announceRaised', { name: conditionLabel, level: level + delta })
          : t('characters.conditionLevel.announceLowered', { name: conditionLabel, level: level + delta }),
      );
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characters.conditionLevel.updateError', { name: conditionLabel }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-2.5 flex-wrap">
      <span className="text-[11px] text-secondary font-bold uppercase">{conditionLabel}</span>
      <span
        className="tracking-[3px] text-[15px] leading-none"
        aria-label={t('characters.conditionLevel.level', { level, max: track.max, name: conditionLabel })}
      >
        {Array.from({ length: track.max }, (_, i) => (
          <span key={i} style={{ color: i < level ? 'var(--color-accent-300)' : 'var(--color-text-disabled)' }}>
            {i < level ? '●' : '○'}
          </span>
        ))}
      </span>
      <span className="text-[11px] text-secondary">{t('characters.conditionLevel.count', { level, max: track.max })}</span>
      {canEdit && (
        <span className="inline-flex gap-1 ml-auto cf-print-hide">
          <Btn density="xs" ghost className="text-xs" disabled={busy || level === 0} onClick={() => void adjust(-1)}>
            {t('characters.conditionLevel.lower')}
          </Btn>
          <Btn density="xs" ghost className="text-xs" disabled={busy || level >= track.max} onClick={() => void adjust(1)}>
            {t('characters.conditionLevel.raise')}
          </Btn>
        </span>
      )}
    </div>
  );
}

function ConditionsRow({
  character,
  canEdit,
  onChange,
  onError,
  adapter,
  excludeName,
}: {
  character: Character;
  canEdit: boolean;
  onChange: () => void;
  onError: (msg: string | null) => void;
  adapter: RuleSystemAdapter;
  /**
   * Issue #1643: the campaign's leveled condition track's name (5e "Exhaustion"), if any —
   * it gets its OWN level widget (`ConditionLevelRow`) above this list, so it is dropped
   * from the plain add/remove chip row here to avoid showing it twice with two different,
   * disagreeing controls (a bare-name remove here would wipe the level with no warning).
   */
  excludeName?: string;
}) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const announce = useAnnounce();
  // Issue #854: IME confirm Enter must not add; Escape must not dismiss mid-composition.
  const compositionGateRef = useRef<ReturnType<typeof createCompositionSubmitGate> | null>(null);
  if (compositionGateRef.current === null) {
    compositionGateRef.current = createCompositionSubmitGate();
  }
  const compositionGate = compositionGateRef.current;

  async function applyCondition(name: string) {
    const v = name.trim();
    if (!v || busy) return;
    setBusy(true);
    onError(null);
    try {
      await api.post(`${API}/characters/${character.id}/conditions`, { add: [v] });
      setValue('');
      setAdding(false);
      onChange();
      announce(t('characterSheet.conditions.added', { name: adapterConditionLabel(t, v) }));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characterSheet.conditions.addFailed'));
    } finally {
      setBusy(false);
    }
  }

  const addCondition = () => applyCondition(value);

  async function removeCondition(cond: string) {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      await api.post(`${API}/characters/${character.id}/conditions`, { remove: [cond] });
      onChange();
      announce(t('characterSheet.conditions.removed', { name: adapterConditionLabel(t, cond) }));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characterSheet.conditions.removeFailed'));
    } finally {
      setBusy(false);
    }
  }

  const excludeKey = excludeName?.trim().toLowerCase();
  const visibleConditions = excludeKey ? character.conditions.filter((c) => c.trim().toLowerCase() !== excludeKey) : character.conditions;
  // Issue #1643 review (Codex): the leveled track (e.g. Exhaustion) is excluded from this
  // list because it has its own widget above, NOT because it isn't active — so when it's the
  // ONLY condition on the sheet, `visibleConditions` goes empty and this used to print "None
  // — feeling fine." directly under an active "Exhaustion 3", visibly contradicting itself.
  // Gate the empty state on whether the excluded track is ALSO inactive.
  const excludedTrackActive = excludeKey ? character.conditions.some((c) => c.trim().toLowerCase() === excludeKey) : false;

  // The first three of the adapter's conditions this character does not already have,
  // minus the leveled track (which owns its own widget above — offering a bare "+
  // Exhaustion" here would set it with no level).
  const applied = new Set(character.conditions.map((c) => c.trim().toLowerCase()));
  const quickAddConditions = adapter.conditions
    .filter((c) => !applied.has(c.trim().toLowerCase()) && c.trim().toLowerCase() !== excludeKey)
    .slice(0, 3);

  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      {visibleConditions.map((cond) => (
        <span key={cond} className="tag tag-outline" style={{ gap: 6 }}>
          {adapterConditionLabel(t, cond)}
          {canEdit && (
            <button
              type="button"
              className="cf-target-44 cf-print-hide"
              aria-label={t('characterSheet.conditions.remove', { name: adapterConditionLabel(t, cond) })}
              onClick={() => removeCondition(cond)}
              disabled={busy}
              style={{
                cursor: busy ? 'default' : 'pointer',
                opacity: 0.7,
                background: 'transparent',
                border: 0,
                padding: 0,
                font: 'inherit',
                color: 'inherit',
              }}
            >
              <UIIcon name="close" size="xs" />
            </button>
          )}
        </span>
      ))}
      {visibleConditions.length === 0 && !excludedTrackActive && (
        <span className="text-muted text-xs">{t('characterSheet.conditions.none')}</span>
      )}
      {canEdit &&
        (adding ? (
          <form
            className="inline-flex items-end gap-1 cf-print-hide"
            onSubmit={compositionSafeFormSubmit(compositionGate, () => {
              void addCondition();
            })}
          >
            <Field
              idPrefix={CHARACTER_CONDITION_PREFIX}
              name="name"
              label={t('characterSheet.conditions.field')}
              labelClassName="text-[10px] text-slate-300 font-bold uppercase tracking-wide"
              className="field !mb-0"
              autoFocus
              list="cf-condition-vocab"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={compositionSafeEscapeHandler(compositionGate, () => {
                setAdding(false);
                setValue('');
              })}
              {...compositionGate.inputProps}
              density="xs"
              help={t('characterSheet.conditions.fieldHelp')}
              placeholder={t('characterSheet.conditions.placeholder')}
              style={{ width: '7rem' }}
            />
            <datalist id="cf-condition-vocab">
              {adapter.conditions.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
            <button type="submit" disabled={busy || !value.trim()} className="cf-chip cf-chip-available">
              {t('characterSheet.add')}
            </button>
          </form>
        ) : (
          <>
            {/* One-tap quick-adds, as in the design's CONDITIONS card ("+ Poisoned
                + Prone + Stunned"). The adapter owns the vocabulary, so a non-5e system
                offers its own three; anything past them still goes through "+ add". */}
            {quickAddConditions.map((cond) => (
              <button
                key={cond}
                type="button"
                onClick={() => void applyCondition(cond)}
                disabled={busy}
                className="btn btn-ghost cf-density-xs cf-print-hide"
                aria-label={t('characterSheet.conditions.add', { name: adapterConditionLabel(t, cond) })}
                style={{ border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-md)' }}
              >
                + {adapterConditionLabel(t, cond)}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="btn btn-ghost cf-density-xs cf-print-hide"
              style={{ border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-md)' }}
            >
              {t('characterSheet.addShort')}
            </button>
          </>
        ))}
    </div>
  );
}

/**
 * Category config for {@link DamageDefenseRow} (issue #2156) — one row per `Character`
 * damage-defense array. Kept local rather than three separately-named label constants: unlike
 * `ConditionsRow` (one field, one vocabulary), all three rows share the SAME free-text-plus-
 * adapter-datalist shape and only differ in field name / copy, so a small config array reads
 * more directly than nine near-duplicate exports in formFieldLabels.ts.
 */
const DAMAGE_DEFENSE_FIELDS = ['resistances', 'vulnerabilities', 'immunities'] as const;

/**
 * Damage resistances/vulnerabilities/immunities editor (issue #2156), beside the CONDITIONS
 * chips above. `TargetDefenses` (the action resolver's own shape) was already applied to a
 * monster/NPC statblock; a player character had no way to author any of the three, so they
 * never fed the resolver for a character-kind combatant (see
 * `ActionResolverService.targetDefenses`, which now reads these fields when the combatant is
 * character-linked).
 *
 * Deliberately a bare `Card` (which itself renders a `<section>`), NOT wrapped in its own
 * outer `<section>` — same shape as `WeaponTrainingCard` sitting inside the Skills section
 * (#2151), and rendered as a second child of the CALLER's `<section id={...('conditions')}>`
 * rather than as a sibling `<section>` under `CharacterVitalsRail`'s own `space-y-4` column.
 * That is not just tidiness: `space-y-4`'s Tailwind selector is `:not(:last-child)`, a
 * purely structural DOM check that `display:none` does NOT exempt an element from — so an
 * extra top-level `<section>` sibling, even print-hidden, would still knock the PRECEDING
 * section out of being `:last-child` and give it an unwanted 16px `margin-block-end` in
 * print. Nesting here instead never changes `.cf-sheet-rail`'s direct-child count at all,
 * screen or print, hidden or shown — this broke `print-layout.spec.ts`'s
 * `character-sheet-print` golden by exactly 16px before this fix, verified by measurement.
 */
function DamageDefensesCard({
  character,
  canEdit,
  save,
  onError,
  adapter,
}: {
  character: Character;
  canEdit: boolean;
  save: SaveSheet;
  onError: (msg: string | null) => void;
  adapter: RuleSystemAdapter;
}) {
  const { t } = useTranslation();
  // Same "hide the whole card in print when empty" rule WeaponTrainingCard already applies
  // (#2151) — an on-screen "No resistances." placeholder is useful while editing, but a
  // printed sheet with nothing authored in any of the three categories should not grow a
  // "Damage defenses" section at all.
  const hasAny = character.resistances.length > 0 || character.vulnerabilities.length > 0 || character.immunities.length > 0;
  return (
    <Card className={`space-y-2.5${hasAny ? '' : ' cf-print-hide'}`} data-testid="character-damage-defenses">
      <h2 className="card-kicker mb-0">{t('characterSheet.defenses.title')}</h2>
      {DAMAGE_DEFENSE_FIELDS.map((field) => (
        <DamageDefenseRow
          key={field}
          character={character}
          canEdit={canEdit}
          save={save}
          onError={onError}
          adapter={adapter}
          field={field}
        />
      ))}
    </Card>
  );
}

function DamageDefenseRow({
  character,
  canEdit,
  save,
  onError,
  adapter,
  field,
}: {
  character: Character;
  canEdit: boolean;
  save: SaveSheet;
  onError: (msg: string | null) => void;
  adapter: RuleSystemAdapter;
  field: (typeof DAMAGE_DEFENSE_FIELDS)[number];
}) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const announce = useAnnounce();
  // Issue #854: IME confirm Enter must not add; Escape must not dismiss mid-composition.
  const compositionGateRef = useRef<ReturnType<typeof createCompositionSubmitGate> | null>(null);
  if (compositionGateRef.current === null) {
    compositionGateRef.current = createCompositionSubmitGate();
  }
  const compositionGate = compositionGateRef.current;

  const current = character[field];
  const idPrefix = `${CHARACTER_DEFENSE_PREFIX}-${field}`;

  // The server keeps the whole array as sent (same contract as saveProficiencies and
  // weaponProficiencies, see characters.service.ts), so `save` changes the newest one.
  // Returns whether the write was actually attempted AND succeeded, so a caller can gate its
  // announcement on that rather than merely on having clicked — a busy-skip (the `if (busy)
  // return` below) and a failed request (caught below, surfaced via onError) both need to
  // suppress the announcement the same way: an assistive-tech user told "removed"/"added"
  // when nothing actually changed is actively misinformed, worse than no announcement at all.
  async function patchDefenses(change: (types: string[]) => string[]): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    onError(null);
    try {
      await save((sheet) => ({ [field]: change(sheet[field]) }));
      return true;
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t(`characterSheet.defenses.${field}.failed`));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function addValue(name: string) {
    const v = name.trim();
    if (!v || busy) return;
    const has = (types: string[]) => types.some((c) => c.trim().toLowerCase() === v.toLowerCase());
    if (has(current)) {
      setValue('');
      setAdding(false);
      return;
    }
    const ok = await patchDefenses((types) => (has(types) ? types : [...types, v]));
    setValue('');
    setAdding(false);
    if (ok) announce(t(`characterSheet.defenses.${field}.added`, { type: v }));
  }

  async function removeValue(name: string) {
    const ok = await patchDefenses((types) => types.filter((c) => c !== name));
    if (ok) announce(t(`characterSheet.defenses.${field}.removed`, { type: name }));
  }

  return (
    <div
      className={`flex items-center gap-1.5 flex-wrap${current.length === 0 ? ' cf-print-hide' : ''}`}
      data-testid={`character-damage-defense-${field}`}
    >
      <span className="text-muted text-xs" style={{ minWidth: 92 }}>{t(`characterSheet.defenses.${field}.label`)}</span>
      {current.map((v) => (
        <span key={v} className="tag tag-outline" style={{ gap: 6 }}>
          {v}
          {canEdit && (
            <button
              type="button"
              className="cf-target-44 cf-print-hide"
              aria-label={t(`characterSheet.defenses.${field}.remove`, { type: v })}
              onClick={() => void removeValue(v)}
              disabled={busy}
              style={{
                cursor: busy ? 'default' : 'pointer',
                opacity: 0.7,
                background: 'transparent',
                border: 0,
                padding: 0,
                font: 'inherit',
                color: 'inherit',
              }}
            >
              <UIIcon name="close" size="xs" />
            </button>
          )}
        </span>
      ))}
      {current.length === 0 && <span className="text-muted text-xs">{t(`characterSheet.defenses.${field}.empty`)}</span>}
      {canEdit &&
        (adding ? (
          <form
            className="inline-flex items-end gap-1 cf-print-hide"
            onSubmit={compositionSafeFormSubmit(compositionGate, () => {
              void addValue(value);
            })}
          >
            <Field
              idPrefix={idPrefix}
              name="name"
              label={t('characterSheet.defenses.type')}
              labelClassName="text-[10px] text-slate-300 font-bold uppercase tracking-wide"
              className="field !mb-0"
              autoFocus
              list={`${idPrefix}-vocab`}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={compositionSafeEscapeHandler(compositionGate, () => {
                setAdding(false);
                setValue('');
              })}
              {...compositionGate.inputProps}
              density="xs"
              help={t(`characterSheet.defenses.${field}.help`)}
              placeholder={t('characterSheet.defenses.placeholder')}
              maxLength={24}
              style={{ width: '7rem' }}
            />
            {adapter.damageTypes && adapter.damageTypes.length > 0 && (
              <datalist id={`${idPrefix}-vocab`}>
                {adapter.damageTypes.map((type) => (
                  <option key={type} value={type} />
                ))}
              </datalist>
            )}
            <button type="submit" disabled={busy || !value.trim()} className="cf-chip cf-chip-available">
              {t('characterSheet.add')}
            </button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="btn btn-ghost cf-density-xs cf-print-hide"
            aria-label={t(`characterSheet.defenses.${field}.add`)}
            style={{ border: '1px dashed var(--color-divider)', borderRadius: 'var(--radius-md)' }}
          >
            {t('characterSheet.addShort')}
          </button>
        ))}
    </div>
  );
}

/**
 * Editing one long text of the sheet. When someone else changed it in the meantime, their text is
 * shown beside the own one, and only the next save replaces it.
 */
function useSheetText({ character, field, label, save, onError, saved, failed }: {
  character: Character;
  field: 'notes' | 'dmSecret';
  label: string;
  save: SaveSheet;
  onError: (msg: string | null) => void;
  saved: string;
  failed: string;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [base, setBase] = useState('');
  const [conflict, setConflict] = useState<{ base: string; theirs: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const announce = useAnnounce();

  function start() {
    setText(character[field]);
    setBase(character[field]);
    setConflict(null);
    setEditing(true);
  }

  async function submit() {
    setSaving(true);
    onError(null);
    try {
      await save((sheet) => {
        if (sheet[field] !== base && sheet[field] !== text) throw new ChangedElsewhereError(sheet);
        return { [field]: text };
      });
      setEditing(false);
      announce(saved);
    } catch (err) {
      if (err instanceof ChangedElsewhereError) {
        setConflict({ base, theirs: err.sheet[field] });
        setBase(err.sheet[field]);
      } else {
        onError(err instanceof ApiError ? err.message : failed);
      }
    } finally {
      setSaving(false);
    }
  }

  const conflictNote = conflict && (
    <StaleWriteConflict
      base={{ text: conflict.base }}
      mine={{ text }}
      theirs={{ text: conflict.theirs }}
      fields={[{ key: 'text', label, merge: true }]}
      onResolve={(_key, value) => setText(value)}
      onReloadAll={() => { setText(conflict.theirs); setConflict(null); }}
    />
  );
  return { editing, text, setText, saving, start, cancel: () => setEditing(false), submit, conflictNote };
}

function StoryBody({
  character,
  canEdit,
  save,
  onError,
}: {
  character: Character;
  canEdit: boolean;
  save: SaveSheet;
  onError: (msg: string | null) => void;
}) {
  const { t } = useTranslation();
  const { editing, text: notes, setText: setNotes, saving, start, cancel, submit, conflictNote } = useSheetText({
    character,
    field: 'notes',
    label: t('characterSheet.story.title'),
    save,
    onError,
    saved: t('characterSheet.story.saved'),
    failed: t('characterSheet.story.failed'),
  });

  if (editing) {
    return (
      <>
        <div className="space-y-2 cf-print-editor" data-testid="character-story-edit">
          {conflictNote}
          <Field
            idPrefix={CHARACTER_STORY_PREFIX}
            name="notes"
            as="textarea"
            label={t('characterSheet.story.title')}
            labelClassName="text-[10px] text-slate-300 font-bold uppercase tracking-wide"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={t('characterSheet.story.placeholder')}
            help={t('characterSheet.story.help')}
            minHeight={140}
            optional
          />
          <div className="flex gap-2 justify-end">
            <Btn density="xs" ghost className="text-xs" onClick={cancel} disabled={saving}>
              {t('common.cancel')}
            </Btn>
            <Btn density="xs" className="text-xs" onClick={() => void submit()} disabled={saving}>
              {saving ? t('common.saving') : t('common.save')}
            </Btn>
          </div>
        </div>
        <div className="space-y-2 cf-print-only">
          {notes.trim() ? (
            <Markdown>{notes}</Markdown>
          ) : (
            <p className="text-sm text-secondary italic">{t('characterSheet.story.empty')}</p>
          )}
        </div>
      </>
    );
  }

  return (
    <div className="space-y-2">
      {character.notes ? (
        <Markdown>{character.notes}</Markdown>
      ) : (
        <p className="text-sm text-secondary italic">{t('characterSheet.story.empty')}</p>
      )}
      {canEdit && (
        <Btn density="xs"
          ghost
          className="text-xs cf-print-hide"
          onClick={start}
        >
          {t('characterSheet.story.edit')}
        </Btn>
      )}
    </div>
  );
}

/**
 * DM-only secret notes (a secret curse, a hidden true identity…) — mirrors the
 * QuestPage DM panel. Server strips `dmSecret` for non-DM reads and ignores
 * non-DM writes, so this card renders for the DM only; the owning player never
 * sees it even though they can edit the rest of the sheet.
 */
function DmSecretCard({
  character,
  save,
  onError,
}: {
  character: Character;
  save: SaveSheet;
  onError: (msg: string | null) => void;
}) {
  const { t } = useTranslation();
  const { editing, text: draft, setText: setDraft, saving, start, cancel, submit, conflictNote } = useSheetText({
    character,
    field: 'dmSecret',
    label: t('quests.dmOnly'),
    save,
    onError,
    saved: t('characterSheet.secret.saved'),
    failed: t('characterSheet.secret.failed'),
  });

  if (!character.dmSecret && !editing) {
    return (
      <button
        onClick={start}
        className="text-xs text-secondary hover:text-[var(--color-neutral-300)] text-left"
      >
        {t('characterSheet.secret.add')}
      </button>
    );
  }

  return (
    <div
      className="card"
      style={{
        border: '1px solid var(--color-accent-700)',
        background: 'color-mix(in srgb, var(--color-accent) 5%, var(--color-surface))',
      }}
    >
      <h3 id={`${characterSheetSectionId('dm-secret')}-heading`} className="card-kicker">{t('quests.dmOnly')}</h3>
      {editing ? (
        <div className="space-y-2">
          {conflictNote}
          <TextArea style={{ minHeight: 100 }} value={draft} onChange={(e) => setDraft(e.target.value)} />
          <div className="flex gap-2 justify-end">
            <Btn density="xs" ghost onClick={cancel} className="text-xs">
              {t('common.cancel')}
            </Btn>
            <Btn density="xs" onClick={() => void submit()} disabled={saving} className="text-xs">
              {saving ? t('common.saving') : t('common.save')}
            </Btn>
          </div>
        </div>
      ) : (
        <div className="flex items-start justify-between gap-3">
          <p style={{ margin: 0, fontSize: 13.5, color: 'var(--color-accent-200)', whiteSpace: 'pre-wrap' }}>{character.dmSecret}</p>
          <button
            onClick={start}
            className="text-[10px] text-secondary hover:text-[var(--color-neutral-300)] shrink-0"
          >
            {t('characterSheet.story.edit')}
          </button>
        </div>
      )}
    </div>
  );
}

function RestControls({
  character,
  onChange,
  onError,
  adapter,
}: {
  character: Character;
  onChange: () => void;
  onError: (msg: string | null) => void;
  adapter: RuleSystemAdapter;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const announce = useAnnounce();
  const options = restOptionsForAdapter(adapter);

  async function takeRest(type: 'stamina' | 'night' | 'short' | 'long') {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      await api.post(`${API}/characters/${character.id}/rest`, { type });
      onChange();
      const label = options.find((opt) => opt.type === type)?.label;
      if (label) announce(t('characterSheet.rest.done', { rest: label }));
    } catch (err) {
      onError(err instanceof ApiError ? err.message : t('characterSheet.rest.failed'));
    } finally {
      setBusy(false);
    }
  }

  if (options.length === 0) return null;

  return (
    <div className="flex gap-2 items-center flex-wrap pt-1 cf-print-hide" data-testid="rest-controls">
      {options.map((opt) => {
        const isDisabled = busy || (opt.type === 'stamina' && character.rpCurrent < 1);
        return (
          <Btn
            key={opt.type}
            density="xs"
            ghost
            className="text-xs"
            disabled={isDisabled}
            onClick={() => void takeRest(opt.type)}
            title={opt.description ?? opt.label}
          >
            {opt.label}
          </Btn>
        );
      })}
    </div>
  );
}

/**
 * The stable public URL pattern for a D&D Beyond character sheet. The importer
 * (issue #18) resolves a numeric id from this URL or a bare id and reads the
 * public character-service JSON once; this is a one-time import, not a live
 * link. We only render the link for an id that looks like a bare DDB character
 * id (digits) so we never fabricate a URL from a malformed/garbage `ddbId`.
 */
const DDB_CHARACTER_URL = (id: string) => `https://www.dndbeyond.com/characters/${id}`;

/**
 * D&D Beyond provenance row (issue #720). The schema persists `ddbId` on
 * import, but the sheet previously always said "Not linked — soon" — misleading
 * for imported characters (they ARE linked) and vague for manual ones. This row
 * now reflects the actual provenance honestly:
 *
 *  - `ddbId` present → "Imported from D&D Beyond", a copyable source id, and a
 *    link to the public DDB sheet. Explicit that this was a one-time import, not
 *    live synchronization — the app does not re-fetch or push changes.
 *  - `ddbId` absent → "Created manually" with accurate guidance (import from a
 *    public DDB sheet on the party page), never "soon".
 *
 * Only owners/DMs (canEdit) see the copy action; viewers still see the provenance
 * label so they know where the sheet came from, but not the copy affordance.
 */
function DdbProvenanceRow({ ddbId, canEdit }: { ddbId: string | null; canEdit: boolean }) {
  const { t } = useTranslation();
  // Stable DOM id for failure-recovery selection (must be above early return).
  const sourceIdEl = useId();

  // Manual character (no ddbId) — honest guidance, no "soon" hand-wave.
  if (!ddbId) {
    return (
      // `flex-wrap` + a non-wrapping label: this card sits in the sheet's narrow right
      // rail, where `justify-between` alone broke the label itself onto two lines
      // ("D&D" / "Beyond") with the value crowding it.
      <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
        <span className="text-muted shrink-0 whitespace-nowrap">D&amp;D Beyond</span>
        <span className="text-right text-secondary">
          {t('characterSheet.ddb.manual')}
          {canEdit && (
            <span className="block text-[11px] text-secondary cf-print-hide">
              {t('characterSheet.ddb.manualHelp')}
            </span>
          )}
        </span>
      </div>
    );
  }

  // Capture the narrowed non-null id so nested JSX keeps the `string` type
  // (TS does not carry early-return narrowing into nested scopes reliably).
  const sourceId = ddbId;
  const isBareId = /^\d+$/.test(sourceId);

  return (
    <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5">
      <span className="text-muted shrink-0 whitespace-nowrap">D&amp;D Beyond</span>
      <span className="text-right min-w-0">
        <span className="block">{t('characterSheet.ddb.imported')}</span>
        <span className="block text-[11px] text-secondary">
          {t('characterSheet.ddb.once')}{' '}
          {/* Selectable target must contain exactly `text` (raw id) — not a
              prefixed label — so manual recovery after a clipboard failure
              copies the same payload as writeText. */}
          <span title={t('characterSheet.ddb.idTitle')}>
            {t('characterSheet.ddb.id')}{' '} <span id={sourceIdEl}>{sourceId}</span>
          </span>
          {isBareId && (
            <>
              {' '}
              <a
                href={DDB_CHARACTER_URL(sourceId)}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="underline hover:text-[var(--color-neutral-300)]"
              >
                {t('characterSheet.ddb.source')}
              </a>
            </>
          )}
          {canEdit && (
            <CopyControl
              text={sourceId}
              selectTargetId={sourceIdEl}
              label={t('characterSheet.ddb.copy')}
              title={t('characterSheet.ddb.copyTitle')}
              showFailureMessage={false}
              unstyled
              className="underline hover:text-[var(--color-neutral-300)] ml-1 cf-print-hide"
              style={{ background: 'transparent', border: 0, padding: 0, font: 'inherit', cursor: 'pointer' }}
              successAnnouncement={t('characterSheet.ddb.copied')}
              failureAnnouncement={t('characterSheet.ddb.copyFailed')}
            />
          )}
        </span>
      </span>
    </div>
  );
}
