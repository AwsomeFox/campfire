import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(__dirname, '../merge-coverage.cjs');
const STATEMENTS = 10;

/** CI's `coverage` job relies on this script to fail when the joined result is too low (#2330). */
describe('merge-coverage.cjs', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'merge-coverage-'));
    writeFileSync(join(dir, 'source.ts'), 'run();\n'.repeat(STATEMENTS));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** One part's coverage: a file of ten statements, of which only `covered` ran. */
  function writePart(name: string, covered: number[]): string {
    const source = join(dir, 'source.ts');
    const ids = Array.from({ length: STATEMENTS }, (_, i) => i);
    const file = join(dir, name);
    writeFileSync(
      file,
      JSON.stringify({
        [source]: {
          path: source,
          statementMap: Object.fromEntries(
            ids.map((i) => [i, { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: 6 } }]),
          ),
          s: Object.fromEntries(ids.map((i) => [i, covered.includes(i) ? 1 : 0])),
          fnMap: {},
          f: {},
          branchMap: {},
          b: {},
        },
      }),
    );
    return file;
  }

  function merge(...files: string[]) {
    return spawnSync(process.execPath, [SCRIPT, ...files], { cwd: dir, encoding: 'utf8' });
  }

  it('checks the limits on the joined result, not on each part', () => {
    const first = writePart('1.json', [0, 1, 2]);
    const second = writePart('2.json', [3, 4, 5]);

    const joined = merge(first, second);
    expect(joined.stderr).toBe('');
    expect(joined.status).toBe(0);
    expect(joined.stdout).toMatch(/Statements\s*: 60% \( 6\/10 \)/);
    expect(existsSync(join(dir, 'coverage', 'lcov.info'))).toBe(true);
    const report = JSON.parse(readFileSync(join(dir, 'coverage', 'coverage-final.json'), 'utf8'));
    expect(Object.keys(report)).toEqual([join(dir, 'source.ts')]);

    const alone = merge(first);
    expect(alone.status).toBe(1);
    expect(alone.stderr).toContain('coverage threshold for statements (40%) not met: 30%');
  });

  it('fails when a part is missing or none is given', () => {
    const first = writePart('1.json', [0, 1, 2, 3, 4, 5]);

    expect(merge(first, join(dir, 'missing.json')).status).toBe(1);
    expect(merge().status).toBe(1);
  });
});
