'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

// Resolve tar the same way app-builder-lib does, not merely the root package.
const archiveEntry = require.resolve('app-builder-lib/out/targets/archive');
const requireFromBuilder = createRequire(archiveEntry);
const tar = requireFromBuilder('tar');
const { tar: buildArchive } = require(archiveEntry);

test('builder uses the patched scoped tar, which is excluded from production dependencies', () => {
  assert.equal(requireFromBuilder('tar/package.json').version, '8.2.3');
  const lock = require('../package-lock.json');
  const tarEntries = Object.entries(lock.packages).filter(([name]) =>
    name === 'node_modules/tar' || name.endsWith('/node_modules/tar'));
  assert.equal(tarEntries.length, 1);
  assert.equal(tarEntries[0][1].dev, true);
  assert.equal(tarEntries[0][1].version, '8.2.3');
});

test('existing Electron Builder file-create API creates a readable portable prefixed archive', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'obs-builder-tar-'));
  try {
    const source = path.join(dir, 'fixture');
    const extractDir = path.join(dir, 'extracted');
    const output = path.join(dir, 'archive-test.tar.gz');
    await fs.mkdir(source);
    await fs.mkdir(extractDir);
    const contents = Buffer.from('OBS Live Helper archive regression fixture\n');
    await fs.writeFile(path.join(source, 'example.txt'), contents);
    await buildArchive('normal', 'tar.gz', output, source, false, {
      getTempFile: async () => path.join(dir, 'fixture.tar'),
    });
    const paths = [];
    await tar.list({ file: output, onReadEntry: entry => paths.push(entry.path) });
    assert.ok(paths.includes('archive-test/example.txt'), paths.join(', '));
    await tar.extract({ file: output, cwd: extractDir });
    assert.deepEqual(await fs.readFile(path.join(extractDir, 'archive-test', 'example.txt')), contents);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
