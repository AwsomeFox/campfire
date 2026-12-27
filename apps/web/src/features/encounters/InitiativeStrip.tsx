import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Character, Combatant } from '@campfire/schema';
import { GameIcon } from '../../components/GameIcon';
import { initials as tokenInitials } from '../../lib/avatarText';
import { prefersReducedMotion, scrollBehavior } from '../../lib/prefersReducedMotion';
import { UI_ICON_SIZE } from '../../lib/uiIcons';
import { hpDisplay } from './combat/CombatantRow';
import { useCombatantDragReorder } from './combat/useCombatantDragReorder';
import { FloatingNumbers } from './FloatingNumbers';
import type { HpFeedbackEvent } from './hpFeedback';
import { tokenIdentityBackground, tokenIdentityColor, tokenIdentityShape, TOKEN_IDENTITY_SHAPE_CLIP_PATH } from './tokenIdentity';
import { fightPageScrolls } from './vtt/cockpitScroll';

// Non-DM viewers see a monster's HP as a coarse status band, never exact numbers
// (issue #43 — the server redacts hpCurrent/hpMax to null and sends hpBand instead).

export const InitiativeStrip = memo(function InitiativeStrip({
  combatants,
  currentCombatantId,
  charactersById,
  memberNamesByUserId,
  turnPulse = false,
  hpFeedbackByCombatant,
  colorVisionAssist = false,
  revealTick = 0,
  canReorder = false,
  onReorderDrop,
}: {
  combatants: readonly Combatant[];
  currentCombatantId: number | null;
  charactersById: Map<number, Character>;
  memberNamesByUserId: ReadonlyMap<string, string>;
  turnPulse?: boolean;
  hpFeedbackByCombatant: ReadonlyMap<number, readonly (HpFeedbackEvent & { id: number })[]>;
  /** Issue #1942: adds a non-color identity shape + current-turn chevron alongside color. */
  colorVisionAssist?: boolean;
  /** Issue #1934: reveal animation trigger tick when transitioning preparing->running. */
  revealTick?: number;
  /** DM-only manual reorder (issue #1923) — drag a tile to a new slot. */
  canReorder?: boolean;
  onReorderDrop?: (combatantId: number, afterCombatantId: number | 'top') => void;
}) {
  const { t } = useTranslation();
  const combatantRefs = useRef(new Map<number, HTMLDivElement>());
  const prevPositionsRef = useRef<Map<number, number>>(new Map());
  const [staggeredVisibleIds, setStaggeredVisibleIds] = useState<Set<number> | null>(null);

  const staggerTimersRef = useRef<NodeJS.Timeout[]>([]);
  const consumedRevealTickRef = useRef(0);

  const orderedIds = useMemo(() => combatants.map((c) => c.id), [combatants]);
  const dragReorder = useCombatantDragReorder({
    axis: 'x',
    orderedIds,
    enabled: canReorder && !!onReorderDrop,
    elementsRef: combatantRefs,
    onDrop: useCallback((combatantId: number, afterCombatantId: number | 'top') => onReorderDrop?.(combatantId, afterCombatantId), [onReorderDrop]),
  });

  // A callback ref runs again for unrelated renders, which repeatedly stole the
  // DM's horizontal scroll position. Restrict the scroll to an actual turn
  // transition while retaining the user's reduced-motion preference (#1956).
  useLayoutEffect(() => {
    if (currentCombatantId == null) return;
    const tile = combatantRefs.current.get(currentCombatantId);
    const strip = tile?.parentElement;
    if (!tile || !strip) return;
    if (!fightPageScrolls()) {
      tile.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest', inline: 'center' });
      return;
    }
    // Sideways only: on a phone `scrollIntoView` would also pull the whole fight to the strip.
    const at = tile.getBoundingClientRect();
    const within = strip.getBoundingClientRect();
    strip.scrollBy({ left: at.left + at.width / 2 - (within.left + within.width / 2), behavior: scrollBehavior() });
  }, [currentCombatantId]);

  useEffect(() => {
    return () => {
      staggerTimersRef.current.forEach(clearTimeout);
      staggerTimersRef.current = [];
    };
  }, []);

  useLayoutEffect(() => {
    // Record current untransformed layout positions BEFORE applying FLIP transforms
    // (offsetLeft is transform- and scroll-independent)
    const currentPositions = new Map<number, number>();
    combatantRefs.current.forEach((el, id) => {
      if (el) {
        currentPositions.set(id, el.offsetLeft);
      }
    });

    const prevPositions = prevPositionsRef.current;

    const animateFlip = () => {
      combatantRefs.current.forEach((el, id) => {
        const prevLeft = prevPositions.get(id);
        if (prevLeft == null || !el) return;
        const currentLeft = currentPositions.get(id) ?? el.offsetLeft;
        const deltaX = prevLeft - currentLeft;
        if (Math.abs(deltaX) > 1) {
          el.style.transform = `translateX(${deltaX}px)`;
          el.style.transition = 'none';
          requestAnimationFrame(() => {
            el.style.transition = 'transform 500ms cubic-bezier(0.2, 0, 0, 1)';
            el.style.transform = '';
          });
        }
      });
    };

    if (revealTick > 0 && revealTick !== consumedRevealTickRef.current) {
      consumedRevealTickRef.current = revealTick;

      staggerTimersRef.current.forEach(clearTimeout);
      staggerTimersRef.current = [];

      if (prefersReducedMotion()) {
        setStaggeredVisibleIds(null);
        prevPositionsRef.current = currentPositions;
        return;
      }

      animateFlip();

      const sortedCombatantIds = [...combatants]
        .sort((a, b) => (b.initiative ?? -Infinity) - (a.initiative ?? -Infinity))
        .map((c) => c.id);

      setStaggeredVisibleIds(new Set());
      sortedCombatantIds.forEach((id, index) => {
        const timer = setTimeout(() => {
          setStaggeredVisibleIds((prev) => (prev ? new Set([...prev, id]) : null));
        }, index * 60);
        staggerTimersRef.current.push(timer);
      });

      const totalTime = sortedCombatantIds.length * 60 + 200;
      const endTimer = setTimeout(() => {
        setStaggeredVisibleIds(null);
        staggerTimersRef.current = [];
      }, totalTime);
      staggerTimersRef.current.push(endTimer);
    } else if (consumedRevealTickRef.current > 0) {
      animateFlip();
    }

    prevPositionsRef.current = currentPositions;
  }, [revealTick, combatants]);

  return (
    <div
      className="flex gap-2 overflow-x-auto pb-4 pt-2 px-2"
      style={{
        position: 'relative',
        scrollSnapType: 'x mandatory',
        scrollbarWidth: 'none',
      }}
      data-testid="initiative-strip"
    >
      {combatants.map((c) => {
        const isCurrent = c.id === currentCombatantId;
        const character = c.characterId ? charactersById.get(c.characterId) : null;
        const isSilhouette = c.kind === 'npc' && c.npcId == null;
        const feedback = hpFeedbackByCombatant.get(c.id) ?? [];
        const feedbackClass = feedback.some((event) => event.kind === 'down')
          ? ' cf-hp-feedback-anchor--down'
          : feedback.some((event) => event.kind === 'revive')
            ? ' cf-hp-feedback-anchor--revive'
            : feedback.some((event) => event.crit)
              ? ' cf-hp-feedback-anchor--crit'
              : '';
        const initiativeValue = c.initiative != null ? String(c.initiative) : '—';
        const isChipVisible = staggeredVisibleIds == null || staggeredVisibleIds.has(c.id);

        const isDragging = dragReorder.draggingId === c.id;
        const isDropTarget = dragReorder.overId === c.id;

        return (
          <div
            key={c.id}
            data-testid={`initiative-strip-tile-${c.id}`}
            className={`cf-hp-feedback-anchor flex flex-col items-center gap-1 flex-none${feedbackClass}`}
            style={{
              scrollSnapAlign: 'center',
              ...(canReorder
                ? {
                    opacity: isDragging ? 0.5 : 1,
                    outline: isDropTarget ? '2px solid var(--color-accent)' : undefined,
                    outlineOffset: 2,
                  }
                : {}),
            }}
            ref={(el) => {
              if (el) combatantRefs.current.set(c.id, el);
              else combatantRefs.current.delete(c.id);
            }}
          >
            {c.turnState.delaying && (
              <span
                className="tag tag-neutral"
                data-testid={`strip-delaying-${c.id}`}
                title={t('encounters.reorder.delayingBadge', 'Delaying')}
                style={{ fontSize: 9, lineHeight: 1, padding: '1px 4px' }}
              >
                {t('encounters.reorder.delayingBadge', 'Delaying')}
              </span>
            )}
            {colorVisionAssist && isCurrent && (
              <span
                data-testid="strip-token-turn-chevron"
                aria-hidden="true"
                style={{ fontSize: 11, lineHeight: 1, color: 'var(--color-accent)' }}
              >
                ▾
              </span>
            )}
            <div
              aria-current={isCurrent ? 'true' : undefined}
              className={`flex items-center justify-center bg-surface ${isCurrent && turnPulse ? 'cf-turn-beat-pulse' : ''}`}
              style={{
                position: 'relative',
                width: isCurrent ? 48 : 40,
                height: isCurrent ? 48 : 40,
                transition: 'all 0.2s ease',
                border: isCurrent ? '2px solid var(--color-accent)' : '2px solid transparent',
                background: tokenIdentityBackground(c),
                borderRadius: 6,
              }}
              title={c.name}
            >
              {canReorder && (
                // Issue #2074 review finding 2: `touchAction: 'none'` used to cover the
                // WHOLE tile, so a finger swipe anywhere on it dragged instead of scrolling
                // this horizontally-scrollable strip. Confine the drag surface to this small
                // handle — mirroring the roster's ⠿ handle (CombatantRow.tsx) — so the rest
                // of the tile keeps native touch scrolling and only a deliberate touch on the
                // handle starts a reorder gesture.
                <span
                  aria-hidden="true"
                  data-testid={`initiative-strip-drag-handle-${c.id}`}
                  style={{
                    position: 'absolute',
                    top: -4,
                    left: -4,
                    width: 16,
                    height: 16,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderRadius: 8,
                    background: 'var(--color-bg-surface-raised, #1e293b)',
                    border: '1px solid var(--color-border, #475569)',
                    color: 'var(--color-text-main, #f8fafc)',
                    fontSize: 9,
                    lineHeight: 1,
                    cursor: 'grab',
                    touchAction: 'none',
                    zIndex: 10,
                  }}
                  {...dragReorder.handleProps(c.id)}
                >
                  ⠿
                </span>
              )}
              <div className="w-full h-full flex items-center justify-center overflow-hidden" style={{ borderRadius: 4 }}>
                {character?.portraitUrl ? (
                  <img src={character.portraitUrl} alt={c.name} className="w-full h-full object-cover" />
                ) : isSilhouette ? (
                  <span style={{ color: '#fff', display: 'flex' }}><GameIcon slug="hooded-figure" size={UI_ICON_SIZE.sm} /></span>
                ) : (
                  <span style={{ color: '#fff', fontSize: isCurrent ? 16 : 14, fontWeight: 700, pointerEvents: 'none' }}>
                    {tokenInitials(c.name)}
                  </span>
                )}
              </div>
              {/* Persistent initiative chip (issue #1934) */}
              <span
                data-testid="initiative-chip"
                data-combatant-id={c.id}
                aria-label={t('encounters.initiativeChipLabel', 'Initiative: {{value}}', { value: initiativeValue })}
                style={{
                  position: 'absolute',
                  top: -4,
                  right: -4,
                  minWidth: 18,
                  height: 18,
                  padding: '0 4px',
                  borderRadius: 9,
                  background: 'var(--color-bg-surface-raised, #1e293b)',
                  border: '1px solid var(--color-border, #475569)',
                  color: 'var(--color-text-main, #f8fafc)',
                  fontSize: 10,
                  fontWeight: 700,
                  lineHeight: '16px',
                  textAlign: 'center',
                  zIndex: 10,
                  pointerEvents: 'none',
                  boxShadow: '0 1px 3px rgba(0,0,0,0.5)',
                  opacity: isChipVisible ? 1 : 0,
                  transform: isChipVisible ? 'scale(1)' : 'scale(0)',
                  transition: prefersReducedMotion() ? 'none' : 'opacity 0.2s ease, transform 0.2s ease',
                }}
              >
                {initiativeValue}
              </span>
              {colorVisionAssist && (
                <span
                  data-testid="strip-token-identity-shape"
                  data-token-shape={tokenIdentityShape(c.id)}
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    right: 2,
                    bottom: 2,
                    width: 9,
                    height: 9,
                    background: '#fff',
                    clipPath: TOKEN_IDENTITY_SHAPE_CLIP_PATH[tokenIdentityShape(c.id)],
                    boxShadow: '0 0 0 1px rgba(15,23,42,.7)',
                  }}
                />
              )}
              {c.controllerUserId != null && (
                <span
                  data-testid={`strip-controller-badge-${c.id}`}
                  title={t('encounters.controller.controlledBy', {
                    name:
                      memberNamesByUserId.get(String(c.controllerUserId)) ??
                      t('encounters.controller.unknownController'),
                  })}
                  style={{
                    position: 'absolute',
                    top: -3,
                    left: -3,
                    width: 16,
                    height: 16,
                    borderRadius: '50%',
                    background: tokenIdentityColor(c.controllerUserId),
                    border: '1.5px solid var(--color-surface)',
                    fontSize: 9,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#fff',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.5)',
                    zIndex: 2,
                  }}
                >
                  🎮
                </span>
              )}
            </div>
            <FloatingNumbers events={feedback} />
            <span dir="ltr" className="text-muted" style={{ fontSize: 10, lineHeight: 1 }}>
              {hpDisplay(t, c)}
            </span>
          </div>
        );
      })}
    </div>
  );
});
