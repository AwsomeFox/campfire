import type { Locator } from '@playwright/test';

/**
 * Controls under `root` that a person could not press, however far they scroll.
 *
 * Playwright's own `click()` is too kind for this: it scrolls `overflow: hidden` boxes too,
 * which a finger cannot. Here only real scrollers (`auto` / `scroll`) move. Each control on
 * screen is then brought to the middle of them and must be (a) not cut off by a box around it
 * and (b) the thing under its own centre and most points around it.
 *
 * Returns one readable line per control, so a failing `toEqual([])` names what is wrong.
 */
export async function unreachableControls(root: Locator): Promise<string[]> {
  return root.evaluate((rootEl) => {
    const problems: string[] = [];
    const selector =
      'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [tabindex="0"]';
    const scrolls = (overflow: string) => overflow === 'auto' || overflow === 'scroll';

    for (const el of Array.from(rootEl.querySelectorAll<HTMLElement>(selector))) {
      const style = getComputedStyle(el);
      const start = el.getBoundingClientRect();
      if (start.width < 1 || start.height < 1 || style.visibility === 'hidden') continue;
      if (el.closest('.sr-only, [inert]')) continue;
      // Content of a closed <details> still has a box, but is not on the page.
      if (!el.checkVisibility()) continue;

      const ancestors: HTMLElement[] = [];
      for (let node = el.parentElement; node; node = node.parentElement) ancestors.push(node);
      for (const node of ancestors) {
        const box = node.getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        const { overflowX, overflowY } = getComputedStyle(node);
        if (scrolls(overflowY)) {
          node.scrollTop += rect.top + rect.height / 2 - (box.top + node.clientTop + node.clientHeight / 2);
        }
        if (scrolls(overflowX)) {
          node.scrollLeft += rect.left + rect.width / 2 - (box.left + node.clientLeft + node.clientWidth / 2);
        }
      }

      // A link that wraps has one box per line; the middle of their union can be empty.
      const rect = el.getClientRects()[0] ?? el.getBoundingClientRect();
      let left = Math.max(0, rect.left);
      let top = Math.max(0, rect.top);
      let right = Math.min(window.innerWidth, rect.right);
      let bottom = Math.min(window.innerHeight, rect.bottom);
      for (const node of ancestors) {
        const { overflowX, overflowY, position } = getComputedStyle(node);
        if (node !== document.body && node !== document.documentElement && (overflowX !== 'visible' || overflowY !== 'visible')) {
          const box = node.getBoundingClientRect();
          left = Math.max(left, box.left + node.clientLeft);
          top = Math.max(top, box.top + node.clientTop);
          right = Math.min(right, box.left + node.clientLeft + node.clientWidth);
          bottom = Math.min(bottom, box.top + node.clientTop + node.clientHeight);
        }
        if (position === 'fixed') break;
      }

      const name = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || el.id || el.tagName)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60);
      const width = right - left;
      const height = bottom - top;
      if (width < Math.min(rect.width, 24) - 1 || height < Math.min(rect.height, 24) - 1) {
        problems.push(`${name}: only ${Math.round(width)}x${Math.round(height)} of ${Math.round(rect.width)}x${Math.round(rect.height)} can be seen`);
        continue;
      }
      const points = [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]];
      const hits = points.map(([x, y]) => {
        const hit = document.elementFromPoint(left + width * x, top + height * y);
        if (!hit) return false;
        const labels = 'labels' in el ? Array.from((el as HTMLInputElement).labels ?? []) : [];
        return el.contains(hit) || labels.some((label) => label.contains(hit));
      });
      if (!hits[0] || hits.filter(Boolean).length < 4) {
        const cover = document.elementFromPoint(left + width / 2, top + height / 2);
        problems.push(`${name}: covered by ${cover ? `${cover.tagName}.${cover.getAttribute('class') ?? ''}`.slice(0, 80) : 'nothing'}`);
      }
    }
    return problems;
  });
}
