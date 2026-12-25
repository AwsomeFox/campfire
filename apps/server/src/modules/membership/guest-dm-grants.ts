import { and, eq, gt, gte, isNull } from 'drizzle-orm';
import type { DrizzleDb } from '../../db/db.module';
import { campaignGuestDmGrants, campaignMembers } from '../../db/schema';
import { nowIso } from '../../common/time';
import type { AuditLogParams, AuditService } from '../audit/audit.service';

type SyncDb = DrizzleDb | Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

/**
 * Join condition from a guest DM grant to the seat it was given to. A grant older than the
 * grantee's present seat belongs to a seat that has ended: it must not come back with a new
 * one, which a token may create although it may not lend DM authority.
 */
export const grantBelongsToPresentSeat = and(
  eq(campaignMembers.campaignId, campaignGuestDmGrants.campaignId),
  eq(campaignMembers.userId, campaignGuestDmGrants.granteeUserId),
  gte(campaignGuestDmGrants.createdAt, campaignMembers.createdAt),
);

/** Revoke a user's running and upcoming grants, in one campaign or in all, and audit each one. */
export function revokeOpenGuestDmGrantsTx(
  tx: SyncDb,
  audit: Pick<AuditService, 'logInTx'>,
  target: { userId: number; campaignId?: number },
  by: Pick<AuditLogParams, 'actor' | 'actorRole'> & { reason: string },
): void {
  const ts = nowIso();
  const revoked = tx
    .update(campaignGuestDmGrants)
    .set({ revokedAt: ts, updatedAt: ts })
    .where(
      and(
        eq(campaignGuestDmGrants.granteeUserId, target.userId),
        target.campaignId === undefined ? undefined : eq(campaignGuestDmGrants.campaignId, target.campaignId),
        gt(campaignGuestDmGrants.expiresAt, ts),
        isNull(campaignGuestDmGrants.revokedAt),
        isNull(campaignGuestDmGrants.handedBackAt),
      ),
    )
    .returning({ id: campaignGuestDmGrants.id, campaignId: campaignGuestDmGrants.campaignId })
    .all();
  for (const grant of revoked) {
    audit.logInTx(tx, {
      actor: by.actor,
      actorRole: by.actorRole,
      action: 'guest_dm_grant.revoke',
      entityType: 'campaign_guest_dm_grant',
      entityId: grant.id,
      campaignId: grant.campaignId,
      detail: JSON.stringify({ granteeUserId: target.userId, reason: by.reason }),
    });
  }
}
