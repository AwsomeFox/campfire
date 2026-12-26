/**
 * A browser can refuse a page its storage: already touching `localStorage` then throws, or it is
 * null. Such a storage is replaced by one that is always empty and always full, which every caller
 * has to cope with anyway, so a page that says whether something was saved still says the truth.
 *
 * main.tsx imports this file first, because other files read the storage while they load.
 */
const emptyAndFull: Storage = {
  length: 0,
  key: () => null,
  getItem: () => null,
  removeItem: () => undefined,
  clear: () => undefined,
  setItem: () => {
    throw new DOMException('The browser does not let this page store data.', 'QuotaExceededError');
  },
};

for (const name of ['localStorage', 'sessionStorage'] as const) {
  try {
    if (window[name]) continue;
  } catch {
    // Refused: replaced below.
  }
  Object.defineProperty(window, name, { configurable: true, value: emptyAndFull });
}

export {};
