/**
 * "Get a map" affordance (issue #303): a curated, license-clean menu of open map SOURCES a
 * DM can pull a battle/location map from, shown wherever a map is attached (e.g. the empty
 * encounter battle-map state). Complements the first-party procedural generator (#306) with
 * EXTERNAL sources — it does NOT re-do generation.
 *
 * Two shapes, both license-clean:
 *   - generator LINKS (Watabou, donjon): open in a new tab; the DM generates a map client-
 *     side, exports an image, and imports it. Campfire never fetches/bundles these, so no
 *     NC/ND content can enter this way.
 *   - the One Page Dungeon Contest (CC-BY-SA): the DM downloads an entry image and imports it
 *     through the attribution form below, which stamps the required credit onto the map.
 *
 * The catalog itself comes from GET /campaigns/:id/maps/sources so the server stays the
 * single source of truth for what's license-clean.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { GenerateMapParams, MapSource } from '@campfire/schema';
import { api, API, ApiError } from '../lib/api';
import { importMapWithAttribution } from './ImageUpload';
import { GenerateMapPanel } from './GenerateMapPanel';
import { ExternalGeneratorCard } from './ExternalGeneratorCard';
import {
  clearAcquisition,
  loadAndPruneAcquisition,
  saveAcquisition,
  type AcquisitionState,
} from './externalGeneratorAcquisition';
import { Field } from './Field';
import {
  MAP_FILE_ACCEPT,
  MAP_IMPORT_FIELD,
  MAP_IMPORT_PREFIX,
} from './formFieldLabels';
import { Btn } from './ui';
import { DraftWithAiButton } from '../features/ai-dm/DraftWithAiButton';
import { AiMapButton } from '../features/ai-dm/AiMapWizard';
import { useAuth } from '../app/auth';
import { useAiDmSeat } from '../lib/query';
import { useDisclosure } from './useDisclosure';
import {
  MapConceptGlossary,
  MapPurposePicker,
  MapPurposePreview,
  mapPurposeMismatchMessage,
  type MapPurpose,
} from './mapOnboarding';

export function GetAMapPanel({
  campaignId,
  surfacePurpose = 'encounter',
  onImported,
  onGenerate,
  onError,
}: {
  campaignId: number;
  /** Which map purpose this host panel can actually save to. */
  surfacePurpose?: MapPurpose;
  /** Called with the new hidden 'map' attachment id after a successful import. */
  onImported: (attachmentId: number) => void;
  /**
   * Atomically attach a generated map by replaying its previewed seed/params through the
   * persisting endpoint (issue #409). When provided, the first-party procedural generator
   * (`generator-builtin`) becomes discoverable here beside upload/import and its wizard
   * (preview → reroll → use) is wired to this handler. Omit it on surfaces that can't
   * attach a generated map. The surface owns the atomic attach so it can apply the
   * returned grid/scale in the same operation.
   */
  onGenerate?: (params: GenerateMapParams) => Promise<void>;
  onError?: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [sources, setSources] = useState<MapSource[] | null>(null);
  // A persisted, in-progress external-generator round trip (issue #411): the DM opened a
  // generator and hasn't imported yet. Restored in the effect below so a reload / navigation
  // lands them back on the same card with its return checklist, not a blank menu.
  const [acquisition, setAcquisition] = useState<AcquisitionState | null>(null);
  const { open, setOpen, buttonProps, regionProps } = useDisclosure({
    regionLabel: t('getMap.regionLabel'),
    initialOpen: false,
  });
  const generatorDisclosure = useDisclosure({
    regionLabel: t('getMap.generatorLabel'),
    focusManagement: false,
  });
  const generatorOpen = generatorDisclosure.open;
  const [importSource, setImportSource] = useState<MapSource | null>(null);
  const [intendedPurpose, setIntendedPurpose] = useState<MapPurpose>(surfacePurpose);

  // Same self-gate as DraftWithAiButton (DM + AI-DM seat enabled, co_dm/driver mode) —
  // checked here too so the panel doesn't collapse to nothing when there are no external
  // map sources configured but AI drafting (issue #341) is still available.
  const { roleIn } = useAuth();
  const isDm = roleIn(campaignId) === 'dm';
  const { data: seat } = useAiDmSeat(isDm ? campaignId : undefined);
  const canDraftWithAi = isDm && !!seat && seat.mode !== 'off' && seat.enabled;

  useEffect(() => {
    let alive = true;
    api
      .get<MapSource[]>(`${API}/campaigns/${campaignId}/maps/sources`)
      .then((s) => alive && setSources(s))
      .catch(() => alive && setSources([]));
    // Re-read the persisted round trip for this campaign (the id can change without a remount).
    const restored = loadAndPruneAcquisition(campaignId, Date.now());
    setAcquisition(restored);
    if (restored) setOpen(true);
    return () => {
      alive = false;
    };
  }, [campaignId]);

  // The first-party procedural generator (#306) — surfaced as its own wizard (#409) rather
  // than the external-source list, which is why GetAMapPanel historically filtered it out.
  const builtinGenerator = (sources ?? []).find((s) => s.kind === 'generator-builtin');
  // Discoverability is driven by the SURFACE opting in (providing onGenerate), not by the
  // /maps/sources fetch: the wizard talks to the dedicated preview endpoint, so it must stay
  // reachable even while sources are still loading or if that request fails.
  const canGenerate = !!onGenerate;

  const hasSources = !!sources && sources.length > 0;
  if (!hasSources && !canDraftWithAi && !canGenerate) return null;

  const generators = (sources ?? []).filter((s) => s.kind === 'generator-external');
  const importable = (sources ?? []).filter((s) => s.importable);
  const purposeMismatch = mapPurposeMismatchMessage(intendedPurpose, surfacePurpose, t);
  const showPurposeControls = generatorOpen || (open && hasSources);

  return (
    <div className="cf-inset" style={{ padding: '10px 12px', marginTop: 8 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
        {hasSources ? (
          <button
            type="button"
            data-testid="get-a-map-toggle"
            {...buttonProps}
            style={{ display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 auto', cursor: 'pointer', background: 'none', border: 0, padding: 0 }}
          >
            <span className="card-kicker">{t('getMap.title')}</span>
            <span className="text-muted" style={{ fontSize: 11 }}>
              {t('getMap.subtitle')}
            </span>
            <span style={{ flex: 1 }} />
            <span className="text-muted" style={{ fontSize: 12 }} aria-hidden="true">{open ? '▾' : '▸'}</span>
          </button>
        ) : (
          <>
            <span className="card-kicker">{t('getMap.title')}</span>
            <span style={{ flex: 1 }} />
          </>
        )}
        {canGenerate && (
          <button
            type="button"
            data-testid="generate-map-toggle"
            className="cf-chip"
            {...generatorDisclosure.buttonProps}
            style={{ cursor: 'pointer' }}
            title={builtinGenerator && t(`getMap.source.${builtinGenerator.id}.description`, { defaultValue: builtinGenerator.description })}
          >
            {generatorOpen ? t('getMap.closeGenerator') : t('getMap.openGenerator')}
          </button>
        )}
        {/* Genuine AI map generation (issue #410): capability-routed image/procedural
            candidates with cost/readiness + honest provenance. Available to any DM (falls
            back to the offline procedural renderer when no image provider is configured). */}
        {isDm && <AiMapButton campaignId={campaignId} onAttached={onImported} />}
        {canDraftWithAi && <DraftWithAiButton campaignId={campaignId} target="map" density="xs" />}
      </div>

      {showPurposeControls && (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <MapConceptGlossary compact />
          <MapPurposePicker
            value={intendedPurpose}
            surfacePurpose={surfacePurpose}
            onChange={(next) => {
              setIntendedPurpose(next);
              setImportSource(null);
            }}
          />
          <MapPurposePreview purpose={intendedPurpose} surfacePurpose={surfacePurpose} />
        </div>
      )}

      {/* First-party procedural generator wizard (issue #409): preview → reroll → use,
          without attaching or revealing until the DM commits. */}
      {canGenerate && generatorOpen && (
        <div {...generatorDisclosure.regionProps}>
          <GenerateMapPanel
            campaignId={campaignId}
            purpose={intendedPurpose}
            surfacePurpose={surfacePurpose}
            useDisabledReason={purposeMismatch}
            onError={onError}
            onCancel={() => generatorDisclosure.setOpen(false)}
            onUse={async (params) => {
              await onGenerate!(params);
              generatorDisclosure.setOpen(false);
            }}
          />
        </div>
      )}

      {open && hasSources && (
        <div {...regionProps} style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <p className="text-muted" style={{ fontSize: 11, margin: 0 }}>
            {t('getMap.intro')}
          </p>

          {/* External generators as a guided round trip (issue #411): open → export → return →
              import → calibrate → attach, all in the one card — no separate dropzone to hunt for. */}
          {generators.map((s) => (
            <ExternalGeneratorCard
              key={s.id}
              campaignId={campaignId}
              source={s}
              acquisitionActive={acquisition?.sourceId === s.id}
              purpose={intendedPurpose}
              surfacePurpose={surfacePurpose}
              importDisabledReason={purposeMismatch}
              onOpenGenerator={() => setAcquisition(saveAcquisition(campaignId, s.id, Date.now()))}
              onCancelAcquisition={() => {
                clearAcquisition(campaignId);
                setAcquisition(null);
              }}
              onImported={(id) => {
                clearAcquisition(campaignId);
                setAcquisition(null);
                onImported(id);
              }}
              onError={onError}
            />
          ))}

          {importable.map((s) => (
            <div key={s.id} style={{ borderTop: '1px solid var(--cf-border, rgba(255,255,255,0.08))', paddingTop: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong dir="auto" style={{ fontSize: 12 }}>{s.name}</strong>
                <span className="cf-chip" style={{ fontSize: 10 }}>{t(`getMap.source.${s.id}.license`, { defaultValue: s.license })}</span>
                {s.url && (
                  <a href={s.url} target="_blank" rel="noopener noreferrer" className="text-muted" style={{ fontSize: 11 }}>
                    {t('getMap.browse')}
                  </a>
                )}
              </div>
              <p className="text-muted" style={{ fontSize: 11, margin: '4px 0 6px' }}>{t(`getMap.source.${s.id}.description`, { defaultValue: s.description })}</p>
              {importSource?.id === s.id ? (
                <ImportForm
                  campaignId={campaignId}
                  source={s}
                  purpose={intendedPurpose}
                  surfacePurpose={surfacePurpose}
                  submitDisabledReason={purposeMismatch}
                  onImported={(id) => {
                    setImportSource(null);
                    onImported(id);
                  }}
                  onCancel={() => setImportSource(null)}
                  onError={onError}
                />
              ) : (
                <Btn density="xs" ghost className="text-[11px]" onClick={() => setImportSource(s)}>
                  {t('getMap.importOpen')}
                </Btn>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The attribution form for importing an open-licensed map (CC-BY-SA requires the credit). */
function ImportForm({
  campaignId,
  source,
  purpose,
  surfacePurpose,
  submitDisabledReason,
  onImported,
  onCancel,
  onError,
}: {
  campaignId: number;
  source: MapSource;
  purpose: MapPurpose;
  surfacePurpose: MapPurpose;
  submitDisabledReason?: string | null;
  onImported: (attachmentId: number) => void;
  onCancel: () => void;
  onError?: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [sourceUrl, setSourceUrl] = useState(source.url ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);

  const canSubmit = title.trim().length > 0 && author.trim().length > 0 && file != null && !busy && !submitDisabledReason;

  async function submit() {
    if (!file) return;
    setBusy(true);
    try {
      const result = await importMapWithAttribution(
        campaignId,
        { title: title.trim(), author: author.trim(), license: source.license, sourceUrl: sourceUrl.trim() || undefined, sourceId: source.id },
        file,
      );
      onImported(result.attachment.id);
    } catch (err) {
      onError?.(err instanceof ApiError ? err.message : t('getMap.importFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-testid="map-import-form">
      <MapPurposePreview purpose={purpose} surfacePurpose={surfacePurpose} mode="upload" />
      <Field
        idPrefix={MAP_IMPORT_PREFIX}
        name={MAP_IMPORT_FIELD.title}
        label={t('getMap.field.title.label')}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        help={t('getMap.field.title.help')}
        placeholder={t('getMap.field.title.placeholder')}
        required
      />
      <Field
        idPrefix={MAP_IMPORT_PREFIX}
        name={MAP_IMPORT_FIELD.author}
        label={t('getMap.field.author.label')}
        value={author}
        onChange={(e) => setAuthor(e.target.value)}
        help={t('getMap.field.author.help')}
        placeholder={t('getMap.field.author.placeholder')}
        required
      />
      <Field
        idPrefix={MAP_IMPORT_PREFIX}
        name={MAP_IMPORT_FIELD.sourceUrl}
        label={t('getMap.field.sourceUrl.label')}
        value={sourceUrl}
        onChange={(e) => setSourceUrl(e.target.value)}
        help={t('getMap.field.sourceUrl.help')}
        placeholder="https://"
        optional
      />
      <Field
        idPrefix={MAP_IMPORT_PREFIX}
        name={MAP_IMPORT_FIELD.file}
        as="file"
        label={t('getMap.field.file.label')}
        accept={MAP_FILE_ACCEPT}
        onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        help={t('getMap.field.file.help', { license: t(`getMap.source.${source.id}.license`, { defaultValue: source.license }) })}
        required
      />
      <div style={{ display: 'flex', gap: 6 }}>
        <Btn density="xs"
          className="text-[11px]"
          disabled={!canSubmit}
          onClick={() => void submit()}
          title={submitDisabledReason ?? undefined}
        >
          {busy ? t('getMap.importing') : t('getMap.import')}
        </Btn>
        <Btn density="xs" ghost className="text-[11px]" disabled={busy} onClick={onCancel}>
          {t('common.cancel')}
        </Btn>
      </div>
      {submitDisabledReason && (
        <p className="text-amber-300/90" style={{ fontSize: 11, margin: 0 }} data-testid="map-import-route-required">
          {submitDisabledReason}
        </p>
      )}
    </div>
  );
}
