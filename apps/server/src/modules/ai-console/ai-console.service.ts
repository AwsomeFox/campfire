import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  AiCapsUpdate,
  AiConsoleOverview,
  AiProviderHealthEntry,
  AiUsageCampaignRow,
  AiUsageModelRow,
  AiUsageRollup,
  AiPricingUpdate,
  AiPricingView,
} from '@campfire/schema';
import { DB, type DrizzleDb } from '../../db/db.module';
import { aiDmSeats, aiProviderConfigs, campaigns } from '../../db/schema';
import { nowIso } from '../../common/time';
import { auditActor, type RequestUser } from '../../common/user.types';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import { AiPricingService } from '../ai-pricing/ai-pricing.service';
import { PRICING_REFERENCE, PRICING_REFERENCE_AS_OF } from '../ai-pricing/ai-pricing-reference';
import { AiProviderConfigService } from '../ai-provider-config/ai-provider-config.service';
import { AiDriverService } from '../ai-driver/ai-driver.service';
import { AiMapService } from '../ai-map/ai-map.service';
import { AiPortraitService } from '../ai-portrait/ai-portrait.service';

type AiCapsUpdateInput = z.infer<typeof AiCapsUpdate>;

/** Per-provider health probe bound (issue #1061). Hanging providers must not block admin. */
export const AI_CONSOLE_PROBE_TIMEOUT_MS = 15_000;
/** The probe's own limit: a little earlier, so that a slow provider which did answer can say so. */
const PROBE_OWN_TIMEOUT_MS = AI_CONSOLE_PROBE_TIMEOUT_MS - 1_000;

type ProbeResult = Pick<AiProviderHealthEntry, 'ok' | 'providerType' | 'model' | 'actions' | 'error'>;

/**
 * Race a connection probe against a hard deadline. On timeout, return
 * `{ ok: false, error: 'timeout' }` using the known provider metadata as fallback
 * (the live probe never completed, so we cannot trust its fields).
 */
