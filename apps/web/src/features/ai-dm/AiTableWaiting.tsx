/**
 * What is waiting for an answer from the AI that runs the game, most urgent first.
 *
 * Several things can wait at once (the AI stops while an approval is open), and the story leaves
 * room for one of them, or for two side by side on a laptop's AI table. So those are open with their buttons,
 * and the rest are named, with their count, one press away. Nothing waits unseen below a fold.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

export type WaitingItem = {
  key: string;
  label: string;
  count?: number;
  panel: ReactNode;
};

const SIDE_BY_SIDE = '(min-width: 1024px)';

function useSideBySide(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const media = window.matchMedia(SIDE_BY_SIDE);
      media.addEventListener('change', onChange);
      return () => media.removeEventListener('change', onChange);
    },
    () => window.matchMedia(SIDE_BY_SIDE).matches,
  );
}

/** The items to open: the one asked for, then the most urgent, as far as there is room. */
function openWaitingKeys(keys: readonly string[], chosen: string | null, room: number): string[] {
  const asked = chosen !== null && keys.includes(chosen) ? [chosen] : [];
  return [...new Set([...asked, ...keys])].slice(0, room);
}

export function AiTableWaiting({ items, small }: { items: WaitingItem[]; small: boolean }) {
  const { t } = useTranslation();
  const room = useSideBySide() && !small ? 2 : 1;
  const mostUrgent = items[0]?.key ?? null;
  // A choice holds until something more urgent turns up; that must not stay folded away.
  const [choice, setChoice] = useState<{ key: string; over: string | null } | null>(null);
  const chosen = choice !== null && choice.over === mostUrgent ? choice.key : null;
  const open = openWaitingKeys(items.map((item) => item.key), chosen, room);
  const rest = items.filter((item) => !open.includes(item.key));

  // The pressed name gives way to its panel, so focus goes there with it.
  const panelRefs = useRef(new Map<string, HTMLDivElement>());
  useEffect(() => {
    if (choice) panelRefs.current.get(choice.key)?.focus({ preventScroll: true });
  }, [choice]);

  if (items.length === 0) return null;
  return (
    <>
      {rest.length > 0 && (
        <div role="status" className="cf-ai-table__also" data-testid="ai-table-also-waiting">
          <span>{t('table.waiting.also')}</span>
          {rest.map((item) => (
            <button
              key={item.key}
              type="button"
              className="cf-chip cf-chip-dm"
              onClick={() => setChoice({ key: item.key, over: mostUrgent })}
            >
              {item.label}
              {item.count !== undefined && ` ${item.count}`}
            </button>
          ))}
        </div>
      )}
      <div className="cf-ai-table__panels" data-side-by-side={open.length > 1 || undefined}>
        {/* Folded items stay mounted: a half-typed note survives being folded. */}
        {items.map((item) => (
          <div
            key={item.key}
            ref={(el) => {
              if (el) panelRefs.current.set(item.key, el);
              else panelRefs.current.delete(item.key);
            }}
            role="group"
            aria-label={item.label}
            tabIndex={-1}
            hidden={!open.includes(item.key)}
            data-waiting={item.key}
          >
            {item.panel}
          </div>
        ))}
      </div>
    </>
  );
}
