/**
 * QR-code handoff card for campaign invite links (issue #822).
 *
 * Shows a scannable QR code for each active invite alongside role, expiry,
 * remaining uses, and a bearer-link security warning. Provides full-screen
 * display, PNG download, print, and copy-link actions.
 *
 * Inactive invites (expired, exhausted, revoked, or campaign-suspended) show a
 * non-scannable overlay so a displayed QR is never misleadingly available.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import QRCode from 'qrcode';
import type { CampaignInvite } from '@campfire/schema';
import { CopyControl } from '../../components/CopyControl';
import { useDialog } from '../../components/useDialog';

// --- Helpers ----------------------------------------------------------------

function inviteUrl(code: string): string {
  return `${window.location.origin}/join/${code}`;
}

/** Whether the invite can still be used (not expired and not exhausted). */
function isInviteActive(invite: Pick<CampaignInvite, 'expiresAt' | 'maxUses' | 'useCount'>): boolean {
  if (new Date(invite.expiresAt).getTime() <= Date.now()) return false;
  if (invite.maxUses != null && invite.useCount >= invite.maxUses) return false;
  return true;
}

function remainingLabel(invite: Pick<CampaignInvite, 'useCount' | 'maxUses'>, t: TFunction): string {
  if (invite.maxUses == null) return t('members.qr.used', { count: invite.useCount });
  const remaining = Math.max(0, invite.maxUses - invite.useCount);
  return t('members.qr.remaining', { left: remaining, max: invite.maxUses });
}

function expiryLabel(iso: string, t: TFunction): string {
  const msLeft = new Date(iso).getTime() - Date.now();
  if (msLeft <= 0) return t('members.qr.expired');
  const hours = Math.ceil(msLeft / 3_600_000);
  if (hours < 24) return t('members.qr.expiresHours', { count: hours });
  return t('members.qr.expiresDays', { count: Math.ceil(hours / 24) });
}

// --- Props ------------------------------------------------------------------

export interface InviteQrCardProps {
  invite: CampaignInvite;
  /** When false (e.g. campaign public invites suspended), QR is not scannable. */
  scannable?: boolean;
}

// --- Component --------------------------------------------------------------

