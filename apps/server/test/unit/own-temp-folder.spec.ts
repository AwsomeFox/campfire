import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * `test/own-temp-folder.cjs` is Jest's globalSetup. It is run here in a process of
 * its own, which stands for one Jest run with one busy worker. That worker has
 * started a busy process itself, as oidc.e2e-spec starts a server.
 */
const BUSY = `
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const work = () => {
    fs.mkdirSync(path.join(os.tmpdir(), 'campfire-test-1', 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(os.tmpdir(), 'campfire-test-1', 'uploads', 'file'), 'x');
  };
  work();
  setInterval(work, 5);
  // Never outlive a failed test here.
  setTimeout(() => process.exit(), 5000);
  process.send([process.pid]);
`;
const WORKER = `
  const server = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(BUSY)}], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  setTimeout(() => process.exit(), 5000);
  server.once('message', ([pid]) => process.send([process.pid, pid]));
`;
const RUN = `
  require(${JSON.stringify(path.resolve(__dirname, '../own-temp-folder.cjs'))})().then(() => {
    const worker = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(WORKER)}], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    worker.once('message', (pids) => process.send(pids));
    process.once('message', (code) => process.exit(code));
  });
`;

describe('temp folder of a test run', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'campfire-own-temp-'));
    fs.mkdirSync(path.join(tmp, 'campfire-server-tests-other1'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

  it.each([
    ['ends well', 0],
    ['ends with a failed test', 1],
    ['gets SIGTERM', 'SIGTERM'],
    ['gets SIGINT', 'SIGINT'],
  ] as const)('is removed when the run %s, and no other folder is', async (_name, end) => {
    const run = spawn(process.execPath, ['-e', RUN], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, TMPDIR: tmp },
    });
    const ended = once(run, 'exit');
    const [pids] = (await once(run, 'message')) as [number[]];
    expect(pids).toHaveLength(2);
    expect(fs.readdirSync(tmp)).toHaveLength(2);

    if (typeof end === 'number') run.send(end);
    else run.kill(end);
    const [code] = await ended;

    expect(code).toBe({ SIGTERM: 143, SIGINT: 130 }[end as string] ?? end);
    // A process that is still at work would make the folder again.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.readdirSync(tmp)).toEqual(['campfire-server-tests-other1']);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
  });
});
