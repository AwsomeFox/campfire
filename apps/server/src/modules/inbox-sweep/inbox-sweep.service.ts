import { Inject, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AiExternalContentPolicy, InboxSweepEntityType, InboxSweepItemResult, InboxSweepJob, InboxSweepOutcome, InboxSweepResult, Note, Role } from '@campfire/schema';
import {
  CharacterCreate,
  CharacterUpdate,
  LocationCreate,
  LocationUpdate,
  NpcCreate,
  NpcUpdate,
  QuestCreate,
  QuestUpdate,
} from '@campfire/schema';
import type { z } from 'zod';
import { DB, type DrizzleDb } from '../../db/db.module';
import { campaignMembers, campaigns, inboxSweepItems, inboxSweepJobs, notes as notesTable } from '../../db/schema';
import { nowIso } from '../../common/time';
import { auditActor, type RequestUser } from '../../common/user.types';
import { NotesService } from '../notes/notes.service';
import { ProposalRecordsService } from '../proposals/proposal-records.service';
import { CampaignsService } from '../campaigns/campaigns.service';
import { AiProviderConfigService } from '../ai-provider-config/ai-provider-config.service';
import { AI_OFF_MESSAGE, assertAiEnabled, isAiEnabled, type AiSwitchSettings } from '../settings/ai-switch';
import { SettingsService } from '../settings/settings.service';
import type { AiProviderConfig } from '../ai-dm/providers';
import { resolveAiProvenanceEgress } from '../../common/ai-provenance-endpoint';
import {
  INBOX_SWEEP_CLASSIFIER,
  InvalidInboxSweepClassificationError,
  NoProviderConfiguredError,
  type InboxSweepClassification,
  type InboxSweepClassifier,
  type InboxSweepContext,
} from './inbox-sweep-classifier';

const ENTITY_SCHEMAS: Record<InboxSweepEntityType, { create: z.ZodTypeAny; update: z.ZodTypeAny }> = {
  quest: { create: QuestCreate, update: QuestUpdate },
  npc: { create: NpcCreate, update: NpcUpdate },
  location: { create: LocationCreate, update: LocationUpdate },
  character: { create: CharacterCreate, update: CharacterUpdate },
};

const UNSUPPORTED_WRITE_REASON =
  'objective ticks, HP changes, and combat/initiative writes are not handled by the inbox sweep — resolve this item directly';

/**
 * better-sqlite3 throws a synchronous Error with `.code` set to SQLITE_CONSTRAINT_*
 * on a unique-index race. Concurrent sweeps can both miss the ledger row, classify the
 * same open note as skip/dismiss, and race the UNIQUE(campaign_id, note_id) insert —
 * recover via findLedger instead of letting that surface as a 500 (same local-helper
 * convention as encounters/members/rules/organized-play).
 */
function isUniqueConstraintError(err: unknown): boolean {
  const code = (err as { code?: string } | undefined)?.code;
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return true;
  const message = err instanceof Error ? err.message : '';
  return /UNIQUE constraint failed/i.test(message);
}

class StaleInboxSweepItemError extends Error {
  constructor() {
    super('inbox item changed or was resolved before the proposal could be filed');
    this.name = 'StaleInboxSweepItemError';
  }
}

/**
 * An `InboxSweepItemResult` plus whether it was RECOVERED from an existing ledger row —
 * either the pre-loop `existingByNote` lookup (a prior, already-acknowledged run) or a
 * same-run concurrent-race recovery via `findLedger` inside `recordSkip`/`recordError`/
 * `applyClassification` — rather than decided fresh by this call (issues #1717/#1724).
 *
 * `resultFromLedger` (below) is the ONLY place a recovered result is ever constructed, so
 * it is also the only place that stamps `recovered: true`; every other constructor of an
 * `InboxSweepItemResult` in this file goes through `freshOutcome`, which is `recovered:
 * false` by construction. Every counting site MUST route through `tallyOutcome` rather than
 * re-deriving "is this new" from `result.outcome` — that per-call-site re-derivation is
 * exactly how two call sites (an inline classifier-error branch and the main per-item loop)
 * independently reached opposite answers for the identical race-recovered case (#1724).
 */
export interface SweepOutcome {
  result: InboxSweepItemResult;
  recovered: boolean;
}

/** Running per-outcome counts for one `sweep()` call. See `tallyOutcome`. */
export interface SweepCounts {
  proposed: number;
  skipped: number;
  errored: number;
  /** Subset of `proposed` that was decided fresh by this call — excludes recovered rows. */
  newlyProposed: number;
  newlySkipped: number;
  newlyErrored: number;
}

export function freshOutcome(result: InboxSweepItemResult): SweepOutcome {
  return { result, recovered: false };
}

