/**
 * Notifications of this browser: turning them on and off, what happens to them when someone signs
 * out, and what the service worker shows and opens.
 *
 * The page and the service worker (`public/sw-push.js`, run as it is shipped) talk to each other
 * here as they do in a browser: through messages and through one shared cache. Each test starts
 * with a freshly loaded page.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Me } from '@campfire/schema';
import '../../src/i18n';
import { AT, refuse, serve, type Routes } from './support/appServer';

const SCOPE = 'https://campfire.test/app/';
const ENDPOINT = 'https://push.example/robin';
const KEY = 'AQID'; // The bytes 1, 2, 3.
const SUBSCRIBE = '/notifications/push-subscribe';

type Listener = (event: Record<string, unknown>) => void;

/** One browser: its permission, its subscription, its caches, and the shipped service worker. */
function browser() {
  const cached = new Map<string, Set<string>>();
  const caches = {
    broken: false,
    open: async (name: string) => {
      if (caches.broken) throw new Error('no storage');
      const entries = cached.get(name) ?? cached.set(name, new Set()).get(name)!;
      return {
        put: async (key: string) => void entries.add(key),
        match: async (key: string) => (entries.has(key) ? new Response('1') : undefined),
        delete: async (key: string) => entries.delete(key),
        keys: async () => [],
      };
    },
    keys: async () => [...cached.keys()],
    delete: async (name: string) => cached.delete(name),
  };

  const listeners: Record<string, Listener> = {};
  const windows: { url: string; focus: ReturnType<typeof vi.fn>; navigate: ReturnType<typeof vi.fn> }[] = [];
  const worker = {
    registration: { scope: SCOPE, showNotification: vi.fn(async () => {}) },
    location: new URL(SCOPE),
    caches,
    clients: { matchAll: async () => windows, openWindow: vi.fn(async () => null) },
    addEventListener: (type: string, listener: Listener) => { listeners[type] = listener; },
  };
  new Function('self', readFileSync(resolve(__dirname, '../../public/sw-push.js'), 'utf8'))(worker);
  const dispatch = async (type: string, event: Record<string, unknown>) => {
    let done: unknown;
    listeners[type]!({ ...event, waitUntil: (work: unknown) => { done = work; } });
    await done;
  };

  const make = (key: number[]) => ({
    endpoint: ENDPOINT,
    options: { applicationServerKey: new Uint8Array(key).buffer },
    toJSON: () => ({ keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: vi.fn(async () => {
      if (self.unsubscribeWorks) self.subscription = null;
      return self.unsubscribeWorks;
    }),
  });
  const self = {
    caches,
    worker,
    windows,
    unsubscribeWorks: true,
    subscription: null as ReturnType<typeof make> | null,
    /** Signed up earlier, with the server's current key unless another is given. */
    signUp: (key = [1, 2, 3]) => (self.subscription = make(key)),
    subscribe: vi.fn(async () => self.signUp()),
    permission: 'granted' as NotificationPermission,
    requestPermission: vi.fn(async () => self.permission),
    active: {
      postMessage: (data: unknown, ports: MessagePort[]) => listeners.message!({ data, ports }),
    } as { postMessage: (data: unknown, ports: MessagePort[]) => void } | null,
    /** The push service delivers a message. */
    push: (payload: unknown) => dispatch('push', { data: { json: () => payload } }),
    click: (url: string) => dispatch('notificationclick', { notification: { close: () => {}, data: { url } } }),
    openWindow: (url: string) => {
      const opened = { url, focus: vi.fn(async () => {}), navigate: vi.fn(async () => {}) };
      windows.push(opened);
      return opened;
    },
  };
  const registration = {
    scope: SCOPE,
    get active() { return self.active; },
    pushManager: { getSubscription: async () => self.subscription, subscribe: self.subscribe },
    unregister: async () => true,
  };
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('caches', caches);
  vi.stubGlobal('Notification', {
    get permission() { return self.permission; },
    requestPermission: self.requestPermission,
  });
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: async () => registration, getRegistrations: async () => [registration], ready: Promise.resolve(registration) },
  });
  return self;
}

