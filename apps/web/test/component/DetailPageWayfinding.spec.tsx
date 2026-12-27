/** The way back from a detail page (#652). Replaced a check of the source text (#2327). */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import '../../src/i18n';
import { DetailPageWayfinding } from '../../src/components/DetailPageWayfinding';

function openDetailPage(state?: unknown) {
  const router = createMemoryRouter(
    [
      { path: '/c/1/quests/5', element: <DetailPageWayfinding campaignId={1} defaultPath="/c/1/quests" defaultLabel="← Back to quests" /> },
      { path: '*', element: null },
    ],
    // The page before this one is somewhere else, which is where "one back" would lead.
    { initialEntries: ['/c/1/npcs/3', { pathname: '/c/1/quests/5', state }], initialIndex: 1 },
  );
  render(<RouterProvider router={router} />);
  return router;
}

afterEach(cleanup);

describe('DetailPageWayfinding', () => {
  test('leads to the list, and not to the page before', () => {
    const router = openDetailPage();
    fireEvent.click(screen.getByRole('link', { name: '← Back to quests' }));
    expect(router.state.location.pathname).toBe('/c/1/quests');
  });

  test('leads to the list as it was left, with its search and place', () => {
    const router = openDetailPage({ listOrigin: { path: '/c/1/quests?q=dragon', scrollY: 400 } });
    fireEvent.click(screen.getByRole('link', { name: '← Back to quests' }));
    expect(router.state.location).toMatchObject({
      pathname: '/c/1/quests',
      search: '?q=dragon',
      state: { listOrigin: { scrollY: 400 } },
    });
  });
});
