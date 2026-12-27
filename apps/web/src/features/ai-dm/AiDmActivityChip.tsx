/**
 * Small presentational pieces shared by the two "outside the Table" surfaces (#344):
 * the combat tracker's header presence chip + activity toast (RunSessionPage) and the
 * dashboard's activity card (DashboardPage). Both read off the single app-wide
 * `useAiDmLiveActivity()` snapshot (mounted once in `app/Layout.tsx`) — neither opens
 * its own stream connection.
 */
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { toolActivityText, type ToolChip } from './toolActivity';
import { chipIconSlug, chipVariantColor } from './chipEmoji';
import { GameIcon } from '../../components/GameIcon';
import { prefersReducedMotion } from '../../lib/prefersReducedMotion';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { timeAgo, useTimeTick } from '../../lib/format';

/** "AI DM is at the table" presence pill — shown wherever the seat is in Driver mode. */
export function AiDmPresenceTag({ turnActive }: { turnActive: boolean }) {
  const { t } = useTranslation();
  // Infinite opacity pulse is decorative; under reduced motion keep a steady
  // dot + the text status so "AI is acting" is never motion-only (issue #594).
  const pulse = turnActive && !prefersReducedMotion();
  return (
    <span
      className="tag tag-accent"
      style={{ fontSize: 10, display: 'inline-flex', alignItems: 'center', gap: 4 }}
      title={t(turnActive ? 'dashboard.ai.midTurn' : 'dashboard.ai.runsGame')}
      data-ai-dm-active={turnActive ? 'true' : 'false'}
    >
      <span
        aria-hidden="true"
        data-testid="ai-dm-presence-dot"
        style={{
          width: 6,
          height: 6,
          borderRadius: '50%',
          background: 'currentColor',
          animation: pulse ? 'cf-ai-pulse 1.1s ease-in-out infinite' : undefined,
        }}
      />
      {t(turnActive ? 'dashboard.ai.acting' : 'dashboard.ai.atTable')}
      {pulse && <style>{`@keyframes cf-ai-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }`}</style>}
    </span>
  );
}

/** One resolved tool-activity line: icon, label, optional deep-link, relative time. */
export function AiDmToolActivityRow({ chip, at }: { chip: ToolChip; at: number }) {
  const { t } = useTranslation();
  useTimeTick();
  const color = chipVariantColor(chip.variant);
  const content = (
    <span className="flex items-center gap-2" style={{ fontSize: 12, color: color ?? 'var(--color-neutral-300)' }}>
      <span aria-hidden="true" className="flex"><GameIcon slug={chipIconSlug(chip.icon)} size={UI_ICON_SIZE.xs} /></span>
      <span className="min-w-0 truncate">{toolActivityText(chip, t)}</span>
      <span className="shrink-0" style={{ fontSize: 10.5, color: 'var(--color-text-secondary)' }}>
        {timeAgo(at)}
      </span>
    </span>
  );
  if (!chip.href) return content;
  return (
    <Link to={chip.href} className="flex items-center gap-2" style={{ textDecoration: 'none' }}>
      {content}
    </Link>
  );
}
