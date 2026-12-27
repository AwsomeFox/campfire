/** What the DM sees and can answer for a change that may already have happened (issue #2292). */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AiDmToolConfirmation, Proposal } from '@campfire/schema';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import i18n from '../../src/i18n';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/lib/api', async (original) => ({
  ...(await original<typeof import('../../src/lib/api')>()),
  api: { get: mocks.get, post: mocks.post },
}));

import { AnnounceProvider } from '../../src/components/Announcer';
import { ApiError } from '../../src/lib/api';
import { invalidateAiDm, invalidateAiDmToolConfirmations } from '../../src/lib/query';
import { ToolConfirmationsPanel, type ConfirmationFailure } from '../../src/features/ai-dm/ToolConfirmationsPanel';

const waiting: AiDmToolConfirmation = {
  id: 'confirm-1', tool: 'end_encounter', args: { encounterId: 3 }, toolCallId: 'call_0', profile: 'live', policy: 'confirm',
  requestedAt: '2026-01-01T00:00:00.000Z', actor: 'ai-dm-seat:7', triggeredBy: 'u1', turnNumber: 2,
};

/** As a page does: it stays, and holds the message, while the DM goes from one campaign to another. */
function Panel() {
  const [failures, setFailures] = useState<ConfirmationFailure[]>([]);
  const [campaignId, setCampaignId] = useState(7);
  return (
    <>
      <button type="button" onClick={() => setCampaignId(8)}>Other campaign</button>
      <textarea aria-label="Message" />
      <ToolConfirmationsPanel campaignId={campaignId} isDm fightOnScreen={3} failures={failures} onFailures={setFailures} />
    </>
  );
}

let client: QueryClient;
/** Another DM answered, so the live signal makes the page read the list again. */
async function listBecomes(entries: AiDmToolConfirmation[]) {
  mocks.get.mockResolvedValue(entries);
  await act(async () => invalidateAiDmToolConfirmations(client, 7));
}

function show(entries: AiDmToolConfirmation[]) {
  mocks.get.mockResolvedValue(entries);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AnnounceProvider><Panel /></AnnounceProvider>
    </QueryClientProvider>,
  );
}

/** After the list has changed the buttons are off for a moment. */
const settled = () => waitFor(() => expect(document.querySelector('[aria-disabled="true"]')).toBeNull(), { timeout: 3000 });

