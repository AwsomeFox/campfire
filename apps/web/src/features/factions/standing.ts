/**
 * Shared faction standing labels (issue #753).
 *
 * Cards, chips, forms, filters, and detail views must render these humanized
 * labels — never the raw lowercase enum. English copy lives once in
 * `i18n/locales/en/factions.json` (merged into the default `translation`
 * catalog as `factions.standing.*`); this module re-exports that map as the
 * runtime fallback when `t` is omitted.
 */
import { FACTION_STANDINGS, type FactionStanding } from '@campfire/schema';
import type { ChipVariant } from '../../components/chipVariants';
import factionsEn from '../../i18n/locales/en/factions.json';

export { FACTION_STANDINGS };
export type { FactionStanding };

/** Localization-ready English display labels for every standing enum. */
export const FACTION_STANDING_LABELS: Readonly<Record<FactionStanding, string>> = Object.freeze({
  ...factionsEn.factions.standing,
});

/**
 * i18n key in the merged default catalog (`locales/en/*.json` are unioned into
 * one `translation` resource — not per-file namespaces).
 */
export function factionStandingLabelKey(standing: FactionStanding): `factions.standing.${FactionStanding}` {
  return `factions.standing.${standing}`;
}

/**
 * Minimal `t` shape for react-i18next call sites without coupling this module.
 */
type Translate = (key: string, options?: { defaultValue?: string; standing?: string; reputation?: string }) => string | undefined;

/** Humanized standing label. Pass `t` to resolve through the i18n catalog. */
export function factionStandingLabel(standing: FactionStanding, t?: Translate): string {
  const fallback = FACTION_STANDING_LABELS[standing] ?? standing;
  if (!t) return fallback;
  // Nullish-aware: an intentional empty translation (`""`) must not be replaced.
  return t(factionStandingLabelKey(standing), { defaultValue: fallback }) ?? fallback;
}

/**
 * Chip / badge copy: "Friendly · +12". Raw enums stay on the wire, not here.
 *
 * The catalog has the whole chip, because the sign of the number needs help to
 * stay in front of it in a right-to-left text.
 */
export function formatStandingChip(
  standing: FactionStanding,
  reputation: number,
  t?: Translate,
): string {
  const rep = reputation > 0 ? `+${reputation}` : String(reputation);
  const label = factionStandingLabel(standing, t);
  const chip = `${label} · ${rep}`;
  return t?.('factions.standingChip', { defaultValue: chip, standing: label, reputation: rep }) ?? chip;
}

/** Chip color treatment for party standing (hostile→allied scale). */
export function standingVariant(standing: FactionStanding): ChipVariant {
  switch (standing) {
    case 'allied':
    case 'friendly':
      return 'completed';
    case 'hostile':
    case 'unfriendly':
      return 'failed';
    case 'neutral':
      return 'active';
    default: {
      const _exhaustive: never = standing;
      void _exhaustive;
      // Safe fallback if an unexpected value slips through at runtime.
      return 'active';
    }
  }
}

/** Select / filter options: raw enum as `value`, humanized label as display. */
export function factionStandingOptions(t?: Translate): ReadonlyArray<{ value: FactionStanding; label: string }> {
  return FACTION_STANDINGS.map((standing) => ({
    value: standing,
    label: factionStandingLabel(standing, t),
  }));
}
