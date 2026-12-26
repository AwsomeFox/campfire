import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAnnounce } from '../../components/Announcer';

/**
 * The pings on the map of a fight. The page itself must call this: pings come with the live
 * updates of the fight, which the page receives.
 */
export function useMapPings() {
  const { t } = useTranslation();
  const announce = useAnnounce();
  // Live battle-map pings (issue #238) — transient markers pushed over SSE, each auto-expires
  // after a short lifetime. A monotonic key disambiguates simultaneous pings at the same spot.
  const [pings, setPings] = useState<Array<{ key: number; x: number; y: number; senderName: string | null; color: string | null; label: string | null }>>([]);
  const pingSeq = useRef(0);
  const addPing = useCallback((ping: { x: number; y: number; senderName?: string | null; color?: string | null; label?: string | null }) => {
    const key = ++pingSeq.current;
    // Issue #1937: a labeled ping (an intent chosen from the long-press/right-click
    // menu) announces the intent alongside the sender; a plain tap keeps the original
    // wording unchanged. Issue #2048: this composes exactly as BattleMap's visible ping
    // log does — same two keys, same `unknownSender` fallback — so the announcement a
    // screen-reader user hears is the sentence that is on screen, in one language.
    // Composing the null-sender case separately is what previously left it as a bare
    // English literal that also silently dropped the intent label.
    const senderName = ping.senderName || t('encounters.map.ping.log.unknownSender');
    announce(
      ping.label
        ? t('encounters.map.ping.log.labeled', { name: senderName, label: ping.label })
        : t('encounters.map.ping.log.plain', { name: senderName }),
    );
    setPings((prev) => {
      const next = [...prev, { key, x: ping.x, y: ping.y, senderName: ping.senderName || null, color: ping.color || null, label: ping.label || null }];
      return next.slice(-10);
    });
    setTimeout(() => setPings((prev) => prev.filter((p) => p.key !== key)), 10000);
  }, [announce, t]);
  const dismissPing = useCallback((key: number) => {
    setPings((prev) => prev.filter((p) => p.key !== key));
  }, []);
  return { pings, addPing, dismissPing };
}
