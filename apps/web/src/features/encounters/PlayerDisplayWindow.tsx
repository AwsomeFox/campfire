import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CastSessionCreated } from '@campfire/schema';
import { GameIcon } from '../../components/GameIcon';
import { TermHelp } from '../../components/TermHelp';
import { Btn } from '../../components/ui';
import { api, API } from '../../lib/api';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { CAST_DISPLAY_CHANNEL, type CastDisplayStatus, displayStatusLabel, focusCastWindow, isCastDisplayStatusForCampaign, navigateCastWindow, openCastWindow, type CastWindowState } from '../screen/castWindow';

/**
 * The player display window that this page opened. The fight page itself must call this:
 * it stays mounted when the DM goes to another fight, and the open window is not forgotten.
 */
export function usePlayerDisplayWindow(cid: number) {
  const { t } = useTranslation();
  // The player display is deliberately a separate browsing context: navigating this
  // cockpit to `/screen` used to strand the DM without initiative or turn controls.
  // Keep only the window handle and non-secret status here; cast capabilities never
  // cross BroadcastChannel/postMessage (issue #762 / #547).
  const castWindowRef = useRef<Window | null>(null);
  const castConnectionSequenceRef = useRef(0);
  const [castWindowState, setCastWindowState] = useState<CastWindowState>('idle');
  const [castFollowedEncounter, setCastFollowedEncounter] = useState<{ id: number | null; name: string | null }>({ id: null, name: null });
  const [castDisplayNotice, setCastDisplayNotice] = useState<string | null>(null);

  // Navigating between campaigns reuses this component, so any display state from
  // the previous campaign must be discarded (issue #762 review).
  useEffect(() => {
    castWindowRef.current = null;
    castConnectionSequenceRef.current = 0;
    setCastWindowState('idle');
    setCastFollowedEncounter({ id: null, name: null });
    setCastDisplayNotice(null);
  }, [cid]);

  const receiveCastDisplayStatus = useCallback((status: CastDisplayStatus) => {
    if (status.campaignId !== cid) return;
    if (status.type === 'ready') {
      setCastWindowState('ready');
      setCastFollowedEncounter({ id: status.encounterId, name: status.encounterName });
      return;
    }
    setCastWindowState('window-closed');
  }, [cid]);

  useEffect(() => {
    if (!Number.isFinite(cid)) return;
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== window.location.origin || !event.data || typeof event.data !== 'object') return;
      if (isCastDisplayStatusForCampaign(event.data, cid)) receiveCastDisplayStatus(event.data);
    };
    window.addEventListener('message', onMessage);
    // BroadcastChannel is an enhancement, not the only protocol: opener postMessage
    // keeps named-window focus/status functional in older embedded/tablet browsers.
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CAST_DISPLAY_CHANNEL);
    if (channel) channel.onmessage = (event: MessageEvent<unknown>) => {
      if (isCastDisplayStatusForCampaign(event.data, cid)) receiveCastDisplayStatus(event.data);
    };
    return () => {
      window.removeEventListener('message', onMessage);
      channel?.close();
    };
  }, [cid, receiveCastDisplayStatus]);

  const mintCastLink = useCallback(async (): Promise<string> => {
    const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
    const created = await api.post<CastSessionCreated>(`${API}/campaigns/${cid}/cast-sessions`, {
      label: 'Player display',
      expiresAt,
    });
    return new URL(created.url, window.location.origin).href;
  }, [cid]);

  const connectPlayerDisplay = useCallback((target: Window) => {
    const sequence = ++castConnectionSequenceRef.current;
    setCastWindowState('opening');
    setCastDisplayNotice(null);
    void mintCastLink()
      .then((url) => {
        if (sequence !== castConnectionSequenceRef.current) return;
        if (!navigateCastWindow(target, url)) {
          setCastWindowState('window-closed');
          setCastDisplayNotice(t('fight.display.closedEarly'));
        }
      })
      .catch((error: unknown) => {
        if (sequence !== castConnectionSequenceRef.current) return;
        setCastWindowState('idle');
        const prefix = t('encounters.errors.actionFailed');
        setCastDisplayNotice(error instanceof Error ? t('fight.display.failed', { message: prefix, reason: error.message }) : prefix);
      });
  }, [mintCastLink, t]);

  const openPlayerDisplay = useCallback(() => {
    // `openCastWindow` intentionally happens before any await: this is the user
    // gesture that prevents popup blockers from stealing the display workflow.
    const target = openCastWindow();
    if (!target) {
      setCastWindowState('popup-blocked');
      setCastDisplayNotice(t('fight.display.blocked'));
      return;
    }
    castWindowRef.current = target;
    connectPlayerDisplay(target);
  }, [connectPlayerDisplay, t]);

  const copyPlayerDisplayLink = useCallback(() => {
    setCastDisplayNotice(null);
    // Preserve the click's user activation by handing `clipboard.write` a Promise
    // that resolves to the link text once the server mints it (Safari/WebKit).
    const textPromise = mintCastLink().then((url) => new Blob([url], { type: 'text/plain' }));
    const ClipboardItemCtor = (typeof window !== 'undefined' && (window as unknown as { ClipboardItem: typeof ClipboardItem }).ClipboardItem) as typeof ClipboardItem | undefined;
    const writePromise =
      ClipboardItemCtor && navigator.clipboard?.write
        ? navigator.clipboard.write([new ClipboardItemCtor({ 'text/plain': textPromise })])
        : textPromise
            .then((blob) => blob.text())
            .then((url) => {
              if (!navigator.clipboard?.writeText) {
                throw new Error(t('fight.display.noClipboard'));
              }
              return navigator.clipboard.writeText(url);
            });
    void writePromise
      .then(() => setCastDisplayNotice(t('fight.display.copied')))
      .catch((error: unknown) => {
        setCastDisplayNotice(error instanceof Error ? error.message : t('encounters.errors.actionFailed'));
      });
  }, [mintCastLink, t]);

  const reconnectPlayerDisplay = useCallback(() => {
    const target = castWindowRef.current;
    if (castWindowState === 'ready' && focusCastWindow(target)) {
      setCastDisplayNotice(t('fight.display.focused'));
      return;
    }
    // A live blank/expired/error page cannot be healed by focus alone. Re-mint a
    // capability and navigate that same named handle; only a truly closed handle
    // needs a fresh popup (which happens synchronously in openPlayerDisplay).
    if (target && !target.closed) {
      focusCastWindow(target);
      connectPlayerDisplay(target);
      return;
    }
    setCastWindowState('window-closed');
    openPlayerDisplay();
  }, [castWindowState, connectPlayerDisplay, openPlayerDisplay, t]);

  return { castWindowState, castFollowedEncounter, castDisplayNotice, openPlayerDisplay, copyPlayerDisplayLink, reconnectPlayerDisplay };
}