let device: ReturnType<typeof browser>;
beforeEach(() => {
  vi.resetModules();
  device = browser();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

const load = () => import('../../src/lib/browserPush');

function server(routes: Routes = {}) {
  const api = serve({ 'GET /notifications/push-status': () => ({ configured: true, publicKey: KEY }), ...routes });
  return { ...api, bound: () => api.to('POST', SUBSCRIBE).length, unbound: () => api.to('DELETE', SUBSCRIBE).length };
}

const shown = () => device.worker.registration.showNotification.mock.calls;

describe('the switch in the preferences', () => {
  async function openCard() {
    const { NotificationPreferencesCard } = await import('../../src/features/preferences/NotificationPreferencesCard');
    const { AnnounceProvider } = await import('../../src/components/Announcer');
    render(<AnnounceProvider><NotificationPreferencesCard /></AnnounceProvider>);
    const toggle = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Also notify this browser' });
    await waitFor(() => expect(screen.queryByText('Checking this browser…')).toBeNull());
    return toggle;
  }

  test('nothing is asked before the person turns it on; on and off reach browser and server', async () => {
    const api = server({ 'GET /notifications/preferences': () => ({ campaigns: [] }) });
    const toggle = await openCard();
    expect(toggle.checked).toBe(false);
    expect(device.requestPermission).not.toHaveBeenCalled();
    expect(api.bound()).toBe(0);

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(true));
    expect(api.to('POST', SUBSCRIBE)[0]!.body).toMatchObject({ endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' } });
    expect(await screen.findByText('Browser notifications enabled.')).toBeTruthy();

    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(false));
    expect(device.subscription).toBeNull();
    expect(api.to('DELETE', SUBSCRIBE).map((r) => r.body)).toEqual([{ endpoint: ENDPOINT }]);
  });

  test('says so when the browser blocks notifications, and removes the old sign-up', async () => {
    device.signUp();
    device.permission = 'denied';
    const api = server({ 'GET /notifications/preferences': () => ({ campaigns: [] }) });
    const toggle = await openCard();
    expect(toggle.disabled).toBe(true);
    expect(screen.getByText("Notifications are blocked in this browser's site settings.")).toBeTruthy();
    expect(device.subscription).toBeNull();
    expect(api.unbound()).toBe(1);
  });
});

describe('turning on', () => {
  test.each<[string, typeof device.active]>([
    ['there is no service worker yet', null],
    ['it is an older one', { postMessage: (_data, [port]) => port!.postMessage('something else') }],
  ])('asks nothing when %s that can show a notification', async (_name, active) => {
    const api = server();
    device.active = active;
    const { enableBrowserPush } = await load();
    await expect(enableBrowserPush(KEY)).rejects.toThrow('cannot receive push notifications');
    expect(device.requestPermission).not.toHaveBeenCalled();
    expect(device.subscribe).not.toHaveBeenCalled();
    expect(api.bound()).toBe(0);
  });

  test('is taken back in the browser when the server refuses', async () => {
    server({ [`POST ${SUBSCRIBE}`]: () => refuse(500) });
    const { enableBrowserPush } = await load();
    await expect(enableBrowserPush(KEY)).rejects.toThrow();
    expect(device.subscription).toBeNull();
  });

  test('is kept in the browser once the server has it, even when the last step fails', async () => {
    const api = server();
    device.caches.broken = true;
    const { enableBrowserPush } = await load();
    await expect(enableBrowserPush(KEY)).rejects.toThrow('no storage');
    expect(api.bound()).toBe(1);
    expect(device.subscription).not.toBeNull();
  });
});

describe('when the browser will not let go of its sign-up', () => {
  beforeEach(() => { device.unsubscribeWorks = false; });

  test('turning off fails, and the server keeps it', async () => {
    const api = server();
    device.signUp();
    const { disableBrowserPush } = await load();
    await expect(disableBrowserPush()).rejects.toThrow('could not remove');
    expect(api.unbound()).toBe(0);
  });

  test('a sign-up with an old server key stays known, so that signing out can still name it', async () => {
    const api = server();
    device.signUp();
    const push = await load();
    await push.inspectBrowserPush();
    device.signUp([9, 9, 9]);
    await expect(push.inspectBrowserPush()).rejects.toThrow('stale push subscription');
    expect(api.unbound()).toBe(0);
    expect(push.browserPushEndpointForLogout()).toBe(ENDPOINT);
  });

  test('after a block it is not given to the next account, also not after a reload', async () => {
    const api = server();
    device.signUp();
    device.permission = 'denied';
    const push = await load();
    expect(await push.inspectBrowserPush()).toMatchObject({ enabled: false });

    device.permission = 'granted';
    vi.resetModules();
    expect(await (await load()).inspectBrowserPush()).toMatchObject({ enabled: false });
    expect(api.bound()).toBe(0);
  });

  test.each<[string, () => Promise<boolean>]>([
    ['is still at it', () => new Promise(() => {})],
    ['fails with an error', () => Promise.reject(new Error('push service is gone'))],
  ])('after signing out it shows nothing, also when the browser %s', async (_how, unsubscribe) => {
    server();
    const release = device.signUp().unsubscribe.mockImplementation(unsubscribe);
    void (await load()).detachBrowserPushLocally();
    await waitFor(() => expect(release).toHaveBeenCalled());
    await device.push({ title: 'For Robin only' });
    expect(shown()).toHaveLength(0);
  });

  test('after a block it is only off, also when the browser fails with an error', async () => {
    server();
    device.signUp().unsubscribe.mockRejectedValue(new Error('push service is gone'));
    device.permission = 'denied';
    expect(await (await load()).inspectBrowserPush()).toMatchObject({ enabled: false });
  });

  test('after signing out it shows nothing and is given to nobody, until someone turns it on', async () => {
    const api = server();
    device.signUp();
    await (await load()).detachBrowserPushLocally();
    await device.push({ title: 'For Robin only' });
    expect(shown()).toHaveLength(0);

    // Also not after a reload, in a browser that lost its other notes.
    localStorage.clear();
    vi.resetModules();
    const next = await load();
    expect(await next.inspectBrowserPush()).toMatchObject({ enabled: false });
    expect(api.bound()).toBe(0);
    await device.push({ title: 'For Robin only' });
    expect(shown()).toHaveLength(0);

    await next.enableBrowserPush(KEY);
    expect(await next.inspectBrowserPush()).toMatchObject({ enabled: true });
    await device.push({ title: 'For Sam' });
    expect(shown()).toHaveLength(1);
  });
});

describe('signing out', () => {
  const me = (id: number) => Me.parse({
    user: { id, username: `user-${id}`, createdAt: AT, updatedAt: AT }, memberships: [], instance: { instanceId: 'test', dataGeneration: 0 },
  });

  /** Opens the app signed in as user 1, with notifications on. */
  async function openApp() {
    device.signUp();
    let account: unknown = me(1);
    const api = server({ 'GET /me': () => account });
    const push = await load();
    await push.inspectBrowserPush();
    const { AuthProvider } = await import('../../src/app/AuthProvider');
    const { useAuth } = await import('../../src/app/auth');
    function Who() {
      const { me: who, ready, logout, refresh } = useAuth();
      return (
        <>
          <p>{ready ? `signed in: ${who?.user.username ?? 'nobody'}` : 'starting'}</p>
          <button onClick={() => void logout()}>Sign out</button>
          <button onClick={() => void refresh()}>Look again</button>
        </>
      );
    }
    render(<AuthProvider><Who /></AuthProvider>);
    await screen.findByText('signed in: user-1');
    expect(device.subscription).not.toBeNull();
    return { api, push, become: (next: unknown) => { account = next; } };
  }

  test('tells the server which browser to forget, and stops this one', async () => {
    const { api } = await openApp();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByText('signed in: nobody');
    expect(api.to('POST', '/auth/logout').map((r) => r.body)).toEqual([{ pushEndpoint: ENDPOINT }]);
    await waitFor(() => expect(device.subscription).toBeNull());
  });

  test('works when the storage of this browser is full, too', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage is full'); });
    const { api, push } = await openApp();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByText('signed in: nobody');
    expect(api.to('POST', '/auth/logout').map((r) => r.body)).toEqual([{ pushEndpoint: ENDPOINT }]);
    expect(push.browserPushEndpointForLogout()).toBeUndefined();
  });

  test('in another tab stops this browser', async () => {
    await openApp();
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'cf.authUserId', newValue: null, storageArea: localStorage }));
    });
    await screen.findByText('signed in: nobody');
    await waitFor(() => expect(device.subscription).toBeNull());
  });

  test('by the server, in the middle of the work, stops this browser', async () => {
    await openApp();
    const { signalSessionExpired } = await import('../../src/lib/sessionExpiry');
    act(() => signalSessionExpired());
    await screen.findByText('signed in: nobody');
    await waitFor(() => expect(device.subscription).toBeNull());
  });

  test('and another account in its place stops this browser', async () => {
    const { become } = await openApp();
    become(me(2));
    fireEvent.click(screen.getByRole('button', { name: 'Look again' }));
    await screen.findByText('signed in: user-2');
    await waitFor(() => expect(device.subscription).toBeNull());
  });
});

