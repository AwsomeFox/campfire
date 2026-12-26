import type { Role } from '@campfire/schema';
import type { RequestUser } from '../src/common/user.types';
import { CharactersService } from '../src/modules/characters/characters.service';
import { FactionsService } from '../src/modules/factions/factions.service';
import { LocationsService } from '../src/modules/locations/locations.service';
import { NpcsService } from '../src/modules/npcs/npcs.service';
import { QuestsService } from '../src/modules/quests/quests.service';
import { SessionsService } from '../src/modules/sessions/sessions.service';
import { TimelineService } from '../src/modules/timeline/timeline.service';
import { CampaignsService } from '../src/modules/campaigns/campaigns.service';
import { closeTestApp, createTestApp, type TestAppContext } from './test-app';

/**
 * No service method may hand a player the DM's private text (issues #1489 and #1745).
 *
 * Every method below runs twice on the real app: once as the DM, who must get the text back
 * (otherwise the check proves nothing), and once as a player, who must not.
 *
 * `Cases<Service>` is worked out by the compiler from the service itself: it asks for one entry
 * per public method whose result can hold a `dmSecret`, so `npm run typecheck` fails until a new
 * method has a case here or is skipped by name. It cannot see into a result typed `any` or `unknown`.
 *
 * Skipped are the methods that hand a raw database row to other server code (`get…RowOrThrow`,
 * `findRowByName`, `assertCharacter…`). They are not answers to a person.
 */

/** True when `T` holds a `dmSecret`, also inside a list, a `Map` or a record, up to six levels deep. */
type HoldsSecret<T, Depth extends unknown[] = []> = Depth['length'] extends 6
  ? false
  : 0 extends 1 & T
    ? false
    : T extends Iterable<infer Item>
      ? HoldsSecret<Item, [...Depth, 0]>
      : T extends (...args: never[]) => unknown
        ? false
        : T extends object
          ? true extends { [K in keyof T]-?: K extends 'dmSecret' ? true : HoldsSecret<T[K], [...Depth, 0]> }[keyof T]
            ? true
            : false
          : false;

type MethodsWithSecret<Service> = {
  [K in keyof Service]: Service[K] extends (...args: never[]) => infer Result
    ? true extends HoldsSecret<Awaited<Result>>
      ? K
      : never
    : never;
}[keyof Service];

/** One call per method. A method with two ways to answer runs both and returns both. */
type Cases<Service, Skipped extends MethodsWithSecret<Service> = never> = Record<
  Exclude<MethodsWithSecret<Service>, Skipped>,
  (as: { user: RequestUser; role: Role }) => Promise<unknown>
>;

const SECRET = 'the-mayor-is-the-vampire';
const dm: RequestUser = { id: 'dev:secret-dm', name: 'secret-dm', serverRole: 'user', devRole: 'dm' };
const player: RequestUser = { id: 'dev:secret-player', name: 'secret-player', serverRole: 'user', devRole: 'player' };

let ctx: TestAppContext;
let campaignId: number;

beforeAll(async () => {
  ctx = await createTestApp();
});

beforeEach(async () => {
  // Every case gets its own campaign, so a list can only hold what the case itself made.
  campaignId = (await ctx.app.get(CampaignsService).create({ name: 'DM secrets' }, dm)).id;
});

afterAll(async () => {
  if (ctx) await closeTestApp(ctx);
});

const characters = () => ctx.app.get(CharactersService);
const locations = () => ctx.app.get(LocationsService);
const quests = () => ctx.app.get(QuestsService);
const npcs = () => ctx.app.get(NpcsService);
const factions = () => ctx.app.get(FactionsService);
const timeline = () => ctx.app.get(TimelineService);
const sessions = () => ctx.app.get(SessionsService);

const newCharacter = async () =>
  (
    await characters().create(
      campaignId,
      {
        name: 'Mira',
        ownerUserId: player.id,
        dmSecret: SECRET,
        rpCurrent: 1,
        rpMax: 1,
        spellSlots: { '1': { max: 2, used: 0 } },
        resources: { ki: { max: 2, used: 0, name: 'Ki' } },
      },
      dm,
      'dm',
    )
  ).id;
const newLocation = async () => (await locations().create(campaignId, { name: 'Crypt', status: 'explored', dmSecret: SECRET }, dm, 'dm')).id;
const newQuest = async () => (await quests().create(campaignId, { title: 'Find the mayor', hidden: false, dmSecret: SECRET }, dm, 'dm')).id;
const newFaction = async () => (await factions().create(campaignId, { name: 'Night Court', hidden: false, dmSecret: SECRET }, dm, 'dm')).id;
const newNpc = async (factionId?: number) =>
  (await npcs().create(campaignId, { name: 'Mayor', hidden: false, factionId, dmSecret: SECRET }, dm, 'dm')).id;
const newEvent = async () => (await timeline().createEvent(campaignId, { title: 'The feast', hidden: false, dmSecret: SECRET }, dm, 'dm')).id;
const newSession = async () => (await sessions().create(campaignId, { recap: 'We met the mayor.', dmSecret: SECRET }, dm, 'dm')).id;

