import { useLayoutEffect, useState } from 'react';

const HEIGHT_VAR = '--app-header-h';

/**
 * Publishes the height of Layout's sticky top strip as `--app-header-h`, so sticky sub-navs and
 * section links stay clear of it. It is measured because the phone top bar grows with a long
 * campaign name, and the "table is paused" banner (#599) comes and goes.
 *
 * Returns the ref for the strip.
 */
export function usePublishedTopStripHeight(): (strip: HTMLElement | null) => void {
  const [strip, setStrip] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!strip) return;
    const root = document.documentElement;
    const publish = () => root.style.setProperty(HEIGHT_VAR, `${strip.getBoundingClientRect().height}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(strip);
    return () => {
      observer.disconnect();
      root.style.removeProperty(HEIGHT_VAR);
    };
  }, [strip]);

  return setStrip;
}
