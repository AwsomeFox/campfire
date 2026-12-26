/** The glossary explains every word that has a help button. */
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import '../../src/i18n';
import { TermHelp } from '../../src/components/TermHelp';
import GlossaryPage from '../../src/features/glossary/GlossaryPage';
import { GLOSSARY_TERM_IDS } from '../../src/features/glossary/glossaryTerms';
import { installBrowserStubs, renderInApp } from './support/fight';

beforeAll(installBrowserStubs);
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const words = {
  cast: 'Cast', scribe: 'Scribe', proposals: 'Proposals', compendium: 'Compendium', sessionZero: 'Session Zero',
  storylines: 'Storylines', coDm: 'DM with AI help', driver: 'AI runs the game', dangerLevel: 'Campaign danger level',
};

test('the page has one entry per word: what it means, who sees it and when one needs it', () => {
  renderInApp(<GlossaryPage />);
  expect([...GLOSSARY_TERM_IDS].sort()).toEqual(Object.keys(words).sort());
  for (const id of GLOSSARY_TERM_IDS) {
    const entry = screen.getByRole('region', { name: words[id] });
    expect(entry.id).toBe(`glossary-${id}`);
    const texts = [entry.querySelector('p')!, ...within(entry).getAllByRole('definition'), ...entry.querySelectorAll('.tag')].map((el) => el.textContent!);
    expect(texts).toHaveLength(5);
    // A missing translation would show its key.
    for (const text of texts) expect(text).toMatch(/^(?!glossary\.)\S/);
  }
});

test.each(GLOSSARY_TERM_IDS)('the help for "%s" leads to its entry, and a menu around it can close', (id) => {
  const onNavigate = vi.fn();
  renderInApp(<TermHelp termId={id} onNavigate={onNavigate} />);
  fireEvent.click(screen.getByRole('button', { name: `What does ${words[id]} mean?` }));
  const link = screen.getByRole('link', { name: 'Open glossary' });
  expect(link.getAttribute('href')).toBe(`/glossary#glossary-${id}`);
  expect(onNavigate).not.toHaveBeenCalled();
  fireEvent.click(link);
  expect(onNavigate).toHaveBeenCalledTimes(1);
});