beforeEach(() => {
  mocks.get.mockReset();
  mocks.post.mockReset();
  // jsdom has none.
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => cleanup());

describe('changes that wait for the DM', () => {
  test('one that may have happened says so and can only be dismissed', async () => {
    mocks.post.mockResolvedValue({ confirmation: null });
    show([{ ...waiting, mayHaveHappened: true }]);
    await screen.findByText(/may already have happened/);
    expect(screen.queryByText(/waiting for your decision/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.stringContaining('/ai-dm/tool-confirmation'), {
      action: 'reject', confirmationId: 'confirm-1',
    }));
  });

  test.each([
    ['nothing else waits', []],
    ['another one waits', [{ ...waiting, id: 'confirm-2', tool: 'begin_encounter' }]],
  ])('names the approved change that failed until the DM closes the message, when %s', async (_, left) => {
    mocks.post.mockImplementation(async () => {
      mocks.get.mockResolvedValue(left);
      return { confirmation: null, result: { isError: true, text: '{}' } };
    });
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const note = await screen.findByTestId('error-note');
    await waitFor(() => expect(screen.queryByText('End the encounter')).toBeNull());
    expect(screen.queryAllByTestId('ai-tool-confirmation-row')).toHaveLength(left.length);
    expect(note.textContent).toMatch(/That change failed.*End the encounter/);
    expect(screen.queryByText('Action approved.')).toBeNull();
    fireEvent.click(within(note).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/That change failed/)).toBeNull();
    expect(screen.queryAllByTestId('ai-tool-confirmation-row')).toHaveLength(left.length);
  });

  test('a failure keeps the place of its change, and stays when the DM answers the next one (#2292)', async () => {
    const entries = ['end_encounter', 'award_xp', 'begin_encounter'].map((tool, i) => (
      { ...waiting, id: `confirm-${i}`, tool, args: {}, requestedAt: `2026-01-01T00:00:0${i}.000Z` }
    ));
    let left = entries;
    mocks.post.mockImplementation(async (_: string, { confirmationId }: { confirmationId: string }) => {
      left = left.filter((entry) => entry.id !== confirmationId);
      mocks.get.mockResolvedValue(left);
      return { confirmation: null, result: { isError: confirmationId !== 'confirm-2', text: '{}' } };
    });
    show(entries);
    const items = () => within(screen.getByTestId('ai-tool-confirmations')).getAllByRole('listitem').map((li) => li.textContent);
    const answer = async (row: number) => {
      const before = left.length;
      await settled();
      fireEvent.click(screen.getAllByRole('button', { name: 'Approve' })[row]);
      await waitFor(() => expect(screen.queryAllByTestId('ai-tool-confirmation-row')).toHaveLength(before - 1));
    };
    await screen.findAllByRole('button', { name: 'Approve' });

    await answer(1);
    expect(items()[1]).toMatch(/That change failed.*Award XP/);
    await answer(1); // this one works
    expect(items()).toHaveLength(2);
    expect(items()[1]).toMatch(/That change failed.*Award XP/);
    await answer(0);
    expect(items()[0]).toMatch(/That change failed.*End the encounter/);
    expect(items()[1]).toMatch(/That change failed.*Award XP/);
  });

  test('an answer that got no reply never says to try a change again that will not run again (#2292)', async () => {
    mocks.post.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ confirmation: null });
    show([waiting]);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    // As after a restart: the entry comes back as one that was cut off.
    mocks.get.mockResolvedValue([{ ...waiting, mayHaveHappened: true }]);
    fireEvent.click(approve);
    await screen.findByText(/may already have happened.*will not run again/);
    expect(screen.queryByTestId('error-note')).toBeNull();
    expect(document.body.textContent).not.toMatch(/try again/i);
    mocks.get.mockResolvedValue([]);
    await settled();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmations')).toBeNull());
  });

  test('when another DM dismisses that entry first, what is left says to check the game (#2292)', async () => {
    mocks.post.mockRejectedValue(new TypeError('Failed to fetch'));
    show([waiting]);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    mocks.get.mockResolvedValue([]);
    fireEvent.click(approve);
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmation-row')).toBeNull());
    expect(screen.getByTestId('error-note').textContent).toMatch(/may or may not have gone through.*Check the game/);
  });

  test('a change that ended in a server error is not called failed, also when it has left the list (#2309)', async () => {
    const uncertain = { ...waiting, mayHaveHappened: true };
    mocks.post.mockImplementation(async () => {
      mocks.get.mockResolvedValue([uncertain]);
      return { confirmation: uncertain, result: { isError: true, text: '{}' } };
    });
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await screen.findByRole('button', { name: 'Dismiss' });
    expect(screen.getAllByText(/may already have happened/)).toHaveLength(1);
    // Another DM dismisses it, or the AI is switched off.
    await listBecomes([]);
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmation-row')).toBeNull());
    expect(screen.getByTestId('error-note').textContent).toMatch(/may already have happened.*End the encounter/);
    expect(screen.queryByText(/That change failed/)).toBeNull();
  });

  test('a refusal goes away with its change when another DM answers that, and does not scroll (#2292)', async () => {
    mocks.post.mockRejectedValue(new ApiError(409, 'Nothing was changed: the fight is over. Reject it.', [], 'conflict'));
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect((await screen.findByTestId('error-note')).textContent).toMatch(/Nothing was changed.*End the encounter/);
    screen.getByRole('textbox', { name: 'Message' }).focus();
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    await listBecomes([]);
    await waitFor(() => expect(screen.queryByTestId('error-note')).toBeNull());
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  test('a failure whose change leaves later does not scroll while the DM types (#2292)', async () => {
    mocks.post.mockRejectedValue(new TypeError('Failed to fetch'));
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await screen.findByTestId('error-note');
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    screen.getByRole('textbox', { name: 'Message' }).focus();
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    await listBecomes([]);
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmation-row')).toBeNull());
    expect(screen.getByTestId('error-note').textContent).toMatch(/may or may not have gone through/);
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  test('that somebody has answered it already stays to be read (#2292)', async () => {
    mocks.post.mockRejectedValue(new ApiError(400, 'Somebody may have answered it already.', [], 'bad_request'));
    show([waiting]);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    mocks.get.mockResolvedValue([]);
    fireEvent.click(approve);
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmation-row')).toBeNull());
    expect(screen.getByTestId('error-note').textContent).toMatch(/Somebody may have answered it already/);
  });

  test('dismissing a change that may have happened says when that failed (#2292)', async () => {
    mocks.post.mockRejectedValue(new ApiError(503, 'Nothing was changed: your answer could not be saved. Try again.', [], 'service_unavailable'));
    show([{ ...waiting, mayHaveHappened: true }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    expect((await screen.findByTestId('error-note')).textContent).toMatch(/your answer could not be saved/);
    expect(screen.getByText(/may already have happened/)).toBeTruthy();
  });

  test.each([
    ['a proxy', 502, 'Bad Gateway', undefined],
    ['a proxy', 503, 'Service Unavailable', undefined],
    ['a crash', 500, 'Internal server error', 'internal_error'],
  ])('an answer from %s (%i) says that the change may have gone through (#2292)', async (_from, status, text, code) => {
    mocks.post.mockRejectedValue(new ApiError(status, text, [], code));
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const note = await screen.findByTestId('error-note');
    expect(note.textContent).toMatch(/may or may not have gone through.*Check the game/);
    expect(note.textContent).not.toContain(text);
  });

  test('a late failure does not show in the campaign that the DM opened meanwhile (#2303)', async () => {
    let fail = (_: Error) => {};
    mocks.post.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    show([waiting]);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Other campaign' }));
    await act(async () => fail(new Error('refused')));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Approve' }).disabled).toBe(false));
    expect(screen.queryByTestId('error-note')).toBeNull();
  });
});

/** #2366: one answer for all changes of one AI turn. */
describe('the changes of one AI turn', () => {
  const turn = (turnId: string, tools: string[], turnNumber = 2): AiDmToolConfirmation[] => tools.map((tool, i) => ({
    ...waiting, id: `${turnId}-${i}`, tool, args: {}, turnId, turnNumber, requestedAt: `2026-01-01T00:0${turnNumber}:0${i}.000Z`,
  }));
  const four = turn('t', ['award_xp', 'end_encounter', 'begin_encounter', 'next_turn']);
  const ids = four.map((c) => c.id);
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  /** The server's answer, and its list from then on. */
  const answers = (body: object, left: AiDmToolConfirmation[]) => mocks.post.mockImplementation(async () => {
    mocks.get.mockResolvedValue(left);
    return body;
  });
  const lines = () => screen.queryAllByTestId('ai-tool-confirmation-row').map((row) => within(row).getAllByRole('button')[0].textContent);

  test('are a line each, and "Approve all" names exactly those on screen', async () => {
    answers({ answered: ids, failed: null, waiting: [] }, []);
    show(four);
    await screen.findByText('4 changes from AI turn 2');
    expect(lines()).toEqual(['Award XP', 'End the encounter', expect.any(String), expect.any(String)]);
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    press('Approve all');
    await waitFor(() => expect(screen.queryByTestId('ai-tool-confirmations')).toBeNull());
    expect(mocks.post.mock.calls).toEqual([[expect.stringMatching(/\/campaigns\/7\/ai-dm\/tool-confirmations$/), { action: 'approve', confirmationIds: ids }]]);
    await screen.findByText('4 of 4 changes approved.');
  });

  test('stop at the one that failed: it says why in its place, and the rest can still be answered', async () => {
    answers({ answered: ids.slice(0, 1), failed: { confirmationId: ids[1], outcome: 'failed', message: 'The fight is over.' }, waiting: ids.slice(2) }, four.slice(2));
    show(four);
    await screen.findByText('4 changes from AI turn 2');
    press('Approve all');
    await screen.findByText('2 changes from AI turn 2');
    const items = within(screen.getByTestId('ai-tool-confirmations')).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toMatch(/1 of 4 changes approved\. It stopped at this one\. That change failed\..*The fight is over\..*End the encounter/);
    // One has been made, so the card must not say that nothing was.
    expect(screen.getByTestId('ai-tool-confirmations').textContent).not.toMatch(/Nothing has been applied/);
    await screen.findByText('1 of 4 changes approved.');
    // Nothing was sent for the rest by itself.
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  test('one that was refused still waits, and is open for the DM to decide again', async () => {
    const refused = four.slice(1);
    answers({ answered: ids.slice(0, 1), failed: { confirmationId: ids[1], outcome: 'waiting', message: 'Nothing was changed: the target has left.' }, waiting: ids.slice(1) }, refused);
    show(four);
    await screen.findByText('4 changes from AI turn 2');
    press('Approve all');
    await screen.findByText('3 changes from AI turn 2');
    const row = screen.getAllByTestId('ai-tool-confirmation-row')[0];
    expect(row.textContent).toMatch(/Nothing was changed: the target has left/);
    within(row).getByRole('button', { name: 'Reject' });
    expect(screen.getAllByRole('button', { name: 'Reject' })).toHaveLength(1);
  });

  test('one of them can be answered by itself', async () => {
    answers({ confirmation: null }, [four[0], four[2], four[3]]);
    show(four);
    fireEvent.click(await screen.findByRole('button', { name: 'End the encounter', expanded: false }));
    press('Reject');
    await screen.findByText('3 changes from AI turn 2');
    expect(mocks.post.mock.calls).toEqual([[expect.stringMatching(/\/ai-dm\/tool-confirmation$/), { action: 'reject', confirmationId: ids[1] }]]);
  });

  test('while an answer is on its way nothing else can be pressed, and the focus is not lost', async () => {
    let reply = (_: object) => {};
    mocks.post.mockReturnValue(new Promise((resolve) => { reply = resolve; }));
    show([...four, ...turn('later', ['award_xp', 'next_turn'], 3)]);
    const [approve] = await screen.findAllByRole<HTMLButtonElement>('button', { name: 'Approve all' });
    approve.focus();
    fireEvent.click(approve);
    const decisions = () => screen.getAllByRole<HTMLButtonElement>('button', { name: /Approve all|Reject all|Say why not/ });
    expect(decisions()).toHaveLength(6);
    expect(decisions().every((button) => button.disabled)).toBe(true);
    expect(approve.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(approve);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    approve.blur(); // as a browser does with a button that is disabled
    // The live list is late: what was answered must not be there to be pressed again.
    await act(async () => reply({ answered: ids, failed: null, waiting: [] }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Approve all' })).toHaveLength(1));
    await screen.findByText('2 changes from AI turn 3');
    expect(document.activeElement).toBe(screen.getByTestId('ai-tool-confirmations'));
  });

  test('rejecting is one press, with a reason only for a DM who wants to give one', async () => {
    answers({ answered: ids, failed: null, waiting: [] }, []);
    show(four);
    await screen.findByText('4 changes from AI turn 2');
    expect(screen.queryByRole('textbox', { name: /Why not/ })).toBeNull();
    press('Say why not');
    const field = screen.getByRole('textbox', { name: /Why not/ });
    fireEvent.change(field, { target: { value: 'They have cover.' } });
    press('Reject all');
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.anything(), { action: 'reject', confirmationIds: ids, reason: 'They have cover.' }));
    await screen.findByText('4 of 4 changes rejected.');
  });

  test('a reason goes with a single change too, and outlives a second change of the same turn', async () => {
    answers({ answered: ids.slice(0, 2), failed: null, waiting: [] }, []);
    show(four.slice(0, 1));
    await screen.findByRole('button', { name: 'Approve' });
    expect(screen.queryByText(/changes from AI turn/)).toBeNull();
    press('Say why not');
    fireEvent.change(screen.getByRole('textbox', { name: /Why not/ }), { target: { value: 'Too early.' } });
    await listBecomes(four.slice(0, 2));
    await screen.findByText('2 changes from AI turn 2');
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: /Why not/ }).value).toBe('Too early.');
    await settled();
    press('Reject all');
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.anything(), { action: 'reject', confirmationIds: ids.slice(0, 2), reason: 'Too early.' }));
  });

  test('one that may have happened is never part of the answer for all', async () => {
    answers({ answered: ids.slice(1), failed: null, waiting: ids.slice(0, 1) }, [{ ...four[0], mayHaveHappened: true }]);
    show([{ ...four[0], mayHaveHappened: true }, ...four.slice(1)]);
    await screen.findByText('3 changes from AI turn 2');
    press('Reject all');
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.anything(), { action: 'reject', confirmationIds: ids.slice(1) }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reject all' })).toBeNull());
    screen.getByRole('button', { name: 'Dismiss' });
  });

  test('two turns are two decisions, the older first; changes without a turn stay single', async () => {
    show([...turn('new', ['award_xp', 'next_turn'], 3), ...four, { ...waiting, id: 'old', requestedAt: '2025-01-01T00:00:00.000Z' }]);
    await screen.findByText('4 changes from AI turn 2');
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['4 changes from AI turn 2', '2 changes from AI turn 3']);
    expect(screen.getAllByRole('button', { name: 'Approve' })).toHaveLength(1);
  });

  test('a second tap does not answer the turn that has moved into the place of the first (#2366)', async () => {
    const next = turn('next', ['award_xp', 'next_turn'], 3);
    answers({ answered: ids, failed: null, waiting: [] }, next);
    show([...four, ...next]);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Approve all' }))[0]);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Approve all' })).toHaveLength(1));
    press('Approve all');
    press('Reject all');
    expect(mocks.post).toHaveBeenCalledTimes(1);
    await settled();
    press('Approve all');
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    expect(mocks.post.mock.calls[1][1]).toEqual({ action: 'approve', confirmationIds: next.map((c) => c.id) });
  });

  test('a change that has only just arrived is not approved by a press already on its way (#2366)', async () => {
    show(four.slice(0, 2));
    const approve = await screen.findByRole('button', { name: 'Approve all' });
    approve.focus();
    await listBecomes(four.slice(0, 3));
    await screen.findByText('3 changes from AI turn 2');
    expect(document.activeElement).toBe(approve);
    fireEvent.click(approve);
    expect(mocks.post).not.toHaveBeenCalled();
  });

  test('a line says what an attack does, and where there is more to see (#2366)', async () => {
    const [xp, attack, gold] = turn('t', ['end_encounter', 'apply_action', 'adjust_treasury']);
    show([
      xp,
      { ...attack, args: { actorCombatantId: 9, actionName: 'Fire Breath', chainId: 'x' }, summary: 'Alder · Fire Breath — Birch: failure; 14 damage' },
      { ...gold, args: { gp: 5000 } },
    ]);
    await screen.findByText('3 changes from AI turn 2');
    expect(lines()).toEqual(['End the encounter', expect.stringMatching(/Birch: failure; 14 damage$/), 'Adjust the party treasury (open for more)']);
  });

  test('each change is about the one the server names, also when two of them have the same number (#2371)', async () => {
    const [hit, gone, unknown, here] = turn('t', ['update_character_hp', 'remove_combatant', 'level_up_character', 'remove_combatant']);
    show([
      { ...hit, args: { characterId: 3, delta: -7 }, names: { characterId: { name: 'Birch' } } },
      { ...gone, args: { encounterId: 1, combatantId: 3 }, names: { encounterId: { name: 'Cave' }, combatantId: { name: 'Goblin' } } },
      { ...unknown, args: { characterId: 3 } },
      // In the fight on the screen, where one is called Goblin as well.
      { ...here, args: { encounterId: 3, combatantId: 9 }, names: { encounterId: { name: 'Road' }, combatantId: { name: 'Goblin' } } },
    ]);
    await screen.findByText('4 changes from AI turn 2');
    expect(lines()).toEqual(['Deal 7 damage to Birch', 'Remove Goblin from the encounter · Fight: Cave', 'Level up unknown character #3', 'Remove Goblin from the encounter (open for more)']);
  });

  test('a single attack says its result too (#2366)', async () => {
    show([{ ...four[0], tool: 'apply_action', args: { actorCombatantId: 9, actionName: 'Bite' }, summary: 'Alder · Bite — Birch: 5 damage' }]);
    await screen.findByText('Alder · Bite — Birch: 5 damage');
  });

  test('there is one reason for the turn: it goes with a change that is rejected by itself, then it is gone (#2366)', async () => {
    answers({ confirmation: null }, four.slice(1));
    show(four);
    fireEvent.click(await screen.findByRole('button', { name: 'Award XP', expanded: false }));
    press('Say why not'); // there is only one
    fireEvent.change(screen.getByRole('textbox', { name: /Why not/ }), { target: { value: 'She has cover.' } });
    press('Reject');
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(expect.anything(), { action: 'reject', confirmationId: ids[0], reason: 'She has cover.' }));
    await screen.findByText('3 changes from AI turn 2');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: /Why not/ })).toBeNull());
  });

  test('a reason the DM is typing stays, with the focus, when another DM answers one of two (#2366)', async () => {
    show(four.slice(0, 2));
    // Also when the DM has opened that change for it.
    fireEvent.click(await screen.findByRole('button', { name: 'End the encounter', expanded: false }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Say why not' })[0]);
    fireEvent.change(screen.getByRole('textbox', { name: /Why not/ }), { target: { value: 'She has' } });
    await listBecomes(four.slice(1, 2));
    await screen.findByRole('button', { name: 'Approve' });
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: /Why not/ });
    expect(field.value).toBe('She has');
    expect(document.activeElement).toBe(field);
  });

  test('the focus stays in the card when a second change takes the button away, and nowhere else is it taken (#2366)', async () => {
    show(four.slice(0, 1));
    (await screen.findByRole('button', { name: 'Approve' })).focus();
    await listBecomes(four.slice(0, 2));
    await screen.findByText('2 changes from AI turn 2');
    expect(document.activeElement).toBe(screen.getByTestId('ai-tool-confirmations'));
    screen.getByRole('textbox', { name: 'Message' }).focus();
    screen.getByRole('textbox', { name: 'Message' }).blur();
    await listBecomes(four);
    await screen.findByText('4 changes from AI turn 2');
    expect(document.activeElement).toBe(document.body);
  });

  test('no reply says that they may have gone through, for the turn and not for one change', async () => {
    mocks.post.mockRejectedValue(new TypeError('Failed to fetch'));
    show(four);
    await screen.findByText('4 changes from AI turn 2');
    press('Approve all');
    expect((await screen.findByTestId('error-note')).textContent).toMatch(/may or may not have gone through.*4 changes from AI turn 2/);
  });
});

