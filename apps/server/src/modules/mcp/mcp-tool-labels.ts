import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { McpToolName } from './mcp-catalog';

/**
 * #2326: the standard MCP labels, so an AI app can run a lookup without asking the person
 * and can warn before something is changed or deleted. They are hints for the app, never a
 * permission: what a caller may do is decided inside every tool.
 *
 * They mean what the MCP specification says. Whether a tool reads or writes is known where it
 * is registered (`tool` or `writeTool`). A writing tool gets the most careful labels
 * (destructive, not safe to repeat) unless it is listed here.
 */

/** Only add something new. Nothing that exists is deleted, ended, reset, replaced or overwritten. */
const ONLY_ADDS: ReadonlySet<string> = new Set<McpToolName>([
  'acquire_compendium_item',
  'add_branch',
  'add_combatant',
  'add_encounter_aftermath_timeline_event',
  'add_inventory_item',
  'add_note',
  'add_objective',
  'add_session_recap',
  'ai_dm_narrate',
  'clone_campaign_library_monster',
  'commit_encounter',
  'create_arc',
  'create_beat',
  'create_campaign',
  'create_campaign_homebrew',
  'create_campaign_library_collection',
  'create_campaign_library_monster',
  'create_campaign_library_tag',
  'create_encounter',
  'create_invite',
  'create_quest',
  'create_session_share',
  'create_timeline_event',
  'draft_content',
  'duplicate_campaign_homebrew',
  'duplicate_campaign_library_entity',
  'duplicate_scheduled_session',
  'generate_ai_map',
  'generate_ai_portrait',
  'import_ddb_character',
  'instantiate_campaign_library_template',
  'join_invite',
  'ping_map',
  'place_map_object',
  'post_comment',
  'refine_ai_map',
  'refine_ai_portrait',
  'request_check',
  'roll_action_dice',
  'roll_check',
  'roll_creature_check',
  'roll_dice',
  'run_scribe',
  'save_campaign_library_template',
  'saving_throw',
  'schedule_session',
  'seed_sample_encounter',
  'submit_inbox_item',
  'whisper_to_player',
]);

/**
 * A second identical call changes nothing more, or is refused. New lines in the audit log, the
 * revision history or the evidence kept for a report, and a newer "last changed" time, do not count. Tools with a `propose`
 * argument never belong here: each call can file one more proposal. Nor do tools that remember
 * the first call in memory only, such as `commit_encounter`: a restart forgets it.
 * `mcp-tool-labels.e2e-spec.ts` calls the tools in this list, then repeats the call on a second server.
 */
const SAFE_TO_REPEAT: ReadonlySet<string> = new Set<McpToolName>([
  'approve_proposal',
  'archive_campaign_library_template',
  'batch_approve_proposals',
  'batch_reject_proposals',
  'cancel_portrait_generation',
  'cancel_scheduled_session',
  'check_objective',
  'delete_arc',
  'delete_attachment',
  'delete_beat',
  'delete_campaign',
  'delete_campaign_library_collection',
  'delete_campaign_library_monster',
  'delete_campaign_library_tag',
  'delete_comment',
  'delete_encounter',
  'delete_faction',
  'delete_inventory_item',
  'delete_my_support_preference',
  'delete_note',
  'delete_timeline_event',
  'disable_calendar_feed',
  'dismiss_encounter_aftermath',
  'hide_attachment',
  'mark_all_notifications_read',
  'mark_notification_read',
  'mark_notification_unread',
  'mark_notifications_read',
  'mark_notifications_unread',
  'reject_proposal',
  'remove_aoe_template',
  'remove_branch',
  'remove_combatant',
  'remove_map_object',
  'remove_member',
  'remove_objective',
  'restore_campaign',
  'restore_character',
  'restore_comment',
  'restore_location',
  'restore_note',
  'restore_npc',
  'restore_quest',
  'restore_scheduled_session',
  'restore_session',
  'revise_proposal',
  'revoke_all_invites',
  'revoke_all_session_shares',
  'revoke_invite',
  'revoke_session_share',
  'set_arc_status',
  'set_beat_status',
  'set_calendar',
  'set_character_conditions',
  'set_invite_policy',
  'set_location_discovery',
  'set_my_support_preference',
  'set_notification_preferences',
  'set_npc_disposition',
  'set_recap_share_policy',
  'set_rsvp',
  'set_session_attendance',
  'uninstall_rule_pack',
  'update_arc',
  'update_beat',
  'update_branch',
  'update_campaign',
  'update_campaign_library_collection',
  'update_campaign_library_monster',
  'update_campaign_library_tag',
  'update_campaign_status',
  'update_comment',
  'update_map_object',
  'update_member',
  'update_note',
  'update_objective',
  'update_scheduled_session',
  'update_session_share',
  'update_session_zero',
  'update_timeline_event',
  'withdraw_proposal',
]);

/** Send text to the configured AI provider, or fetch from another website. */
const OPEN_WORLD: ReadonlySet<string> = new Set<McpToolName>([
  'ai_dm_narrate',
  'draft_content',
  'generate_ai_map',
  'generate_ai_portrait',
  'import_ddb_character',
  'install_rule_pack',
  'refine_ai_map',
  'refine_ai_portrait',
  'run_scribe',
  'sweep_inbox',
]);

/** Lookups that also delete or redact notifications the reader may no longer see. */
const LOOKUPS_THAT_TIDY_UP: ReadonlySet<string> = new Set<McpToolName>([
  'get_unread_notification_count',
  'list_notifications',
]);

export function mcpToolLabels(name: string, mutating: boolean): Required<Omit<ToolAnnotations, 'title'>> {
  const openWorldHint = OPEN_WORLD.has(name);
  if (!mutating) {
    const tidiesUp = LOOKUPS_THAT_TIDY_UP.has(name);
    return { readOnlyHint: !tidiesUp, destructiveHint: tidiesUp, idempotentHint: true, openWorldHint };
  }
  return {
    readOnlyHint: false,
    destructiveHint: !ONLY_ADDS.has(name),
    idempotentHint: SAFE_TO_REPEAT.has(name),
    openWorldHint,
  };
}
