import { useTranslation } from 'react-i18next';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Link } from 'react-router-dom';
import { ListDetailLink } from '../../components/ListDetailLink';
import type { Attachment, Campaign, GenerateMapParams, GeneratedMapResult, Location } from '@campfire/schema';
import { api, API, ApiError } from '../../lib/api';
import { useCampaignAccess } from '../../app/CampaignAccessContext';
import { Card, ErrorNote } from '../../components/ui';
import { ImageUpload, MapUploadButton, attachmentFileUrl, attachmentSrcSet, uploadAttachment } from '../../components/ImageUpload';
import { MapReplaceDialog, type MapReplaceAlignment } from '../../components/MapReplaceDialog';
import { useAttachmentDerivatives } from '../../components/useAttachmentDerivatives';
import { GetAMapPanel } from '../../components/GetAMapPanel';
import { MapPurposePreview } from '../../components/mapOnboarding';
import { clampPercentInt } from './mapPercent';

export { clampPercentInt };

const VIEW_W = 500;
const VIEW_H = 260;

type MapPoint = { x: number; y: number };
/** Owning pointer for an in-flight pin drag (#808). Commit only from a matching pointerup. */
type ActivePinDrag = {
  pointerId: number;
  captureTarget: Element;
  locationId: number;
  point: MapPoint | null;
};

// Status tones follow the app's existing chip convention (see cf-chip-* in index.css):
// accent for "current" (matches the legend dot below), the emerald success family for
// "explored" (same #10b981/#34d399 pairing as cf-chip-completed), and the neutral ramp
// for "unexplored" — no bare Tailwind slate/amber hexes.
const STATUS_COLOR: Record<Location['status'], string> = {
  current: 'var(--color-accent)',
  explored: '#10b981',
  unexplored: 'var(--color-neutral-500)',
};
const STATUS_TEXT_COLOR: Record<Location['status'], string> = {
  current: 'var(--color-accent-300)',
  explored: '#34d399',
  unexplored: 'var(--color-neutral-400)',
};
// Status glyphs pair with color so pins read color+text, not color-only (matches the
// suffix already used in the no-map SVG view below).
const STATUS_GLYPH: Record<Location['status'], string> = {
  current: '●',
  explored: '✓',
  unexplored: '?',
};