export async function raceProbe(
  probe: Promise<ProbeResult>,
  fallback: { providerType: string; model: string },
  timeoutMs: number = AI_CONSOLE_PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe,
      new Promise<ProbeResult>((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, providerType: fallback.providerType, model: fallback.model, error: 'timeout' }),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Admin AI console (issue #315) — the server-admin cockpit over the AI program
 * (epic #308). It OWNS no metering of its own: budgets are enforced where the
 * spend happens (AiDmService meters per-seat; the server-wide cap it reads from
 * settings), and this service is the read/aggregate + admin-write layer on top:
 *
 *   - kill switch      → toggles ServerSettings.experimentalAiDm (the global gate
 *                        that already 403s every AI-DM path when off).
 *   - budgets & caps   → the server-wide token cap (settings) + per-campaign seat
 *                        tokenBudget (the existing AiDmSeat cap).
 *   - usage dashboard  → aggregated LIVE from the per-seat counters (no new ledger
 *                        table — the spec's `ai_usage` ledger is satisfied by the
 *                        existing atomic per-seat metering, issue #272).
 *   - model allowlist  → drives #310's allowedModels (AiProviderConfigService).
 *   - provider health  → a "test all" over the server + per-campaign providers.
 *
 * No API key or raw prompt is ever exposed by any method here.
 */
@Injectable()
export class AiConsoleService {
  constructor(
    @Inject(DB) private readonly db: DrizzleDb,
    private readonly settings: SettingsService,
    private readonly providers: AiProviderConfigService,
    private readonly audit: AuditService,
    private readonly driver: AiDriverService,
    private readonly pricing: AiPricingService,
    @Inject(AiMapService) private readonly aiMap: Pick<AiMapService, 'cancelAllForAiOff'>,
    @Inject(AiPortraitService) private readonly aiPortrait: Pick<AiPortraitService, 'cancelAllForAiOff'>,
  ) {}

  // ── usage rollup (aggregated from the per-seat metering) ─────────────────────

  /**
   * Aggregate every configured AI-DM seat into the dashboard rollup: totals, a
   * per-campaign breakdown (joined to campaign names), and a per-model breakdown.
   * Purely a read over aiDmSeats — reflects the atomic per-turn metering as-is.
   */
  async getUsage(): Promise<AiUsageRollup> {
    const rows = await this.db
      .select({
        campaignId: aiDmSeats.campaignId,
        campaignName: campaigns.name,
        enabled: aiDmSeats.enabled,
        model: aiDmSeats.model,
        tokenBudget: aiDmSeats.tokenBudget,
        tokensUsed: aiDmSeats.tokensUsed,
        tokensReserved: aiDmSeats.tokensReserved,
        tokensRefunded: aiDmSeats.tokensRefunded,
        tokensUnknown: aiDmSeats.tokensUnknown,
        tokensOverage: aiDmSeats.tokensOverage,
        turnCount: aiDmSeats.turnCount,
        lastTurnAt: aiDmSeats.lastTurnAt,
      })
      .from(aiDmSeats)
      .leftJoin(campaigns, eq(campaigns.id, aiDmSeats.campaignId))
      .orderBy(asc(aiDmSeats.campaignId));

    const byCampaign: AiUsageCampaignRow[] = rows.map((r) => ({
      campaignId: r.campaignId,
      // A seat whose campaign was hard-deleted (non-FK DB) shows a placeholder name.
      campaignName: r.campaignName ?? `#${r.campaignId}`,
      enabled: r.enabled,
      model: r.model,
      tokenBudget: r.tokenBudget,
      tokensUsed: r.tokensUsed,
      tokensReserved: r.tokensReserved,
      tokensRefunded: r.tokensRefunded,
      tokensUnknown: r.tokensUnknown,
      tokensOverage: r.tokensOverage,
      budgetRemaining: Math.max(0, r.tokenBudget - r.tokensUsed - r.tokensReserved - r.tokensUnknown),
      turnCount: r.turnCount,
      lastTurnAt: r.lastTurnAt ?? null,
    }));

    const modelMap = new Map<string, AiUsageModelRow>();
    for (const r of rows) {
      const key = r.model ?? '';
      const agg = modelMap.get(key) ?? { model: key, tokensUsed: 0, turnCount: 0, seats: 0 };
      agg.tokensUsed += r.tokensUsed;
      agg.turnCount += r.turnCount;
      agg.seats += 1;
      modelMap.set(key, agg);
    }
    const byModel = [...modelMap.values()].sort((a, b) => b.tokensUsed - a.tokensUsed);

    const totalTokensUsed = rows.reduce((s, r) => s + r.tokensUsed, 0);
    const totalTokensReserved = rows.reduce((s, r) => s + r.tokensReserved, 0);
    const totalTokensRefunded = rows.reduce((s, r) => s + r.tokensRefunded, 0);
    const totalTokensUnknown = rows.reduce((s, r) => s + r.tokensUnknown, 0);
    const totalTokensOverage = rows.reduce((s, r) => s + r.tokensOverage, 0);
    const totalTurns = rows.reduce((s, r) => s + r.turnCount, 0);
    const settings = await this.settings.getAll();
    const serverTokenCap = settings.aiServerTokenCap;

    return {
      totalTokensUsed,
      totalTokensReserved,
      totalTokensRefunded,
      totalTokensUnknown,
      totalTokensOverage,
      totalTurns,
      seatCount: rows.length,
      activeSeatCount: rows.filter((r) => r.enabled).length,
      serverTokenCap,
      serverBudgetRemaining:
        serverTokenCap > 0 ? Math.max(0, serverTokenCap - totalTokensUsed - totalTokensReserved - totalTokensUnknown) : null,
      byCampaign,
      byModel,
    };
  }

  // ── overview (single-shot console state) ─────────────────────────────────────

  async getOverview(): Promise<AiConsoleOverview> {
    const [settings, usage, serverView] = await Promise.all([
      this.settings.getAll(),
      this.getUsage(),
      this.providers.getServerView(),
    ]);
    return {
      killSwitchEnabled: settings.experimentalAiDm,
      serverTokenCap: settings.aiServerTokenCap,
      allowedModels: serverView?.allowedModels ?? [],
      serverProviderConfigured: !!serverView,
      serverProviderType: serverView?.providerType ?? null,
      serverProviderReady: serverView?.ready ?? false,
      serverCredentialSource: serverView?.credentialSource ?? 'none',
      usage,
    };
  }

  // ── kill switch ──────────────────────────────────────────────────────────────

  /**
   * The global opt-in / kill switch. `false` pauses ALL AI immediately: it flips
   * ServerSettings.experimentalAiDm, which every AI feature refuses on (403, see
   * settings/ai-switch.ts), and aborts every in-flight driver generation (#558), AI map and
   * AI portrait so provider calls stop without waiting for completion.
   */
  async setKillSwitch(enabled: boolean, user: RequestUser): Promise<AiConsoleOverview> {
    await this.settings.update({ experimentalAiDm: enabled });
    if (!enabled) {
      this.driver.cancelAllGenerations();
      this.aiMap.cancelAllForAiOff();
      this.aiPortrait.cancelAllForAiOff();
    }
    await this.audit.log({
      actor: auditActor(user),
      actorRole: 'dm',
      action: enabled ? 'ai-console.enable' : 'ai-console.kill',
      entityType: 'ai-console',
      detail: enabled ? 'AI enabled server-wide' : 'kill switch: all AI paused',
    });
    return this.getOverview();
  }

  // ── budgets & caps ─────────────────────────────────────────────────────────────

  /**
   * Set the server-wide token cap and/or per-campaign seat budgets. The server cap
   * lands in settings (enforced by AiDmService against aggregate usage); each
   * per-campaign entry upserts that seat's tokenBudget ONLY — usage counters are
   * never touched. Omitted fields are left unchanged. Audited.
   */
  async setCaps(input: AiCapsUpdateInput, user: RequestUser): Promise<AiConsoleOverview> {
    const detail: string[] = [];

    if (input.serverTokenCap !== undefined) {
      await this.settings.update({ aiServerTokenCap: input.serverTokenCap });
      detail.push(`serverCap=${input.serverTokenCap}`);
    }

    if (input.campaigns && input.campaigns.length > 0) {
      const ts = nowIso();
      // Validate campaign existence before any writes (#537): a typo must not silently
      // create an orphan seat row pointing at a nonexistent campaign.
      const requestedIds = input.campaigns.map((c) => c.campaignId);
      const existingCampaigns = await this.db
        .select({ id: campaigns.id })
        .from(campaigns)
        .where(inArray(campaigns.id, requestedIds));
      const existingIds = new Set(existingCampaigns.map((r) => r.id));
      const unknown = requestedIds.filter((id) => !existingIds.has(id));
      if (unknown.length > 0) {
        throw new BadRequestException(`Unknown campaign id(s): ${unknown.join(', ')}`);
      }

      for (const c of input.campaigns) {
        const [existing] = await this.db
          .select({ campaignId: aiDmSeats.campaignId })
          .from(aiDmSeats)
          .where(eq(aiDmSeats.campaignId, c.campaignId))
          .limit(1);
        if (existing) {
          await this.db
            .update(aiDmSeats)
            .set({ tokenBudget: c.tokenBudget, updatedAt: ts })
            .where(eq(aiDmSeats.campaignId, c.campaignId));
        } else {
          // Create a (disabled) seat carrying just the budget — the DM still has to
          // enable + point it at a model before any turn can run.
          await this.db.insert(aiDmSeats).values({
            campaignId: c.campaignId,
            enabled: false,
            model: '',
            instructions: '',
            tokenBudget: c.tokenBudget,
            tokensUsed: 0,
            turnCount: 0,
            lastTurnAt: null,
            createdAt: ts,
            updatedAt: ts,
          });
        }
      }
      detail.push(`campaignBudgets=${input.campaigns.length}`);
    }

    await this.audit.log({
      actor: auditActor(user),
      actorRole: 'dm',
      action: 'ai-console.caps',
      entityType: 'ai-console',
      detail: detail.join(', ') || 'no-op',
    });
    return this.getOverview();
  }

  // ── model allowlist ─────────────────────────────────────────────────────────────

  async setAllowlist(models: string[], user: RequestUser): Promise<AiConsoleOverview> {
    await this.providers.setServerAllowedModels(models, user);
    return this.getOverview();
  }

  // ── model pricing (issue #1065) ──────────────────────────────────────────────

  /**
   * The stored price list plus the shipped reference figures.
   *
   * The two are returned SEPARATELY and must stay separate in the UI. `entries` is live
   * pricing that produces dollar figures; `reference` produces nothing until an admin
   * prefills from it and saves. Merging them server-side would recreate the exact ambiguity
   * this design exists to remove — an operator could no longer tell which numbers they had
   * actually vouched for.
   */
  async getPricing(): Promise<AiPricingView> {
    const table = await this.pricing.loadTable();
    return {
      entries: table.entries,
      updatedAt: table.updatedAt,
      updatedBy: table.updatedBy,
      reference: PRICING_REFERENCE.map((r) => ({ ...r })),
      referenceAsOf: PRICING_REFERENCE_AS_OF,
    };
  }

  /** Replace the price list. Audited — pricing decides what DMs are told about real money. */
  async setPricing(entries: AiPricingUpdate['entries'], user: RequestUser): Promise<AiPricingView> {
    const now = nowIso();
    const saved = await this.pricing.saveTable(
      entries.map((e) => ({
        providerType: e.providerType,
        model: e.model,
        baseUrl: e.baseUrl ?? '',
        inputUsdPerMTok: e.inputUsdPerMTok,
        outputUsdPerMTok: e.outputUsdPerMTok,
        source: e.source,
        asOf: e.asOf,
        updatedAt: now,
      })),
      // `updatedBy` deliberately stays the USER id: the pricing view shows who owns the
      // current figures, and a token is a credential a person acted through, not an author.
      user.id,
    );
    await this.audit.log({
      // The audit log answers a different question — what performed this write — so it uses
      // the token-aware label every other audited action in this file uses.
      actor: auditActor(user),
      actorRole: 'admin',
      action: 'ai.pricing.update',
      entityType: 'settings',
      // Counts and provenance, not a price dump — the audit trail answers "who changed the
      // basis of every cost estimate on this server, and when", which is the question here.
      detail: `set AI model pricing: ${saved.entries.length} entr${saved.entries.length === 1 ? 'y' : 'ies'} (${
        saved.entries.filter((e) => e.source === 'reference').length
      } prefilled from the reference list)`,
    });
    return this.getPricing();
  }

  // ── provider health ("test all") ─────────────────────────────────────────────

  /**
   * Probe the server-default provider and every per-campaign override. Reuses
   * AiProviderConfigService.testConnection, which builds the real provider from the
   * decrypted (in-process) config and runs a minimal generation — returning ok/error
   * only, never a credential.
   *
   * Each probe is bounded by {@link AI_CONSOLE_PROBE_TIMEOUT_MS} (issue #1061) so a
   * hanging provider cannot block the admin health endpoint indefinitely. Timed-out
   * probes report `{ ok: false, error: 'timeout' }` and the loop continues.
   */
  async testAll(): Promise<AiProviderHealthEntry[]> {
    const out: AiProviderHealthEntry[] = [];

    const serverView = await this.providers.getServerView();
    if (serverView) {
      const r = await raceProbe(this.providers.testConnection(null, undefined, PROBE_OWN_TIMEOUT_MS), {
        providerType: serverView.providerType,
        model: serverView.model,
      });
      out.push({
        scope: 'server',
        campaignId: null,
        campaignName: null,
        ok: r.ok,
        providerType: r.providerType,
        model: r.model,
        actions: r.actions,
        error: r.error,
      });
    }

    // Every campaign that has its own provider override, joined to its name + type/model
    // so a timed-out probe can still label which provider hung.
    const overrides = await this.db
      .select({
        campaignId: aiProviderConfigs.campaignId,
        campaignName: campaigns.name,
        providerType: aiProviderConfigs.providerType,
        model: aiProviderConfigs.model,
      })
      .from(aiProviderConfigs)
      .leftJoin(campaigns, eq(campaigns.id, aiProviderConfigs.campaignId))
      // #1052: PRIMARY rows only. A campaign with a fallback configured has two rows, and
      // this loop keys on campaignId while `testConnection(campaignId)` re-resolves the
      // effective config — so without the filter the health list would show the SAME probe
      // twice for that campaign, and `AiProviderHealthEntry.scope` has no value that could
      // tell the two entries apart.
      .where(and(eq(aiProviderConfigs.scope, 'campaign'), eq(aiProviderConfigs.role, 'primary')));

    for (const o of overrides) {
      if (o.campaignId == null) continue;
      const r = await raceProbe(this.providers.testConnection(o.campaignId, undefined, PROBE_OWN_TIMEOUT_MS), {
        providerType: o.providerType,
        model: o.model,
      });
      out.push({
        scope: 'campaign',
        campaignId: o.campaignId,
        campaignName: o.campaignName ?? `#${o.campaignId}`,
        ok: r.ok,
        providerType: r.providerType,
        model: r.model,
        actions: r.actions,
        error: r.error,
      });
    }

    return out;
  }
}