/**
 * The single place that turns a `SweepOutcome` into the running counts. `recovered` is read
 * off the outcome, never re-derived — so a recovered `outcome: 'proposed'` (a same-run race
 * recovery, or a prior-run ledger row) always increments the total but never `newlyProposed`,
 * regardless of which of the several call sites below produced it.
 */
export function tallyOutcome(counts: SweepCounts, outcome: SweepOutcome): void {
  const { result, recovered } = outcome;
  if (result.outcome === 'proposed') {
    counts.proposed++;
    if (!recovered) counts.newlyProposed++;
  } else if (result.outcome === 'errored') {
    counts.errored++;
    if (!recovered) counts.newlyErrored++;
  } else {
    counts.skipped++;
    if (!recovered) counts.newlySkipped++;
  }
}

type InboxSweepEgress = 'external' | 'local';
type InboxSweepTx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

interface ExternalAiGate {
  egress: InboxSweepEgress;
  policy: AiExternalContentPolicy;
  consentingMemberIds: ReadonlySet<string>;
}

interface JobRow {
  id: number;
  campaignId: number;
  status: string;
  itemsTotal: number;
  itemsProposed: number;
  itemsSkipped: number;
  itemsErrored: number;
  snapshot: string | null;
  detail: string;
  createdBy: string;
  createdAt: string;
}

