import { BadRequestException, Inject, Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { and, asc, eq, inArray, max, sql } from 'drizzle-orm';
import type { z } from 'zod';
import {
  QuestCreate,
  QuestUpdate,
  QuestStatusPatch,
  ObjectiveCreate,
  ObjectivePatch,
  ObjectiveReorder,
  QuestListObjective,
} from '@campfire/schema';
import type { Quest, QuestListItem, QuestObjective, Role } from '@campfire/schema';
import { DB, type DrizzleDb } from '../../db/db.module';
import { quests, questObjectives, npcs, sessions } from '../../db/schema';
import { nowIso } from '../../common/time';
import { notDeleted } from '../../common/soft-delete';
import { redactSecret, redactSecrets, filterHidden, isVisibleTo, resolveCreateHidden } from '../../common/redact';
import { LINKED_THINGS, withoutUnseenLinks } from '../../common/anchor-visibility';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RevisionsService } from '../revisions/revisions.service';
import { auditActor } from '../../common/user.types';
import type { RequestUser } from '../../common/user.types';

type QuestCreateInput = z.infer<typeof QuestCreate>;
type QuestUpdateInput = z.infer<typeof QuestUpdate>;
type QuestStatusPatchInput = z.infer<typeof QuestStatusPatch>;
type ObjectiveCreateInput = z.infer<typeof ObjectiveCreate>;
type ObjectivePatchInput = z.infer<typeof ObjectivePatch>;
type ObjectiveReorderInput = z.infer<typeof ObjectiveReorder>;

