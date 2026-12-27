/** Opens the whole fight page against a stubbed server and a hand-driven live stream. */
import { Link, Route, Routes } from 'react-router-dom';
import { configure, screen } from '@testing-library/react';
import { Character, EncounterWithCombatants, type Role } from '@campfire/schema';
import RunSessionPage from '../../../src/features/encounters/RunSessionPage';
import { AnnounceProvider } from '../../../src/components/Announcer';
import { KeyboardCommandProvider } from '../../../src/components/KeyboardCommandProvider';
import { AsMember, campaign, combatant, refusal, renderInApp, stubServer, turnWorkspace, type Route as ServerRoute } from './fight';
import { liveStream } from './liveStream';

// The whole page takes longer to settle than one component does.
configure({ asyncUtilTimeout: 5_000 });

const SAVED_AT = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };

/** Aria belongs to user 2. */
export const aria = combatant({ id: 11, kind: 'character', characterId: 7, name: 'Aria', initiative: 12, hpCurrent: 20, hpMax: 20 });
export const goblin = combatant({ id: 101, name: 'Goblin', initiative: 18, hpCurrent: 7, hpMax: 7 });
export const orc = combatant({ id: 102, name: 'Orc', initiative: 5, hpCurrent: 15, hpMax: 15 });

/** Goblin, Aria, Orc in round 2; it is Aria's turn. */
export function fight(overrides: Record<string, unknown> = {}): EncounterWithCombatants {
  return EncounterWithCombatants.parse({
    id: 1,
    campaignId: 1,
    name: 'Ambush',
    status: 'running',
    round: 2,
    turnIndex: 1,
    turnVersion: 5,
    currentCombatantId: 11,
    combatants: [goblin, aria, orc],
    ...SAVED_AT,
    ...overrides,
  });
}

const sheet = Character.parse({ id: 7, campaignId: 1, name: 'Aria', ownerUserId: '2', ...SAVED_AT });

/** Who is signed in: the DM is user 1, Aria's player user 2. */
interface Who {
  role?: Role;
  userId?: number;
  /** The server did not answer who this is, so the page goes by what it knew before. */
  staleIdentity?: boolean;
}

interface Options {
  role?: Role;
  encounter?: EncounterWithCombatants;
  routes?: Record<string, ServerRoute>;
}

/** Opens fight 1 as the DM (user 1) or as Aria's player (user 2), with the live stream connected. */
export async function openFight({ role = 'dm', encounter = fight(), routes = {} }: Options = {}): Promise<{
  server: ReturnType<typeof stubServer>;
  view: ReturnType<typeof renderInApp>;
  /** Changes who is signed in, while the page stays open. */
  signIn: (who: Who) => void;
}> {
  const server = stubServer({
    'GET /campaigns': () => [campaign()],
    'GET /campaigns/1/characters': () => [sheet],
    'GET /campaigns/1/safety': () => ({ active: false }),
    'GET /campaigns/1/ai-dm': () => ({ enabled: false, mode: 'off' }),
    'GET /campaigns/1/comments': () => ({ items: [], total: 0, totalComments: 0, hasMore: false, nextCursor: null, limit: 20 }),
    'GET /encounters/1': () => encounter,
    'GET /encounters/1/turn': () => turnWorkspace({ isYourTurn: role !== 'dm' }),
    'GET /encounters/1/difficulty': () => refusal(404),
    'GET /encounters/1/aftermath': () => refusal(404),
    'PATCH /encounters/1': () => encounter,
    'POST /encounters/1/presence': () => ({ members: [] }),
    ...routes,
  });
  const pageFor = ({ role = 'dm', userId = role === 'player' ? 2 : 1, staleIdentity }: Who) => (
    <AnnounceProvider>
      <AsMember role={role} userId={userId} characterId={role === 'player' ? 7 : null} staleIdentity={staleIdentity}>
        <KeyboardCommandProvider campaignId={1}>
          <Link to="/c/1/encounters/2">Go to the other fight</Link>
          <Link to="/c/1/encounters/1">Back to the first fight</Link>
          <Link to="/c/2/encounters/3">Go to another campaign</Link>
          <Routes>
            <Route path="/c/:campaignId/encounters/:encounterId" element={<RunSessionPage />} />
            <Route path="*" element={null} />
          </Routes>
        </KeyboardCommandProvider>
      </AsMember>
    </AnnounceProvider>
  );
  const view = renderInApp(pageFor({ role }), '/c/1/encounters/1');
  await screen.findByTestId('encounter-lifecycle-checklist');
  await liveStream.status('connected');
  return { server, view, signIn: (who) => view.rerenderInApp(pageFor(who)) };
}