function jobToDomain(row: JobRow): InboxSweepJob {
  return {
    id: row.id,
    campaignId: row.campaignId,
    status: row.status as InboxSweepJob['status'],
    itemsTotal: row.itemsTotal,
    itemsProposed: row.itemsProposed,
    itemsSkipped: row.itemsSkipped,
    itemsErrored: row.itemsErrored,
    detail: row.detail,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

/**
 * Inbox sweep orchestration (issue #1644) — the foundation slice of #1306.
 *
 * Reads a campaign's OPEN inbox items, infers create/update/dismiss per capture, files
 * PENDING PROPOSALS ONLY via `ProposalRecordsService.create` (never a direct canon
 * write), and resolves swept items. Intentionally exposes a single entry point
 * (`startInboxSweep`) with no controller-specific shape, so both REST and MCP (#1645)
 * call the exact same path — the parity-without-duplication requirement called out on
 * that issue. Completed jobs persist a snapshot so `getInboxSweepResult` can return the
 * same per-item outcomes on the poll path.
 *
 * AUTHORIZATION: this service does NOT itself check role — the caller (REST controller
 * or MCP tool) must gate with `CampaignAccessService.requireRole(user, campaignId, 'dm')`
 * BEFORE calling `startInboxSweep()`. That call also enforces the archived-campaign
 * read-only gate (issue's requirement #5), since `requireRole` asserts writability by
 * default. Poll reads use `requireRole(..., { allowArchived: true })` so a sweep started
 * before archiving can still be followed to completion. #1450 was a critical hole behind an auth check that
 * looked right from the route name alone — the actual guard here is `requireRole`,
 * never `requireMember({write:true})` (which only asserts the CAMPAIGN is writable, not
 * that the caller holds DM authority).
 *
 * DM-SECRET SAFETY: the campaign-context bootstrap below calls `CampaignsService.summary`
 * with role `'dm'` explicitly (not the caller's role, which is already asserted dm by
 * the guard above) so hidden quests/NPCs and unexplored locations ARE visible to the
 * classifier — the sweep needs to be able to update them. Nothing from that summary
 * reaches a non-DM: the whole flow is dm-gated end to end, and results only ever
 * contain entity ids/types/reasons, never dmSecret text.
 *
 * IDEMPOTENCY: a UNIQUE(campaign_id, note_id) row in `inbox_sweep_items` is written the
 * moment an item's terminal outcome is decided (proposed, skipped, or an unusable
 * classifier error), BEFORE the corresponding
 * inbox item is resolved. A re-sweep sees that ledger row first and skips straight to
 * "resolve if not already resolved" — it never re-classifies or re-files a proposal for
 * a note it has already swept, even if the process crashed between filing the proposal
 * and resolving the note. Consent-withheld and no-provider outcomes deliberately remain
 * unledgered/open because a later consent or provider configuration change can make the
 * item sweepable without manual intervention.
 */
@Injectable()
export class InboxSweepService implements OnModuleInit {
  private readonly logger = new Logger(InboxSweepService.name);

  constructor(
    @Inject(DB) private readonly db: DrizzleDb,
    private readonly notes: NotesService,
    private readonly proposals: ProposalRecordsService,
    private readonly campaigns: CampaignsService,
    private readonly providerConfig: AiProviderConfigService,
    @Inject(INBOX_SWEEP_CLASSIFIER) private readonly classifier: InboxSweepClassifier,
    @Inject(SettingsService) private readonly settings: AiSwitchSettings,
  ) {}

  /**
   * #1716 review: a server that is restarted while a background sweep is running never
   * sees that sweep complete. Reconcile any `running` jobs left by a prior process so
   * clients don't poll them forever. A starting process cannot own a `running` row, so
   * every one of them is an orphan.
   */
  async onModuleInit(): Promise<void> {
    try {
      const stale = await this.db
        .select()
        .from(inboxSweepJobs)
        .where(eq(inboxSweepJobs.status, 'running'))
        .all();
      for (const job of stale) {
        this.logger.warn(`Reconciling stale inbox sweep job ${job.id} (created ${job.createdAt}) as failed`);
        await this.updateJob(job.id, {
          status: 'failed',
          itemsTotal: job.itemsTotal,
          itemsProposed: job.itemsProposed,
          itemsSkipped: job.itemsSkipped,
          itemsErrored: job.itemsErrored,
          detail: 'sweep interrupted by server restart',
        });
      }
    } catch (err) {
      this.logger.error(`Failed to reconcile stale inbox sweep jobs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async startInboxSweep(campaignId: number, user: RequestUser, role: Role): Promise<InboxSweepResult> {
    await assertAiEnabled(this.settings);
    const openItems = await this.notes.listAllInbox(campaignId, false);

    if (openItems.length === 0) {
      const job = await this.insertJob(campaignId, user, 'succeeded', {
        itemsTotal: 0,
        itemsProposed: 0,
        itemsSkipped: 0,
        itemsErrored: 0,
        detail: 'no open inbox items',
      });
      return { job: { ...jobToDomain(job), itemsNewlyProposed: 0, itemsNewlySkipped: 0, itemsNewlyErrored: 0 }, items: [] };
    }

    const job = await this.insertJob(campaignId, user, 'running', {
      itemsTotal: openItems.length,
      itemsProposed: 0,
      itemsSkipped: 0,
      itemsErrored: 0,
      detail: 'sweep in progress',
    });

    // #1716 — run the sweep outside the request/response cycle. The client polls
    // GET /campaigns/:id/inbox/sweep/:jobId for the outcome, so a slow classifier
    // cannot be aborted by the 120s write-budget timeout. Fast sweeps still return
    // the full result in the POST response; slower ones return a running job.
    const sweep = this.performInboxSweep(campaignId, user, role, job, openItems);
    // #1716 review: never leave the background sweep promise unobserved. Once the
    // request returns, an unhandled rejection in the detached promise could terminate
    // the whole Node process. Keep the timer handle so the dangling 8s timeout is
    // cleared if the sweep wins the race.
    sweep.catch((err) => {
      this.logger.error(
        `Background inbox sweep rejected for campaign ${campaignId}, job ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const fastResult = await Promise.race([
        sweep.catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 8000);
        }),
      ]);
      if (fastResult !== null) return fastResult;
      return await this.getInboxSweepResult(campaignId, job.id);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async performInboxSweep(
    campaignId: number,
    user: RequestUser,
    role: Role,
    job: JobRow,
    openItems: Note[],
  ): Promise<InboxSweepResult> {
    const counts: SweepCounts = { proposed: 0, skipped: 0, errored: 0, newlyProposed: 0, newlySkipped: 0, newlyErrored: 0 };
    const results: InboxSweepItemResult[] = [];
    // No point classifying the remaining items — end the whole run with a job-level
    // 'disabled' status, same shape as ScribeService's disabled path.
    const stopDisabled = async (
      disabledReason: NonNullable<InboxSweepJob['disabledReason']>,
      detail: string,
    ): Promise<InboxSweepResult> => {
      const disabledJob = await this.updateJob(job.id, {
        status: 'disabled',
        itemsTotal: openItems.length,
        itemsProposed: counts.proposed,
        itemsSkipped: counts.skipped,
        itemsErrored: counts.errored,
        detail,
        snapshot: this.buildResultSnapshot(results, counts, disabledReason),
      });
      return {
        job: {
          ...jobToDomain(disabledJob),
          disabledReason,
          itemsNewlyProposed: counts.newlyProposed,
          itemsNewlySkipped: counts.newlySkipped,
          itemsNewlyErrored: counts.newlyErrored,
        },
        items: results,
      };
    };

    try {
      const existing = await this.db
        .select()
        .from(inboxSweepItems)
        .where(
          and(
            eq(inboxSweepItems.campaignId, campaignId),
            inArray(inboxSweepItems.noteId, openItems.map((n) => n.id)),
          ),
        );
      const existingByNote = new Map(existing.map((r) => [r.noteId, r]));
      const bodyByNoteId = new Map(openItems.map((n) => [n.id, n.body]));

      const summary = await this.campaigns.summary(campaignId, user, role);
      const context: InboxSweepContext = {
        campaignId,
        quests: (summary?.quests ?? []).map((q) => ({ id: q.id, name: q.title })),
        npcs: (summary?.npcs ?? []).map((n) => ({ id: n.id, name: n.name })),
        locations: (summary?.locations ?? []).map((l) => ({ id: l.id, name: l.name })),
        characters: (summary?.characters ?? []).map((c) => ({ id: c.id, name: c.name })),
      };

      for (const item of openItems) {
        const prior = existingByNote.get(item.id);
        if (prior) {
          // Already swept in an earlier run — never re-classify or re-propose. Self-heal
          // the crash window where a terminal ledger row was written but the inbox close
          // did not complete.
          if (!item.resolved) {
            const link = this.resolveLinkForPrior(prior);
            await this.tryResolve(item.id, user, role, prior.reason, link.entityType, link.entityId);
          }
          const outcome = this.resultFromLedger(item.id, prior, bodyByNoteId.get(item.id) ?? '');
          results.push(outcome.result);
          tallyOutcome(counts, outcome);
          continue;
        }

        const { config } = await this.providerConfig.resolveEffectiveConfigWithEndpointScope(campaignId);
        const externalAiGate = await this.externalAiGate(campaignId, config);
        const withheldReason = this.externalAiWithheldReason(item, externalAiGate);
        if (withheldReason) {
          const outcome = freshOutcome({
            noteId: item.id,
            outcome: 'errored',
            entityType: null,
            entityId: null,
            proposalId: null,
            reason: withheldReason,
            body: item.body,
          });
          results.push(outcome.result);
          tallyOutcome(counts, outcome);
          continue;
        }

        // The sweep runs in the background, so AI may have been switched off since it started.
        // Stop here: items already handled keep their outcome, the rest stay open.
        if (!(await isAiEnabled(this.settings))) return await stopDisabled('server-ai-off', AI_OFF_MESSAGE);

        let classification: InboxSweepClassification;
        try {
          classification = await this.classifier.classify({ noteId: item.id, body: item.body }, context, config);
        } catch (err) {
          if (err instanceof NoProviderConfiguredError) {
            return await stopDisabled('no-provider', 'no AI provider configured for this campaign');
          }
          const reason = `classification failed: ${err instanceof Error ? err.message : String(err)}`;
          if (err instanceof InvalidInboxSweepClassificationError) {
            const outcome = await this.recordError(campaignId, job.id, item.id, reason, user, role, item.body);
            results.push(outcome.result);
            tallyOutcome(counts, outcome);
          } else {
            const outcome = freshOutcome({
              noteId: item.id,
              outcome: 'errored',
              entityType: null,
              entityId: null,
              proposalId: null,
              reason,
              body: item.body,
            });
            results.push(outcome.result);
            tallyOutcome(counts, outcome);
          }
          continue;
        }

        const outcome = await this.applyClassification(
          campaignId,
          job.id,
          item.id,
          item.body,
          item.updatedAt,
          classification,
          user,
          role,
        );
        results.push(outcome.result);
        tallyOutcome(counts, outcome);
      }

      const finalJob = await this.updateJob(job.id, {
        status: 'succeeded',
        itemsTotal: openItems.length,
        itemsProposed: counts.proposed,
        itemsSkipped: counts.skipped,
        itemsErrored: counts.errored,
        detail: `swept ${openItems.length} item(s): ${counts.proposed} proposed, ${counts.skipped} skipped, ${counts.errored} errored`,
        snapshot: this.buildResultSnapshot(results, counts),
      });
      return {
        job: {
          ...jobToDomain(finalJob),
          itemsNewlyProposed: counts.newlyProposed,
          itemsNewlySkipped: counts.newlySkipped,
          itemsNewlyErrored: counts.newlyErrored,
        },
        items: results,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Inbox sweep failed for campaign ${campaignId}, job ${job.id}: ${message}`, err instanceof Error ? err.stack : undefined);
      try {
        const failedJob = await this.updateJob(job.id, {
          status: 'failed',
          itemsTotal: openItems.length,
          itemsProposed: counts.proposed,
          itemsSkipped: counts.skipped,
          itemsErrored: counts.errored,
          detail: `sweep failed: ${message}`,
          snapshot: this.buildResultSnapshot(results, counts),
        });
        if (failedJob) {
          return {
            job: {
              ...jobToDomain(failedJob),
              itemsNewlyProposed: counts.newlyProposed,
              itemsNewlySkipped: counts.newlySkipped,
              itemsNewlyErrored: counts.newlyErrored,
            },
            items: results,
          };
        }
      } catch (updateErr) {
        this.logger.error(
          `Failed to update sweep job ${job.id} to failed: ${updateErr instanceof Error ? updateErr.message : String(updateErr)}`,
        );
      }
      return {
        job: {
          ...jobToDomain(job),
          status: 'failed',
          detail: `sweep failed: ${message}`,
          itemsTotal: openItems.length,
          itemsProposed: counts.proposed,
          itemsSkipped: counts.skipped,
          itemsErrored: counts.errored,
          itemsNewlyProposed: counts.newlyProposed,
          itemsNewlySkipped: counts.newlySkipped,
          itemsNewlyErrored: counts.newlyErrored,
        },
        items: results,
      };
    }
  }

  private buildResultSnapshot(
    items: InboxSweepItemResult[],
    counts: SweepCounts,
    disabledReason?: InboxSweepJob['disabledReason'],
  ): string {
    return JSON.stringify({
      items,
      itemsNewlyProposed: counts.newlyProposed,
      itemsNewlySkipped: counts.newlySkipped,
      itemsNewlyErrored: counts.newlyErrored,
      disabledReason,
    });
  }

  async getInboxSweepResult(campaignId: number, jobId: number): Promise<InboxSweepResult> {
    const [jobRow] = await this.db
      .select()
      .from(inboxSweepJobs)
      .where(and(eq(inboxSweepJobs.id, jobId), eq(inboxSweepJobs.campaignId, campaignId)))
      .limit(1);
    if (!jobRow) throw new NotFoundException('Inbox sweep job not found');

    // #1716 review: completed sweeps store the exact `InboxSweepResult` returned by the
    // synchronous path. This preserves per-item outcomes that are deliberately not written
    // to the idempotency ledger (consent-withheld, no-provider, non-deterministic errors)
    // and the correct `itemsNewly*` breakdown for clients.
    const snapshot = (jobRow as JobRow).snapshot;
    if (snapshot) {
      try {
        const parsed = JSON.parse(snapshot) as {
          items: InboxSweepItemResult[];
          itemsNewlyProposed: number;
          itemsNewlySkipped: number;
          itemsNewlyErrored: number;
          disabledReason?: InboxSweepJob['disabledReason'];
        };
        const job = jobToDomain(jobRow as JobRow);
        return {
          job: {
            ...job,
            itemsNewlyProposed: parsed.itemsNewlyProposed,
            itemsNewlySkipped: parsed.itemsNewlySkipped,
            itemsNewlyErrored: parsed.itemsNewlyErrored,
            disabledReason: parsed.disabledReason,
          },
          items: parsed.items,
        };
      } catch (err) {
        this.logger.error(`Failed to parse inbox sweep snapshot for job ${jobId}: ${err instanceof Error ? err.message : String(err)}`);
        // fall through to the reconstructed path
      }
    }

    const itemRows = await this.db
      .select({
        noteId: inboxSweepItems.noteId,
        outcome: inboxSweepItems.outcome,
        entityType: inboxSweepItems.entityType,
        entityId: inboxSweepItems.entityId,
        proposalId: inboxSweepItems.proposalId,
        reason: inboxSweepItems.reason,
        body: notesTable.body,
      })
      .from(inboxSweepItems)
      .leftJoin(notesTable, eq(inboxSweepItems.noteId, notesTable.id))
      .where(and(eq(inboxSweepItems.jobId, jobId), eq(inboxSweepItems.campaignId, campaignId)))
      .orderBy(inboxSweepItems.id);

    const items: InboxSweepItemResult[] = itemRows.map((row) => ({
      noteId: row.noteId,
      outcome: row.outcome as InboxSweepItemResult['outcome'],
      entityType: (row.entityType as InboxSweepItemResult['entityType']) ?? null,
      entityId: row.entityId ?? null,
      proposalId: row.proposalId ?? null,
      reason: row.reason,
      body: row.body ?? undefined,
    }));

    const job = jobToDomain(jobRow as JobRow);
    const proposedCount = items.filter((i) => i.outcome === 'proposed').length;
    const skippedCount = items.filter((i) => i.outcome === 'skipped').length;
    const erroredCount = items.filter((i) => i.outcome === 'errored').length;

    return {
      job: {
        ...job,
        itemsProposed: Math.max(job.itemsProposed, proposedCount),
        itemsSkipped: Math.max(job.itemsSkipped, skippedCount),
        itemsErrored: Math.max(job.itemsErrored, erroredCount),
      },
      items,
    };
  }

  private async applyClassification(
    campaignId: number,
    jobId: number,
    noteId: number,
    originalBody: string,
    originalUpdatedAt: string,
    classification: InboxSweepClassification,
    user: RequestUser,
    role: Role,
  ): Promise<SweepOutcome> {
    const supportedEntityType =
      classification.entityType != null && classification.entityType in ENTITY_SCHEMAS ? classification.entityType : null;

    if (classification.action === 'unsupported' || (classification.action !== 'dismiss' && !supportedEntityType)) {
      const reason =
        classification.action === 'unsupported'
          ? classification.reason || UNSUPPORTED_WRITE_REASON
          : `entity type "${classification.entityType ?? 'unknown'}" is not supported by the inbox sweep`;
      return this.recordSkip(campaignId, jobId, noteId, reason, user, role, originalBody);
    }

    if (classification.action === 'dismiss') {
      const reason = classification.reason || 'no canon change needed';
      return this.recordSkip(campaignId, jobId, noteId, reason, user, role, originalBody);
    }

    // action is 'create' or 'update', entityType is one of the four supported types.
    const entityType = supportedEntityType as InboxSweepEntityType;
    const schemas = ENTITY_SCHEMAS[entityType];
    const targetId = classification.action === 'update' ? classification.targetId : null;
    if (classification.action === 'update' && targetId === null) {
      const reason = `model proposed an update to ${entityType} with no targetId`;
      return this.recordError(campaignId, jobId, noteId, reason, user, role, originalBody);
    }

    let validated: Record<string, unknown>;
    try {
      const schema = classification.action === 'create' ? schemas.create : schemas.update;
      validated = schema.parse(classification.fields) as Record<string, unknown>;
    } catch (err) {
      const reason = `${entityType} ${classification.action} payload failed validation: ${err instanceof Error ? err.message : String(err)}`;
      return this.recordError(campaignId, jobId, noteId, reason, user, role, originalBody);
    }

    try {
      const { proposal, result: reason } = await this.proposals.createWithTransaction(
        campaignId,
        entityType,
        targetId,
        classification.action,
        validated,
        user,
        role,
        (tx, proposalRow) => {
          this.assertInboxItemStillCurrent(tx, noteId, originalBody, originalUpdatedAt);
          const reason = classification.reason || `filed as ${classification.action} proposal #${proposalRow.id}`;
          const ts = nowIso();
          tx.insert(inboxSweepItems)
            .values({
              campaignId,
              noteId,
              jobId,
              outcome: 'proposed',
              entityType,
              entityId: targetId,
              proposalId: proposalRow.id,
              reason,
              createdAt: ts,
              updatedAt: ts,
            })
            .run();
          return reason;
        },
      );
      await this.tryResolve(
        noteId,
        user,
        role,
        `filed as ${classification.action} proposal #${proposal.id}: ${reason}`,
        classification.action === 'update' ? entityType : null,
        classification.action === 'update' ? targetId : null,
      );
      return freshOutcome({ noteId, outcome: 'proposed', entityType, entityId: targetId, proposalId: proposal.id, reason, body: originalBody });
    } catch (err) {
      if (err instanceof StaleInboxSweepItemError) {
        return freshOutcome({
          noteId,
          outcome: 'errored',
          entityType: null,
          entityId: null,
          proposalId: null,
          reason: `${err.message}; re-run the sweep if it is still open`,
          body: originalBody,
        });
      }
      if (err instanceof NotFoundException) {
        const reason = `failed to file ${classification.action} proposal: ${err.message}`;
        return this.recordError(campaignId, jobId, noteId, reason, user, role, originalBody);
      }
      const concurrent = await this.findLedger(campaignId, noteId);
      if (concurrent) {
        const link = this.resolveLinkForPrior(concurrent);
        await this.tryResolve(noteId, user, role, concurrent.reason, link.entityType, link.entityId);
        return this.resultFromLedger(noteId, concurrent, originalBody);
      }
      const reason = `failed to file ${classification.action} proposal: ${err instanceof Error ? err.message : String(err)}`;
      return freshOutcome({ noteId, outcome: 'errored', entityType: null, entityId: null, proposalId: null, reason, body: originalBody });
    }
  }

  /**
   * Persist a skipped ledger row + resolve the inbox item. Concurrent sweeps can race
   * the UNIQUE(campaign_id, note_id) insert on the skip/dismiss path the same way the
   * create/update path races proposal+ledger — recover from the winner's row instead of
   * letting the constraint error abort the whole job.
   */
  private async recordSkip(
    campaignId: number,
    jobId: number,
    noteId: number,
    reason: string,
    user: RequestUser,
    role: Role,
    body: string,
  ): Promise<SweepOutcome> {
    try {
      await this.persistLedger(campaignId, jobId, noteId, 'skipped', null, null, null, reason);
    } catch (err) {
      const concurrent = await this.findLedger(campaignId, noteId);
      if (concurrent) {
        const link = this.resolveLinkForPrior(concurrent);
        await this.tryResolve(noteId, user, role, concurrent.reason, link.entityType, link.entityId);
        return this.resultFromLedger(noteId, concurrent, body);
      }
      const message = err instanceof Error ? err.message : String(err);
      if (!isUniqueConstraintError(err)) {
        this.logger.warn(`Failed to persist skip ledger for inbox item ${noteId}: ${message}`);
      }
      // Same graceful-degradation contract as the create/update path: a single item's
      // ledger-write failure must never abort the whole sweep loop and strand every
      // remaining item without a result. With no ledger row, this item can be retried on
      // a later sweep if it was not resolved by hand.
      return freshOutcome({
        noteId,
        outcome: 'errored',
        entityType: null,
        entityId: null,
        proposalId: null,
        reason: `failed to record skip: ${message}`,
        body,
      });
    }
    await this.tryResolve(noteId, user, role, reason, null, null);
    return freshOutcome({ noteId, outcome: 'skipped', entityType: null, entityId: null, proposalId: null, reason, body });
  }

  /**
   * Persist a terminal classifier error and resolve the inbox item so deterministic bad
   * model output (invalid payload, missing target, unparsable response) does not hot-loop
   * on every sweep. Consent/provider-configuration gates do not use this helper because
   * those conditions can become sweepable later without editing the inbox item.
   */
  private async recordError(
    campaignId: number,
    jobId: number,
    noteId: number,
    reason: string,
    user: RequestUser,
    role: Role,
    body: string,
  ): Promise<SweepOutcome> {
    try {
      await this.persistLedger(campaignId, jobId, noteId, 'errored', null, null, null, reason);
    } catch (err) {
      const concurrent = await this.findLedger(campaignId, noteId);
      if (concurrent) {
        const link = this.resolveLinkForPrior(concurrent);
        await this.tryResolve(noteId, user, role, concurrent.reason, link.entityType, link.entityId);
        return this.resultFromLedger(noteId, concurrent, body);
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to persist error ledger for inbox item ${noteId}: ${message}`);
      return freshOutcome({
        noteId,
        outcome: 'errored',
        entityType: null,
        entityId: null,
        proposalId: null,
        reason: `failed to record error: ${message}`,
        body,
      });
    }

    await this.tryResolve(noteId, user, role, reason, null, null);
    return freshOutcome({ noteId, outcome: 'errored', entityType: null, entityId: null, proposalId: null, reason, body });
  }

  /** Best-effort: the ledger row above is what makes a re-sweep idempotent, not this. */
  private async tryResolve(
    noteId: number,
    user: RequestUser,
    role: Role,
    resolvedNote: string,
    entityType: InboxSweepEntityType | null,
    entityId: number | null,
  ): Promise<void> {
    try {
      await this.notes.resolveInbox(
        noteId,
        {
          resolvedNote: resolvedNote.slice(0, 1000),
          entityType,
          entityId,
        },
        user,
        role,
      );
    } catch (err) {
      // Already resolved with a different terminal payload, or some other transient
      // failure — the ledger row already recorded the outcome, so a later sweep (or the
      // DM resolving it by hand) is what happens next. Not fatal to this run.
      this.logger.warn(
        `Failed to resolve inbox item ${noteId} after sweep decision: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private resolveLinkForPrior(row: typeof inboxSweepItems.$inferSelect): {
    entityType: InboxSweepEntityType | null;
    entityId: number | null;
  } {
    if (row.entityId == null) return { entityType: null, entityId: null };
    return { entityType: (row.entityType as InboxSweepEntityType | null) ?? null, entityId: row.entityId };
  }

  /**
   * The ONLY place a recovered `SweepOutcome` is constructed (issues #1717/#1724) — every
   * call site that recovers a row from the ledger (the pre-loop prior-run lookup, or a
   * same-run concurrent-race recovery) must route through here, never build its own
   * `{ result, recovered: true }` by hand, so "is this recovered" has exactly one answer.
   */
  private resultFromLedger(noteId: number, row: typeof inboxSweepItems.$inferSelect, body: string): SweepOutcome {
    return {
      result: {
        noteId,
        outcome: row.outcome as InboxSweepOutcome,
        entityType: (row.entityType as InboxSweepEntityType | null) ?? null,
        entityId: row.entityId,
        proposalId: row.proposalId,
        reason: row.reason || 'previously swept',
        body,
      },
      recovered: true,
    };
  }

  private async findLedger(campaignId: number, noteId: number): Promise<typeof inboxSweepItems.$inferSelect | null> {
    const [row] = await this.db
      .select()
      .from(inboxSweepItems)
      .where(and(eq(inboxSweepItems.campaignId, campaignId), eq(inboxSweepItems.noteId, noteId)))
      .limit(1);
    return row ?? null;
  }

  private assertInboxItemStillCurrent(
    tx: InboxSweepTx,
    noteId: number,
    originalBody: string,
    originalUpdatedAt: string,
  ): void {
    const current = tx
      .select({ id: notesTable.id })
      .from(notesTable)
      .where(
        and(
          eq(notesTable.id, noteId),
          eq(notesTable.kind, 'inbox'),
          eq(notesTable.resolved, false),
          eq(notesTable.body, originalBody),
          eq(notesTable.updatedAt, originalUpdatedAt),
          isNull(notesTable.deletedAt),
          isNull(notesTable.quarantinedAt),
        ),
      )
      .limit(1)
      .get();
    if (!current) throw new StaleInboxSweepItemError();
  }

  /**
   * The configured/operator-declared-local decision lives in `resolveAiProvenanceEgress`
   * (`common/ai-provenance-endpoint.ts`), shared with `ScribeService` and `CoDmService` so
   * the three cannot drift (#1993 review).
   */
  private resolveEgress(config: AiProviderConfig | null): InboxSweepEgress {
    return resolveAiProvenanceEgress(config !== null);
  }

  private async aiContentPolicy(campaignId: number): Promise<AiExternalContentPolicy> {
    const [row] = await this.db
      .select({ aiExternalContentPolicy: campaigns.aiExternalContentPolicy })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .limit(1);
    return (row?.aiExternalContentPolicy ?? 'member_consent') as AiExternalContentPolicy;
  }

  private async consentingMemberIds(campaignId: number): Promise<Set<string>> {
    const rows = await this.db
      .select({ userId: campaignMembers.userId })
      .from(campaignMembers)
      .where(and(eq(campaignMembers.campaignId, campaignId), eq(campaignMembers.aiExternalUseConsent, true)));
    return new Set(rows.map((row) => String(row.userId)));
  }

  private async externalAiGate(campaignId: number, config: AiProviderConfig | null): Promise<ExternalAiGate> {
    const egress = this.resolveEgress(config);
    const policy = await this.aiContentPolicy(campaignId);
    const consentingMemberIds =
      egress === 'external' && policy === 'member_consent'
        ? await this.consentingMemberIds(campaignId)
        : new Set<string>();
    return { egress, policy, consentingMemberIds };
  }

  private externalAiWithheldReason(
    item: { authorUserId: string | null },
    gate: ExternalAiGate,
  ): string | null {
    if (gate.egress !== 'external') return null;
    if (gate.policy === 'disabled') {
      return "withheld because this campaign's AI content policy disallows external use of member-authored inbox captures";
    }
    const authorUserId = item.authorUserId ?? '';
    if (authorUserId && gate.consentingMemberIds.has(authorUserId)) return null;
    return 'withheld pending author consent for external AI use';
  }

  private async persistLedger(
    campaignId: number,
    jobId: number,
    noteId: number,
    outcome: InboxSweepOutcome,
    entityType: InboxSweepEntityType | null,
    entityId: number | null,
    proposalId: number | null,
    reason: string,
  ): Promise<void> {
    const ts = nowIso();
    await this.db.insert(inboxSweepItems).values({
      campaignId,
      noteId,
      jobId,
      outcome,
      entityType,
      entityId,
      proposalId,
      reason,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  private async insertJob(
    campaignId: number,
    user: RequestUser,
    status: InboxSweepJob['status'],
    counts: { itemsTotal: number; itemsProposed: number; itemsSkipped: number; itemsErrored: number; detail: string; snapshot?: string | null },
  ): Promise<JobRow> {
    const [row] = await this.db
      .insert(inboxSweepJobs)
      .values({
        campaignId,
        status,
        itemsTotal: counts.itemsTotal,
        itemsProposed: counts.itemsProposed,
        itemsSkipped: counts.itemsSkipped,
        itemsErrored: counts.itemsErrored,
        snapshot: counts.snapshot ?? null,
        detail: counts.detail,
        createdBy: auditActor(user),
        createdAt: nowIso(),
      })
      .returning();
    return row as JobRow;
  }

  private async updateJob(
    jobId: number,
    patch: { status: InboxSweepJob['status']; itemsTotal: number; itemsProposed: number; itemsSkipped: number; itemsErrored: number; detail: string; snapshot?: string | null },
  ): Promise<JobRow> {
    const [row] = await this.db
      .update(inboxSweepJobs)
      .set({
        status: patch.status,
        itemsTotal: patch.itemsTotal,
        itemsProposed: patch.itemsProposed,
        itemsSkipped: patch.itemsSkipped,
        itemsErrored: patch.itemsErrored,
        snapshot: patch.snapshot ?? null,
        detail: patch.detail,
      })
      .where(eq(inboxSweepJobs.id, jobId))
      .returning();
    return row as JobRow;
  }
}
