import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { AoeTemplate, Combatant, EncounterWithCombatants, GeneratedMapResult, GenerateMapParams, MapObjectCreate, MapObjectUpdate, MapPing, TokenSize, TurnWorkspace } from '@campfire/schema';
import { useAuth } from '../../app/auth';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { useCampaign } from '../../app/CampaignContext';
import { useAnnounce } from '../../components/Announcer';
import { type MapReplaceAlignment } from '../../components/MapReplaceDialog';
import { EmptyState } from '../../components/ui';
import { api, API, ApiError } from '../../lib/api';
import { newOperationId } from '../../lib/keyedMutation';
import { invalidateEncounter, queryKeys } from '../../lib/query';
import type { ActionErrorState } from './encounterActionError';
import { BattleMap, type BattleMapProps, type EncounterGridPatch } from './map/BattleMap';
import { useMapObjectsApi, type MapObjectPlacementArm } from './mapObjectsApi';
import { pingIdentityColor } from './tokenIdentity';
import type { useEncounterPatchQueue } from './useEncounterPatchQueue';
import type { useMapPings } from './useMapPings';

type PatchQueue = ReturnType<typeof useEncounterPatchQueue>;
type MapPings = ReturnType<typeof useMapPings>;

/**
 * The map area of the fight page: the map with everything that a person can do on it. What the
 * page needs elsewhere too (whose turn it is, the chosen targets, the badges for hit points, the
 * queue of changes to the fight) comes from the page.
 */
