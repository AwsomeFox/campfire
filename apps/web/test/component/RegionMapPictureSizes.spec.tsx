/** The world map loads a copy that fits the screen; the DM can still get the original (issue #604). */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Campaign, type AttachmentDerivativeManifest } from '@campfire/schema';
import '../../src/i18n';

const { getMock, postMock, access } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(async (_path: string): Promise<unknown> => new Promise(() => {})),
  access: { canDmWrite: true },
}));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get: getMock, post: postMock } };
});
vi.mock('../../src/app/CampaignAccessContext', () => ({ useCampaignAccess: () => access }));

import { RegionMap } from '../../src/features/dashboard/RegionMap';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function openMap(canDmWrite: boolean, answer: Partial<AttachmentDerivativeManifest>) {
  access.canDmWrite = canDmWrite;
  getMock.mockResolvedValue({
    attachmentId: 42,
    status: 'ready',
    stale: false,
    derivatives: [
      { variant: 'md', state: 'ready', width: 1280, height: 720, bytes: 1, format: 'image/png', attempts: 1, lastError: '', stale: false },
    ],
    ...answer,
  });
  const now = '2026-01-01T00:00:00.000Z';
  const campaign = Campaign.parse({ id: 7, name: 'Stormreach', mapAttachmentId: 42, createdAt: now, updatedAt: now });
  render(
    <MemoryRouter>
      <RegionMap campaignId={7} campaign={campaign} locations={[]} onChange={() => {}} />
    </MemoryRouter>,
  );
}

test('the picture offers its smaller copies, and the DM a download of the original', async () => {
  openMap(true, {});
  const picture = screen.getByAltText('Campaign map') as HTMLImageElement;
  await waitFor(() => expect(picture.srcset).toBe('/api/v1/attachments/42/file?size=md 1280w'));
  expect(picture.sizes).not.toBe('');
  expect(screen.getByTestId('world-map-download-original').getAttribute('href')).toBe('/api/v1/attachments/42/file?download=1');
  expect(screen.queryByTestId('world-map-derivative-status')).toBeNull();
});

test('a player is told about an outdated copy, but has nothing to repair or download', async () => {
  openMap(false, { stale: true });
  const status = await screen.findByTestId('world-map-derivative-status');
  expect(status.querySelector('button')).toBeNull();
  expect(screen.queryByTestId('world-map-download-original')).toBeNull();
});

test('the DM can have an outdated copy made again', async () => {
  openMap(true, { stale: true });
  await screen.findByTestId('world-map-derivative-status');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh sizes' }));
  await waitFor(() => expect(postMock).toHaveBeenCalledWith('/api/v1/attachments/42/derivatives/retry', {}));
});

test('copies that could not be made are reported with the reason', async () => {
  openMap(true, {
    status: 'failed',
    derivatives: [
      { variant: 'md', state: 'failed', width: 0, height: 0, bytes: 0, format: '', attempts: 3, lastError: 'picture is damaged', stale: false },
    ],
  });
  expect((await screen.findByTestId('error-note')).textContent).toContain('picture is damaged');
});
