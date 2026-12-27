import type { KeyboardEvent, MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CHARACTER_SHEET_TAB_ORDER,
  type CharacterSheetTab,
} from './characterSheetTabs';

type TabRefs = MutableRefObject<Record<CharacterSheetTab, HTMLButtonElement | null>>;

export function CharacterSheetNav({
  tab,
  setTab,
  tabRefs,
  onTabKeyDown,
  liveEncounter,
  levelUpReady,
}: {
  tab: CharacterSheetTab;
  setTab: (next: CharacterSheetTab) => void;
  tabRefs: TabRefs;
  onTabKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  liveEncounter: boolean;
  levelUpReady?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="cf-print-hide sticky z-20 -mx-4 px-4 py-2 bg-[var(--color-surface)]/95 backdrop-blur border-b border-slate-800/80"
      data-testid="character-sheet-tabs"
      style={{ top: 'var(--app-header-h)' }}
    >
      <div className="seg self-start inline-flex max-w-full" role="tablist" aria-label={t('characterSheet.nav.label')}>
        {CHARACTER_SHEET_TAB_ORDER.map((which) => {
          const selected = tab === which;
          return (
            <button
              key={which}
              ref={(el) => {
                tabRefs.current[which] = el;
              }}
              type="button"
              role="tab"
              id={`character-sheet-tab-${which}`}
              aria-selected={selected}
              aria-controls={`character-sheet-panel-${which}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setTab(which)}
              onKeyDown={onTabKeyDown}
              className="seg-opt"
              style={{
                padding: '8px 14px',
                fontSize: 13,
                minHeight: 40,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              {t(`characterSheet.nav.${which}`)}
              {which === 'play' && liveEncounter && (
                <span className="tag tag-accent text-[9px] !py-0 !px-1.5" aria-label={t('characterSheet.nav.liveFull')}>
                  {t('characterSheet.nav.live')}
                </span>
              )}
              {which === 'build' && levelUpReady && (
                <span className="tag tag-accent text-[9px] !py-0 !px-1.5" aria-label={t('characterSheet.levelUpReady')}>
                  {t('characterSheet.nav.ready')}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