describe('the proposals of the turn stand on the same card (#2484)', () => {
  const at = '2026-01-01T00:00:01.000Z';
  const proposal = (id: number, over: Partial<Proposal> = {}) => ({
    id, campaignId: 7, entityType: 'quest', entityId: 5, action: 'update', payload: { status: 'completed' }, snapshot: { title: 'Kill the baron', status: 'active' },
    proposer: 'AI', status: 'pending', createdAt: at, updatedAt: at, aiTurnId: 'turn-a', ...over,
  }) as Proposal;
  const hit = { ...waiting, turnId: 'turn-a' };
  const npc = proposal(2, { entityType: 'npc', entityId: null, action: 'create', payload: { name: 'Ada', role: 'Smith', description: `Tall and loud, ${'with a hammer '.repeat(5)}. Trusts nobody.` }, snapshot: null });
  let calls: AiDmToolConfirmation[];
  let proposals: Proposal[];

  function open() {
    mocks.get.mockImplementation(async (url: string) => (url.endsWith('/proposals?status=pending') ? proposals : calls));
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter>
        <QueryClientProvider client={client}><AnnounceProvider><Panel /></AnnounceProvider></QueryClientProvider>
      </MemoryRouter>,
    );
  }
  const button = (name: string | RegExp, expanded?: boolean) => screen.getByRole('button', expanded === undefined ? { name } : { name, expanded });
  const posted = () => mocks.post.mock.calls.map(([url, body]) => [String(url).replace('/api/v1/', ''), body]);

  test('each says what is new or what changes; those of people and other apps are not here', async () => {
    calls = [hit];
    proposals = [proposal(1), npc, proposal(3, { aiTurnId: undefined, payload: { title: 'Find the cat' } })];
    open();
    await screen.findByText('3 changes from AI turn 2');
    expect(screen.getByTestId('ai-tool-confirmations-count').textContent).toBe('3');
    expect(document.body.textContent).not.toContain('Find the cat');
    // The line says it already, before anything is opened.
    fireEvent.click(button('Update quest "Kill the baron" status: active → completed', false));
    const row = screen.getAllByTestId('ai-tool-confirmation-row')[1];
    expect(row.textContent).toMatch(/status\s*active\s*→ completed/);
    expect(within(row).getByRole('link', { name: 'Edit it on the Proposals page' }).getAttribute('href')).toBe('/c/7/proposals');
    // And that there is more, when it cannot say all.
    const line = button(/^Create npc "Ada" role: Smith · description: Tall.*… \(open for more\)$/, false);
    expect(line.textContent).not.toContain('Trusts nobody');
    fireEvent.click(line);
    expect(screen.getAllByTestId('ai-tool-confirmation-row')[2].textContent).toMatch(/→ Tall.*Trusts nobody/);
  });

  test('Approve all takes the changes of the game first, then the versions of the proposals on the card', async () => {
    calls = [hit];
    proposals = [proposal(1), npc];
    mocks.post.mockImplementation(async (url: string) => {
      if (url.endsWith('tool-confirmation')) return { confirmation: null };
      // The quest was changed by somebody meanwhile.
      proposals = [proposal(1, { updatedAt: '2026-01-01T00:09:00.000Z' })];
      calls = [];
      return { results: [{ id: 1, ok: false, status: 409, error: 'server words', code: 'STALE_PROPOSAL_TARGET', changed: ['status'] }, { id: 2, ok: true }] };
    });
    open();
    await screen.findByText('3 changes from AI turn 2');
    fireEvent.click(button('Approve all'));
    // It stays open and says why; the rest is done.
    expect((await screen.findByTestId('error-note')).textContent).toMatch(/was changed after the suggestion was made: status\..*Update quest "Kill the baron"/);
    expect(posted()).toEqual([
      ['campaigns/7/ai-dm/tool-confirmation', { action: 'approve', confirmationId: 'confirm-1' }],
      ['proposals/batch/approve', { ids: [1, 2], expectedUpdatedAt: { 1: at, 2: at } }],
    ]);
    await screen.findByText('2 of 3 changes approved.');
    await waitFor(() => expect(screen.getAllByTestId('ai-tool-confirmation-row')).toHaveLength(1));
    expect(button('Reject')).toBeTruthy();
  });

  test('when a change of the game cannot be made, the proposals of the turn wait with the rest', async () => {
    calls = [hit];
    proposals = [npc];
    mocks.post.mockRejectedValue(new ApiError(409, 'Nothing was changed: the fight is over.', [], 'conflict'));
    open();
    await screen.findByText('2 changes from AI turn 2');
    fireEvent.click(button('Approve all'));
    expect((await screen.findByTestId('error-note')).textContent).toMatch(/the fight is over/);
    expect(posted()).toHaveLength(1);
    expect(screen.getAllByTestId('ai-tool-confirmation-row')).toHaveLength(2);
  });

  test('Reject all gives the reason to both', async () => {
    calls = [hit];
    proposals = [npc];
    mocks.post.mockImplementation(async (url: string) => (url.endsWith('tool-confirmation') ? { confirmation: null } : { results: [{ id: 2, ok: true }] }));
    open();
    await screen.findByText('2 changes from AI turn 2');
    fireEvent.click(button('Say why not'));
    fireEvent.change(screen.getByRole('textbox', { name: /Why not/ }), { target: { value: 'Too early.' } });
    fireEvent.click(button('Reject all'));
    await waitFor(() => expect(posted()).toEqual([
      ['campaigns/7/ai-dm/tool-confirmation', { action: 'reject', confirmationId: 'confirm-1', reason: 'Too early.' }],
      ['proposals/batch/reject', { ids: [2], note: 'Too early.' }],
    ]));
  });

  test('a new version is shown, and must stand for a moment before it can be approved', async () => {
    calls = [];
    proposals = [npc];
    const revised = { ...npc, payload: { name: 'Ada', role: 'Assassin' }, updatedAt: '2026-01-01T00:09:00.000Z' };
    mocks.post.mockImplementationOnce(async () => {
      proposals = [revised];
      return { results: [{ id: 2, ok: false, status: 409, error: 'server words', code: 'PROPOSAL_CHANGED' }] };
    }).mockResolvedValue({ results: [{ id: 2, ok: true }] });
    open();
    // The only one of its turn is open.
    await screen.findByText('→ Smith');
    fireEvent.click(button('Approve'));
    await screen.findByText('→ Assassin');
    expect((await screen.findByTestId('error-note')).textContent).toMatch(/changed after you read it/);
    fireEvent.click(button('Approve'));
    expect(posted()).toHaveLength(1);
    await settled();
    fireEvent.click(button('Approve'));
    await waitFor(() => expect(posted()[1]).toEqual(['proposals/batch/approve', { ids: [2], expectedUpdatedAt: { 2: revised.updatedAt } }]));
  });

  test('one that was answered elsewhere goes, and an answer that came too late says so', async () => {
    calls = [];
    proposals = [proposal(1), npc];
    open();
    await screen.findByText("2 changes from the AI's last turn");
    proposals = [npc];
    await act(async () => invalidateAiDm(client, 7));
    await waitFor(() => expect(screen.getAllByTestId('ai-tool-confirmation-row')).toHaveLength(1));
    await settled();
    mocks.post.mockImplementation(async () => {
      proposals = [];
      return { results: [{ id: 2, ok: false, status: 409, error: 'Proposal 2 is already rejected' }] };
    });
    fireEvent.click(button('Approve'));
    expect((await screen.findByTestId('error-note')).textContent).toMatch(/already answered somewhere else.*Create npc "Ada"/);
    expect(screen.queryByTestId('ai-tool-confirmation-row')).toBeNull();
  });

  test('a deletion says what goes, and Arabic readers get it in Arabic', async () => {
    calls = [];
    proposals = [proposal(1, { action: 'delete', payload: {} }), npc];
    await i18n.changeLanguage('ar');
    try {
      open();
      await screen.findByText('تغييرات من آخر دور للذكاء الاصطناعي: 2');
      fireEvent.click(button(/حذف مهمة «Kill the baron»/, false));
      expect(screen.getAllByTestId('ai-tool-confirmation-row')[0].textContent).toContain('Kill the baronstatusactive');
      fireEvent.click(button(/إنشاء شخصية غير لاعبة «Ada»/, false));
      expect(screen.getByRole('link', { name: 'عدّله في صفحة المقترحات' })).toBeTruthy();
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
