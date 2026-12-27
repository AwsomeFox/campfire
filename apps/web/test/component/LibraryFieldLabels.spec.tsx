/** The campaign library: what is folded, and a name for every field, in both languages. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import i18n from '../../src/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return { ...actual, api: { ...actual.api, get } };
});
vi.mock('../../src/app/CampaignAccessContext', () => ({ useCampaignAccess: () => ({ isDm: true }) }));

import CampaignLibraryPage from '../../src/features/library/CampaignLibraryPage';

const NAMES = {
  en: ['Search', 'Type', 'Tag', 'Collection', 'Visibility', 'Status', 'Owner', 'Status, e.g. active/current/friendly',
    'Character id', 'Select Mira', 'Tag or collection', 'Name', 'Aliases', 'Color', 'Description', 'Parent', 'Template name'],
  ar: ['بحث', 'النوع', 'الوسم', 'التجميعة', 'الظهور', 'الحالة', 'المالك', 'الحالة، مثل active/current/friendly',
    'معرّف الشخصية', 'تحديد Mira', 'وسم أو تجميعة', 'الاسم', 'أسماء بديلة', 'اللون', 'الوصف', 'العنصر الأب', 'اسم القالب'],
};

const ADVANCED = { en: 'Advanced', ar: 'خيارات متقدمة' };

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

test.each(['en', 'ar'] as const)('every field says what it is for (%s)', async (language) => {
  await i18n.changeLanguage(language);
  get.mockImplementation((url: string) => Promise.resolve(url.includes('/search')
    ? { items: [{ entityType: 'npc', entityId: 1, name: 'Mira', description: '', tags: [], collections: [] }], total: 1, facets: { types: [] } }
    : []));
  const { container } = render(
    <MemoryRouter initialEntries={['/c/3/library']}>
      <Routes><Route path="/c/:campaignId/library" element={<CampaignLibraryPage />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('checkbox');
  // The tools that change several entries are folded, and say how many are chosen.
  const tools = container.querySelector('details')!;
  expect(tools.open).toBe(false);
  expect(tools.contains(screen.getByRole('checkbox'))).toBe(false);
  expect(tools.querySelector('summary')!.textContent).toContain(ADVANCED[language]);
  fireEvent.click(screen.getByRole('checkbox'));
  expect(tools.querySelector('summary')!.textContent).toMatch(/: 1$/);
  const fields = [...container.querySelectorAll('input, select, textarea')];
  expect(fields.map((field) => field.getAttribute('aria-label'))).toEqual(NAMES[language]);
});
