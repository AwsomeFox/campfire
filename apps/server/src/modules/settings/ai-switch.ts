import { ForbiddenException } from '@nestjs/common';
import type { SettingsService } from './settings.service';

/**
 * The server-wide AI off switch (`ServerSettings.experimentalAiDm`, POST /settings/ai/kill).
 *
 * Every feature that calls a model must refuse up front with {@link assertAiEnabled} AND
 * re-read the switch with {@link isAiEnabled} right before the provider call, so work that
 * was admitted before an admin flipped the switch does not go out afterwards. Settings are
 * read from the database each time — never cache the answer across an await.
 */
export const AI_OFF_MESSAGE =
  'AI is turned off on this server (it is experimental and off by default). A server admin can turn it on under Admin → AI console, or via PATCH /settings {experimentalAiDm:true}.';

/** Narrowed on purpose: the check needs nothing else, and tests can supply a plain double. */
export type AiSwitchSettings = Pick<SettingsService, 'getAll'>;

export async function isAiEnabled(settings: AiSwitchSettings): Promise<boolean> {
  return (await settings.getAll()).experimentalAiDm;
}

/** 403 unless a server admin has turned AI on. */
export async function assertAiEnabled(settings: AiSwitchSettings): Promise<void> {
  if (!(await isAiEnabled(settings))) throw new ForbiddenException(AI_OFF_MESSAGE);
}
