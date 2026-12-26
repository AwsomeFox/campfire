/**
 * Jest globalSetup: gives each run one temp folder of its own and removes it when
 * the run ends. Test files and the server code they run make many folders under
 * os.tmpdir(); a failed or interrupted test does not remove its own, and they used
 * to stay on the disk.
 *
 * Only the folder made here is removed, never one of another run.
 */
const { spawnSync } = require('node:child_process');
const diagnosticsChannel = require('node:diagnostics_channel');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let runDir;

/** Ends the workers and what they started themselves, such as the server of oidc.e2e-spec. */
function killWithChildren(workers) {
  // A stopped worker cannot start another process while the list is read.
  for (const worker of workers) worker.kill('SIGSTOP');
  const list = String(spawnSync('ps', ['-A', '-o', 'pid=,ppid=']).stdout);
  const rows = Array.from(list.matchAll(/(\d+) +(\d+)/g), ([, pid, ppid]) => [Number(pid), Number(ppid)]);
  const pids = Array.from(workers, (worker) => worker.pid);
  // The list grows on the way, so children of children are found too.
  for (const parent of pids) {
    for (const [pid, ppid] of rows) if (ppid === parent) pids.push(pid);
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // It has ended by itself.
    }
  }
}

module.exports = async function useOwnTempFolder() {
  // Watch mode calls this before every run, in the same process.
  if (runDir) return;
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'campfire-server-tests-'));
  // Jest starts its workers after this, so they inherit it.
  process.env.TMPDIR = runDir;

  const workers = new Set();
  diagnosticsChannel.subscribe('child_process', ({ process: child }) => {
    workers.add(child);
    child.once('exit', () => workers.delete(child));
  });

  // 'exit' instead of globalTeardown, which `--bail` and signals skip.
  process.on('exit', () => {
    // After a normal run there are none left. An interrupted worker would go on
    // writing to the folder.
    if (workers.size > 0) killWithChildren(workers);
    fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5 });
  });
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
};
