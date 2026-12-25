/** The table's own screen announces a ping in the language of the reader. */
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Route, Routes } from 'react-router-dom';
import i18n from '../../src/i18n';
import PlayerDisplayPage from '../../src/features/screen/PlayerDisplayPage';
import { AnnounceProvider } from '../../src/components/Announcer';
import { AsMember, campaign, installBrowserStubs, renderInApp, stubServer } from './support/fight';
import { liveStream } from './support/liveStream';
import { fight } from './support/fightPage';

vi.mock('../../src/lib/useCampaignEvents', async (original) => ({
  ...(await original<typeof import('../../src/lib/useCampaignEvents')>()),
  useCampaignEvents: (await import('./support/liveStream')).useFakeCampaignEvents,
}));

beforeAll(installBrowserStubs);
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await act(async () => { await i18n.changeLanguage('en'); });
});

test('a ping is announced in Arabic, also without a sender', async () => {
  stubServer({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1/player-display/summary': () => ({ campaign: campaign(), currentLocation: null, party: [], quests: [], npcs: [] }),
    'GET /campaigns/1/player-display/encounters': () => [fight()],
    'GET /campaigns/1/player-display/encounters/1': () => fight(),
  });
  await i18n.changeLanguage('ar');
  renderInApp(
    <AnnounceProvider>
      <AsMember role="dm">
        <Routes><Route path="/c/:campaignId/screen" element={<PlayerDisplayPage />} /></Routes>
      </AsMember>
    </AnnounceProvider>,
    '/c/1/screen',
  );
  await screen.findAllByText('Test campaign');
  await liveStream.send({ type: 'encounter.ping', encounterId: 1, ping: { x: 1, y: 2, senderName: 'Mira', label: 'X' } });
  expect(await screen.findByText(/أشار Mira إلى: X/)).toBeTruthy();
  await liveStream.send({ type: 'encounter.ping', encounterId: 1, ping: { x: 1, y: 2, senderName: null } });
  expect(await screen.findByText(/أشار شخص ما إلى الخريطة/)).toBeTruthy();
}, 15_000);
