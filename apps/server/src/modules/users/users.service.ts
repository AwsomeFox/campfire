import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, count, eq, exists, isNull, like, ne, notInArray, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import {
  CAMPAIGN_LIFECYCLE_NOTIFICATION_TYPES,
  CampaignDmRepair,
  PreferencesUpdate,
  UserCreate,
  UserUpdate,
} from '@campfire/schema';
import type { MembershipIntegrityCampaign, MembershipIntegrityReport, User } from '@campfire/schema';
import { DB, type DrizzleDb } from '../../db/db.module';
import {
  users,
  userSessions,
  apiTokens,
  campaignMembers,
  campaigns,
  passwordResetRequests,
  campaignCreationRequests,
  characters,
  membershipIntegrityRepairs,
  participantSupportPreferences,
  notes,
  comments,
  entityRevisions,
  sessionZeroAcknowledgments,
  sessionZeroBoundarySubmissions,
  sessionZeroGuardianConsents,
  sessionRsvps,
  moderationReports,
  moderationMutes,
  checkRequests,
  aiDmTranscriptEvents,
  proposals,
  tableSafetyHolds,
  diceRolls,
  encounterEvents,
  notifications,
  notificationDigestQueue,
  pushSubscriptions,
  sessionShares,
  castSessions,
  combatants,
} from '../../db/schema';
import { nowIso } from '../../common/time';
import { nextUpdatedAt } from '../../common/stale-write';
import { assertMayGiveDmRole } from '../../common/proposed.util';
import { hashPassword } from '../../common/crypto';
import { AuditService } from '../audit/audit.service';
import { revokeOpenGuestDmGrantsTx } from '../membership/guest-dm-grants';
import { auditActor, auditActorRole, type RequestUser } from '../../common/user.types';

type UserCreateInput = z.infer<typeof UserCreate>;
type UserUpdateInput = z.infer<typeof UserUpdate>;
type PreferencesUpdateInput = z.infer<typeof PreferencesUpdate>;
type CampaignDmRepairInput = z.infer<typeof CampaignDmRepair>;
type SyncDb = DrizzleDb | Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

/** Public attribution used after an account is removed, never a prior account label. */
const DELETED_USER_ATTRIBUTION = 'Deleted user';

