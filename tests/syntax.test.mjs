// Regression guard: every browser/runtime module must at least parse as an ES module.
// (The unit tests import only some modules, so a syntax error elsewhere left the UI blank
// while `npm test` stayed green. `node --check` on a typeless .js file is too lenient, so
// parse each file explicitly as a module.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = execFileSync('git', ['-C', root, 'ls-files', '*.js', '*.mjs'], { encoding: 'utf8' })
  .split('\n').filter(Boolean).filter(f => !f.startsWith('node_modules/'));

test('every tracked JS file parses as an ES module', () => {
  const bad = [];
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: readFileSync(join(root, f)), encoding: 'utf8' });
    if (r.status !== 0) bad.push(`${f}: ${(r.stderr.match(/SyntaxError: .*/) || ['parse error'])[0]}`);
  }
  assert.deepEqual(bad, []);
});
