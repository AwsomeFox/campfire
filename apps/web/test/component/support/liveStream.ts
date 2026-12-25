/**
 * Stands in for the campaign's live event stream. Use it in a spec with
 *
 *   vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
 *     ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
 *     useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
 *   }));
 */
import { useEffect, useRef } from 'react';
import { act } from '@testing-library/react';
import type { CampaignEvent } from '@campfire/schema';
import type { CampaignEventsHandlers, CampaignEventsStatus } from '../../../src/lib/useCampaignEvents';

const listeners = new Set<{ current: CampaignEventsHandlers }>();

export function useFakeCampaignEvents(campaignId: number | undefined, handlers: CampaignEventsHandlers): void {
  const latest = useRef(handlers);
  latest.current = handlers;
  useEffect(() => {
    if (campaignId === undefined) return;
    listeners.add(latest);
    return () => {
      listeners.delete(latest);
    };
  }, [campaignId]);
}

async function tell(call: (handlers: CampaignEventsHandlers) => void): Promise<void> {
  await act(async () => {
    for (const listener of [...listeners]) call(listener.current);
  });
}

const AT = '2026-01-01T00:00:00.000Z';

export const liveStream = {
  /** Sends one event of campaign 1 to everything that listens. */
  send: (event: Record<string, unknown>) => tell((h) => h.onEvent({ campaignId: 1, at: AT, ...event } as CampaignEvent)),
  status: (status: CampaignEventsStatus) => tell((h) => h.onStatusChange?.(status)),
  reconnect: () => tell((h) => h.onReconnect?.()),
  recover: () => tell((h) => h.onStreamRecovery?.()),
};
