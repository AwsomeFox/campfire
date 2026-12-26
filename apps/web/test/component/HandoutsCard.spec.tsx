/** What a handout says about itself, and how the DM corrects it. */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { Attachment, type Role } from '@campfire/schema';
import '../../src/i18n';
import { HandoutsCard } from '../../src/features/dashboard/HandoutsCard';
import { AsMember, campaign, installBrowserStubs, refusal, renderInApp, stubServer, type Route } from './support/fight';

beforeAll(() => {
  installBrowserStubs();
  URL.createObjectURL ??= () => 'blob:preview';
  URL.revokeObjectURL ??= () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function handout(overrides: Partial<Attachment> = {}): Attachment {
  return Attachment.parse({
    id: 5, campaignId: 1, uploaderUserId: '1', kind: 'image', filename: 'scan-0042.png', mime: 'image/png', size: 10,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
  });
}

async function open(role: Role, handouts: Attachment[], routes: Record<string, Route> = {}) {
  const server = stubServer({ 'GET /campaigns': () => [campaign()], 'GET /campaigns/1/attachments': () => handouts, ...routes });
  renderInApp(<AsMember role={role}><HandoutsCard campaignId={1} /></AsMember>);
  await screen.findByText(handouts[0]?.title || handouts[0]?.filename || /No handouts/);
  return server;
}

const letter = handout({
  title: 'The letter', altText: 'A torn letter', caption: 'Found in the mill', attribution: 'By Ilse', license: 'CC-BY-4.0',
  sourceUrl: 'https://art.example/letter',
});

test('a handout shows its title, its caption and where it comes from, and names its links', async () => {
  await open('player', [letter, handout({ id: 6, filename: 'rules.pdf', mime: 'application/pdf', creator: 'Jonas', license: 'CC0' })]);
  expect(screen.getByAltText('A torn letter')).toBeTruthy();
  expect(screen.getByText('Found in the mill')).toBeTruthy();
  const source = screen.getByRole<HTMLAnchorElement>('link', { name: 'Source' });
  expect(source.href).toBe('https://art.example/letter');
  expect(source.parentElement?.textContent).toBe('By Ilse · CC-BY-4.0 · Source');
  expect(screen.getByText('Jonas · CC0')).toBeTruthy();
  for (const name of ['View The letter', 'Download The letter', 'View rules.pdf', 'Download rules.pdf']) {
    expect(screen.getByRole('link', { name })).toBeTruthy();
  }
  expect(screen.getByRole('button', { name: 'Print The letter' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Print rules.pdf' })).toBeNull();
});

test('a handout that only names its creator shows the creator', async () => {
  await open('player', [handout({ creator: 'Jonas' })]);
  expect(screen.getByText('Jonas')).toBeTruthy();
});

test('a picture without a description is described by its title, else by its file name', async () => {
  await open('player', [handout({ title: 'The map' }), handout({ id: 6 })]);
  expect(screen.getByAltText('The map')).toBeTruthy();
  expect(screen.getByAltText('scan-0042.png')).toBeTruthy();
});

test.each([
  ['a player', 'player', 'active'],
  ['the DM of a finished campaign', 'dm', 'completed'],
] as const)('%s cannot change, hide or upload a handout', async (_who, role, status) => {
  await open(role, [letter], { 'GET /campaigns': () => [campaign({ status })] });
  expect(screen.queryByRole('button', { name: 'Edit details' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^(Reveal|Hide)$/ })).toBeNull();
  expect(screen.queryByText('Handout details (optional)')).toBeNull();
  expect(document.querySelector('input[type="file"]')).toBeNull();
});

test('when somebody else changed the handout, the DM is told, keeps the typed text and can save it on top', async () => {
  const saves = [refusal(409), letter];
  const handouts = [letter];
  const server = await open('dm', handouts, { 'PATCH /attachments/5/metadata': () => saves.shift() });
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Edit handout details' }));
  const caption = dialog.getByRole<HTMLInputElement>('textbox', { name: 'Caption' });
  expect(caption.value).toBe('Found in the mill');
  fireEvent.change(caption, { target: { value: 'Found in the cellar' } });

  handouts[0] = { ...letter, updatedAt: '2026-01-02T00:00:00.000Z' };
  let answer = () => {};
  const reloaded = new Promise<void>((done) => { answer = done; });
  server.routes['GET /campaigns/1/attachments'] = async () => { await reloaded; return handouts; };
  fireEvent.click(dialog.getByRole('button', { name: 'Save details' }));
  expect(await dialog.findByText(/^This handout changed elsewhere\./)).toBeTruthy();
  answer();
  await waitFor(() => expect(server.to('GET', '/campaigns/1/attachments')).toHaveLength(2));
  await waitFor(() => expect(dialog.getByRole('button', { name: 'Save details' }).hasAttribute('disabled')).toBe(false));
  expect(dialog.getByText(/^This handout changed elsewhere\./)).toBeTruthy();
  expect(caption.value).toBe('Found in the cellar');
  fireEvent.click(dialog.getByRole('button', { name: 'Save details' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(server.to('PATCH', '/attachments/5/metadata').map(({ body }) => body)).toEqual([
    expect.objectContaining({ title: 'The letter', caption: 'Found in the cellar', updatedAt: letter.updatedAt }),
    expect.objectContaining({ title: 'The letter', caption: 'Found in the cellar', updatedAt: '2026-01-02T00:00:00.000Z' }),
  ]);
});

test('the DM can close the message, and a later edit starts without it', async () => {
  const server = await open('dm', [letter], { 'PATCH /attachments/5/metadata': () => refusal(409) });
  // Even when the list cannot be reloaded, the editor and its text stay.
  server.routes['GET /campaigns/1/attachments'] = () => refusal(500);
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Edit handout details' }));
  const caption = dialog.getByRole<HTMLInputElement>('textbox', { name: 'Caption' });
  fireEvent.change(caption, { target: { value: 'Found in the cellar' } });
  const save = async () => {
    fireEvent.click(dialog.getByRole('button', { name: 'Save details' }));
    await dialog.findByText(/^This handout changed elsewhere\./);
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Save details' }).hasAttribute('disabled')).toBe(false));
  };

  await save();
  expect(caption.value).toBe('Found in the cellar');
  fireEvent.click(dialog.getByRole('button', { name: 'Dismiss' }));
  expect(dialog.queryByText(/^This handout changed elsewhere\./)).toBeNull();

  await save();
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByText(/^This handout changed elsewhere\./)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
  expect(screen.queryByText(/^This handout changed elsewhere\./)).toBeNull();
});

test('when a handout cannot be revealed, the open question says why; when it cannot be hidden, the card does', async () => {
  const gone = () => refusal(404, { message: 'Attachment not found' });
  await open('dm', [handout({ hidden: true }), handout({ id: 6, filename: 'map.png', hidden: false })], {
    'POST /attachments/5/reveal': gone, 'POST /attachments/6/hide': gone,
  });
  fireEvent.click(screen.getByRole('button', { name: 'Reveal' }));
  const question = within(screen.getByRole('dialog', { name: 'Reveal raw handout?' }));
  fireEvent.click(question.getByRole('button', { name: 'Reveal raw file' }));
  expect(await question.findByText('Attachment not found')).toBeTruthy();
  fireEvent.click(question.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByText('Attachment not found')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Reveal' }));
  expect(screen.queryByText('Attachment not found')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
  expect(await screen.findByText('Attachment not found')).toBeTruthy();
});

test.each([
  ['a player', 'player', 'active'],
  ['the DM of a finished campaign', 'dm', 'completed'],
] as const)('without handouts, %s sees no card, but does see a failed read', async (_who, role, status) => {
  const server = stubServer({
    'GET /campaigns': () => [campaign({ status })],
    // A portrait is on its character's card, not here.
    'GET /campaigns/1/attachments': () => (role === 'player' ? [handout({ kind: 'portrait' })] : []),
  });
  const { unmount } = renderInApp(<AsMember role={role}><HandoutsCard campaignId={1} /></AsMember>);
  await waitFor(() => expect(server.to('GET', '/campaigns/1/attachments')).toHaveLength(1));
  await act(() => new Promise((done) => { setTimeout(done); }));
  expect(screen.queryByTestId('dashboard-handouts')).toBeNull();
  unmount();

  server.routes['GET /campaigns/1/attachments'] = () => refusal(500);
  renderInApp(<AsMember role={role}><HandoutsCard campaignId={1} /></AsMember>);
  expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy();
});

test('without handouts the DM keeps one line that opens the upload', async () => {
  stubServer({ 'GET /campaigns': () => [campaign()], 'GET /campaigns/1/attachments': () => [] });
  renderInApp(<AsMember role="dm"><HandoutsCard campaignId={1} /></AsMember>);
  const add = await screen.findByText('Add a handout');
  const fold = add.closest('details')!;
  expect(fold.open).toBe(false);
  expect(fold.querySelector('input[type="file"]')).toBeTruthy();
  expect(fold.textContent).toMatch(/hidden attachment until you reveal it/);
  expect(screen.queryByText('Handouts')).toBeNull();
});

test('the details typed before an upload are sent with the file', async () => {
  await open('dm', [letter]);
  const send = vi.spyOn(globalThis, 'fetch');
  fireEvent.change(screen.getByRole('textbox', { name: 'Title', hidden: true }), { target: { value: 'Seal' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'License', hidden: true }), { target: { value: 'CC0' } });
  const file = new File(['x'], 'seal.png', { type: 'image/png' });
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });

  await waitFor(() => expect(send.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
  const [url, init] = send.mock.calls.find(([, sent]) => sent?.method === 'POST')!;
  expect(String(url)).toMatch(/\/campaigns\/1\/attachments$/);
  expect(Object.fromEntries(init!.body as FormData)).toEqual({ kind: 'image', title: 'Seal', license: 'CC0', file: expect.any(File) });
});
