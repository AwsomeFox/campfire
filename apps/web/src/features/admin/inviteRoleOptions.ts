import type { InviteRole } from '@campfire/schema';

/**
 * The roles an invite link can give, in the order the "Joins as" control lists them (issue #516).
 * What each one means is said by `members.invite.<role>` in the language files.
 */
export const INVITE_ROLES: ReadonlyArray<InviteRole> = ['player', 'viewer'];