function toDomain(row: typeof users.$inferSelect): User {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    serverRole: row.serverRole as User['serverRole'],
    disabled: row.disabled,
    accentColor: row.accentColor,
    textSize: row.textSize as User['textSize'],
    diceTheme: (row.diceTheme ?? 'nocturne') as User['diceTheme'],
    timeFormat: (row.timeFormat ?? 'system') as User['timeFormat'],
    animateOthersRolls: row.animateOthersRolls ?? true,
    canCreateCampaigns: row.canCreateCampaigns ?? false,
    colorVisionAssist: row.colorVisionAssist ?? false,
    tableAudio: (row.tableAudio ?? 'off') as User['tableAudio'],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

@Injectable()
export class UsersService {
  constructor(
    @Inject(DB) private readonly db: DrizzleDb,
    private readonly audit: AuditService,
  ) {}

  async count(): Promise<number> {
    const rows = await this.db.select().from(users);
    return rows.length;
  }

  async list(): Promise<User[]> {
    const rows = await this.db.select().from(users);
    return rows.map(toDomain);
  }

  async getRowOrThrow(id: number) {
    const [row] = await this.db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!row) throw new NotFoundException(`User ${id} not found`);
    return row;
  }

  async getOrThrow(id: number): Promise<User> {
    return toDomain(await this.getRowOrThrow(id));
  }

  async getRowByUsername(username: string) {
    const [row] = await this.db.select().from(users).where(eq(users.username, username)).limit(1);
    return row ?? null;
  }

  async getRowByOidcSub(sub: string) {
    const [row] = await this.db.select().from(users).where(eq(users.oidcSub, sub)).limit(1);
    return row ?? null;
  }

  async lookup(query: string, limit = 10): Promise<Array<{ id: number; username: string; displayName: string }>> {
    const pattern = `%${query}%`;
    const rows = await this.db
      .select()
      .from(users)
      .where(
        and(
          eq(users.disabled, false),
          or(like(users.username, pattern), like(users.displayName, pattern)),
        ),
      );
    return rows.slice(0, limit).map((r) => ({ id: r.id, username: r.username, displayName: r.displayName }));
  }

  private enabledAdminCountTx(tx: SyncDb, excludeId?: number): number {
    const conditions = [eq(users.serverRole, 'admin'), eq(users.disabled, false)];
    if (excludeId !== undefined) conditions.push(ne(users.id, excludeId));
    return tx
      .select({ value: count() })
      .from(users)
      .where(and(...conditions))
      .get()?.value ?? 0;
  }

  private usableDmCountTx(tx: SyncDb, campaignId: number, excludeUserId?: number): number {
    const conditions = [
      eq(campaignMembers.campaignId, campaignId),
      eq(campaignMembers.role, 'dm'),
      eq(users.disabled, false),
    ];
    if (excludeUserId !== undefined) conditions.push(ne(campaignMembers.userId, excludeUserId));
    return tx
      .select({ value: count() })
      .from(campaignMembers)
      .innerJoin(users, eq(campaignMembers.userId, users.id))
      .where(and(...conditions))
      .get()?.value ?? 0;
  }

  /** Campaign names for which making this enabled DM unusable would remove all authority. */
  private orphanedCampaignNamesTx(tx: SyncDb, userId: number): string[] {
    const dmMemberships = tx
      .select({ campaignId: campaignMembers.campaignId, campaignName: campaigns.name })
      .from(campaignMembers)
      .innerJoin(campaigns, eq(campaignMembers.campaignId, campaigns.id))
      .where(and(eq(campaignMembers.userId, userId), eq(campaignMembers.role, 'dm')))
      .all();
    return dmMemberships
      .filter((membership) => this.usableDmCountTx(tx, membership.campaignId, userId) === 0)
      .map((membership) => membership.campaignName);
  }

  /** The label every real-session write derives from this account. */
  private publicAttribution(row: Pick<typeof users.$inferSelect, 'displayName' | 'username'>): string {
    return row.displayName || row.username;
  }

  /**
   * Synchronize mutable public display copies selected by durable user ids, excluding
   * explicit import-local proxies that retain source provenance.
   *
   * Historical rows retain those ids for authorization, block-listing, and provenance;
   * copied public labels outside integrity-protected incident snapshots follow a rename or
   * become neutral before deletion. On deletion, rendered notification copy is replaced as a whole with neutral
   * text instead of doing a substring replacement: it may contain quoted player prose or an
   * older label. Ordinary renames retain that event copy and change only structured attribution.
   * This is deliberately a synchronous transaction helper: callers get all labels changed
   * or none of them.
   */
  private synchronizeRetainedAttributionTx(
    tx: SyncDb,
    userId: number,
    previousLabel: string,
    nextLabel: string,
    force = false,
    pseudonymizeRenderedCopy = false,
  ): void {
    if (previousLabel === nextLabel && !force) return;
    const stableUserId = String(userId);

    tx.update(notes).set({ authorName: nextLabel }).where(and(eq(notes.authorUserId, stableUserId), eq(notes.authorImported, false))).run();
    tx.update(comments).set({ authorName: nextLabel }).where(and(eq(comments.authorUserId, stableUserId), eq(comments.authorImported, false))).run();
    tx.update(entityRevisions).set({ authorName: nextLabel }).where(and(eq(entityRevisions.authorUserId, stableUserId), eq(entityRevisions.authorImported, false))).run();
    tx.update(entityRevisions).set({ replacedByName: nextLabel }).where(and(eq(entityRevisions.replacedByUserId, stableUserId), eq(entityRevisions.replacedByImported, false))).run();
    tx.update(sessionZeroAcknowledgments).set({ userName: nextLabel }).where(eq(sessionZeroAcknowledgments.userId, stableUserId)).run();
    tx.update(sessionZeroBoundarySubmissions)
      .set({ submitterName: nextLabel })
      .where(and(eq(sessionZeroBoundarySubmissions.submitterUserId, stableUserId), eq(sessionZeroBoundarySubmissions.anonymous, false)))
      .run();
    tx.update(sessionZeroGuardianConsents).set({ userName: nextLabel }).where(eq(sessionZeroGuardianConsents.userId, stableUserId)).run();
    tx.update(participantSupportPreferences).set({ ownerName: nextLabel }).where(eq(participantSupportPreferences.ownerUserId, stableUserId)).run();
    tx.update(sessionRsvps).set({ userName: nextLabel }).where(and(eq(sessionRsvps.userId, stableUserId), eq(sessionRsvps.userImported, false))).run();
    tx.update(diceRolls).set({ rollerName: nextLabel }).where(eq(diceRolls.rollerUserId, stableUserId)).run();
    tx.update(moderationReports).set({ reporterName: nextLabel }).where(eq(moderationReports.reporterUserId, stableUserId)).run();
    tx.update(moderationReports).set({ subjectName: nextLabel }).where(eq(moderationReports.subjectUserId, stableUserId)).run();
    tx.update(moderationMutes).set({ userName: nextLabel }).where(eq(moderationMutes.userId, stableUserId)).run();
    tx.update(checkRequests).set({ requestedByName: nextLabel }).where(eq(checkRequests.requestedByUserId, stableUserId)).run();
    tx.update(aiDmTranscriptEvents).set({ actorName: nextLabel }).where(eq(aiDmTranscriptEvents.actorUserId, stableUserId)).run();
    tx.update(proposals).set({ proposer: nextLabel }).where(eq(proposals.proposerUserId, stableUserId)).run();
    tx.update(tableSafetyHolds).set({ releasedBy: nextLabel }).where(eq(tableSafetyHolds.releasedByUserId, stableUserId)).run();
    tx.update(sessionShares).set({ createdBy: nextLabel }).where(eq(sessionShares.createdByUserId, stableUserId)).run();
    tx.update(castSessions).set({ createdBy: nextLabel }).where(eq(castSessions.createdByUserId, stableUserId)).run();
    // encounter_events.actorId is a numeric combatant id. Token-batch operators
    // instead retain their durable user id in performedByJson.
    tx.update(encounterEvents)
      .set({ actor: nextLabel })
      .where(
        and(
          eq(encounterEvents.type, 'token_batch'),
          sql`json_extract(${encounterEvents.performedByJson}, '$.userId') = ${stableUserId}`,
        ),
      )
      .run();

    // A quick roll for no creature names whoever made it, unless a DM typed another name. The dice
    // log cannot tell it from a roll for a creature of the same name, so the fight log decides.
    const ownQuickRoll = and(
      eq(encounterEvents.type, 'roll'),
      eq(encounterEvents.phase, 'roll'),
      isNull(encounterEvents.actorId),
      eq(encounterEvents.actor, previousLabel),
      sql`json_extract(${encounterEvents.performedByJson}, '$.userId') = ${stableUserId}`,
      sql`json_extract(${encounterEvents.metadataJson}, '$.typedName') IS NULL`,
    );
    tx.update(diceRolls)
      .set({ actor: nextLabel, label: sql`${nextLabel} || substr(${diceRolls.label}, length(${diceRolls.actor}) + 1)` })
      .where(
        and(
          eq(diceRolls.rollerUserId, stableUserId),
          isNull(diceRolls.combatantId),
          exists(
            tx
              .select({ id: encounterEvents.id })
              .from(encounterEvents)
              .where(
                and(
                  ownQuickRoll,
                  eq(encounterEvents.encounterId, diceRolls.encounterId),
                  eq(encounterEvents.actor, diceRolls.actor),
                  sql`${diceRolls.total} = json_extract(${encounterEvents.metadataJson}, '$.total')`,
                  sql`${diceRolls.label} = ${encounterEvents.actor} || ' · ' || json_extract(${encounterEvents.metadataJson}, '$.actionName') || ' (' || json_extract(${encounterEvents.metadataJson}, '$.kind') || ')'`,
                ),
              ),
          ),
        ),
      )
      .run();
    tx.update(encounterEvents).set({ actor: nextLabel }).where(ownQuickRoll).run();

    // Moderation evidence is an integrity-protected incident snapshot. Every public
    // attribution field it carries is covered by its stored hashes, so account
    // relabeling must leave the entire snapshot untouched rather than re-sign it.

    if (pseudonymizeRenderedCopy) {
      tx.update(notifications)
        .set({ actorName: nextLabel })
        .where(eq(notifications.actorUserId, stableUserId))
        .run();
      tx.update(notificationDigestQueue)
        .set({ actorName: nextLabel })
        .where(eq(notificationDigestQueue.actorUserId, stableUserId))
        .run();
      // Lifecycle rows are already actor-free. Critical notices need equally
      // actor-free, type-specific copy: a generic privacy message must not turn a
      // live safety stop or charter acknowledgement into an opaque bell item.
      tx.update(notifications)
        .set({ title: 'Campaign activity', body: 'This notification has updated attribution.' })
        .where(
          and(
            eq(notifications.actorUserId, stableUserId),
            notInArray(notifications.type, [...CAMPAIGN_LIFECYCLE_NOTIFICATION_TYPES, 'safety_hold', 'charter_published', 'ai_dm_alert']),
          ),
        )
        .run();
      tx.update(notificationDigestQueue)
        .set({ title: 'Campaign activity', body: 'This notification has updated attribution.' })
        .where(
          and(
            eq(notificationDigestQueue.actorUserId, stableUserId),
            notInArray(notificationDigestQueue.type, [...CAMPAIGN_LIFECYCLE_NOTIFICATION_TYPES, 'safety_hold', 'charter_published', 'ai_dm_alert']),
          ),
        )
        .run();
      tx.update(notifications)
        .set({ title: 'The table is paused', body: 'A participant used the safety hold. Play is paused until a facilitator resolves it.' })
        .where(
          and(
            eq(notifications.actorUserId, stableUserId),
            eq(notifications.type, 'safety_hold'),
            ne(notifications.title, 'The table safety hold was resolved'),
          ),
        )
        .run();
      tx.update(notificationDigestQueue)
        .set({ title: 'The table is paused', body: 'A participant used the safety hold. Play is paused until a facilitator resolves it.' })
        .where(
          and(
            eq(notificationDigestQueue.actorUserId, stableUserId),
            eq(notificationDigestQueue.type, 'safety_hold'),
            ne(notificationDigestQueue.title, 'The table safety hold was resolved'),
          ),
        )
        .run();
      tx.update(notifications)
        .set({ title: 'The table safety hold was resolved', body: 'A facilitator resolved the table safety hold. Review the table status before continuing.' })
        .where(and(eq(notifications.actorUserId, stableUserId), eq(notifications.type, 'safety_hold'), eq(notifications.title, 'The table safety hold was resolved')))
        .run();
      tx.update(notificationDigestQueue)
        .set({ title: 'The table safety hold was resolved', body: 'A facilitator resolved the table safety hold. Review the table status before continuing.' })
        .where(and(eq(notificationDigestQueue.actorUserId, stableUserId), eq(notificationDigestQueue.type, 'safety_hold'), eq(notificationDigestQueue.title, 'The table safety hold was resolved')))
        .run();
      tx.update(notifications)
        .set({ title: 'Charter updated', body: 'Review the campaign charter for the current agreement.' })
        .where(and(eq(notifications.actorUserId, stableUserId), eq(notifications.type, 'charter_published')))
        .run();
      tx.update(notificationDigestQueue)
        .set({ title: 'Charter updated', body: 'Review the campaign charter for the current agreement.' })
        .where(and(eq(notificationDigestQueue.actorUserId, stableUserId), eq(notificationDigestQueue.type, 'charter_published')))
        .run();
    } else {
      tx.update(notifications).set({ actorName: nextLabel }).where(eq(notifications.actorUserId, stableUserId)).run();
      tx.update(notificationDigestQueue)
        .set({ actorName: nextLabel })
        .where(eq(notificationDigestQueue.actorUserId, stableUserId))
        .run();
    }
  }

  synchronizeRosterAttributionTx(tx: SyncDb, userId: number, previousLabel: string, nextLabel: string): void {
    this.synchronizeRetainedAttributionTx(tx, userId, previousLabel, nextLabel);
  }

  /** Public wrapper — used by OidcService to decide whether a group-based demotion is safe. */
  async countEnabledAdmins(excludeId?: number): Promise<number> {
    const rows = await this.db
      .select()
      .from(users)
      .where(and(eq(users.serverRole, 'admin'), eq(users.disabled, false)));
    return rows.filter((r) => r.id !== excludeId).length;
  }

  /** Creates a user. Used both by setup (first admin) and by admin user-management. */
  async create(input: UserCreateInput): Promise<User> {
    const existing = await this.getRowByUsername(input.username);
    if (existing) throw new ConflictException('Username already taken');

    const ts = nowIso();
    const [row] = await this.db
      .insert(users)
      .values({
        username: input.username,
        displayName: input.displayName ?? '',
        passwordHash: hashPassword(input.password),
        serverRole: input.serverRole ?? 'user',
        disabled: false,
        // Issue #851 — a brand-new account (admin-created OR self-service signup,
        // which reuses this method — see AuthService.signup()) starts as NOT an
        // approved organizer. This is deliberately independent of the column's own
        // upgrade-safety default (true): that default only backfills EXISTING rows
        // on an upgrading DB so the 'approved_organizers' policy never silently
        // revokes someone who could already create campaigns — it must not extend
        // permissively to accounts created going forward, or that policy would be
        // meaningless for anyone who signs up (or is added) after it is turned on.
        canCreateCampaigns: false,
        createdAt: ts,
        updatedAt: ts,
      })
      .returning();
    return toDomain(row);
  }

  /**
   * Auto-provisions a passwordless SSO user (OIDC first login). Caller
   * (OidcService) is responsible for producing a unique, regex-valid
   * username (slugify + collision-suffix) before calling this.
   */
  async createSso(input: { username: string; displayName: string; oidcSub: string; serverRole: 'admin' | 'user' }): Promise<User> {
    const ts = nowIso();
    const [row] = await this.db
      .insert(users)
      .values({
        username: input.username,
        displayName: input.displayName,
        passwordHash: null,
        serverRole: input.serverRole,
        disabled: false,
        // Issue #851 — same reasoning as create() above: a freshly auto-provisioned
        // SSO account is not an approved organizer by default.
        canCreateCampaigns: false,
        oidcSub: input.oidcSub,
        createdAt: ts,
        updatedAt: ts,
      })
      .returning();
    return toDomain(row);
  }

  /**
   * Syncs serverRole from the OIDC admin-group claim on every login (up AND
   * down). Refuses to demote the last enabled admin — logs a warn and
   * leaves the role untouched rather than throwing, since this runs inline
   * in the login flow and must not block the user from signing in.
   */
  async syncOidcServerRole(id: number, desiredRole: 'admin' | 'user'): Promise<User> {
    const existing = await this.getRowOrThrow(id);
    if (existing.serverRole === desiredRole) return toDomain(existing);

    if (desiredRole === 'user' && existing.serverRole === 'admin') {
      const remaining = await this.countEnabledAdmins(id);
      if (remaining === 0) {
        console.warn(`[oidc] refusing to demote last enabled admin (user ${id}) via group sync`);
        return toDomain(existing);
      }
    }

    const [row] = await this.db
      .update(users)
      .set({ serverRole: desiredRole, updatedAt: nowIso() })
      .where(eq(users.id, id))
      .returning();
    return toDomain(row);
  }

  async update(id: number, input: UserUpdateInput, actor: RequestUser): Promise<User> {
    return this.db.transaction((tx) => {
      const existing = tx.select().from(users).where(eq(users.id, id)).limit(1).get();
      if (!existing) throw new NotFoundException(`User ${id} not found`);

      const demotingAdmin = input.serverRole !== undefined && input.serverRole !== 'admin' && existing.serverRole === 'admin';
      const disablingAdmin = input.disabled === true && existing.serverRole === 'admin' && !existing.disabled;
      if ((demotingAdmin || disablingAdmin) && this.enabledAdminCountTx(tx, id) === 0) {
        throw new ConflictException('Cannot demote or disable the last enabled admin');
      }

      if (input.disabled === true && !existing.disabled) {
        const orphanedCampaignNames = this.orphanedCampaignNamesTx(tx, id);
        if (orphanedCampaignNames.length > 0) {
          throw new ConflictException(
            `Cannot disable: assign an enabled DM first for: ${orphanedCampaignNames.join(', ')}`,
          );
        }
        // A disabled account must not retain delegated authority that silently
        // becomes active again if the account is later re-enabled.
        tx.update(combatants)
          .set({ controllerUserId: null })
          .where(eq(combatants.controllerUserId, id))
          .run();
      }
      if (input.disabled === false && existing.disabled) {
        // Enabling a DM's account gives it the DM role back.
        const dmSeat = tx
          .select({ id: campaignMembers.id })
          .from(campaignMembers)
          .where(and(eq(campaignMembers.userId, id), eq(campaignMembers.role, 'dm')))
          .limit(1)
          .get();
        if (dmSeat) assertMayGiveDmRole(actor);
      }
      if (input.disabled !== undefined && input.disabled !== existing.disabled) {
        // Also on enabling: the account may have been disabled before this was revoked there.
        revokeOpenGuestDmGrantsTx(tx, this.audit, { userId: id }, {
          actor: auditActor(actor),
          actorRole: auditActorRole(actor),
          reason: input.disabled ? 'account_disabled' : 'account_enabled',
        });
      }

      const update: Partial<typeof users.$inferInsert> = { updatedAt: nowIso() };
      if (input.displayName !== undefined) {
        update.displayName = input.displayName;
        this.synchronizeRetainedAttributionTx(
          tx,
          id,
          this.publicAttribution(existing),
          input.displayName || existing.username,
        );
      }
      if (input.serverRole !== undefined) update.serverRole = input.serverRole;
      if (input.disabled !== undefined) update.disabled = input.disabled;
      // Issue #851 — admin-managed organizer eligibility for the 'approved_organizers'
      // campaign-creation policy. No last-admin-style guard needed: this never caps
      // server-admin power (hasServerAdminPower() bypasses it entirely), only the
      // 'approved_organizers' policy tier for ordinary users.
      if (input.canCreateCampaigns !== undefined) update.canCreateCampaigns = input.canCreateCampaigns;

      const row = tx.update(users).set(update).where(eq(users.id, id)).returning().get();
      return toDomain(row);
    });
  }

  /** Self-service preferences (display name + accent color + reading mode) — PATCH /me/preferences. */
  async updatePreferences(id: number, input: PreferencesUpdateInput, actor: RequestUser): Promise<User> {
    return this.db.transaction((tx) => {
      const existing = tx.select().from(users).where(eq(users.id, id)).limit(1).get();
      if (!existing) throw new NotFoundException(`User ${id} not found`);

      const update: Partial<typeof users.$inferInsert> = { updatedAt: nowIso() };
      if (input.displayName !== undefined) {
        update.displayName = input.displayName;
        this.synchronizeRetainedAttributionTx(
          tx,
          id,
          this.publicAttribution(existing),
          input.displayName || existing.username,
        );
      }
      if (input.accentColor !== undefined) update.accentColor = input.accentColor;
      if (input.textSize !== undefined) update.textSize = input.textSize;
      if (input.diceTheme !== undefined) update.diceTheme = input.diceTheme;
      if (input.timeFormat !== undefined) update.timeFormat = input.timeFormat;
      if (input.animateOthersRolls !== undefined) update.animateOthersRolls = input.animateOthersRolls;
      if (input.colorVisionAssist !== undefined) update.colorVisionAssist = input.colorVisionAssist;
      if (input.tableAudio !== undefined) update.tableAudio = input.tableAudio;

      const row = tx.update(users).set(update).where(eq(users.id, id)).returning().get();
      if (input.displayName !== undefined && input.displayName !== existing.displayName) {
        this.audit.logInTx(tx, {
          actor: auditActor(actor),
          actorRole: auditActorRole(actor),
          action: 'user.preferences.update',
          entityType: 'user',
          entityId: id,
          detail: `user:${id}: displayName`,
        });
      }
      return toDomain(row);
    });
  }

  async remove(id: number, actor: RequestUser): Promise<void> {
    this.db.transaction((tx) => {
      const existing = tx.select().from(users).where(eq(users.id, id)).limit(1).get();
      if (!existing) throw new NotFoundException(`User ${id} not found`);
      if (existing.serverRole === 'admin' && !existing.disabled && this.enabledAdminCountTx(tx, id) === 0) {
        throw new ConflictException('Cannot delete the last enabled admin');
      }

      if (!existing.disabled) {
        const orphanedCampaignNames = this.orphanedCampaignNamesTx(tx, id);
        if (orphanedCampaignNames.length > 0) {
          throw new ConflictException(
            `Cannot delete: assign an enabled DM first for: ${orphanedCampaignNames.join(', ')}`,
          );
        }
      }

      this.synchronizeRetainedAttributionTx(
        tx,
        id,
        this.publicAttribution(existing),
        DELETED_USER_ATTRIBUTION,
        true,
        true,
      );

      // Keep every invariant-dependent read and all account/membership writes in
      // this synchronous transaction so delete races serialize with #654 paths.
      tx.delete(userSessions).where(eq(userSessions.userId, id)).run();
      tx.delete(apiTokens).where(eq(apiTokens.userId, id)).run();
      tx.delete(passwordResetRequests).where(eq(passwordResetRequests.userId, id)).run();
      // Issue #851 review: the same cleanup for the table modelled on it. `listPendingRequests`
      // inner-joins `users`, so an orphaned row vanishes from the admin queue while staying
      // 'pending' in storage — handled by nobody, visible to nobody.
      tx.delete(campaignCreationRequests).where(eq(campaignCreationRequests.userId, id)).run();
      tx.delete(participantSupportPreferences)
        .where(eq(participantSupportPreferences.ownerUserId, String(id)))
        .run();
      tx.delete(campaignMembers).where(eq(campaignMembers.userId, id)).run();
      revokeOpenGuestDmGrantsTx(tx, this.audit, { userId: id }, {
        actor: auditActor(actor),
        actorRole: auditActorRole(actor),
        reason: 'account_deleted',
      });
      // Issue #1902 rework (round 15, codex P2 sweep): per character, not one shared
      // `nowIso()` for every character this deleted account owned (potentially across
      // multiple campaigns) — restructured from a single bulk UPDATE into a
      // read-then-per-row-write, matching every other multi-character `characters`
      // writer in this rework.
      const ownedRows = tx
        .select({ id: characters.id, updatedAt: characters.updatedAt })
        .from(characters)
        .where(eq(characters.ownerUserId, String(id)))
        .all();
      for (const owned of ownedRows) {
        tx.update(characters).set({ ownerUserId: null, updatedAt: nextUpdatedAt(owned.updatedAt) }).where(eq(characters.id, owned.id)).run();
      }
      tx.delete(users).where(eq(users.id, id)).run();
      this.audit.logInTx(tx, {
        actor: auditActor(actor),
        actorRole: auditActorRole(actor),
        action: 'user.delete',
        entityType: 'user',
        entityId: id,
        detail: `user:${id}`,
      });
    });
  }

  /** Server-admin-only, secret-free authority diagnostics (#849). */
  async membershipIntegrity(): Promise<MembershipIntegrityReport> {
    const [campaignRows, dmRows, repairRows] = await Promise.all([
      this.db.select({ id: campaigns.id, name: campaigns.name }).from(campaigns),
      this.db
        .select({ campaignId: campaignMembers.campaignId, userId: campaignMembers.userId, disabled: users.disabled })
        .from(campaignMembers)
        .innerJoin(users, eq(campaignMembers.userId, users.id))
        .where(eq(campaignMembers.role, 'dm')),
      this.db
        .select({ repair: membershipIntegrityRepairs, campaignName: campaigns.name })
        .from(membershipIntegrityRepairs)
        .leftJoin(campaigns, eq(membershipIntegrityRepairs.campaignId, campaigns.id)),
    ]);

    const usableByCampaign = new Map<number, number>();
    const disabledByCampaign = new Map<number, number[]>();
    for (const dm of dmRows) {
      if (dm.disabled) {
        disabledByCampaign.set(dm.campaignId, [...(disabledByCampaign.get(dm.campaignId) ?? []), dm.userId]);
      } else {
        usableByCampaign.set(dm.campaignId, (usableByCampaign.get(dm.campaignId) ?? 0) + 1);
      }
    }
    const ghostsByCampaign = new Map<number, number>();
    for (const row of repairRows) {
      if (row.repair.reason === 'missing_user' && row.repair.action === 'removed_membership') {
        ghostsByCampaign.set(row.repair.campaignId, (ghostsByCampaign.get(row.repair.campaignId) ?? 0) + 1);
      }
    }

    const affectedCampaigns: MembershipIntegrityCampaign[] = campaignRows
      .map((campaign) => {
        const usableDmCount = usableByCampaign.get(campaign.id) ?? 0;
        const disabledDmUserIds = disabledByCampaign.get(campaign.id) ?? [];
        const removedGhostMembershipCount = ghostsByCampaign.get(campaign.id) ?? 0;
        return {
          campaignId: campaign.id,
          campaignName: campaign.name,
          usableDmCount,
          disabledDmUserIds,
          removedGhostMembershipCount,
          repairRequired: usableDmCount === 0,
        };
      })
      .filter(
        (campaign) =>
          campaign.repairRequired ||
          campaign.disabledDmUserIds.length > 0 ||
          campaign.removedGhostMembershipCount > 0,
      )
      .sort((a, b) => Number(b.repairRequired) - Number(a.repairRequired) || a.campaignId - b.campaignId);

    return {
      generatedAt: nowIso(),
      campaigns: affectedCampaigns,
      repairs: repairRows.map(({ repair, campaignName }) => ({
        id: repair.id,
        campaignId: repair.campaignId,
        campaignName,
        memberId: repair.memberId,
        userId: repair.userId,
        role: repair.role as 'dm' | 'player' | 'viewer',
        reason: repair.reason as 'missing_user' | 'missing_campaign' | 'missing_character',
        action: repair.action as 'removed_membership' | 'cleared_character',
        invalidReferenceId: repair.invalidReferenceId,
        createdAt: repair.createdAt,
      })),
    };
  }

  /**
   * Restore authority only when a campaign currently has zero enabled DMs.
   * This narrow operation does not read/return campaign content and does not make
   * the calling server admin a member unless they explicitly select themselves.
   */
  async repairCampaignDm(input: CampaignDmRepairInput, actor: RequestUser): Promise<MembershipIntegrityCampaign> {
    assertMayGiveDmRole(actor);
    this.db.transaction((tx) => {
      const campaign = tx.select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.id, input.campaignId)).limit(1).get();
      if (!campaign) throw new NotFoundException(`Campaign ${input.campaignId} not found`);
      const user = tx.select().from(users).where(eq(users.id, input.userId)).limit(1).get();
      if (!user) throw new NotFoundException(`User ${input.userId} not found`);
      if (user.disabled) throw new BadRequestException(`User ${input.userId} is disabled and cannot be assigned as dm`);
      if (this.usableDmCountTx(tx, input.campaignId) > 0) {
        throw new ConflictException('Campaign already has an enabled dm; use normal campaign membership controls');
      }

      const ts = nowIso();
      const existing = tx
        .select({ id: campaignMembers.id })
        .from(campaignMembers)
        .where(and(eq(campaignMembers.campaignId, input.campaignId), eq(campaignMembers.userId, input.userId)))
        .limit(1)
        .get();
      if (existing) {
        tx.update(campaignMembers)
          .set({ role: 'dm', updatedAt: ts })
          .where(eq(campaignMembers.id, existing.id))
          .run();
      } else {
        tx.insert(campaignMembers)
          .values({
            campaignId: input.campaignId,
            userId: input.userId,
            role: 'dm',
            characterId: null,
            createdAt: ts,
            updatedAt: ts,
          })
          .run();
      }
    });

    await this.audit.log({
      actor: auditActor(actor),
      actorRole: 'dm',
      action: 'membership.integrity_repair',
      entityType: 'campaign_member',
      campaignId: input.campaignId,
      detail: `assigned enabled user ${input.userId} as recovery dm`,
    });

    const report = await this.membershipIntegrity();
    const campaign = await this.db
      .select({ name: campaigns.name })
      .from(campaigns)
      .where(eq(campaigns.id, input.campaignId))
      .limit(1);
    return (
      report.campaigns.find((campaign) => campaign.campaignId === input.campaignId) ?? {
        campaignId: input.campaignId,
        campaignName: campaign[0]?.name ?? `campaign ${input.campaignId}`,
        usableDmCount: 1,
        disabledDmUserIds: [],
        removedGhostMembershipCount: 0,
        repairRequired: false,
      }
    );
  }

  /**
   * Admin password reset (POST /users/:id/password). A reset is a
   * credential-compromise response — "this account's credentials may have
   * leaked" — so it must cut off everything already issued, not just future
   * logins: every session, personal access token, and browser-push capability is revoked
   * alongside the hash update. (Previously only passwordHash changed, so a
   * leaked `cf_pat_…` token or stolen cookie survived the reset — issue #44.)
   * Self-service change (POST /me/password, AuthService.changeOwnPassword)
   * deliberately differs: it keeps the CURRENT session and leaves PATs alone,
   * since the user proves the old password and manages their own tokens.
   */
  async setPassword(id: number, newPassword: string): Promise<void> {
    await this.getRowOrThrow(id);
    const passwordHash = hashPassword(newPassword);
    this.db.transaction((tx) => {
      const existing = tx.select({ id: users.id }).from(users).where(eq(users.id, id)).limit(1).get();
      if (!existing) throw new NotFoundException(`User ${id} not found`);
      tx.update(users)
        .set({ passwordHash, updatedAt: nowIso() })
        .where(eq(users.id, id))
        .run();
      tx.delete(userSessions).where(eq(userSessions.userId, id)).run();
      tx.delete(apiTokens).where(eq(apiTokens.userId, id)).run();
      tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, id)).run();
    });
  }

  /** Kill every session for this user except `keepTokenHash` (if provided). */
  async killOtherSessions(userId: number, keepTokenHash?: string): Promise<void> {
    if (keepTokenHash) {
      await this.db.delete(userSessions).where(and(eq(userSessions.userId, userId), ne(userSessions.tokenHash, keepTokenHash)));
    } else {
      await this.db.delete(userSessions).where(eq(userSessions.userId, userId));
    }
  }
}
