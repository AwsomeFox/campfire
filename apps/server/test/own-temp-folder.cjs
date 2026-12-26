/**
 * Jest globalSetup: gives each run one temp folder of its own and removes it when
 * the run ends. Test files and the server code they run make many folders under
 * os.tmpdir(); a failed or interrupted test does not remove its own, and they used
 * to stay on the disk.
 *
 * Only the folder made here is removed, never one of another run.
 */
const diagnosticsChannel = require('node:diagnostics_channel');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let runDir;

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
    for (const worker of workers) worker.kill('SIGKILL');
    fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5 });
  });
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
};
