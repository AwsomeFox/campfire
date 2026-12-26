import { useLayoutEffect, useRef, type UIEvent } from 'react';
import { Link } from 'react-router-dom';
import type { NavGroup } from './campaignNav';

/** Tells the style sheet how much of the strip is hidden at each end, so that it can mark the edge. */
function markStripEdges(strip: HTMLElement) {
  const { style } = strip.parentElement!; // The arrows stand outside the part that scrolls.
  const before = Math.abs(strip.scrollLeft); // negative from right to left
  const after = strip.scrollWidth - strip.clientWidth - before;
  style.setProperty('--hidden-before', `${before}px`);
  style.setProperty('--hidden-after', `${Math.max(0, after)}px`);
}

/**
 * The pages of a place, on one line that scrolls sideways. A phone shows it above the page (issue
 * #2300); as `tabs` it stands under the title that the pages share, also on a computer.
 */
export function PlaceStrip({
  place,
  isActivePath,
  tabs = false,
}: {
  place: NavGroup;
  isActivePath: (to?: string) => boolean;
  tabs?: boolean;
}) {
  const stripRef = useRef<HTMLElement>(null);
  /** How this component last left the strip: its position, and how far it could scroll. */
  const ownScrollRef = useRef({ left: 0, max: 0 });
  const scrolledByHandRef = useRef(false);
  const currentKey = place.items.find((item) => isActivePath(item.to))?.key;
  const itemKeys = place.items.map((item) => item.key).join();

  useLayoutEffect(() => {
    scrolledByHandRef.current = false;
  }, [place.key, currentKey]);

  // Bring the current page's link into view, again whenever a count, a font or a new link changes
  // the widths, but not once the reader has scrolled. `scrollIntoView` could move the whole page.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const update = () => {
      const link = strip.querySelector('[aria-current="page"]');
      if (link && !scrolledByHandRef.current) {
        const box = strip.getBoundingClientRect();
        const target = link.getBoundingClientRect();
        const clear = parseFloat(getComputedStyle(strip).scrollPaddingLeft) || 0;
        if (target.left < box.left + clear) strip.scrollLeft += target.left - box.left - clear;
        else if (target.right > box.right - clear) strip.scrollLeft += target.right - box.right + clear;
      }
      ownScrollRef.current = { left: strip.scrollLeft, max: strip.scrollWidth - strip.clientWidth };
      markStripEdges(strip);
    };
    update();
    const observer = new ResizeObserver(update);
    for (const el of [strip, ...strip.children]) observer.observe(el);
    return () => observer.disconnect();
  }, [place.key, currentKey, itemKeys]);

  const onScroll = (event: UIEvent<HTMLElement>) => {
    const strip = event.currentTarget;
    const own = ownScrollRef.current;
    // The browser also moves the strip when its links get narrower. That is not the reader.
    const sameWidths = strip.scrollWidth - strip.clientWidth === own.max;
    if (sameWidths && Math.abs(strip.scrollLeft - own.left) > 1) scrolledByHandRef.current = true;
    markStripEdges(strip);
  };

  return (
    <div className={`cf-place-strip-frame cf-print-chrome${tabs ? ' cf-place-tabs' : ''}`}>
      <nav ref={stripRef} className="cf-place-strip" aria-label={place.label} onScroll={onScroll}>
        {place.items.map((item) => (
          <Link key={item.key} to={item.to!} aria-current={item.key === currentKey ? 'page' : undefined}>
            {item.label}
            {!!item.badge && <span className="tag tag-accent" style={{ fontSize: 9.5 }}>{item.badge}</span>}
          </Link>
        ))}
      </nav>
    </div>
  );
}
