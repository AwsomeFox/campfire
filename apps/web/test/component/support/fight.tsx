/** Shared building blocks for component tests of the fight screen. */
import type { ReactElement, ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, type RenderResult } from '@testing-library/react';
import { vi } from 'vitest';
import { ActionSpec, Campaign, Combatant, Me, TurnWorkspace, type Role } from '@campfire/schema';
import { AuthContext, type AuthState } from '../../../src/app/auth';
import { CampaignAccessProvider } from '../../../src/app/CampaignAccessContext';
import { CampaignProvider } from '../../../src/app/CampaignContext';

export function combatant(overrides: Partial<Combatant> = {}): Combatant {
  return { ...Combatant.parse({ id: 101, encounterId: 1, kind: 'monster', name: 'Goblin' }), ...overrides };
}

/** An attack the server can resolve by itself. */
export function attackSpec(overrides: Record<string, unknown> = {}): ActionSpec {
  return ActionSpec.parse({
    mode: 'attack',
    attack: { bonus: '+5' },
    cost: { slot: 'action', count: 1 },
    targets: { count: 1, allow: 'enemy' },
    ...overrides,
  });
}

export function turnWorkspace(overrides: Record<string, unknown> = {}): TurnWorkspace {
  return TurnWorkspace.parse({
    encounterId: 1,
    status: 'running',
    round: 2,
    current: { combatantId: 11, name: 'Aria', kind: 'character', characterId: 7 },
    next: null,
    isYourTurn: true,
    canEndTurn: true,
    dmControlsTurns: false,
    requireDmTurnConfirmation: false,
    actionEconomy: [
      { key: 'action', label: 'Action', help: 'Your main action.', kind: 'action', max: 1, used: 0, resetsAt: 'turn' },
    ],
    movement: null,
    reactionAvailable: true,
    concentration: null,
    activeEffects: [],
    suggestedActions: [],
    startPrompts: [],
    endPrompts: [],
    spellSlots: null,
    spells: [],
    ...overrides,
  });
}

/** Renders with the router and the query client that the fight components expect. */
export function renderInApp(ui: ReactElement, path = '/'): RenderResult & { client: QueryClient; rerenderInApp: (next: ReactElement) => void } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (child: ReactElement) => (
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={client}>{child}</QueryClientProvider>
    </MemoryRouter>
  );
  const view = render(wrap(ui));
  return { ...view, client, rerenderInApp: (next: ReactElement) => view.rerender(wrap(next)) };
}

const SAVED_AT = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };

export function campaign(overrides: Record<string, unknown> = {}): Campaign {
  return Campaign.parse({ id: 1, name: 'Test campaign', ruleSystem: 'dnd5e', ...SAVED_AT, ...overrides });
}

/**
 * Signs in one user with a role in campaign 1. The campaign itself comes from the server, so the
 * test needs a `GET /campaigns` route ({@link stubServer}).
 */
export function AsMember({ role, userId = 1, characterId = null, staleIdentity = false, children }: {
  role: Role;
  userId?: number;
  characterId?: number | null;
  staleIdentity?: boolean;
  children: ReactNode;
}) {
  const auth: AuthState = {
    me: Me.parse({
      user: { id: userId, username: `user-${userId}`, ...SAVED_AT },
      memberships: [{ campaignId: 1, role, characterId }],
      instance: { instanceId: 'test', dataGeneration: 0 },
    }),
    ready: true,
    connectionError: false,
    staleIdentity,
    lastSyncedAt: null,
    sessionExpired: false,
    isAdmin: false,
    roleIn: () => role,
    refresh: async () => {},
    logout: async () => {},
  };
  return (
    <AuthContext.Provider value={auth}>
      <CampaignProvider>
        <CampaignAccessProvider campaignId={1}>{children}</CampaignAccessProvider>
      </CampaignProvider>
    </AuthContext.Provider>
  );
}

export interface SentRequest {
  method: string;
  path: string;
  body: unknown;
}

/** What a route answers: plain data for a 200, or a {@link refusal}. */
export type Route = (request: SentRequest) => unknown;

class Refusal {
  constructor(readonly status: number, readonly body: unknown) {}
}

export function refusal(status: number, body: unknown = { message: 'refused' }): Refusal {
  return new Refusal(status, body);
}

/**
 * Answers the app's requests without a server. Keys look like `GET /encounters/1`; the API
 * prefix and the query string are left out. A GET without a route answers an empty list.
 */
export function stubServer(routes: Record<string, Route>) {
  const sent: SentRequest[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://campfire.test');
    const request: SentRequest = {
      method: init?.method ?? 'GET',
      path: url.pathname.replace(/^\/api\/v1/, ''),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    sent.push(request);
    const answer = await routes[`${request.method} ${request.path}`]?.(request);
    const failed = answer instanceof Refusal;
    return new Response(JSON.stringify(failed ? answer.body : (answer ?? (request.method === 'GET' ? [] : {}))), {
      status: failed ? answer.status : 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return {
    sent,
    routes,
    to: (method: string, path: string) => sent.filter((r) => r.method === method && r.path === path),
  };
}

/** Browser features that jsdom does not have. The tests do not assert on them. */
export function installBrowserStubs(): void {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollBy ??= () => {};
  window.PointerEvent ??= class extends MouseEvent {
    readonly pointerId: number;
    readonly isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.isPrimary = init.isPrimary ?? false;
    }
  } as unknown as typeof PointerEvent;
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

/**
 * GatedControl replaces the native `disabled` with `aria-disabled` while it shows a reason,
 * so a control refuses clicks in either form.
 */
export function refusesClicks(el: HTMLElement): boolean {
  return el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';
}
