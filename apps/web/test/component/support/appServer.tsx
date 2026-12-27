/**
 * A small stand-in for the server, for tests that mount a whole page: it answers `fetch`, and it
 * holds the live event stream open so that a test can send the frames the real server would send.
 */
import type { ReactElement } from 'react';
import { act, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { Me, type Role } from '@campfire/schema';
import { vi } from 'vitest';
import { AuthContext, type AuthState } from '../../../src/app/auth';
import { AnnounceProvider } from '../../../src/components/Announcer';

export const AT = '2026-01-01T00:00:00.000Z';

export interface SentRequest {
  method: string;
  path: string;
  body: unknown;
}

/** What a route answers: data, or a `Response` when the status matters. */
export type Routes = Record<string, (request: SentRequest) => unknown>;

export function refuse(status: number, message = 'refused'): Response {
  return new Response(JSON.stringify({ message }), { status, headers: { 'Content-Type': 'application/json' } });
}

/**
 * Keys look like `GET /campaigns/1/ai-dm`; the API prefix and the query string are left out.
 * A GET without a route answers an empty list.
 */
export function serve(routes: Routes) {
  const sent: SentRequest[] = [];
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://campfire.test').pathname.replace(/^\/api\/v1/, '');
    if (path.endsWith('/events')) {
      // A route here only holds the connection back.
      await routes[`GET ${path}`]?.({ method: 'GET', path, body: undefined });
      let mine: ReadableStreamDefaultController<Uint8Array>;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { streams.add(mine = controller); },
        cancel() { streams.delete(mine); },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    sent.push({ method, path, body });
    const answer = await routes[`${method} ${path}`]?.({ method, path, body });
    if (answer instanceof Response) return answer;
    const nothing = method === 'GET' ? [] : {};
    return new Response(JSON.stringify(answer === undefined ? nothing : answer), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return {
    sent,
    to: (method: string, path: string) => sent.filter((r) => r.method === method && r.path === path),
    /** Sends one live event of campaign 1 to every open stream. */
    live: (event: Record<string, unknown>) => act(async () => {
      const frame = new TextEncoder().encode(`data: ${JSON.stringify({ campaignId: 1, at: AT, ...event })}\n\n`);
      for (const stream of streams) stream.enqueue(frame);
    }),
    listening: () => streams.size > 0,
    /** Breaks the live connection. The page connects again by itself after about a second. */
    drop: () => act(async () => {
      for (const stream of streams) stream.close();
      streams.clear();
    }),
  };
}

/** Mounts a page as the app does, signed in with a role in campaign 1; `lentDm` when it is a temporary DM's. */
export function renderAs(role: Role | null, ui: ReactElement, path = '/', lentDm?: true) {
  const auth: AuthState = {
    me: Me.parse({
      user: { id: 1, username: 'robin', createdAt: AT, updatedAt: AT },
      memberships: role ? [{ campaignId: 1, role, characterId: null, lentDm }] : [],
      instance: { instanceId: 'test', dataGeneration: 0 },
    }),
    ready: true,
    connectionError: false,
    staleIdentity: false,
    lastSyncedAt: null,
    sessionExpired: false,
    isAdmin: false,
    roleIn: () => role,
    refresh: async () => {},
    logout: async () => {},
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={client}>
        <AuthContext.Provider value={auth}><AnnounceProvider>{ui}</AnnounceProvider></AuthContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}