// `importFromDdb` is skipped too: it returns what `create` returns, and an imported character has no
// DM text yet, so there is nothing that could get out.
const characterCases: Cases<
  CharactersService,
  'importFromDdb' | 'getRowOrThrow' | 'assertCharacterReadable' | 'assertCharacterWritable'
> = {
  listForCampaign: async ({ user, role }) => {
    await newCharacter();
    return characters().listForCampaign(campaignId, user, role);
  },
  listForExport: async ({ role }) => {
    await newCharacter();
    return characters().listForExport(campaignId, role);
  },
  getOrThrow: async ({ user, role }) => characters().getOrThrow(await newCharacter(), user, role),
  create: ({ user, role }) => characters().create(campaignId, { name: 'Mira', dmSecret: SECRET }, user, role),
  update: async ({ user, role }) => characters().update(await newCharacter(), { background: 'Sailor' }, user, role),
  restore: async ({ user, role }) => {
    const id = await newCharacter();
    await characters().remove(id, dm, 'dm');
    return characters().restore(id, user, role);
  },
  patchHp: async ({ user, role }) => characters().patchHp(await newCharacter(), { set: 3 }, user, role),
  rest: async ({ user, role }) => [
    await characters().rest(await newCharacter(), 'long', user, role),
    await characters().rest(await newCharacter(), 'stamina', user, role),
  ],
  patchXp: async ({ user, role }) => characters().patchXp(await newCharacter(), { delta: 10 }, user, role),
  awardXp: async ({ user, role }) =>
    characters().awardXp(campaignId, { amount: 10, includeNonActive: true, characterIds: [await newCharacter()] }, user, role),
  levelUp: async ({ user, role }) => characters().levelUp(await newCharacter(), {}, user, role),
  patchConditions: async ({ user, role }) => characters().patchConditions(await newCharacter(), { add: ['Prone'] }, user, role),
  adjustConditionLevel: async ({ user, role }) =>
    characters().adjustConditionLevel(await newCharacter(), { name: 'Exhaustion', delta: 1 }, user, role),
  patchSpellSlots: async ({ user, role }) => characters().patchSpellSlots(await newCharacter(), { level: 1, delta: 1 }, user, role),
  adjustResource: async ({ user, role }) => characters().adjustResource(await newCharacter(), { key: 'ki', delta: 1 }, user, role),
  restCharacter: async ({ user, role }) => characters().restCharacter(await newCharacter(), 'long-rest', user, role),
};

const locationCases: Cases<LocationsService, 'getRowOrThrow' | 'findRowByName'> = {
  listForCampaign: async ({ role }) => {
    await newLocation();
    return locations().listForCampaign(campaignId, role);
  },
  getOrThrow: async ({ role }) => locations().getOrThrow(await newLocation(), role),
  create: ({ user, role }) => locations().create(campaignId, { name: 'Crypt', dmSecret: SECRET }, user, role),
  update: async ({ user, role }) => locations().update(await newLocation(), { body: 'Cold.' }, user, role),
  restore: async ({ user, role }) => {
    const id = await newLocation();
    await locations().remove(id, dm, 'dm');
    return locations().restore(id, user, role);
  },
  discover: async ({ user, role }) => locations().discover(await newLocation(), 'current', user, role),
};

const questCases: Cases<QuestsService, 'getRowOrThrow'> = {
  listForCampaign: async ({ role }) => {
    await newQuest();
    return quests().listForCampaign(campaignId, role);
  },
  listForCampaignByStatus: async ({ role }) => {
    await newQuest();
    return quests().listForCampaignByStatus(campaignId, undefined, role);
  },
  listForCampaignWithObjectives: async ({ role }) => {
    await newQuest();
    return quests().listForCampaignWithObjectives(campaignId, role);
  },
  listForCampaignByStatusWithProgress: async ({ role }) => {
    await newQuest();
    return quests().listForCampaignByStatusWithProgress(campaignId, undefined, role);
  },
  changesSince: async ({ role }) => {
    await newQuest();
    return quests().changesSince(campaignId, '2000-01-01', role);
  },
  getOrThrow: async ({ role }) => quests().getOrThrow(await newQuest(), role),
  getWithObjectivesOrThrow: async ({ role }) => quests().getWithObjectivesOrThrow(await newQuest(), role),
  create: ({ user, role }) => quests().create(campaignId, { title: 'Find the mayor', dmSecret: SECRET }, user, role),
  update: async ({ user, role }) => quests().update(await newQuest(), { body: 'Ask around.' }, user, role),
  restore: async ({ user, role }) => {
    const id = await newQuest();
    await quests().remove(id, dm, 'dm');
    return quests().restore(id, user, role);
  },
  setStatus: async ({ user, role }) => quests().setStatus(await newQuest(), { status: 'completed' }, user, role),
};

