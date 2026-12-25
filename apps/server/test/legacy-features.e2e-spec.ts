import request from 'supertest';
import { DB_HOLDER, type DbHolder } from '../src/db/db.module';
import { createTestAppNoDevAuth, closeTestApp, type TestAppContext } from './test-app';

/**
 * Issue #2321: packaged campaign modules and organized play are off by default, one setting
 * turns both on, and data of a feature keeps that one feature on.
 */
describe('campaign modules and organized play are off by default (e2e)', () => {
  let ctx: TestAppContext;
  let admin: ReturnType<typeof request.agent>;
  let campaignId: number;
  const originalSetting = process.env.LEGACY_FEATURES_ENABLED;

  const raw = () => ctx.app.get<DbHolder>(DB_HOLDER).raw;
  const venues = () => admin.get('/api/v1/organized-play/venues');
  const modules = () => admin.get(`/api/v1/campaigns/${campaignId}/modules`);

  beforeEach(async () => {
    delete process.env.LEGACY_FEATURES_ENABLED;
    ctx = await createTestAppNoDevAuth();
    admin = request.agent(ctx.app.getHttpServer());
    const setup = await admin.post('/api/v1/auth/setup').send({ username: 'legacy-admin', password: 'admin-password-1' });
    expect(setup.status).toBe(201);
    campaignId = (await admin.post('/api/v1/campaigns').send({ name: 'Home Game' }).expect(201)).body.id;
  });

  afterEach(async () => {
    if (originalSetting === undefined) delete process.env.LEGACY_FEATURES_ENABLED;
    else process.env.LEGACY_FEATURES_ENABLED = originalSetting;
    await closeTestApp(ctx);
  });

  it('refuses every group of routes and says how to turn them on', async () => {
    const organizedPlay = [await venues(), await admin.post(`/api/v1/campaigns/${campaignId}/series`).send({})];
    const campaignModules = [await modules(), await admin.post('/api/v1/module-updates/preview').send({})];
    for (const [name, responses] of [['organized play', organizedPlay], ['campaign modules', campaignModules]] as const) {
      for (const res of responses) {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('forbidden');
        expect(res.body.message).toContain(`This feature (${name}) is turned off`);
        expect(res.body.message).toContain('LEGACY_FEATURES_ENABLED=1');
      }
    }
    await request(ctx.app.getHttpServer()).get('/api/v1/organized-play/venues').expect(401);
  });

  it('leaves ordinary game nights alone, and they do not turn organized play on', async () => {
    const night = await admin
      .post(`/api/v1/campaigns/${campaignId}/schedule`)
      .send({ scheduledAt: '2099-05-05T18:00:00.000Z', timezone: 'Europe/Berlin', title: 'Night one' });
    expect(night.status).toBe(201);
    const url = `/api/v1/schedule/${night.body.id}`;
    await admin.patch(url).send({ scheduledAt: '2099-05-06T18:00:00.000Z' }).expect(200);
    await admin.delete(url).send({ reason: 'ill' }).expect(200);
    await admin.post(`${url}/restore`).send({}).expect(201);
    await admin.post(`${url}/duplicate`).send({}).expect(201);

    expect((await venues()).status).toBe(403);
  });

  it('the setting turns both on', async () => {
    process.env.LEGACY_FEATURES_ENABLED = '1';
    expect((await venues()).status).toBe(200);
    expect((await modules()).status).toBe(200);
  });

  it('data of one feature keeps only that feature on, without a restart', async () => {
    raw()
      .prepare(
        `INSERT INTO campaign_module_installs (campaign_id, module_id, name, version, installed_at, updated_at)
         VALUES (?, '3f7f0a4e-2b31-4c5b-9a4d-0d1e2f3a4b5c', 'The Sunken Keep', '1.0.0', '2026-01-01', '2026-01-01')`,
      )
      .run(campaignId);
    expect((await modules()).status).toBe(200);
    expect((await venues()).status).toBe(403);

    raw().exec('DELETE FROM campaign_module_installs');
    raw().exec("INSERT INTO play_venues (name, created_at, updated_at) VALUES ('Guild Hall', '2026-01-01', '2026-01-01')");
    expect((await modules()).status).toBe(403);
    expect((await venues()).status).toBe(200);
  });

  it('a booked game night keeps organized play on, and restoring it still checks for a clash', async () => {
    const book = async (title: string) => {
      const res = await admin
        .post(`/api/v1/campaigns/${campaignId}/schedule`)
        .send({ scheduledAt: '2099-05-05T18:00:00.000Z', title });
      expect(res.status).toBe(201);
      return res.body.id as number;
    };
    const first = await book('First');
    const second = await book('Second');
    const seat = (id: number) =>
      admin.post(`/api/v1/organized-play/occurrences/${id}/reassign`).send({ assignedDmUserId: '1' });

    process.env.LEGACY_FEATURES_ENABLED = '1';
    expect((await seat(first)).status).toBe(201);
    delete process.env.LEGACY_FEATURES_ENABLED;

    await admin.delete(`/api/v1/schedule/${first}`).send({}).expect(200);
    expect((await seat(second)).status).toBe(201);
    const clash = await admin.post(`/api/v1/schedule/${first}/restore`).send({});
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('SCHEDULE_CONFLICT');
  });
});
