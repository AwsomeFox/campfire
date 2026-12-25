/**
 * What jsdom does not have and the fight screen needs: a size for every element, pointer
 * events, observers and scrolling. Every element is 1000 by 600 at the top left unless a
 * test says otherwise through `elementBoxes`.
 */
import { vi } from 'vitest';

type Box = { top: number; height: number };

/** Boxes for elements that must not be on screen, by `data-testid`. */
export const elementBoxes = new Map<string, Box>();

/** Everything that was scrolled into view, by `data-testid` (or id), oldest first. */
export const scrolledIntoView: string[] = [];

export function setReducedMotion(reduced: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: reduced && query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

export function installBrowserStubs(): void {
  setReducedMotion(false);

  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;

  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1000 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });
  HTMLElement.prototype.getBoundingClientRect = function boxOf(this: HTMLElement) {
    const { top, height } = elementBoxes.get(this.dataset.testid ?? '') ?? { top: 0, height: 600 };
    return { left: 0, right: 1000, width: 1000, x: 0, y: top, top, height, bottom: top + height, toJSON() {} } as DOMRect;
  };

  Element.prototype.scrollIntoView = function scrolled(this: HTMLElement) {
    scrolledIntoView.push(this.dataset.testid ?? this.id);
  };
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
  Element.prototype.scrollBy = vi.fn() as unknown as typeof Element.prototype.scrollBy;
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;

  HTMLElement.prototype.setPointerCapture = () => {};
  HTMLElement.prototype.releasePointerCapture = () => {};
  HTMLElement.prototype.hasPointerCapture = () => false;

  // Without this, `fireEvent.pointerDown` falls back to a bare Event with no position.
  class PointerEventStub extends MouseEvent {
    readonly pointerId: number;
    readonly isPrimary: boolean;
    readonly pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.isPrimary = init.isPrimary ?? false;
      this.pointerType = init.pointerType ?? 'mouse';
    }
  }
  window.PointerEvent = PointerEventStub as unknown as typeof PointerEvent;
}

/** A promise that the test settles by hand, to hold a request in the air. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