const npcCases: Cases<NpcsService, 'getRowOrThrow' | 'findRowByName'> = {
  listForCampaign: async ({ role }) => {
    await newNpc();
    return npcs().listForCampaign(campaignId, role);
  },
  listForFaction: async ({ role }) => {
    const factionId = await newFaction();
    await newNpc(factionId);
    return npcs().listForFaction(factionId, role);
  },
  getOrThrow: async ({ role }) => npcs().getOrThrow(await newNpc(), role),
  create: ({ user, role }) => npcs().create(campaignId, { name: 'Mayor', dmSecret: SECRET }, user, role),
  update: async ({ user, role }) => npcs().update(await newNpc(), { body: 'Pale.' }, user, role),
  restore: async ({ user, role }) => {
    const id = await newNpc();
    await npcs().remove(id, dm, 'dm');
    return npcs().restore(id, user, role);
  },
};

const factionCases: Cases<FactionsService, 'getRowOrThrow' | 'findRowByName'> = {
  listForCampaign: async ({ role }) => {
    await newFaction();
    return factions().listForCampaign(campaignId, role);
  },
  getOrThrow: async ({ role }) => factions().getOrThrow(await newFaction(), role),
  getWithMembersOrThrow: async ({ role }) => {
    const id = await newFaction();
    await newNpc(id);
    return factions().getWithMembersOrThrow(id, role);
  },
  create: ({ user, role }) => factions().create(campaignId, { name: 'Night Court', dmSecret: SECRET }, user, role),
  update: async ({ user, role }) => factions().update(await newFaction(), { goals: 'Rule.' }, user, role),
  adjustReputation: async ({ user, role }) => factions().adjustReputation(await newFaction(), { delta: 1 }, user, role),
  restore: async ({ user, role }) => {
    const id = await newFaction();
    await factions().remove(id, dm, 'dm');
    return factions().restore(id, user, role);
  },
};

const timelineCases: Cases<TimelineService, 'getEventRowOrThrow'> = {
  listEventsPage: async ({ role }) => {
    await newEvent();
    return timeline().listEventsPage(campaignId, role);
  },
  listEvents: async ({ role }) => {
    await newEvent();
    return timeline().listEvents(campaignId, role);
  },
  getEventOrThrow: async ({ role }) => timeline().getEventOrThrow(await newEvent(), role),
  createEvent: ({ user, role }) => timeline().createEvent(campaignId, { title: 'The feast', dmSecret: SECRET }, user, role),
  updateEvent: async ({ user, role }) => timeline().updateEvent(await newEvent(), { body: 'Red wine.' }, user, role),
  restoreEvent: async ({ user, role }) => {
    const id = await newEvent();
    await timeline().removeEvent(id, dm, 'dm');
    return timeline().restoreEvent(id, user, role);
  },
};

const sessionCases: Cases<SessionsService, 'getRowOrThrow'> = {
  listForCampaign: async ({ role }) => {
    await newSession();
    return sessions().listForCampaign(campaignId, role);
  },
  listPageForCampaign: async ({ role }) => {
    await newSession();
    return sessions().listPageForCampaign(campaignId, role);
  },
  listRecapsForCampaign: async ({ role }) => {
    await newSession();
    return sessions().listRecapsForCampaign(campaignId, role);
  },
  searchForCampaign: async ({ role }) => {
    await newSession();
    return sessions().searchForCampaign(campaignId, role, 'mayor', 10);
  },
  getOrThrow: async ({ role }) => sessions().getOrThrow(await newSession(), role),
  // The second call repeats the first, which returns the stored session by its own path. Each
  // role needs its own text, or the player's first call would already repeat the DM's.
  create: async ({ user, role }) => {
    const input = { recap: `Told by the ${role}.`, dmSecret: SECRET };
    const first = await sessions().create(campaignId, input, user, role);
    const repeated = await sessions().create(campaignId, input, user, role);
    expect(repeated.id).toBe(first.id);
    return [first, repeated];
  },
  update: async ({ user, role }) => sessions().update(await newSession(), { title: 'Dinner' }, user, role),
  restore: async ({ user, role }) => {
    const id = await newSession();
    await sessions().remove(id, dm, 'dm');
    return sessions().restore(id, user, role);
  },
};

/** The `dmSecret` of everything in an answer, however deep it sits. */
function secretsIn(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(secretsIn);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, inner]) => (key === 'dmSecret' ? [inner] : secretsIn(inner)));
}

describe.each([
  ['CharactersService', characterCases],
  ['LocationsService', locationCases],
  ['QuestsService', questCases],
  ['NpcsService', npcCases],
  ['FactionsService', factionCases],
  ['TimelineService', timelineCases],
  ['SessionsService', sessionCases],
])('%s keeps the DM’s private text from players', (_service, cases) => {
  it.each(Object.entries(cases))('%s', async (_method, call) => {
    const forDm = secretsIn(await call({ user: dm, role: 'dm' }));
    expect(forDm.length).toBeGreaterThan(0);
    expect(forDm.every((secret) => secret === SECRET)).toBe(true);

    const answer = await call({ user: player, role: 'player' });
    // Something did come back, and nothing in it holds the text, under any name.
    expect(secretsIn(answer).length).toBeGreaterThan(0);
    expect(JSON.stringify(answer)).not.toContain(SECRET);
  });
});
