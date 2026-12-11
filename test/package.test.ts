import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';

await test('package allowlist excludes private workflow files and includes declarations', async () => {
  const { stdout } = await promisify(execFile)('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: new URL('..', import.meta.url) });
  const result: unknown = JSON.parse(stdout);
  assert.ok(Array.isArray(result));
  const manifest: unknown = result[0];
  assert.ok(typeof manifest === 'object' && manifest !== null && 'files' in manifest && Array.isArray(manifest.files));
  const paths = manifest.files.map((entry: unknown) => {
    assert.ok(typeof entry === 'object' && entry !== null && 'path' in entry && typeof entry.path === 'string');
    return entry.path;
  });
  assert.ok(paths.includes('dist/index.js'));
  assert.ok(paths.includes('dist/index.d.ts'));
  assert.ok(paths.includes('dist/sqlite.js'));
  assert.ok(paths.includes('dist/sqlite.d.ts'));
  assert.ok(paths.includes('dist/postgres.d.ts'));
  assert.ok(paths.includes('migrations/001-approvals.sql'));
  assert.ok(paths.includes('migrations/002-rejections-and-executions.sql'));
  assert.ok(paths.includes('public/index.html'));
  for (const path of paths) {
    assert.ok(
      path === 'README.md' ||
        path === 'package.json' ||
        path.startsWith('migrations/') ||
        path.startsWith('dist/') ||
        path.startsWith('public/') ||
        path.startsWith('docs/architecture/'),
      path,
    );
    assert.ok(!path.includes('operations') && !path.includes('AGENTS.md') && !path.includes('.env'), path);
  }
});
