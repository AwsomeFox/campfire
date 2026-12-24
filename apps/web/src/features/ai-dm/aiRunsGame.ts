import { useAiDmSeat, type AiDmSeatView } from '../../lib/query';

/**
 * Whether the campaign's AI is set up to run the game, so the AI table is worth a link.
 *
 * Same two facts the server checks before the AI may take a turn: the seat is on, and in
 * Driver mode. The seat read itself is open to every campaign member and to nobody else, as
 * is the table, so whoever this is true for may open the page.
 */
export function aiRunsGame(seat: Pick<AiDmSeatView, 'enabled' | 'mode'> | undefined): boolean {
  return seat?.enabled === true && seat.mode === 'driver';
}

export function useAiRunsGame(campaignId: number | undefined): boolean {
  return aiRunsGame(useAiDmSeat(campaignId).data);
}