export function RegionMap({
  campaignId,
  campaign,
  locations,
  onChange,
  onHome = false,
}: {
  campaignId: number;
  campaign: Campaign;
  locations: Location[];
  onChange: () => void;
  /** Home links to the Locations page for a first map; the ways to get one are there. */
  onHome?: boolean;
}) {
  const { t } = useTranslation();
  const { canDmWrite } = useCampaignAccess();
  const pinned = locations.filter((l) => l.mapX != null && l.mapY != null);
  const unpinned = locations.filter((l) => l.mapX == null || l.mapY == null);

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [retryPending, setRetryPending] = useState(false);
  // Mirrors retryActionRef for render — hide Retry when there is nothing to replay.
  const [canRetry, setCanRetry] = useState(false);
  const [draggingId, setDraggingId] = useState<number | null>(null);
  const [dragPos, setDragPos] = useState<MapPoint | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const activeDragRef = useRef<ActivePinDrag | null>(null);
  // A successful pointerup normally causes lostpointercapture immediately afterwards. Keep the
  // released id long enough to identify that expected notification; any earlier capture loss is
  // an interruption and must roll the drag back without PATCHing (#808).
  const successfulPointerUpRef = useRef<number | null>(null);
  // Last failed write so Retry re-issues that request (not a no-op clear).
  const retryActionRef = useRef<(() => Promise<unknown>) | null>(null);
  const retryInFlight = useRef(false);

  function clearMapError() {
    setError(null);
    retryActionRef.current = null;
    setCanRetry(false);
  }

  function setMapError(message: string, retry: (() => Promise<unknown>) | null) {
    setError(message);
    retryActionRef.current = retry;
    setCanRetry(retry != null);
  }

  /** DmMapUploader / ImageUpload errors: update the alert and drop any prior write retry. */
  function handleUploaderError(message: string) {
    setMapError(message, null);
  }

  // Keyboard-accessible pin positioning state (#807)
  const [kbMovingId, setKbMovingId] = useState<number | null>(null);
  const [kbPos, setKbPos] = useState<{ x: number; y: number } | null>(null);
  const [kbAnnouncement, setKbAnnouncement] = useState('');
  const [kbSaving, setKbSaving] = useState(false);
  const kbAnnounceRaf = useRef<number | null>(null);
  const kbXInputRef = useRef<HTMLInputElement>(null);
  /** Bumped on cancel/escape so in-flight saveKbMove ignores its result. */
  const kbSaveGen = useRef(0);
  const kbSaveAbort = useRef<AbortController | null>(null);

  const clearDragPreview = useCallback(() => {
    setDraggingId(null);
    setDragPos(null);
  }, []);

  const cancelActiveDrag = useCallback(
    (pointerId?: number, clearPreview = true) => {
      const drag = activeDragRef.current;
      if (!drag || (pointerId != null && drag.pointerId !== pointerId)) return;

      // Clear ownership before releasing capture because releasePointerCapture may synchronously
      // dispatch lostpointercapture. That follow-up must observe an already-cancelled drag.
      activeDragRef.current = null;
      successfulPointerUpRef.current = null;
      if (clearPreview) clearDragPreview();
      try {
        if (drag.captureTarget.hasPointerCapture?.(drag.pointerId)) {
          drag.captureTarget.releasePointerCapture?.(drag.pointerId);
        }
      } catch {
        // The browser may already have dropped capture while backgrounding or unmounting.
      }
    },
    [clearDragPreview],
  );

  useEffect(() => {
    const cancelWhenHidden = () => {
      if (document.visibilityState === 'hidden') cancelActiveDrag();
    };
    const cancelForPageExit = () => cancelActiveDrag();
    const cancelForRotation = () => cancelActiveDrag();
    const orientation = globalThis.screen?.orientation;

    document.addEventListener('visibilitychange', cancelWhenHidden);
    window.addEventListener('pagehide', cancelForPageExit);
    window.addEventListener('orientationchange', cancelForRotation);
    orientation?.addEventListener?.('change', cancelForRotation);
    return () => {
      document.removeEventListener('visibilitychange', cancelWhenHidden);
      window.removeEventListener('pagehide', cancelForPageExit);
      window.removeEventListener('orientationchange', cancelForRotation);
      orientation?.removeEventListener?.('change', cancelForRotation);
      cancelActiveDrag(undefined, false);
    };
  }, [cancelActiveDrag]);


  const kbMovingLoc = kbMovingId != null ? locations.find((l) => l.id === kbMovingId) : null;

  /** Re-announce identical consecutive messages (matches shared Announcer). */
  const announceKb = useCallback((message: string) => {
    setKbAnnouncement('');
    if (kbAnnounceRaf.current != null) cancelAnimationFrame(kbAnnounceRaf.current);
    kbAnnounceRaf.current = requestAnimationFrame(() => {
      kbAnnounceRaf.current = null;
      setKbAnnouncement(message);
    });
  }, []);

  // Cancel pending live-region RAF and abort any in-flight keyboard save on unmount
  // so late network activity cannot setState / announce after teardown.
  useEffect(() => {
    return () => {
      if (kbAnnounceRaf.current != null) {
        cancelAnimationFrame(kbAnnounceRaf.current);
        kbAnnounceRaf.current = null;
      }
      kbSaveGen.current += 1;
      kbSaveAbort.current?.abort();
      kbSaveAbort.current = null;
    };
  }, []);

  // Focus the positioning panel so arrow keys work immediately after Move activates.
  useEffect(() => {
    if (kbMovingId == null) return;
    const id = requestAnimationFrame(() => kbXInputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [kbMovingId]);

  const startKbMove = useCallback((loc: Location) => {
    const x = clampPercentInt(loc.mapX ?? 50);
    const y = clampPercentInt(loc.mapY ?? 50);
    setKbMovingId(loc.id);
    setKbPos({ x, y });
    announceKb(
      t('dashboard.map.moving', { name: loc.name, x, y }),
    );
  }, [announceKb, t]);

  function handleKbArrow(e: ReactKeyboardEvent) {
    if (kbMovingId == null || kbPos == null) return;
    const target = e.target as HTMLElement | null;
    // Let native button activation own Enter/Space; avoid double-save.
    if (
      (e.key === 'Enter' || e.key === ' ') &&
      target?.closest('button, [role="button"]')
    ) {
      return;
    }
    const step = e.shiftKey ? 5 : 1;
    let { x, y } = kbPos;
    switch (e.key) {
      case 'ArrowLeft':
        x = Math.max(0, x - step);
        break;
      case 'ArrowRight':
        x = Math.min(100, x + step);
        break;
      case 'ArrowUp':
        y = Math.max(0, y - step);
        break;
      case 'ArrowDown':
        y = Math.min(100, y + step);
        break;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        cancelKbMove();
        return;
      case 'Enter':
        e.preventDefault();
        e.stopPropagation();
        void saveKbMove();
        return;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
    setKbPos({ x, y });
    announceKb(t('dashboard.map.position', { x, y }));
  }

  function cancelKbMove() {
    // Invalidate + abort any in-flight save so Cancel/Escape cannot leave a late patch.
    kbSaveGen.current += 1;
    kbSaveAbort.current?.abort();
    kbSaveAbort.current = null;
    setKbMovingId(null);
    setKbPos(null);
    setKbSaving(false);
    announceKb(t('dashboard.map.moveCancelled'));
  }

  async function saveKbMove() {
    if (kbMovingId == null || kbPos == null || kbSaving) return;
    const gen = ++kbSaveGen.current;
    kbSaveAbort.current?.abort();
    const controller = new AbortController();
    kbSaveAbort.current = controller;
    const locationId = kbMovingId;
    const { x, y } = kbPos;
    setKbSaving(true);
    try {
      // refresh:false — parent reload only after the gen token confirms this
      // save was not cancelled (Cancel/Escape must not apply a late onChange).
      const ok = await savePinPercent(locationId, x, y, {
        signal: controller.signal,
        refresh: false,
      });
      if (gen !== kbSaveGen.current || controller.signal.aborted) return;
      if (!ok) {
        announceKb(t('dashboard.map.pinSaveFailed'));
        return;
      }
      onChange();
      announceKb(t('dashboard.map.pinSaved', { x, y }));
      setKbMovingId(null);
      setKbPos(null);
    } finally {
      if (gen === kbSaveGen.current) {
        setKbSaving(false);
        if (kbSaveAbort.current === controller) kbSaveAbort.current = null;
      }
    }
  }

  const mapImageUrl = campaign.mapAttachmentId ? attachmentFileUrl(campaign.mapAttachmentId) : null;
  /** Without a map and without a pin there is only an empty field to draw. */
  const hasPicture = mapImageUrl != null || pinned.length > 0;

  // Map replacement lifecycle (issue #870): stage the file/reason, show a preview, and
  // ask whether to preserve or reset dependent pins before committing.
  const [mapDialog, setMapDialog] = useState<{
    mode: 'replace' | 'remove';
    previewUrl: string | null;
    pendingFile?: File;
    defaultAlignment: MapReplaceAlignment;
  } | null>(null);

  // Revoke the blob preview URL when the dialog closes or the component unmounts,
  // so navigating away while the dialog is open does not leak the staged image.
  useEffect(() => {
    const previewUrl = mapDialog?.previewUrl;
    if (previewUrl?.startsWith('blob:')) {
      return () => URL.revokeObjectURL(previewUrl);
    }
  }, [mapDialog?.previewUrl]);

  /**
   * Responsive world map (issue #604). This card renders at ~360–640 CSS px, but it
   * used to load the FULL original — a multi-MB campaign map — on every dashboard
   * visit, on every device. `srcSet` + `sizes` now let the browser pick the
   * smallest ready derivative that still covers the slot, while `src` stays the
   * original so the card is never broken while the ladder is still generating (or
   * when the source is already small enough that no rung was materialised).
   */
  const derivatives = useAttachmentDerivatives(campaign.mapAttachmentId ?? null);
  const mapSrcSet = campaign.mapAttachmentId
    ? attachmentSrcSet(campaign.mapAttachmentId, derivatives.manifest)
    : undefined;
  // The card is full-bleed in a single dashboard column on phones and roughly half
  // the viewport once the dashboard goes two-up.
  const mapSizes = '(max-width: 768px) 100vw, 50vw';

  async function commitMapAttachment(mapAttachmentId: number | null, alignment: MapReplaceAlignment) {
    setBusy(true);
    try {
      await api.patch(`${API}/campaigns/${campaignId}`, { mapAttachmentId, mapAlignment: alignment });
      clearMapError();
      onChange();
    } catch (err) {
      setMapError(
        err instanceof ApiError ? err.message : t('dashboard.map.saveFailed'),
        () => commitMapAttachment(mapAttachmentId, alignment),
      );
    } finally {
      setBusy(false);
    }
  }

  // Initial attach / generated map / imported map: no existing map, so no lifecycle dialog.
  async function handleMapUpload(attachment: Attachment) {
    await commitMapAttachment(attachment.id, 'preserve');
  }

  // First-party generator "Use this map" (issue #409): the wizard previews without saving;
  // Use replays the previewed seed through POST .../maps/generate to persist the exact map,
  // then wires it as the campaign region map (which reveals it to the party, matching the
  // upload path here). GetAMapPanel owns the preview/reroll; this just does the atomic use.
  async function generateRegionMap(params: GenerateMapParams) {
    const result = await api.post<GeneratedMapResult>(`${API}/campaigns/${campaignId}/maps/generate`, params);
    // Wire the generated attachment as the region map. Do NOT route through handleMapUpload
    // here: it swallows PATCH errors (for the dropzone flow's inline retry), which would let
    // the wizard close as if the attach succeeded. Instead let a failure REJECT so the wizard
    // stays open and surfaces the real error.
    setBusy(true);
    try {
      await api.patch(`${API}/campaigns/${campaignId}`, { mapAttachmentId: result.attachmentId });
      clearMapError();
      onChange();
    } finally {
      setBusy(false);
    }
  }

  function openMapRemoveDialog() {
    setMapDialog({
      mode: 'remove',
      previewUrl: mapImageUrl,
      defaultAlignment: 'preserve',
    });
  }

  async function handleMapRemove(alignment: MapReplaceAlignment) {
    await commitMapAttachment(null, alignment);
  }

  /** "Replace map" button path — stage a local preview, ask preserve/reset, then upload + commit. */
  function uploadMapFile(file: File) {
    const previewUrl = URL.createObjectURL(file);
    setMapDialog({
      mode: 'replace',
      previewUrl,
      pendingFile: file,
      defaultAlignment: 'preserve',
    });
  }

  async function commitMapReplace(alignment: MapReplaceAlignment) {
    const file = mapDialog?.pendingFile;
    if (!file) return;
    setBusy(true);
    try {
      const attachment = await uploadAttachment(campaignId, 'map', file);
      await commitMapAttachment(attachment.id, alignment);
    } catch (err) {
      setMapError(
        err instanceof ApiError ? err.message : t('dashboard.map.uploadFailed'),
        () => commitMapReplace(alignment),
      );
    } finally {
      setBusy(false);
    }
  }

  /**
   * Returns false when the patch fails or is aborted (error state is set only
   * for real failures). When `refresh` is false, the caller must invoke
   * `onChange()` only after its own cancel/generation guard passes — otherwise
   * a Cancel/Escape that races a completed PATCH still reloads parent data.
   */
  async function savePinPercent(
    locationId: number,
    xPct: number,
    yPct: number,
    options?: { signal?: AbortSignal; refresh?: boolean },
  ): Promise<boolean> {
    const signal = options?.signal;
    const refresh = options?.refresh ?? true;
    try {
      await api.patch(
        `${API}/locations/${locationId}`,
        {
          mapX: clampPercentInt(xPct),
          mapY: clampPercentInt(yPct),
        },
        signal ? { signal } : undefined,
      );
      // Abort may land after the response; skip refresh so Cancel stays cancelled.
      if (signal?.aborted) return false;
      clearMapError();
      if (refresh) onChange();
      return true;
    } catch (err) {
      const aborted =
        signal?.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError');
      if (aborted) return false;
      setMapError(
        err instanceof ApiError ? err.message : t('dashboard.map.pinMoveFailed'),
        () => savePinPercent(locationId, xPct, yPct),
      );
      return false;
    }
  }

  async function handleRetry() {
    if (retryInFlight.current || busy || kbSaving) return;
    const action = retryActionRef.current;
    if (!action) return;
    retryInFlight.current = true;
    setRetryPending(true);
    try {
      await action();
    } finally {
      retryInFlight.current = false;
      setRetryPending(false);
    }
  }

  function pointerToPercent(e: ReactPointerEvent): MapPoint | null {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    const x = ((e.clientX - rect.left) / rect.width) * 100;
    const y = ((e.clientY - rect.top) / rect.height) * 100;
    return { x, y };
  }

  function onPinPointerDown(e: ReactPointerEvent<HTMLDivElement>, locationId: number) {
    // Only the primary pointer may own a drag; ignore secondary touches and nested starts (#808).
    if (!e.isPrimary || activeDragRef.current || !canDmWrite || !mapImageUrl) return;
    // Keyboard move panel owns this pin — ignore pointer drag so Save cannot
    // overwrite a just-dragged position with stale kbPos (or vice versa).
    if (kbMovingId != null) return;
    e.preventDefault();
    e.stopPropagation();
    const point = pointerToPercent(e);
    const captureTarget = e.currentTarget;
    captureTarget.setPointerCapture?.(e.pointerId);
    successfulPointerUpRef.current = null;
    activeDragRef.current = { pointerId: e.pointerId, captureTarget, locationId, point };
    setDraggingId(locationId);
    setDragPos(point);
  }

  function onSurfacePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = activeDragRef.current;
    if (!e.isPrimary || !drag || drag.pointerId !== e.pointerId) return;
    const pct = pointerToPercent(e);
    if (!pct) return;
    drag.point = pct;
    setDragPos(pct);
  }

  // Only the owning primary pointer's normal release may commit. Ownership is cleared before the
  // mutation callback, making duplicate pointerup/lostcapture delivery exactly-once by design.
  function onSurfacePointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = activeDragRef.current;
    if (!e.isPrimary || !drag || drag.pointerId !== e.pointerId) return;
    const finalPoint = pointerToPercent(e);
    successfulPointerUpRef.current = e.pointerId;
    activeDragRef.current = null;
    // Pointer capture is normally released implicitly after pointerup, but doing it explicitly
    // makes the lifecycle deterministic across mouse, pen, and touch implementations. Ownership
    // is already cleared, so a synchronous lostpointercapture can only acknowledge this success.
    try {
      if (drag.captureTarget.hasPointerCapture?.(drag.pointerId)) {
        drag.captureTarget.releasePointerCapture?.(drag.pointerId);
      }
    } catch {
      // The browser may already have released capture as part of pointerup dispatch.
    }
    clearDragPreview();
    const pct = finalPoint ?? drag.point;
    if (!pct) return;
    void savePinPercent(drag.locationId, pct.x, pct.y);
  }

  function onSurfacePointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
    cancelActiveDrag(e.pointerId);
  }

  function onSurfaceLostPointerCapture(e: ReactPointerEvent<HTMLDivElement>) {
    if (successfulPointerUpRef.current === e.pointerId) {
      successfulPointerUpRef.current = null;
      return;
    }
    cancelActiveDrag(e.pointerId);
  }

  return (
    <Card density="compact" elev="sm" className="reading-exempt" data-testid="dashboard-map" style={{ padding: 0, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 14px 0', flexWrap: 'wrap' }}>
        <span className="card-kicker">{t('dashboard.map.title')}</span>
        <div style={{ flex: 1 }} />
        {canDmWrite && mapImageUrl && (
          <MapUploadButton
            campaignId={campaignId}
            hasMap
            uploading={busy}
            onPick={(file) => void uploadMapFile(file)}
            onRemove={() => void openMapRemoveDialog()}
          />
        )}
        {/* Explicit "download original" (issue #604). Now that the card renders a
            downscaled derivative, the DM still needs a one-click route to the exact
            bytes they uploaded — for printing, for a VTT import, or to hand to a
            player. ?download=1 sends Content-Disposition: attachment. */}
        {canDmWrite && campaign.mapAttachmentId != null && (
          <a
            data-testid="world-map-download-original"
            className="btn btn-ghost"
            style={{ fontSize: 12 }}
            href={attachmentFileUrl(campaign.mapAttachmentId, undefined, { download: '1' })}
            download
          >
            {t('dashboard.map.downloadOriginal')}
          </a>
        )}
        <Link to={`/c/${campaignId}/locations`} className="btn btn-ghost" style={{ fontSize: 12 }}>
          {t('dashboard.map.allLocations')}
        </Link>
      </div>

      {error && (
        <div style={{ padding: '8px 14px 0' }}>
          <ErrorNote
            message={error}
            pending={retryPending || busy || kbSaving}
            onRetry={canRetry ? handleRetry : undefined}
          />
        </div>
      )}

      {mapDialog && (
        <MapReplaceDialog
          mode={mapDialog.mode}
          previewUrl={mapDialog.previewUrl}
          counts={{ points: pinned.length }}
          defaultAlignment={mapDialog.defaultAlignment}
          busy={busy}
          onChoice={async (alignment) => {
            const mode = mapDialog.mode;
            setMapDialog(null);
            if (mode === 'remove') {
              await handleMapRemove(alignment);
            } else {
              await commitMapReplace(alignment);
            }
          }}
          onCancel={() => {
            setMapDialog(null);
          }}
        />
      )}

      {/* Derivative lifecycle for the world map (issue #604). The map itself always
          renders — these states explain WHY a first load may be heavy (processing),
          warn when the optimised copy predates the current source (stale), and give
          the DM a recovery action when generation failed. Nothing here blocks the
          map; a silent full-size fallback was the old, opaque behaviour. */}
      {mapImageUrl && derivatives.error && (
        <div style={{ padding: '8px 14px 0' }}>
          <ErrorNote
            message={t('dashboard.map.sizesFailed', { error: derivatives.error })}
            pending={derivatives.retrying}
            onRetry={canDmWrite ? () => void derivatives.retry() : undefined}
          />
        </div>
      )}
      {mapImageUrl && !derivatives.error && (derivatives.processing || derivatives.stale) && (
        <div
          data-testid="world-map-derivative-status"
          role="status"
          className="text-muted"
          style={{ padding: '8px 14px 0', fontSize: 'var(--type-meta)' }}
        >
          {derivatives.processing
            ? t('dashboard.map.preparingSizes')
            : t('dashboard.map.staleSizes')}
          {derivatives.stale && canDmWrite && (
            <button
              className="btn btn-ghost cf-density-xs"
              style={{ marginInlineStart: 8 }}
              disabled={derivatives.retrying}
              onClick={() => void derivatives.retry()}
            >
              {derivatives.retrying ? t('dashboard.map.refreshingSizes') : t('dashboard.map.refreshSizes')}
            </button>
          )}
        </div>
      )}

      {canDmWrite && !mapImageUrl && !onHome && (
        <div style={{ padding: '8px 14px 0' }}>
          <MapPurposePreview purpose="world" surfacePurpose="world" mode="upload" />
          <DmMapUploader
            campaignId={campaignId}
            onUploaded={handleMapUpload}
            onError={handleUploaderError}
          />
          {/* Built-in generation discoverable beside upload (issue #409): the procedural
              generator wizard + external license-clean sources. Using a generated map here
              wires it as the campaign region map (revealed to the party, like an upload). */}
          <GetAMapPanel
            campaignId={campaignId}
            surfacePurpose="world"
            onImported={(id) => void handleMapUpload({ id } as Attachment)}
            onGenerate={generateRegionMap}
            onError={handleUploaderError}
          />
        </div>
      )}

      {hasPicture && (
        <div
          ref={surfaceRef}
          data-testid="region-map-surface"
          className="relative overflow-hidden h-56 md:h-64"
          style={{ margin: '8px 14px', touchAction: draggingId != null ? 'none' : undefined }}
          onPointerMove={onSurfacePointerMove}
          onPointerUp={onSurfacePointerUp}
          onPointerCancel={onSurfacePointerCancel}
          onLostPointerCapture={onSurfaceLostPointerCapture}
        >
          {mapImageUrl ? (
            <img
              src={mapImageUrl}
              srcSet={mapSrcSet}
              sizes={mapSrcSet ? mapSizes : undefined}
              alt={t('dashboard.map.alt')}
              className="absolute inset-0 w-full h-full object-cover"
            />
          ) : (
            <div
              className="absolute inset-0 opacity-35"
              style={{
                backgroundImage: 'radial-gradient(#334155 1px, transparent 1px)',
                backgroundSize: '16px 16px',
              }}
            />
          )}

          {mapImageUrl ? (
            // Percent-positioned pins overlaid directly on the uploaded map image.
            <>
              {pinned.map((loc) => {
                const isCurrent = loc.status === 'current';
                const isDragging = draggingId === loc.id && dragPos != null;
                const isKbMoving = kbMovingId === loc.id && kbPos != null;
                const left = isDragging ? dragPos!.x : isKbMoving ? kbPos!.x : (loc.mapX ?? 0);
                const top = isDragging ? dragPos!.y : isKbMoving ? kbPos!.y : (loc.mapY ?? 0);
                return (
                  <div
                    key={loc.id}
                    className="absolute -translate-x-1/2 -translate-y-1/2 flex flex-col items-center"
                    style={{
                      left: `${left}%`,
                      top: `${top}%`,
                      width: 44,
                      height: 44,
                      justifyContent: 'center',
                      cursor: canDmWrite ? 'grab' : 'pointer',
                      touchAction: 'none',
                      opacity: isDragging ? 0.85 : 1,
                      zIndex: isDragging || isKbMoving ? 10 : 1,
                    }}
                    data-testid={`map-pin-${loc.id}`}
                    onPointerDown={(e) => onPinPointerDown(e, loc.id)}
                  >
                    <ListDetailLink
                      to={`/c/${campaignId}/locations/${loc.id}`}
                      onClick={(e) => {
                        // Block navigation during pointer drag or in-progress keyboard move
                        // so unsaved coordinates aren't abandoned by an accidental open.
                        if (draggingId != null || kbMovingId != null) e.preventDefault();
                      }}
                      className="flex flex-col items-center gap-0.5"
                    >
                      <span
                        style={{
                          width: isCurrent ? 14 : 10,
                          height: isCurrent ? 14 : 10,
                          borderRadius: '50%',
                          background: STATUS_COLOR[loc.status],
                          boxShadow: `0 0 0 6px color-mix(in srgb, ${STATUS_COLOR[loc.status]} 20%, transparent)`,
                        }}
                      />
                      <span
                        className="text-[10px] font-bold px-1 rounded"
                        style={{ color: STATUS_TEXT_COLOR[loc.status], background: 'rgba(15,23,42,.6)' }}
                        title={t(`locations.statusWord.${loc.status}`)}
                      >
                        {STATUS_GLYPH[loc.status]} {loc.name}
                      </span>
                    </ListDetailLink>
                  </div>
                );
              })}
            </>
          ) : (
            <svg className="w-full h-full" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} xmlns="http://www.w3.org/2000/svg">
              {pinned.map((loc) => {
                const x = ((loc.mapX ?? 0) / 100) * VIEW_W;
                const y = ((loc.mapY ?? 0) / 100) * VIEW_H;
                const isCurrent = loc.status === 'current';
                const isExplored = loc.status === 'explored';
                const r = isCurrent ? 5.5 : loc.status === 'unexplored' ? 3.5 : 4.5;
                const glowR = isCurrent ? 12 : isExplored ? 9 : 7;
                const suffix = ` ${STATUS_GLYPH[loc.status]}`;
                return (
                  <g key={loc.id} transform={`translate(${x}, ${y})`}>
                    <ListDetailLink to={`/c/${campaignId}/locations/${loc.id}`}>
                      <circle
                        r={glowR}
                        style={{ fill: STATUS_COLOR[loc.status] }}
                        fillOpacity={isCurrent ? 0.25 : isExplored ? 0.2 : 0.3}
                      >
                        {isCurrent && (
                          <animate attributeName="fill-opacity" values=".25;.5;.25" dur="2s" repeatCount="indefinite" />
                        )}
                      </circle>
                      <circle r={r} style={{ fill: STATUS_COLOR[loc.status] }} />
                      <text
                        x={isCurrent ? -12 : isExplored ? 13 : 12}
                        y={isCurrent ? -12 : isExplored ? 4 : 4}
                        fontSize="11"
                        style={{ fill: STATUS_TEXT_COLOR[loc.status] }}
                        fontWeight={isCurrent ? 'bold' : undefined}
                        textAnchor={isCurrent ? 'end' : 'start'}
                      >
                        {loc.name}
                        {suffix}
                      </text>
                    </ListDetailLink>
                  </g>
                );
              })}
            </svg>
          )}
        </div>
      )}

      {unpinned.length > 0 && (
        <div className="flex flex-wrap gap-2" style={{ padding: '0 14px 10px' }}>
          {unpinned.map((loc) => (
            <ListDetailLink
              key={loc.id}
              to={`/c/${campaignId}/locations/${loc.id}`}
              className="cf-chip"
              style={{
                background: 'color-mix(in srgb, var(--color-neutral-500) 20%, transparent)',
                color: STATUS_TEXT_COLOR[loc.status],
              }}
            >
              {STATUS_GLYPH[loc.status]} {loc.name}
            </ListDetailLink>
          ))}
        </div>
      )}

      {locations.length === 0 && (
        <div className="flex items-center justify-between flex-wrap gap-2" style={{ padding: '0 14px 10px' }}>
          <span className="text-xs text-[var(--color-neutral-400)]">
            {canDmWrite ? t('dashboard.map.noneDm') : t('dashboard.map.nonePlayer')}
          </span>
          {canDmWrite && (
            <Link to={`/c/${campaignId}/locations?action=new`} className="btn btn-primary" style={{ fontSize: 12, gap: 6 }}>
              {t('dashboard.map.addLocation')}
            </Link>
          )}
        </div>
      )}

      {/* Keyboard-accessible pin positioning panel (#807) */}
      {canDmWrite && kbMovingId != null && kbPos != null && kbMovingLoc && (
        <div
          className="flex flex-wrap items-center gap-3"
          style={{ padding: '8px 14px', borderTop: '1px solid var(--color-divider)' }}
          role="group"
          aria-labelledby="kb-pin-heading"
          onKeyDown={handleKbArrow}
        >
          <span id="kb-pin-heading" className="text-xs font-bold text-slate-300">
            {t('dashboard.map.movePin', { name: kbMovingLoc.name })}
          </span>
          <div className="flex items-center gap-2">
            <label htmlFor="kb-pin-x" className="text-[10px] text-slate-400">{t('dashboard.map.horizontal')}</label>
            <input
              ref={kbXInputRef}
              id="kb-pin-x"
              type="number"
              min={0}
              max={100}
              step={1}
              className="cf-input !w-16 text-xs cf-density-xs"
              value={kbPos.x}
              onChange={(e) => {
                const v = clampPercentInt(Number(e.target.value) || 0);
                setKbPos({ ...kbPos, x: v });
                announceKb(t('dashboard.map.position', { x: v, y: kbPos.y }));
              }}
              aria-describedby="kb-pin-help"
            />
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor="kb-pin-y" className="text-[10px] text-slate-400">{t('dashboard.map.vertical')}</label>
            <input
              id="kb-pin-y"
              type="number"
              min={0}
              max={100}
              step={1}
              className="cf-input !w-16 text-xs cf-density-xs"
              value={kbPos.y}
              onChange={(e) => {
                const v = clampPercentInt(Number(e.target.value) || 0);
                setKbPos({ ...kbPos, y: v });
                announceKb(t('dashboard.map.position', { x: kbPos.x, y: v }));
              }}
              aria-describedby="kb-pin-help"
            />
          </div>
          <button
            className="btn btn-ghost cf-density-xs"
            onClick={cancelKbMove}
          >
            {t('common.cancel')}
          </button>
          <button
            className="btn cf-density-xs"
            disabled={kbSaving}
            onClick={() => void saveKbMove()}
          >
            {kbSaving ? t('common.saving') : t('common.save')}
          </button>
          <span id="kb-pin-help" className="text-[10px] text-secondary basis-full">
            {t('dashboard.map.keysHelp')}
          </span>
        </div>
      )}

      {/* DM pin move buttons — keyboard/touch/pointer accessible (#807) */}
      {canDmWrite && pinned.length > 0 && kbMovingId == null && (
        <div className="flex flex-wrap gap-2" style={{ padding: '4px 14px 8px' }}>
          {pinned.map((loc) => (
            <button
              key={loc.id}
              className="btn btn-ghost cf-density-xs"
              aria-label={t('dashboard.map.movePin', { name: loc.name })}
              onClick={() => startKbMove(loc)}
            >
              ↕ {loc.name}
            </button>
          ))}
        </div>
      )}

      {/* Screen reader live region for position announcements (#807) */}
      <div aria-live="assertive" aria-atomic="true" className="sr-only" data-testid="pin-move-announcer">
        {kbAnnouncement}
      </div>
      {hasPicture && (
        <div
          className="text-muted"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 12,
            padding: '10px 14px',
            borderTop: '1px solid var(--color-divider)',
            fontSize: 'var(--type-meta)',
          }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_COLOR.current }} />
            {STATUS_GLYPH.current} {t('locations.statusWord.current')}
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_COLOR.explored }} />
            {STATUS_GLYPH.explored} {t('locations.statusWord.explored')}
          </span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', border: '1px dashed var(--color-neutral-600)' }} />
            {STATUS_GLYPH.unexplored} {t('locations.statusWord.unexplored')}
          </span>
          <span style={{ marginInlineStart: 'auto' }}>{t('dashboard.map.openOrMove')}</span>
        </div>
      )}
    </Card>
  );
}

/** Compact inline dropzone DM uses to upload/replace the campaign map. */
function DmMapUploader({
  campaignId,
  onUploaded,
  onError,
}: {
  campaignId: number;
  onUploaded: (a: Attachment) => void;
  onError: (msg: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <ImageUpload
      campaignId={campaignId}
      kind="map"
      shape="rect"
      label={t('dashboard.map.drop')}
      onUploaded={onUploaded}
      onError={onError}
    />
  );
}