export function InviteQrCard({ invite, scannable = true }: InviteQrCardProps) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inviteStillValid = isInviteActive(invite);
  const active = inviteStillValid && scannable;
  const url = inviteUrl(invite.code);
  const urlFieldId = `qr-invite-link-${invite.id}`;
  const roleLabel = t(`admin.actorRole.${invite.role}`);

  // Render QR to canvas whenever invite code changes or activity status changes
  const renderQr = useCallback(async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (!active) {
      // Clear canvas for inactive invites
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        canvas.width = 200;
        canvas.height = 200;
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(0, 0, 200, 200);
        ctx.fillStyle = '#64748b';
        ctx.font = 'bold 16px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(t('members.qr.inactive'), 100, 100);
      }
      return;
    }

    try {
      await QRCode.toCanvas(canvas, url, {
        width: 200,
        margin: 2,
        color: { dark: '#000000', light: '#ffffff' },
        errorCorrectionLevel: 'M',
      });
      setError(null);
    } catch {
      setError(t('members.qr.failed'));
    }
  }, [active, url, t]);

  useEffect(() => {
    void renderQr();
  }, [renderQr]);

  // --- Actions ---------------------------------------------------------------

  function handleDownload() {
    const canvas = canvasRef.current;
    if (!canvas || !active) return;
    const dataUrl = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `invite-${invite.code}.png`;
    a.click();
  }

  function handlePrint() {
    const canvas = canvasRef.current;
    if (!canvas || !active) return;
    const dataUrl = canvas.toDataURL('image/png');
    const printWindow = window.open('', '_blank');
    if (!printWindow) return;
    printWindow.document.write(`
      <!DOCTYPE html>
      <html lang="${document.documentElement.lang}" dir="${document.documentElement.dir}">
        <head><title>${t('members.qr.printTitle')}</title></head>
        <body style="display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;font-family:system-ui,sans-serif;">
          <img src="${dataUrl}" alt="${t('members.qr.image')}" style="width:300px;height:300px;" />
          <p dir="ltr" style="margin-top:1rem;font-size:14px;color:#333;">${url}</p>
          <p style="font-size:12px;color:#666;">${t('members.qr.printRole', { role: roleLabel })} | ${expiryLabel(invite.expiresAt, t)} | ${remainingLabel(invite, t)}</p>
        </body>
      </html>
    `);
    printWindow.document.close();
    const img = printWindow.document.querySelector('img');
    const doPrint = () => {
      printWindow.focus();
      printWindow.print();
    };
    if (!img || img.complete) {
      doPrint();
    } else {
      img.addEventListener('load', doPrint, { once: true });
      img.addEventListener('error', doPrint, { once: true });
    }
  }

  function handleFullscreen() {
    setFullscreen(true);
  }

  function handleExitFullscreen() {
    setFullscreen(false);
  }

  // --- Render ----------------------------------------------------------------

  const statusLabel = !active
    ? !scannable && inviteStillValid
      ? t('members.qr.suspended')
      : new Date(invite.expiresAt).getTime() <= Date.now()
        ? t('members.qr.expired')
        : t('members.qr.exhausted')
    : null;

  return (
    <>
      <div
        className="flex flex-col sm:flex-row gap-3 items-start p-3 rounded-lg border border-slate-700 bg-slate-900/50"
        data-testid="invite-qr-card"
        data-invite-id={invite.id}
        data-invite-active={active}
      >
        {/* QR code */}
        <div className="relative shrink-0 self-center sm:self-start">
          <canvas
            ref={canvasRef}
            role="img"
            aria-label={t('members.qr.image')}
            className="rounded"
            width={200}
            height={200}
          />
          {!active && (
            <div
              className="absolute inset-0 flex items-center justify-center bg-slate-900/80 rounded"
              data-testid="qr-inactive-overlay"
              aria-hidden="true"
            >
              <span className="text-sm font-bold text-slate-400">{statusLabel}</span>
            </div>
          )}
        </div>

        {/* Info + actions */}
        <div className="flex-1 min-w-0 space-y-2">
          {/* Metadata */}
          <div className="flex flex-wrap gap-2 items-center text-xs">
            <span className={`cf-chip ${invite.role === 'player' ? 'cf-chip-party' : 'cf-chip-private'}`}>
              {roleLabel}
            </span>
            <span className="text-slate-400">{expiryLabel(invite.expiresAt, t)}</span>
            <span className="text-secondary">·</span>
            <span className="text-slate-400">{remainingLabel(invite, t)}</span>
            {statusLabel && (
              <span className="text-rose-400 font-semibold">{statusLabel}</span>
            )}
          </div>

          {/* URL fallback (always visible, accessible) */}
          <input
            id={urlFieldId}
            className="input text-xs w-full"
            readOnly
            value={url}
            aria-label={t('members.qr.url')}
            onFocus={(e) => e.currentTarget.select()}
          />

          {/* Bearer-link warning */}
          <p className="text-[11px] text-amber-400/80 m-0" role="note">
            {t('members.qr.warning')}
          </p>

          {error && <p className="text-xs text-rose-400 m-0">{error}</p>}

          {/* Action buttons */}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-secondary text-xs"
              style={{ minHeight: 32 }}
              onClick={handleFullscreen}
              disabled={!active}
              aria-label={t('members.qr.showFull')}
            >
              {t('members.qr.full')}
            </button>
            <button
              type="button"
              className="btn btn-secondary text-xs"
              style={{ minHeight: 32 }}
              onClick={handleDownload}
              disabled={!active}
              aria-label={t('members.qr.downloadPng')}
            >
              {t('members.qr.download')}
            </button>
            <button
              type="button"
              className="btn btn-secondary text-xs"
              style={{ minHeight: 32 }}
              onClick={handlePrint}
              disabled={!active}
              aria-label={t('members.qr.printCode')}
            >
              {t('members.qr.print')}
            </button>
            <CopyControl
              text={url}
              selectTargetId={urlFieldId}
              label={t('members.invite.copyLink')}
              copiedLabel={t('members.qr.copied')}
              aria-label={t('members.qr.copyInvite')}
              successAnnouncement={t('members.invite.copied')}
              failureAnnouncement={t('members.invite.copyFailed')}
              showFailureMessage={false}
              unstyled
              className="btn btn-primary text-xs"
              style={{ minHeight: 32 }}
              onResult={(outcome) => {
                if (!outcome.ok) {
                  setError(t('members.invite.copyFailed'));
                } else {
                  setError((current) => (current === t('members.invite.copyFailed') ? null : current));
                }
              }}
            />
          </div>
        </div>
      </div>

      {/* Full-screen overlay */}
      {fullscreen && active && (
        <QrFullscreenOverlay url={url} invite={invite} onClose={handleExitFullscreen} />
      )}
    </>
  );
}

/**
 * Full-screen overlay with focus trap and inert background (issue #92).
 */
function QrFullscreenOverlay({
  url,
  invite,
  onClose,
}: {
  url: string;
  invite: CampaignInvite;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialogRef = useDialog<HTMLDivElement>({ onClose, inertBackground: true });

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/95"
      role="dialog"
      aria-modal="true"
      aria-label={t('members.qr.fullView')}
      data-testid="qr-fullscreen"
      onClick={onClose}
    >
      <QrFullscreen url={url} invite={invite} onClose={onClose} />
    </div>
  );
}

/**
 * Full-screen QR display with a large canvas. Renders its own canvas at a
 * larger size for optimal scanning from a distance.
 */
function QrFullscreen({
  url,
  invite,
  onClose,
}: {
  url: string;
  invite: CampaignInvite;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    void QRCode.toCanvas(canvas, url, {
      width: 400,
      margin: 4,
      color: { dark: '#000000', light: '#ffffff' },
      errorCorrectionLevel: 'M',
    }).catch(() => {
      // Non-fatal: card-level QR already rendered; fullscreen is a convenience view.
    });
  }, [url]);

  return (
    <div
      className="flex flex-col items-center gap-4 p-6 max-w-md w-full"
      onClick={(e) => e.stopPropagation()}
    >
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={t('members.qr.image')}
        className="rounded-lg"
        width={400}
        height={400}
      />
      <p className="text-white text-sm text-center break-all select-all">{url}</p>
      <p className="text-slate-400 text-xs text-center">
        {invite.role === 'player' ? t('admin.actorRole.player') : t('admin.actorRole.viewer')} · {expiryLabel(invite.expiresAt, t)} · {remainingLabel(invite, t)}
      </p>
      <button
        type="button"
        className="btn btn-secondary"
        onClick={onClose}
        aria-label={t('members.qr.exitFull')}
      >
        {t('common.close')}
      </button>
    </div>
  );
}