/** Opens, copies and reconnects the player display, and says what it is showing. */
export function PlayerDisplayControls({
  castWindowState, castFollowedEncounter, castDisplayNotice, openPlayerDisplay, copyPlayerDisplayLink, reconnectPlayerDisplay, currentEncounterId,
}: ReturnType<typeof usePlayerDisplayWindow> & { currentEncounterId: number }) {
  const { t } = useTranslation();
  return (
    <>
      <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={t('fight.display.label')}>
        {/* Open synchronously from this button's click stack. The newly minted
            #547 capability navigates only that separate window, never the DM cockpit. */}
        <Btn density="xs" ghost className="text-xs" onClick={openPlayerDisplay}>
          <GameIcon slug="tv" size={UI_ICON_SIZE.xs} className="inline align-text-bottom me-1" />{t('fight.display.open')}
        </Btn>
        <Btn density="xs" ghost className="text-xs" onClick={copyPlayerDisplayLink}>
          {t('fight.display.copy')}
        </Btn>
        <Btn density="xs" ghost className="text-xs" onClick={reconnectPlayerDisplay}>
          {t('fight.display.reconnect')}
        </Btn>
        <TermHelp termId="cast" />
        <span
          className={`tag ${castWindowState === 'ready' ? 'tag-accent' : 'tag-neutral'}`}
          role="status"
          data-testid="player-display-status"
          title={castDisplayNotice ?? undefined}
        >
          {displayStatusLabel(
            t,
            castWindowState,
            castWindowState === 'ready'
              ? {
                  encounterId: castFollowedEncounter.id,
                  encounterName: castFollowedEncounter.name,
                  isCurrentEncounter: castFollowedEncounter.id === currentEncounterId,
                }
              : null,
          )}
        </span>
      </div>
      {castDisplayNotice && (
        <p className="text-xs text-muted m-0" role="status" data-testid="player-display-notice">
          {castDisplayNotice}
        </p>
      )}
    </>
  );
}
