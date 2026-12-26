import type { AiDmMode } from '@campfire/schema';
import { useAiDmSeat, type AiDmSeatView } from '../../lib/query';

/**
 * Whether the campaign's AI is set up to run the game, so the AI table is worth a link.
 *
 * Same two facts the server checks before the AI may take a turn: the seat is on, and its
 * mode is `driver`. The seat read itself is open to every campaign member and to nobody else, as
 * is the table, so whoever this is true for may open the page.
 */
export function aiRunsGame(seat: Pick<AiDmSeatView, 'enabled' | 'mode'> | undefined): boolean {
  return seat?.enabled === true && seat.mode === 'driver';
}

/** Who runs the game, as people choose and read it. `driver` is an AI whose every change a DM approves. */
export type GameRunner = AiDmMode | 'alone';

export function gameRunner(seat: Pick<AiDmSeatView, 'enabled' | 'mode' | 'approveChanges'> | undefined): GameRunner {
  if (!seat?.enabled) return 'off';
  return seat.mode === 'driver' && seat.approveChanges === false ? 'alone' : seat.mode;
}

export function useAiRunsGame(campaignId: number | undefined): boolean {
  return aiRunsGame(useAiDmSeat(campaignId).data);
}
