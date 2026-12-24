/**
 * Mention links in rendered Markdown, and the list they resolve against (issue #2218):
 * the real MentionsProvider and Markdown with only the network stubbed.
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MentionsProvider, useMentions } from '../../src/app/MentionsContext';
import { Markdown } from '../../src/components/Markdown';
import { api } from '../../src/lib/api';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

let refresh = () => {};
function Names() {
  const mentions = useMentions();
  refresh = mentions.refresh;
  return <p data-testid="names">{mentions.targets.map((t) => t.name).join(', ')}</p>;
}

const page = (campaignId: number) => (
  <MentionsProvider campaignId={campaignId}>
    <Names />
  </MentionsProvider>
);
const names = () => screen.getByTestId('names').textContent;

describe('MentionsProvider', () => {
  test('a failed refresh keeps the loaded list, but never carries it into another campaign', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValueOnce([{ type: 'npc', id: 5, name: 'Captain Varos' }]);
    const view = render(page(1));
    await waitFor(() => expect(names()).toBe('Captain Varos'));

    get.mockRejectedValue(new Error('503'));
    await act(async () => refresh());
    expect(get).toHaveBeenCalledTimes(2);
    expect(names()).toBe('Captain Varos');

    await act(async () => view.rerender(page(2)));
    expect(get).toHaveBeenCalledTimes(3);
    expect(names()).toBe('');
  });
});

describe('Markdown', () => {
  const forms = [
    '[Ghost](/.cf/npc/0)',
    '[Ghost](/.cf/npc/0 "the late")',
    '[Ghost](</.cf/npc/0>)',
    '[Ghost][g]\n\n[g]: /.cf/npc/0',
  ];

  test.each(forms)('%s shows its label without a link', async (text) => {
    vi.spyOn(api, 'get').mockResolvedValue([{ type: 'npc', id: 5, name: 'Captain Varos' }]);
    const { container } = render(
      <MemoryRouter>
        <MentionsProvider campaignId={1}>
          <Markdown>{text}</Markdown>
        </MentionsProvider>
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(container.textContent?.trim()).toBe('Ghost');
    expect(container.querySelector('a')).toBeNull();
  });

  test('outside a campaign (a public recap share) a mention shows its label without a link; other links stay', () => {
    const { container } = render(
      <MemoryRouter>
        <Markdown>{'We met [Captain Varos](/.cf/npc/5), see [the map](https://example.com/map).'}</Markdown>
      </MemoryRouter>,
    );
    expect(container.textContent?.trim()).toBe('We met Captain Varos, see the map.');
    expect(Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual(['https://example.com/map']);
  });
});
