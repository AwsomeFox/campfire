import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { McpToolName } from './mcp-catalog';

/**
 * #2326: the standard MCP labels, so an AI app can run a lookup without asking the person
 * and can warn before something is deleted. They are hints for the app, never a permission:
 * what a caller may do is decided inside every tool.
 *
 * Whether a tool reads or writes is known where it is registered (`tool` or `writeTool`).
 * What kind of write it is follows from the first word of its name, listed in WRITE_VERBS;
 * EXCEPTIONS holds the tools that do not behave like their name.
 *
 * - destructive: can delete, end or revoke something, or throw work away.
 * - repeatable: a second identical call changes nothing more. New lines in the audit log or
 *   the revision history do not count. When in doubt, leave it out.
 */
interface WriteKind {
  destructive?: boolean;
  repeatable?: boolean;
}

const TAKES_AWAY: WriteKind = { destructive: true, repeatable: true };
const SETS: WriteKind = { repeatable: true };
const ADDS: WriteKind = {};

export const WRITE_VERBS: ReadonlyMap<string, WriteKind> = new Map([
  ...[
    // `approve` is here because a proposal can be a deletion.
    'approve', 'archive', 'batch', 'cancel', 'delete', 'disable', 'reject', 'remove', 'revoke', 'uninstall', 'withdraw',
  ].map((verb) => [verb, TAKES_AWAY] as const),
  ...['check', 'commit', 'dismiss', 'hide', 'mark', 'restore', 'revise', 'set', 'update'].map((verb) => [verb, SETS] as const),
  ...[
    'acquire', 'add', 'adjust', 'ai', 'apply', 'attach', 'award', 'begin', 'bulk', 'clone', 'create', 'declare', 'draft',
    'duplicate', 'end', 'generate', 'import', 'install', 'instantiate', 'join', 'level', 'long', 'next', 'ping', 'place',
    'post', 'refine', 'reopen', 'reorder', 'repair', 'request', 'resolve', 'reveal', 'roll', 'rotate', 'run', 'save',
    'saving', 'schedule', 'seed', 'short', 'submit', 'sweep', 'transfer', 'undo', 'upsert', 'whisper',
  ].map((verb) => [verb, ADDS] as const),
]);

const EXCEPTIONS: Partial<Record<McpToolName, WriteKind>> = {
  // Can replace existing entries.
  apply_campaign_homebrew_import: { destructive: true },
  // Can archive entries or take tags away.
  bulk_campaign_library: { destructive: true },
  // The old calendar address stops working, and every call makes a new one.
  rotate_calendar_feed: { destructive: true },
  // Turning sharing off revokes every link for good.
  set_recap_share_policy: { destructive: true },
  // Can take the DM role away from someone.
  update_member: { destructive: true },
  // Accept a relative change (minus 5 HP), spend something, or create when no id is given.
  set_faction_reputation: { repeatable: false },
  set_turn_state: { repeatable: false },
  update_character_hp: { repeatable: false },
  update_combatant: { repeatable: false },
  update_encounter_aftermath_beat: { repeatable: false },
  update_encounter_aftermath_quest: { repeatable: false },
  update_inventory_item: { repeatable: false },
  // Each call adds one more revision of the entry or of what it replaces.
  archive_campaign_homebrew: { repeatable: false },
  restore_entity_revision: { repeatable: false },
  restore_revision: { repeatable: false },
};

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

export function mcpToolLabels(
  name: string,
  registered: { mutating: boolean; proposalCapable: boolean },
): Required<Omit<ToolAnnotations, 'title'>> {
  const openWorldHint = OPEN_WORLD.has(name);
  if (!registered.mutating) {
    return { readOnlyHint: !LOOKUPS_THAT_TIDY_UP.has(name), destructiveHint: false, idempotentHint: true, openWorldHint };
  }
  // A verb that is not listed gets the most careful labels; a test asks for it to be listed.
  const byVerb = WRITE_VERBS.get(name.split('_')[0]) ?? { destructive: true };
  const kind: WriteKind = { ...byVerb, ...EXCEPTIONS[name as McpToolName] };
  return {
    readOnlyHint: false,
    destructiveHint: kind.destructive ?? false,
    // With propose:true every call files one more proposal.
    idempotentHint: (kind.repeatable ?? false) && !registered.proposalCapable,
    openWorldHint,
  };
}