export function FightMap({
  encounter,
  campaignId,
  turnWorkspace,
  riskyBlocked,
  canEditCombatant,
  patchCombatant,
  patchCombatantTurnState,
  queueEncounterPatch,
  encounterPatchSaving,
  battleMapPendingFog,
  setEncounterFog,
  pings,
  dismissPing,
  mapObjectPlacementArm,
  onMapObjectPlacementArmChange,
  aoeDeclarerNames,
  hpFeedbackByCombatant,
  battleMapTargeting,
  actionImpactTargetIds,
  dismissTokenUndoNonce,
  dismissRecoveryUndosForTokenBatch,
  onAoeHitLayoutChange,
  setActionError,
  surfaceActionError,
  reportError,
}: {
  encounter: EncounterWithCombatants;
  campaignId: number;
  turnWorkspace: TurnWorkspace | undefined;
  /** True while the page is not live, so nothing new may be declared. */
  riskyBlocked: boolean;
  canEditCombatant: (combatant: Combatant) => boolean;
  patchCombatant: (encounterId: number, combatantId: number, patch: Record<string, unknown>) => void;
  patchCombatantTurnState: (combatantId: number, patch: Record<string, unknown>) => void;
  /** Shared with the "Set pieces" panel, which chooses what the next press on the map places. */
  mapObjectPlacementArm: MapObjectPlacementArm | null;
  onMapObjectPlacementArmChange: (arm: MapObjectPlacementArm | null) => void;
  aoeDeclarerNames: ReadonlyMap<string, string>;
  hpFeedbackByCombatant: BattleMapProps['hpFeedbackByCombatant'];
  battleMapTargeting: BattleMapProps['targeting'];
  actionImpactTargetIds: readonly number[];
  /** Goes up when a newer undo is offered: only the newest one stays. */
  dismissTokenUndoNonce: number;
  dismissRecoveryUndosForTokenBatch: () => boolean;
  /** The page uses the layout to find who is in an area when damage is applied. */
  onAoeHitLayoutChange: BattleMapProps['onAoeHitLayoutChange'];
  setActionError: (error: ActionErrorState) => void;
  surfaceActionError: (message: string | null) => void;
  reportError: (error: unknown) => void;
} & Pick<PatchQueue, 'queueEncounterPatch' | 'encounterPatchSaving' | 'battleMapPendingFog' | 'setEncounterFog'>
  & Pick<MapPings, 'pings' | 'dismissPing'>) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const queryClient = useQueryClient();
  const { me } = useAuth();
  const { isDm, canDmWrite, canPlayerWrite } = useCampaignAccess();
  const campaign = useCampaign(campaignId);
  const eid = encounter.id;
  const myUserId = me?.user.id;
  const canEditEncounter = canDmWrite && encounter.status !== 'ended';
  // Post-attach map-setup guidance (issue #409) — shown right after a generated map is
  // attached, dismissible, and reset when navigating to a different encounter.
  const [showMapGuidance, setShowMapGuidance] = useState(false);
  useEffect(() => {
    setShowMapGuidance(false);
  }, [eid]);

  // Issue #1917: hoisted out of BattleMap's `onMoveFt` JSX prop.
  const handleMoveFt = useCallback(
    (combatantId: number, moveFt: number) => patchCombatantTurnState(combatantId, { moveFt }),
    [patchCombatantTurnState],
  );

  const setEncounterMap = useCallback(
    (attachmentId: number | null, alignment: MapReplaceAlignment = 'preserve') =>
      queueEncounterPatch({ mapAttachmentId: attachmentId, mapAlignment: alignment }),
    [queueEncounterPatch],
  );
  // Issue #1917: hoisted out of BattleMap's `onImportMap`/`onDismissGuidance` JSX props —
  // both were freshly bound arrows every render, defeating BattleMap's new React.memo.
  const handleImportMap = useCallback(
    (id: number) => {
      setEncounterMap(id);
      setShowMapGuidance(true);
      announce('Map imported. Check the grid, set fog, then place tokens.');
    },
    [setEncounterMap, announce],
  );
  const handleDismissMapGuidance = useCallback(() => setShowMapGuidance(false), []);
  // Grid config (issue #40, phase 2) — any subset of gridSize/gridScale/gridUnit/gridSnap.
  const setEncounterGrid = useCallback((patch: EncounterGridPatch) => queueEncounterPatch(patch), [queueEncounterPatch]);
  // Shared AoE templates (issue #238) — replace the whole template list (DM only, server-enforced).
  const setEncounterAoe = useCallback((aoe: AoeTemplate[]) => queueEncounterPatch({ aoe }), [queueEncounterPatch]);
  // Player declarations use scoped routes so the server, not the browser, owns
  // declarer attribution and per-template authorization (#1913).
  const declareAoeTemplate = useCallback(async (template: Omit<AoeTemplate, 'declaredByUserId'>) => {
    setActionError(null);
    await api.post(`${API}/encounters/${eid}/aoe-templates`, template);
    invalidateEncounter(queryClient, eid);
  }, [eid, queryClient, setActionError]);
  const updateAoeTemplate = useCallback(async (templateId: string, patch: Partial<Omit<AoeTemplate, 'id' | 'declaredByUserId'>>) => {
    setActionError(null);
    queryClient.setQueryData<EncounterWithCombatants>(queryKeys.encounter(eid), (current) =>
      current
        ? { ...current, aoe: current.aoe.map((template) => (template.id === templateId ? { ...template, ...patch } : template)) }
        : current,
    );
    try {
      await api.patch(`${API}/encounters/${eid}/aoe-templates/${encodeURIComponent(templateId)}`, patch);
    } catch (error) {
      // A refetch is a rollback that does not clobber a later local nudge that
      // may already have updated the same cache entry.
      invalidateEncounter(queryClient, eid);
      throw error;
    }
    invalidateEncounter(queryClient, eid);
  }, [eid, queryClient, setActionError]);
  const removeAoeTemplate = useCallback(async (templateId: string) => {
    setActionError(null);
    await api.delete(`${API}/encounters/${eid}/aoe-templates/${encodeURIComponent(templateId)}`);
    invalidateEncounter(queryClient, eid);
  }, [eid, queryClient, setActionError]);
  const clearPlayerAoeTemplates = useCallback(async () => {
    const playerTemplates = (encounter?.aoe ?? []).filter((template) => template.declaredByUserId != null);
    if (playerTemplates.length === 0) return;
    setActionError(null);
    const results = await Promise.allSettled(playerTemplates.map((template) => api.delete(`${API}/encounters/${eid}/aoe-templates/${encodeURIComponent(template.id)}`)));
    invalidateEncounter(queryClient, eid);
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }, [eid, encounter?.aoe, queryClient, setActionError]);

  // Issue #1917: `BattleMap`'s `onDeclareAoe`/`onUpdateAoe`/`onRemoveAoe`/`onClearPlayerAoe`
  // props each wrapped an already-stable mutator (above) in a fresh inline arrow at the JSX
  // call site — hoisted here so BattleMap's React.memo boundary sees stable references.
  const handleDeclareAoe = useCallback(
    (template: Omit<AoeTemplate, 'declaredByUserId'>) => {
      void declareAoeTemplate(template).catch(reportError);
    },
    [declareAoeTemplate, reportError],
  );
  const handleUpdateAoe = useCallback(
    async (templateId: string, patch: Partial<Omit<AoeTemplate, 'id' | 'declaredByUserId'>>) => {
      try {
        await updateAoeTemplate(templateId, patch);
      } catch (error) {
        reportError(error);
        throw error;
      }
    },
    [updateAoeTemplate, reportError],
  );
  const handleRemoveAoe = useCallback(
    (templateId: string) => {
      void removeAoeTemplate(templateId).catch(reportError);
    },
    [removeAoeTemplate, reportError],
  );
  const handleClearPlayerAoe = useCallback(() => {
    void clearPlayerAoeTemplates().catch(reportError);
  }, [clearPlayerAoeTemplates, reportError]);

  // Issue #2175: map-object canvas interactions (click-to-place / drag / resize). The same
  // scoped `/encounters/:id/map-objects` endpoints the "Set pieces" panel uses, centralized in
  // `useMapObjectsApi` and threaded to BattleMap as stable callbacks beside the AoE ones above.
  // `mapObjectPlacementArm` is the shared click-to-place arming state between the panel (arms
  // with the chosen icon) and BattleMap (consumes the next map press and clears the arm).
  const mapObjectsApi = useMapObjectsApi(eid);
  const handlePlaceMapObject = useCallback(
    (create: MapObjectCreate) => {
      onMapObjectPlacementArmChange(null);
      void mapObjectsApi.place(create).catch(reportError);
    },
    [mapObjectsApi, onMapObjectPlacementArmChange, reportError],
  );
  const handleUpdateMapObject = useCallback(
    (objectId: string, patch: MapObjectUpdate) => {
      void mapObjectsApi.update(objectId, patch).catch(reportError);
    },
    [mapObjectsApi, reportError],
  );

  // First-party map-generation wizard (issue #409). "Use this map" replays the previewed
  // seed through POST /encounters/:id/generate-map, which ATOMICALLY generates the map,
  // saves it hidden (never on the player Handouts card), sets it as the encounter's battle
  // map, and aligns the VTT grid/scale — all server-side, in one call. We then refresh and
  // guide the DM through grid check → fog → token placement.
  const generateAndAttachMap = useCallback(
    async (params: GenerateMapParams) => {
      setActionError(null);
      await api.post<GeneratedMapResult>(`${API}/encounters/${eid}/generate-map`, params);
      invalidateEncounter(queryClient, eid);
      setShowMapGuidance(true);
      announce('Generated map attached. Check the grid, set fog, then place tokens.');
    },
    [eid, queryClient, announce, setActionError],
  );

  // Transient battle-map ping (issue #238). Fire-and-forget POST; the server broadcasts an
  // `encounter.ping` SSE signal that every client — including this one — renders and fades, so
  // there's no optimistic local echo to manage. Any writing member may ping (a live gesture).
  const pingMap = useMutation({
    mutationFn: (ping: MapPing) => api.post(`${API}/encounters/${eid}/ping`, ping),
    onError: reportError,
  });
  // Issue #1937: color carries per-user identity (not per-combatant — the same person
  // keeps the same ping color across every combatant they might be playing). label is
  // set only when the caller chose an intent from the long-press/right-click menu; a
  // plain tap keeps sending null, byte-identical to before this issue. senderId/senderName
  // stay null — the server stamps the authenticated caller's identity (issue #869/#1636).
  // Issue #1917: hoisted from an inline JSX arrow into a stable useCallback — BattleMap is
  // now React.memo-wrapped, so a fresh function identity here on every render would defeat it.
  const sendPing = useCallback(
    (x: number, y: number, label: string | null = null) =>
      pingMap.mutate({ x, y, color: pingIdentityColor(String(myUserId ?? '')), label, senderId: null, senderName: null } as unknown as MapPing),
    [pingMap, myUserId],
  );

  // Move a combatant's token on the battle map. The server clamps to 0–100 and gates on
  // role (DM moves any; a player only their own character's token).
  const moveToken = useCallback(
    (combatantId: number, x: number, y: number) => patchCombatant(eid, combatantId, { tokenX: x, tokenY: y }),
    [patchCombatant, eid],
  );
  const tokenUndoKeys = useRef(new Map<string, string>());
  const tokenBatchApplyIntents = useRef(new Map<string, { previewToken: string; idempotencyKey: string }>());
  // Batch map changes deliberately use the preview/apply protocol rather than a loop of
  // individual PATCHes: either every token lands or the roster remains unchanged.
  const batchMoveTokens = useCallback(async (placements: Array<{ combatantId: number; x: number; y: number }>, mapAspect: number) => {
    const intentKey = JSON.stringify({ placements, mapAspect });
    let intent = tokenBatchApplyIntents.current.get(intentKey);
    if (!intent) {
      const preview = await api.post<{ previewToken: string }>(`${API}/encounters/${eid}/token-batches/preview`, { placements, mapAspect });
      intent = { previewToken: preview.previewToken, idempotencyKey: newOperationId() };
      tokenBatchApplyIntents.current.set(intentKey, intent);
    }
    try {
      const applied = await api.post<{ undoToken: string }>(`${API}/encounters/${eid}/token-batches/apply`, {
        previewToken: intent.previewToken,
        idempotencyKey: intent.idempotencyKey,
      });
      tokenBatchApplyIntents.current.delete(intentKey);
      await invalidateEncounter(queryClient, eid);
      return applied;
    } catch (err) {
      // A definitive 4xx means the preview is stale; drop the intent so the next
      // attempt creates a fresh preview. Keep it for ambiguous network failures.
      if (err instanceof ApiError) tokenBatchApplyIntents.current.delete(intentKey);
      throw err;
    }
  }, [eid, queryClient]);
  const undoTokenBatch = useCallback(async (undoToken: string) => {
    const idempotencyKey = tokenUndoKeys.current.get(undoToken) ?? newOperationId();
    tokenUndoKeys.current.set(undoToken, idempotencyKey);
    await api.post(`${API}/encounters/${eid}/token-batches/undo`, { undoToken, idempotencyKey });
    tokenUndoKeys.current.delete(undoToken);
    await invalidateEncounter(queryClient, eid);
  }, [eid, queryClient]);
  // Unplace a token (issue #271): clear its position back to null so it returns to the
  // "Unplaced" tray WITHOUT deleting the combatant (its HP/conditions/initiative survive).
  // An explicit null is required — `undefined` would be a no-op patch server-side.
  const unplaceToken = useCallback(
    (combatantId: number) => patchCombatant(eid, combatantId, { tokenX: null, tokenY: null }),
    [patchCombatant, eid],
  );
  // Token size category (issue #40, phase 2) — DM-only, server-enforced.
  const setTokenSize = useCallback(
    (combatantId: number, size: TokenSize) => patchCombatant(eid, combatantId, { tokenSize: size }),
    [patchCombatant, eid],
  );

  return (isDm || encounter.mapAttachmentId != null) ? (
    <BattleMap
      layout="vtt"
      encounter={encounter}
      campaignId={campaignId}
      isDm={isDm}
      viewerUserId={myUserId != null ? String(myUserId) : null}
      canDmWrite={canEditEncounter}
      busy={encounterPatchSaving}
      canMoveToken={canEditCombatant}
      colorVisionAssist={me?.user.colorVisionAssist ?? false}
      onSetMap={setEncounterMap}
      onMoveToken={moveToken}
      currentTurnCombatantId={encounter.status === 'running' ? turnWorkspace?.current?.combatantId ?? null : null}
      currentTurnMovementMaxFt={turnWorkspace?.movement?.maxFt ?? null}
      onMoveFt={handleMoveFt}
      onBatchTokens={batchMoveTokens}
      onUndoTokenBatch={undoTokenBatch}
      dismissTokenUndoNonce={dismissTokenUndoNonce}
      onBeginTokenBatchUndo={dismissRecoveryUndosForTokenBatch}
      onUnplaceToken={unplaceToken}
      onSetTokenSize={setTokenSize}
      onSetGrid={setEncounterGrid}
      onSetFog={setEncounterFog}
      pendingFog={battleMapPendingFog}
      onSetAoe={setEncounterAoe}
      aoeDeclarerNames={aoeDeclarerNames}
      canDeclareAoe={!riskyBlocked && encounter.status !== 'ended' && (canDmWrite || canPlayerWrite)}
      onDeclareAoe={handleDeclareAoe}
      onUpdateAoe={handleUpdateAoe}
      onRemoveAoe={handleRemoveAoe}
      onClearPlayerAoe={canEditEncounter ? handleClearPlayerAoe : undefined}
      onPlaceMapObject={canEditEncounter ? handlePlaceMapObject : undefined}
      onUpdateMapObject={canEditEncounter ? handleUpdateMapObject : undefined}
      mapObjectPlacementArm={canEditEncounter ? mapObjectPlacementArm : null}
      onMapObjectPlacementArmChange={canEditEncounter ? onMapObjectPlacementArmChange : undefined}
      hpFeedbackByCombatant={hpFeedbackByCombatant}
      onGenerateMap={canEditEncounter ? generateAndAttachMap : undefined}
      onImportMap={canEditEncounter ? handleImportMap : undefined}
      showGuidance={showMapGuidance}
      onDismissGuidance={handleDismissMapGuidance}
      onPing={sendPing}
      pings={pings}
      onDismissPing={dismissPing}
      onError={surfaceActionError}
      onAoeHitLayoutChange={onAoeHitLayoutChange}
      ruleSystem={campaign?.ruleSystem ?? null}
      customMechanicsProfile={campaign?.customMechanicsProfile}
      targeting={battleMapTargeting}
      impactTargetIds={actionImpactTargetIds}
    />
  ) : (
    <div className="cf-vtt-canvas-empty">
      <EmptyState
        icon="treasure-map"
        title={t('encounters.vtt.noMapTitle')}
        hint={t('encounters.vtt.noMapHint')}
      />
    </div>
  );
}
