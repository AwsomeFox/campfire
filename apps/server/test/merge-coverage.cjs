'use strict';

/**
 * Joins the coverage of several `jest --shard` runs and checks the limits of
 * jest.unit.config.js on the joined result.
 *
 *   node test/merge-coverage.cjs <coverage-final.json>...
 *
 * Jest's own reporter does the work, so the reports and the limit check are
 * those of an unsplit `npm run test:cov`. Writes to `coverage/` in the current
 * directory.
 */
const fs = require('node:fs');
const path = require('node:path');
const { CoverageReporter } = require('@jest/reporters');
const { coverageReporters, coverageThreshold } = require('../jest.unit.config.js');

async function main(files) {
  if (files.length === 0) throw new Error('No coverage files given.');

  const reporter = new CoverageReporter(
    { coverageDirectory: path.resolve('coverage'), coverageReporters, coverageThreshold },
    {},
  );
  for (const file of files) {
    reporter.onTestResult({}, { coverage: JSON.parse(fs.readFileSync(file, 'utf8')) });
  }
  await reporter.onRunComplete([], {});

  const error = reporter.getLastError();
  if (error) throw error;
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
