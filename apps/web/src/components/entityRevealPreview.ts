/**
 * Pure preview builders for the entity reveal confirmation dialog (issue #710).
 * Each builder lists what campaign members gain when a hidden prep entity becomes
 * player-visible, including linked content surfaced on the detail page.
 */

import type { TFunction } from 'i18next';

export type RevealPreviewItem = {
  /** Short category label — "Description", "Connected quest", … */
  label: string;
  /** Primary text shown in the preview list. */
  value: string;
};

const PREVIEW_SNIPPET_MAX = 160;

/** Trim long markdown/plain text for the reveal preview without breaking mid-word. */
export function previewSnippet(text: string, max = PREVIEW_SNIPPET_MAX): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  if (trimmed.length <= max) return trimmed;
  const cut = trimmed.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

export function buildQuestRevealPreview(t: TFunction, input: {
  title: string;
  body: string;
  reward?: string;
  objectives?: Array<{ text: string }>;
  giverName?: string | null;
  subquestTitles?: string[];
}): RevealPreviewItem[] {
  const items: RevealPreviewItem[] = [{ label: t('secrecy.preview.quest'), value: input.title }];
  const body = previewSnippet(input.body);
  if (body) items.push({ label: t('secrecy.preview.description'), value: body });
  if (input.reward?.trim()) items.push({ label: t('secrecy.preview.reward'), value: input.reward.trim() });
  for (const o of input.objectives ?? []) {
    if (o.text.trim()) items.push({ label: t('secrecy.preview.objective'), value: o.text.trim() });
  }
  if (input.giverName) items.push({ label: t('secrecy.preview.questGiver'), value: input.giverName });
  for (const title of input.subquestTitles ?? []) {
    if (title.trim()) items.push({ label: t('secrecy.preview.subquest'), value: title.trim() });
  }
  return items;
}

export function buildNpcRevealPreview(t: TFunction, input: {
  name: string;
  role?: string;
  body: string;
  factionName?: string | null;
  locationName?: string | null;
  connectedQuestTitles?: string[];
}): RevealPreviewItem[] {
  const items: RevealPreviewItem[] = [{ label: t('secrecy.preview.npc'), value: input.name }];
  if (input.role?.trim()) items.push({ label: t('secrecy.preview.role'), value: input.role.trim() });
  const body = previewSnippet(input.body);
  if (body) items.push({ label: t('secrecy.preview.description'), value: body });
  if (input.factionName) items.push({ label: t('secrecy.preview.faction'), value: input.factionName });
  if (input.locationName) items.push({ label: t('secrecy.preview.lastSeen'), value: input.locationName });
  for (const title of input.connectedQuestTitles ?? []) {
    if (title.trim()) items.push({ label: t('secrecy.preview.connectedQuest'), value: title.trim() });
  }
  return items;
}

export function buildFactionRevealPreview(t: TFunction, input: {
  name: string;
  kind?: string;
  body: string;
  goals?: string;
  memberNames?: string[];
}): RevealPreviewItem[] {
  const items: RevealPreviewItem[] = [{ label: t('secrecy.preview.faction'), value: input.name }];
  if (input.kind?.trim()) items.push({ label: t('secrecy.preview.kind'), value: input.kind.trim() });
  const body = previewSnippet(input.body);
  if (body) items.push({ label: t('secrecy.preview.description'), value: body });
  const goals = previewSnippet(input.goals ?? '');
  if (goals) items.push({ label: t('secrecy.preview.goals'), value: goals });
  for (const name of input.memberNames ?? []) {
    if (name.trim()) items.push({ label: t('secrecy.preview.memberNpc'), value: name.trim() });
  }
  return items;
}

export function buildLocationRevealPreview(t: TFunction, input: {
  name: string;
  kind?: string;
  body: string;
  hereNpcNames?: string[];
  connectedQuestTitles?: string[];
  childLocationNames?: string[];
}): RevealPreviewItem[] {
  const items: RevealPreviewItem[] = [{ label: t('secrecy.preview.location'), value: input.name }];
  if (input.kind?.trim()) items.push({ label: t('secrecy.preview.kind'), value: input.kind.trim() });
  const body = previewSnippet(input.body);
  if (body) items.push({ label: t('secrecy.preview.description'), value: body });
  for (const name of input.hereNpcNames ?? []) {
    if (name.trim()) items.push({ label: t('secrecy.preview.npcHere'), value: name.trim() });
  }
  for (const title of input.connectedQuestTitles ?? []) {
    if (title.trim()) items.push({ label: t('secrecy.preview.connectedQuest'), value: title.trim() });
  }
  for (const name of input.childLocationNames ?? []) {
    if (name.trim()) items.push({ label: t('secrecy.preview.contains'), value: name.trim() });
  }
  return items;
}
