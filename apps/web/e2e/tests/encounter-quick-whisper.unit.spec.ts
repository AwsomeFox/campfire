/**
 * Quick whisper from encounter screen (issue #1936) unit test suite.
 */
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test.describe('Encounter quick whisper (issue #1936)', () => {
  test('i18n keys for whisper exist in English and Arabic locale files', () => {
    const enPath = resolve(__dirname, '../../src/i18n/locales/en/encounters.json');
    const arPath = resolve(__dirname, '../../src/i18n/locales/ar/encounters.json');

    const en = JSON.parse(readFileSync(enPath, 'utf8'));
    const ar = JSON.parse(readFileSync(arPath, 'utf8'));

    expect(en.encounters.whisper).toBeDefined();
    expect(en.encounters.whisper.button).toBe('Whisper');
    expect(en.encounters.whisper.panelTitle).toBe('Quick Whisper to Player');

    expect(ar.encounters.whisper).toBeDefined();
    expect(ar.encounters.whisper.button).toBe('همس');
    expect(ar.encounters.whisper.panelTitle).toBe('همسة سريعة للاعب');
  });
});