describe('the service worker', () => {
  test('shows the message, and leads only to Campfire', async () => {
    await device.push({ title: 'Session tonight', body: 'At eight', url: `${SCOPE}c/1/sessions` });
    await device.push({ title: 'Odd', url: 'https://elsewhere.example/' });
    expect(shown()).toEqual([
      ['Session tonight', expect.objectContaining({ body: 'At eight', data: { url: `${SCOPE}c/1/sessions` } })],
      ['Odd', expect.objectContaining({ data: { url: SCOPE } })],
    ]);
  });

  test('shows nothing when it cannot read whether it may', async () => {
    device.caches.broken = true;
    await device.push({ title: 'Session tonight' });
    expect(shown()).toHaveLength(0);
  });

  const target = `${SCOPE}c/1/sessions`;

  test('a click goes to the window that already shows it', async () => {
    const other = device.openWindow(`${SCOPE}c/2`);
    const exact = device.openWindow(target);
    await device.click(target);
    expect(exact.focus).toHaveBeenCalled();
    expect(other.navigate).not.toHaveBeenCalled();
    expect(device.worker.clients.openWindow).not.toHaveBeenCalled();
  });

  test('else to a Campfire window, never to another site on the same address', async () => {
    const foreign = device.openWindow('https://campfire.test/shop/');
    const stale = device.openWindow(`${SCOPE}old`);
    stale.navigate.mockRejectedValue(new Error('gone'));
    const other = device.openWindow(`${SCOPE}c/2`);
    await device.click(target);
    expect(foreign.navigate).not.toHaveBeenCalled();
    expect(foreign.focus).not.toHaveBeenCalled();
    expect(other.navigate).toHaveBeenCalledWith(target);
    expect(other.focus).toHaveBeenCalled();
  });

  test('else to a new window', async () => {
    device.openWindow('https://campfire.test/shop/');
    await device.click(target);
    expect(device.worker.clients.openWindow).toHaveBeenCalledWith(target);
  });
});
