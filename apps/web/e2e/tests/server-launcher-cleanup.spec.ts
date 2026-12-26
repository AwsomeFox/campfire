import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readdirSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import config from '../../playwright.config';
import firstRunConfig from '../../playwright.first-run.config';
import subpathConfig from '../../playwright.subpath.config';

const launcher = resolve(__dirname, '../server.mjs');

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`the test server removes its own data folder, and no other, on ${signal}`, async () => {
    const tmp = test.info().outputPath('tmp');
    mkdirSync(join(tmp, 'campfire-e2e-other1'), { recursive: true });
    const port = await freePort();
    const server = spawn(process.execPath, [launcher], {
      stdio: 'ignore',
      env: { ...process.env, TMPDIR: tmp, CAMPFIRE_E2E_PORT: String(port) },
    });
    const ended = once(server, 'exit');
    try {
      await expect
        .poll(() => fetch(`http://127.0.0.1:${port}/healthz`).then((res) => res.status, () => 0), { timeout: 20_000 })
        .toBe(200);
      expect(readdirSync(tmp)).toHaveLength(2);
    } finally {
      server.kill(signal);
      await ended;
    }
    expect(readdirSync(tmp)).toEqual(['campfire-e2e-other1']);
    // The server itself has ended too, not only its launcher.
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });
}

test('Playwright gives the test servers time to remove their data folder', () => {
  for (const { webServer } of [config, firstRunConfig, subpathConfig]) {
    expect(webServer).toMatchObject({ gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 } });
  }
});