export function toDomain(row: typeof quests.$inferSelect): Quest {
  return {
    id: row.id,
    campaignId: row.campaignId,
    parentId: row.parentId,
    title: row.title,
    body: row.body,
    status: row.status as Quest['status'],
    giverNpcId: row.giverNpcId,
    reward: row.reward,
    dmSecret: row.dmSecret,
    hidden: row.hidden,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function objectiveToDomain(row: typeof questObjectives.$inferSelect): QuestObjective {
  return {
    id: row.id,
    questId: row.questId,
    text: row.text,
    done: row.done,
    sortOrder: row.sortOrder,
  };
}

@Injectable()
export class QuestsService {
  constructor(
    @Inject(DB) private readonly db: DrizzleDb,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly revisions: RevisionsService,
  ) {}

  /**
   * Emit the party-facing notifications for a quest write (issue #263) by diffing the
   * pre/post rows: a quest becoming `completed`, or a hidden quest becoming visible
   * (hidden -> not hidden), each pings the whole campaign once. Secrecy is respected —
   * a quest that is STILL hidden after the write never notifies players (its very
   * existence is dm-only, #42), so completing a hidden quest stays silent until it's
   * revealed. `dmSecret` doesn't gate visibility (only that one field is redacted), so
   * it's irrelevant here. Best-effort, like every other notify* emitter.
   */
  private async notifyQuestChange(before: typeof quests.$inferSelect, after: typeof quests.$inferSelect, user: RequestUser): Promise<void> {
    // Reveal: a quest the party couldn't see is now on the board.
    if (before.hidden && !after.hidden) {
      await this.notifications.notifyCampaign(after.campaignId, user, {
        type: 'quest_updated',
        title: `New quest revealed: ${after.title}`,
        entityType: 'quest',
        entityId: after.id,
        actorName: user.name,
      });
    }
    // Completion: only announce for a quest the party can actually see.
    if (!after.hidden && before.status !== 'completed' && after.status === 'completed') {
      await this.notifications.notifyCampaign(after.campaignId, user, {
        type: 'quest_updated',
        title: `Quest completed: ${after.title}`,
        entityType: 'quest',
        entityId: after.id,
        actorName: user.name,
      });
    }
  }

  async listForCampaign(campaignId: number, role: Role): Promise<Quest[]> {
    // Order by sortOrder (then id as a stable tiebreaker) so the quest board and
    // every other reader honor the DM-controlled ordering — previously this was
    // rowid order and quest.sortOrder was a silent no-op (#100). A flat sort is
    // enough for the two-level board: the UI groups by parentId while preserving
    // this array order, so siblings within each parent group stay sorted too.
    const rows = await this.db
      .select()
      .from(quests)
      .where(and(eq(quests.campaignId, campaignId), notDeleted(quests.deletedAt)))
      .orderBy(asc(quests.sortOrder), asc(quests.id));
    // Drop hidden quests wholesale for non-DM BEFORE redacting dmSecret (issue #42).
    return withoutUnseenLinks(this.db, campaignId, redactSecrets(filterHidden(rows.map(toDomain), role), role), LINKED_THINGS.quest, role);
  }

  async listForCampaignByStatus(campaignId: number, status: string | undefined, role: Role): Promise<Quest[]> {
    const all = await this.listForCampaign(campaignId, role);
    return status ? all.filter((q) => q.status === status) : all;
  }

  async listForCampaignWithObjectives(campaignId: number, role: Role) {
    return this.embedObjectives(await this.listForCampaign(campaignId, role));
  }

  /**
   * Bounded quest-board projection (#786): counts every objective in SQL but
   * returns only the first incomplete objective body in (sortOrder, id) order.
   * Hidden filtering and dmSecret redaction happen in listForCampaignByStatus
   * before objective ids are queried, so a non-DM cannot infer a hidden quest or
   * receive one of its objective texts.
   */
  async listForCampaignByStatusWithProgress(
    campaignId: number,
    status: string | undefined,
    role: Role,
  ): Promise<QuestListItem[]> {
    const questList = await this.listForCampaignByStatus(campaignId, status, role);
    if (questList.length === 0) return [];

    // Drizzle emits an unqualified column name when a schema column is interpolated
    // inside a scalar subquery. SQLite would then resolve `id` to the inner objective
    // row, not the outer quest, so keep the static outer identifier qualified.
    const outerQuestId = sql`${sql.identifier('quests')}.${sql.identifier('id')}`;
    const progressRows = await this.db
      .select({
        questId: quests.id,
        total: sql<number>`count(${questObjectives.id})`,
        completed: sql<number>`coalesce(sum(case when ${questObjectives.done} = 1 then 1 else 0 end), 0)`,
        // Return id + text from one ordered lookup instead of repeating the same
        // correlated subquery for each field. Counts are computed by the grouped
        // join, so the poll performs only this one per-quest lookup.
        nextObjectiveJson: sql<string | null>`(
          select json_object('id', next_objective.id, 'text', next_objective.text)
          from quest_objectives as next_objective
          where next_objective.quest_id = ${outerQuestId}
            and next_objective.done = 0
          order by next_objective.sort_order asc, next_objective.id asc
          limit 1
        )`,
      })
      .from(quests)
      .leftJoin(questObjectives, eq(questObjectives.questId, quests.id))
      .where(inArray(quests.id, questList.map((q) => q.id)))
      .groupBy(quests.id);

    const progressByQuest = new Map(progressRows.map((row) => [row.questId, row]));
    return questList.map((quest) => {
      const progress = progressByQuest.get(quest.id);
      const nextObjective = progress?.nextObjectiveJson
        ? QuestListObjective.parse(JSON.parse(progress.nextObjectiveJson) as unknown)
        : null;
      return {
        ...quest,
        objectiveProgress: {
          completed: progress?.completed ?? 0,
          total: progress?.total ?? 0,
        },
        nextObjective,
      };
    });
  }

  /**
   * The reference instant for "what changed since last session" (#66): the most
   * recent session's date, taken as max(playedAt ?? createdAt) across the
   * campaign's sessions. playedAt (the night it was played) is the natural anchor;
   * we fall back to createdAt when a session has no recorded date so a dateless
   * log still moves the marker rather than being skipped. Returns null when the
   * campaign has no sessions — there's then nothing to diff against.
   */
  private async latestSessionDate(campaignId: number): Promise<string | null> {
    const rows = await this.db
      .select({ playedAt: sessions.playedAt, createdAt: sessions.createdAt })
      .from(sessions)
      .where(and(eq(sessions.campaignId, campaignId), notDeleted(sessions.deletedAt)));
    let latest: string | null = null;
    for (const r of rows) {
      const ref = r.playedAt ?? r.createdAt;
      if (ref && (latest == null || ref > latest)) latest = ref;
    }
    return latest;
  }

  /**
   * Quests touched since a reference instant (#66) — the data behind the Quests
   * "what changed since last session" indicator. `since` defaults to the campaign's
   * latest session date but may be overridden (e.g. the player's last visit).
   * A quest counts as changed when its updatedAt is at/after `since`; ISO-8601
   * strings compare lexicographically, and a date-only `since` (YYYY-MM-DD) is a
   * prefix of any same-day timestamp, so a same-day edit still registers. Reuses
   * listForCampaign so hidden-filtering, dmSecret redaction and board ordering all
   * carry over. When there's no session to diff against (`since` null), nothing is
   * reported changed rather than flagging every quest.
   */
  async changesSince(campaignId: number, sinceParam: string | undefined, role: Role): Promise<{ since: string | null; quests: Quest[] }> {
    const since = sinceParam && sinceParam.trim() !== '' ? sinceParam : await this.latestSessionDate(campaignId);
    const all = await this.listForCampaign(campaignId, role);
    const changed = since == null ? [] : all.filter((q) => q.updatedAt >= since);
    return { since, quests: changed };
  }

  /** Latest session reference instant — exposed for catch-up (#549) and other since-based diffs. */
  async referenceSessionDate(campaignId: number): Promise<string | null> {
    return this.latestSessionDate(campaignId);
  }

  /**
   * Embed each quest's objectives WITHOUT an N+1 (#72): the previous version ran
   * one objectives query per quest — O(quests) round-trips on the single most-called
   * aggregate (summary + quest board). Now a single `WHERE quest_id IN (...)` pulls
   * every objective for the whole list, and we group in JS by questId. The global
   * ORDER BY (sortOrder, id) preserves each quest's per-objective ordering because
   * grouping keeps the rows' relative order — identical output to the old per-quest
   * `objectivesForQuest` query, just batched.
   */
  private async embedObjectives(questList: Quest[]) {
    if (questList.length === 0) return [];
    const questIds = questList.map((q) => q.id);
    const rows = await this.db
      .select()
      .from(questObjectives)
      .where(inArray(questObjectives.questId, questIds))
      .orderBy(asc(questObjectives.sortOrder), asc(questObjectives.id));
    const byQuest = new Map<number, QuestObjective[]>();
    for (const row of rows) {
      const objective = objectiveToDomain(row);
      const bucket = byQuest.get(objective.questId);
      if (bucket) bucket.push(objective);
      else byQuest.set(objective.questId, [objective]);
    }
    return questList.map((q) => ({ ...q, objectives: byQuest.get(q.id) ?? [] }));
  }

  private async objectivesForQuest(questId: number): Promise<QuestObjective[]> {
    const rows = await this.db
      .select()
      .from(questObjectives)
      .where(eq(questObjectives.questId, questId))
      .orderBy(asc(questObjectives.sortOrder), asc(questObjectives.id));
    return rows.map(objectiveToDomain);
  }

  async getRowOrThrow(id: number, includeDeleted = false) {
    const [row] = await this.db.select().from(quests).where(eq(quests.id, id)).limit(1);
    // A trashed quest (soft-deleted, #116) reads as nonexistent on every normal path;
    // restore() passes includeDeleted to reach it.
    if (!row || (!includeDeleted && row.deletedAt != null)) throw new NotFoundException(`Quest ${id} not found`);
    return row;
  }

  async getOrThrow(id: number, role: Role): Promise<Quest> {
    const row = await this.getRowOrThrow(id);
    const quest = toDomain(row);
    // A hidden quest must be indistinguishable from a nonexistent one for non-DM —
    // 404 (not 403), so its very existence isn't leaked (issue #42).
    if (!isVisibleTo(quest, role)) throw new NotFoundException(`Quest ${id} not found`);
    const [readable] = await withoutUnseenLinks(this.db, quest.campaignId, [redactSecret(quest, role)], LINKED_THINGS.quest, role);
    return readable;
  }

  async getWithObjectivesOrThrow(id: number, role: Role) {
    const quest = await this.getOrThrow(id, role);
    const objectives = await this.objectivesForQuest(id);
    return { ...quest, objectives };
  }

  /**
   * parentId (self-referencing quests.id) and giverNpcId (npcs.id) are FK-shaped fields
   * that previously accepted any integer with no existence/campaign check — a nonexistent
   * id, or another campaign's quest/npc id, would silently pass through. `excludeQuestId`
   * (update only) additionally rejects a quest naming itself as its own parent.
   */
  private async validateParentRef(parentId: number | null | undefined, campaignId: number, excludeQuestId?: number): Promise<void> {
    if (parentId == null) return;
    if (excludeQuestId != null && parentId === excludeQuestId) {
      throw new BadRequestException('A quest cannot be its own parent');
    }
    const [row] = await this.db
      .select({ id: quests.id })
      .from(quests)
      .where(and(eq(quests.id, parentId), eq(quests.campaignId, campaignId), notDeleted(quests.deletedAt)))
      .limit(1);
    if (!row) throw new BadRequestException(`parentId ${parentId} does not exist in this campaign`);
    // Reject cycles: setting quest `excludeQuestId`'s parent to `parentId` must not
    // make the quest its own ancestor (#95). Walk parentId's ancestor chain upward;
    // if we reach the quest being updated, the edge would close a loop and both
    // quests would fall off the board (neither is a root). Create has no id yet, so
    // it can never form a cycle — this only runs on update (excludeQuestId set).
    if (excludeQuestId != null) {
      await this.assertNoAncestorCycle(parentId, excludeQuestId, campaignId);
    }
  }

  /**
   * Walk the parent chain starting at `startParentId`. Throws 400 if it reaches
   * `questId` (the quest being reparented) — that would create a cycle. A local
   * `seen` set guards against looping forever on pre-existing cyclic legacy rows
   * that don't involve `questId`.
   */
  private async assertNoAncestorCycle(startParentId: number, questId: number, campaignId: number): Promise<void> {
    let cursor: number | null = startParentId;
    const seen = new Set<number>();
    while (cursor != null) {
      if (cursor === questId) {
        throw new BadRequestException('parentId would create a cycle: a quest cannot be its own ancestor');
      }
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const [row]: { parentId: number | null }[] = await this.db
        .select({ parentId: quests.parentId })
        .from(quests)
        .where(and(eq(quests.id, cursor), eq(quests.campaignId, campaignId)))
        .limit(1);
      cursor = row?.parentId ?? null;
    }
  }

  private async validateGiverNpcRef(giverNpcId: number | null | undefined, campaignId: number): Promise<void> {
    if (giverNpcId == null) return;
    const [row] = await this.db
      .select({ id: npcs.id })
      .from(npcs)
      .where(and(eq(npcs.id, giverNpcId), eq(npcs.campaignId, campaignId), notDeleted(npcs.deletedAt)))
      .limit(1);
    if (!row) throw new BadRequestException(`giverNpcId ${giverNpcId} does not exist in this campaign`);
  }

  async create(campaignId: number, input: QuestCreateInput, user: RequestUser, role: Role): Promise<Quest> {
    await this.validateParentRef(input.parentId, campaignId);
    await this.validateGiverNpcRef(input.giverNpcId, campaignId);
    const ts = nowIso();
    const [row] = await this.db
      .insert(quests)
      .values({
        campaignId,
        parentId: input.parentId ?? null,
        title: input.title,
        body: input.body ?? '',
        status: input.status ?? 'available',
        giverNpcId: input.giverNpcId ?? null,
        reward: input.reward ?? '',
        dmSecret: input.dmSecret ?? '',
        // Private-by-default prep (#754): omit → DM-only; pass false to reveal at create.
        hidden: resolveCreateHidden(input.hidden),
        sortOrder: input.sortOrder ?? 0,
        createdAt: ts,
        updatedAt: ts,
      })
      .returning();
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'quest.create',
      entityType: 'quest',
      entityId: row.id,
      campaignId,
    });
    // Initial prose tip so the first overwrite keeps real authorship (#813).
    if (row.body !== '') {
      await this.revisions.commitProseVersion({
        entityType: 'quest',
        entityId: row.id,
        campaignId,
        priorProse: '',
        nextProse: row.body,
        user,
      });
    }
    return redactSecret(toDomain(row), role);
  }

  async update(
    id: number,
    input: QuestUpdateInput,
    user: RequestUser,
    role: Role,
    opts?: { expectedUpdatedAt?: string },
  ): Promise<Quest> {
    const existing = await this.getRowOrThrow(id);
    // Optimistic concurrency (#157): 409 on a stale expectedUpdatedAt before any write.
    this.revisions.assertNotStale(existing, opts?.expectedUpdatedAt);
    await this.validateParentRef(input.parentId, existing.campaignId, id);
    await this.validateGiverNpcRef(input.giverNpcId, existing.campaignId);
    // Commit an immutable prose version when the body changes (#157/#813).
    if (input.body !== undefined && input.body !== existing.body) {
      await this.revisions.commitProseVersion({
        entityType: 'quest',
        entityId: id,
        campaignId: existing.campaignId,
        priorProse: existing.body,
        nextProse: input.body,
        user,
      });
    }
    const [row] = await this.db
      .update(quests)
      .set({ ...input, updatedAt: nowIso() })
      .where(eq(quests.id, id))
      .returning();
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'quest.update',
      entityType: 'quest',
      entityId: id,
      campaignId: existing.campaignId,
      // #161: record the changed fields so the audit log is a real delta channel
      // (empty detail before). Matches the characters/encounters/members convention.
      detail: JSON.stringify(input),
    });
    // A quest edit can both reveal (hidden -> visible) and complete in one PATCH —
    // notifyQuestChange handles either transition off the pre/post diff (#263).
    await this.notifyQuestChange(existing, row, user);
    return redactSecret(toDomain(row), role);
  }

  /**
   * Soft-delete (trash) a quest (issue #116) — reversible. We only stamp `deleted_at`:
   * the quest (and its objectives, which read through it) vanish from normal reads but
   * every row survives, so restore() brings it back exactly as it was. Unlike the old
   * hard delete we deliberately DON'T re-parent subquests or drop objectives — those
   * mutations would be irreversible, defeating the trash. A subquest whose parent is
   * trashed simply reads as top-level in the meantime (the board groups by an absent
   * parent), and re-nests under the parent on restore.
   */
  async remove(id: number, user: RequestUser, role: Role): Promise<void> {
    const existing = await this.getRowOrThrow(id);
    await this.db.update(quests).set({ deletedAt: nowIso(), updatedAt: nowIso() }).where(eq(quests.id, id));
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'quest.delete',
      entityType: 'quest',
      entityId: id,
      campaignId: existing.campaignId,
      detail: 'soft-delete (trashed)',
    });
  }

  /** Restore a trashed quest (issue #116) — clears `deleted_at`. 404 if it isn't trashed. */
  async restore(id: number, user: RequestUser, role: Role): Promise<Quest> {
    const existing = await this.getRowOrThrow(id, true);
    if (existing.deletedAt == null) throw new NotFoundException(`Quest ${id} is not in the trash`);
    const [row] = await this.db
      .update(quests)
      .set({ deletedAt: null, updatedAt: nowIso() })
      .where(eq(quests.id, id))
      .returning();
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'quest.restore',
      entityType: 'quest',
      entityId: id,
      campaignId: existing.campaignId,
    });
    return redactSecret(toDomain(row), role);
  }

  async setStatus(id: number, patch: QuestStatusPatchInput, user: RequestUser, role: Role): Promise<Quest> {
    const existing = await this.getRowOrThrow(id);
    const [row] = await this.db
      .update(quests)
      .set({ status: patch.status, updatedAt: nowIso() })
      .where(eq(quests.id, id))
      .returning();
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'quest.status',
      entityType: 'quest',
      entityId: id,
      campaignId: existing.campaignId,
      detail: patch.status,
    });
    // Ping the party if this status change completed the quest (#263).
    await this.notifyQuestChange(existing, row, user);
    return redactSecret(toDomain(row), role);
  }

  async addObjective(questId: number, input: ObjectiveCreateInput, user: RequestUser, role: Role): Promise<QuestObjective> {
    const quest = await this.getRowOrThrow(questId);
    // Append to the end by default: new objectives get max(sortOrder)+1 so they
    // land last instead of all defaulting to 0 and colliding at the top (#100).
    // An explicit sortOrder still wins if the caller provides one.
    let sortOrder = input.sortOrder;
    if (sortOrder == null) {
      const [agg] = await this.db
        .select({ maxSort: max(questObjectives.sortOrder) })
        .from(questObjectives)
        .where(eq(questObjectives.questId, questId));
      sortOrder = agg?.maxSort == null ? 0 : agg.maxSort + 1;
    }
    const [row] = await this.db
      .insert(questObjectives)
      .values({
        questId,
        text: input.text,
        done: false,
        sortOrder,
      })
      .returning();
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'quest.objective.create',
      entityType: 'quest_objective',
      entityId: row.id,
      campaignId: quest.campaignId,
    });
    return objectiveToDomain(row);
  }

  async patchObjective(
    questId: number,
    objectiveId: number,
    patch: ObjectivePatchInput,
    user: RequestUser,
    role: Role,
  ): Promise<QuestObjective> {
    const quest = await this.getRowOrThrow(questId);
    const [existing] = await this.db
      .select()
      .from(questObjectives)
      .where(and(eq(questObjectives.id, objectiveId), eq(questObjectives.questId, questId)))
      .limit(1);
    if (!existing) throw new NotFoundException(`Objective ${objectiveId} not found`);

    // player+ may toggle `done`; only dm may change text/sortOrder
    const wantsTextOrOrder = patch.text !== undefined || patch.sortOrder !== undefined;
    if (wantsTextOrOrder && role !== 'dm') {
      throw new ForbiddenException('Only dm may change objective text/sortOrder');
    }

    if (!wantsTextOrOrder && patch.done === undefined) {
      throw new BadRequestException('Nothing to change: give at least one field, such as text or done');
    }

    const update: Partial<typeof questObjectives.$inferInsert> = {};
    if (patch.done !== undefined) update.done = patch.done;
    if (patch.text !== undefined) update.text = patch.text;
    if (patch.sortOrder !== undefined) update.sortOrder = patch.sortOrder;

    const [row] = await this.db
      .update(questObjectives)
      .set(update)
      .where(eq(questObjectives.id, objectiveId))
      .returning();

    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'quest.objective.update',
      entityType: 'quest_objective',
      entityId: objectiveId,
      campaignId: quest.campaignId,
      // The history does not hold objectives, so the log keeps the text that was replaced.
      detail: JSON.stringify({ from: { text: existing.text, done: existing.done }, to: { text: row.text, done: row.done } }),
    });
    return objectiveToDomain(row);
  }

  /**
   * Reorder a quest's objectives in one atomic call (#100). `objectiveIds` must be
   * a permutation of exactly this quest's current objective ids — sortOrder is then
   * reassigned by array index. Rejects (400) any id that isn't this quest's, any
   * duplicate, or a partial list, so a stale/foreign id can't silently corrupt order.
   */
  async reorderObjectives(
    questId: number,
    input: ObjectiveReorderInput,
    user: RequestUser,
    role: Role,
  ): Promise<QuestObjective[]> {
    const quest = await this.getRowOrThrow(questId);
    const existing = await this.db
      .select({ id: questObjectives.id })
      .from(questObjectives)
      .where(eq(questObjectives.questId, questId));
    const existingIds = new Set(existing.map((o) => o.id));
    const provided = input.objectiveIds;
    const uniqueProvided = new Set(provided);
    if (
      provided.length !== existing.length ||
      uniqueProvided.size !== provided.length ||
      provided.some((id) => !existingIds.has(id))
    ) {
      throw new BadRequestException("objectiveIds must be a permutation of this quest's objective ids");
    }

    this.db.transaction((tx) => {
      provided.forEach((id, idx) => {
        tx.update(questObjectives)
          .set({ sortOrder: idx })
          .where(and(eq(questObjectives.id, id), eq(questObjectives.questId, questId)))
          .run();
      });
    });

    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'quest.objective.reorder',
      entityType: 'quest',
      entityId: questId,
      campaignId: quest.campaignId,
    });
    return this.objectivesForQuest(questId);
  }

  async removeObjective(questId: number, objectiveId: number, user: RequestUser, role: Role): Promise<void> {
    const quest = await this.getRowOrThrow(questId);
    // Verify the objective actually belongs to THIS quest before deleting — the DELETE's
    // own WHERE clause already scopes on questId (so it can never touch another quest's
    // row), but without this existence check it silently no-ops and reports success (200)
    // when called with a mismatched (questId, objectiveId) pair, e.g. objective's real
    // parent is a different quest. 404, matching patchObjective's behavior above.
    const [existing] = await this.db
      .select()
      .from(questObjectives)
      .where(and(eq(questObjectives.id, objectiveId), eq(questObjectives.questId, questId)))
      .limit(1);
    if (!existing) throw new NotFoundException(`Objective ${objectiveId} not found`);

    await this.db
      .delete(questObjectives)
      .where(and(eq(questObjectives.id, objectiveId), eq(questObjectives.questId, questId)));
    await this.audit.log({
      actor: auditActor(user),
      actorRole: role,
      action: 'quest.objective.delete',
      entityType: 'quest_objective',
      entityId: objectiveId,
      campaignId: quest.campaignId,
    });
  }
}
