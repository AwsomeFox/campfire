/**
 * Arabic is read from the right (#628): the page follows the language, and what people write
 * themselves follows its own letters. Replaced checks of the source text (#2327).
 */
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test } from 'vitest';
import i18n from '../../src/i18n';
import { Markdown } from '../../src/components/Markdown';
import { TextArea, TextInput } from '../../src/components/ui';

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

test('the page takes the language and the direction of the chosen language', async () => {
  const page = document.documentElement;
  expect([page.lang, page.dir]).toEqual(['en', 'ltr']);
  await i18n.changeLanguage('ar');
  expect([page.lang, page.dir]).toEqual(['ar', 'rtl']);
  await i18n.changeLanguage('en');
  expect([page.lang, page.dir]).toEqual(['en', 'ltr']);
});

test('written text and text fields take the direction of what is in them, unless the page sets one', () => {
  render(<MemoryRouter><Markdown>مرحبا</Markdown><TextInput aria-label="name" /><TextArea aria-label="story" /><TextInput aria-label="link" dir="ltr" /></MemoryRouter>);
  expect(screen.getByText('مرحبا').closest('[dir]:not(html)')?.getAttribute('dir')).toBe('auto');
  expect(['name', 'story', 'link'].map((name) => screen.getByLabelText(name).getAttribute('dir'))).toEqual(['auto', 'auto', 'ltr']);
});
