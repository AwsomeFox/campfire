/**
 * The server only reuses a stored API key for the provider and address it was saved with, so the
 * form has to say the key is needed again before the person runs into the refusal.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import i18n from '../../src/i18n';

const saved = {
  scope: 'campaign',
  campaignId: 7,
  providerType: 'openai',
  model: 'model-a',
  baseUrl: 'https://models.example/v1',
  params: {},
  configured: true,
  keyLast4: '4321',
  credentialSource: 'stored',
  ready: true,
  allowedModels: [],
  createdBy: 'dm',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
let view: Record<string, unknown> = saved;

vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get: vi.fn(async () => view) } };
});

import { ProviderForm } from '../../src/features/settings/ProviderForm';

afterEach(async () => {
  cleanup();
  view = saved;
  await i18n.changeLanguage('en');
});

const NOTICE = /Enter the API key again/;
const open = async (address = 'Base URL (optional)') => {
  render(<ProviderForm basePath="/campaigns/7/ai-provider" scope="campaign" />);
  return screen.findByLabelText(address);
};

test('asks for the key again while the address or provider differs from the saved one', async () => {
  const address = await open();
  expect(screen.queryByText(NOTICE)).toBeNull();
  expect(screen.getByLabelText('API key (set — blank keeps it)')).toBeTruthy();

  fireEvent.change(address, { target: { value: 'https://elsewhere.example/v1' } });
  expect(screen.getByText(NOTICE)).toBeTruthy();
  expect(screen.getByLabelText('API key (enter it again)')).toBeTruthy();
  expect(screen.queryByText(/Leave the key blank to keep it/)).toBeNull();

  fireEvent.change(address, { target: { value: 'https://models.example/v1/' } });
  expect(screen.queryByText(NOTICE)).toBeNull();

  fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'anthropic' } });
  expect(screen.getByText(NOTICE)).toBeTruthy();
});

test('says so in Arabic', async () => {
  await i18n.changeLanguage('ar');
  const address = await open('عنوان URL الأساسي (اختياري)');
  fireEvent.change(address, { target: { value: '' } });
  expect(await screen.findByText(/أدخِل مفتاح API مرة أخرى/)).toBeTruthy();
});

test('stays quiet when no key is stored', async () => {
  view = { ...saved, configured: false, keyLast4: null, credentialSource: 'server' };
  const address = await open();
  fireEvent.change(address, { target: { value: 'https://elsewhere.example/v1' } });
  expect(screen.queryByText(NOTICE)).toBeNull();
});
