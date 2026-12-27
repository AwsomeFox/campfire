import type { EncounterEvent } from '@campfire/schema';
import type { TFunction } from 'i18next';
import { serverFightText, targetResultText } from './serverFightText';

export interface CombatLogAnnouncementCursor {
  seenEventIds: Set<number>;
}

export interface CombatLogAnnouncementAdvance {
  cursor: CombatLogAnnouncementCursor;
  appendedEvents: EncounterEvent[];
}

/** Group consecutive events sharing a chainId (issue #426). Ungrouped events are singleton chains. */
export interface CombatLogChain {
  chainId: string | null;
  events: EncounterEvent[];
}

export function groupCombatLogEvents(events: readonly EncounterEvent[]): CombatLogChain[] {
  const chains: CombatLogChain[] = [];
  for (const event of events) {
    const last = chains[chains.length - 1];
    if (event.chainId && last?.chainId === event.chainId) last.events.push(event);
    else chains.push({ chainId: event.chainId ?? null, events: [event] });
  }
  return chains;
}

/** The turn of the lair has no combatant: the server writes "Lair" in place of a name. */
function actorName(t: TFunction, event: EncounterEvent): string | null {
  const actor = event.actor?.trim() || null;
  return event.type === 'turn' && event.actorId === null && actor === 'Lair' ? t('fight.log.lair') : actor;
}

/** Concise summary for a correlated action chain; falls back to the first event. */
export function formatCombatLogChainSummary(t: TFunction, chain: CombatLogChain): string {
  if (chain.events.length === 0) return t('fight.log.updated');
  const declare = chain.events.find((e) => e.phase === 'declare') ?? chain.events[0];
  const actor = declare.actor?.trim();
  const actionName = declare.metadata?.actionName?.trim();
  // Taking an action back names it too; its own sentence says so.
  if (actor && actionName && declare.phase !== 'undo') return t('fight.log.used', { name: actor, action: actionName });
  return formatCombatLogEventSummary(t, declare);
}

/** Expandable detail lines for a chain (player-safe text preferred). */
export function formatCombatLogChainDetails(t: TFunction, chain: CombatLogChain): string[] {
  const lines: string[] = [];
  for (const event of chain.events) {
    if (event.phase === 'declare') continue;
    const playerText = event.metadata?.playerText?.trim();
    const text = playerText ? targetResultText(t, playerText) : serverFightText(t, event.detail);
    if (!text) continue;
    lines.push(event.target?.trim() ? t('fight.log.named', { name: event.target, text }) : text);
  }
  return lines;
}

function punctuate(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** Concise text shared by the visible history and its screen-reader announcement. */
export function formatCombatLogEventSummary(t: TFunction, event: EncounterEvent): string {
  const detail = event.detail.trim();
  const text = serverFightText(t, detail);

  // Turn events keep names on actor/target (issue #869) so redaction cannot be bypassed
  // by prose in detail. Compose the visible line from actor; treat a name-free
  // "Combat started" detail as an opening-turn prefix.
  if (event.type === 'turn') {
    if (event.actor) {
      if (/^combat started$/i.test(detail)) return t('fight.log.startedTurnOf', { name: event.actor });
      // Legacy rows may still embed the name in detail — prefer that verbatim only when
      // it already mentions the (possibly redacted) actor, otherwise build from actor.
      if (detail && detail.includes(event.actor) && detail !== `${event.actor}'s turn`) return text;
      return t('fight.log.turnOf', { name: actorName(t, event) });
    }
    return text || t('fight.log.turnChanged');
  }

  const actor = event.actor?.trim() || null;
  const target = event.target?.trim() || null;
  const participants = actor && target && actor !== target ? t('fight.log.actorToTarget', { actor, target }) : target ?? actor;

  if (!participants) return text || t('fight.log.updated');
  // The persisted damage/heal/condition/death details are verb phrases ("took
  // 7 damage", "gained Prone", …). A target-only event therefore reads most
  // naturally without an inserted colon and preserves the established visible-log
  // wording used by players and existing browser journeys.
  if (target && !actor) return text ? t('fight.log.outcome', { name: target, text }) : target;
  return text ? t('fight.log.named', { name: participants, text }) : participants;
}

/**
 * Explicit actor/target/outcome phrasing keeps a newly appended entry understandable
 * outside the visual log. It only uses the member-visible event payload, which never
 * contains a redacted monster's exact HP total.
 */
export function formatCombatLogAnnouncement(t: TFunction, event: EncounterEvent): string {
  const parts: string[] = [];
  if (event.round > 0) parts.push(t('fight.log.announceRound', { round: event.round }));

  const actor = event.actor?.trim() || null;
  const target = event.target?.trim() || null;
  if (actor) parts.push(t('fight.log.announceActor', { name: actorName(t, event) }));
  if (target && target !== actor) parts.push(t('fight.log.announceTarget', { name: target }));

  const isTurnLine = actor != null && event.detail.trim() === `${actor}'s turn`;
  const outcome = (!isTurnLine && serverFightText(t, event.detail)) || formatCombatLogEventSummary(t, event);
  parts.push(t('fight.log.announceOutcome', { text: outcome }));
  return punctuate(parts.join('. '));
}

/** One atomic message prevents a reconnect burst from overwriting earlier entries. */
export function formatCombatLogAnnouncementBatch(t: TFunction, events: readonly EncounterEvent[]): string {
  if (events.length === 0) return '';
  const messages = events.map((event) => formatCombatLogAnnouncement(t, event)).join(' ');
  return events.length === 1 ? messages : t('fight.log.newEvents', { count: events.length, messages });
}

/**
 * Advances an ID-based cursor without re-announcing refetched events. A null cursor
 * establishes the initial history baseline, so opening or refreshing a long encounter
 * never reads its entire past aloud.
 */
export function advanceCombatLogAnnouncements(
  events: readonly EncounterEvent[],
  cursor: CombatLogAnnouncementCursor | null,
): CombatLogAnnouncementAdvance {
  const seenEventIds = cursor?.seenEventIds ?? new Set<number>();
  const appendedEvents: EncounterEvent[] = [];

  for (const event of events) {
    if (cursor && !seenEventIds.has(event.id)) appendedEvents.push(event);
    seenEventIds.add(event.id);
  }

  return { cursor: cursor ?? { seenEventIds }, appendedEvents };
}
