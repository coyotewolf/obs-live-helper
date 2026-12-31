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

test('builder and production dependency resolve to the reviewed cross-spawn release and forward a normal argument', () => {
  const lock = require('../package-lock.json');
  const entries = Object.entries(lock.packages).filter(([name]) =>
    name === 'node_modules/cross-spawn' || name.endsWith('/node_modules/cross-spawn'));
  assert.equal(entries.length, 1);
  assert.equal(entries[0][1].version, '7.1.2');
  assert.notEqual(entries[0][1].dev, true);
  const requireFromBuilderUtil = createRequire(require.resolve('builder-util'));
  const requireFromExeca = createRequire(require.resolve('execa'));
  for (const load of [requireFromBuilderUtil, requireFromExeca]) {
    assert.equal(load('cross-spawn/package.json').version, '7.1.2');
    const result = load('cross-spawn').sync(process.execPath,
      ['-e', 'process.stdout.write(process.argv[1])', 'ordinary path with spaces'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'ordinary path with spaces');
  }
});

test('builder config loaders resolve patched YAML and scoped glob without changing their interfaces', async () => {
  const readConfig = require('read-config-file');
  const fromConfigReader = createRequire(require.resolve('read-config-file'));
  const fromTsConfig = createRequire(require.resolve('config-file-ts'));
  assert.equal(fromConfigReader('js-yaml/package.json').version, '4.3.3');
  assert.equal(fromTsConfig('glob/package.json').version, '15.0.14');
  const lock = require('../package-lock.json');
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (name.endsWith('/js-yaml') || name.endsWith('/config-file-ts/node_modules/glob')) assert.equal(entry.dev, true);
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'obs-builder-config-'));
  try {
    await fs.writeFile(path.join(dir, 'electron-builder.yml'), 'appId: com.obs-live-helper.test\nfiles:\n  - public/**/*\n');
    const config = await readConfig.getConfig({ packageKey: 'build', configFilename: 'electron-builder', projectDir: dir, packageMetadata: null });
    assert.deepEqual(config.result, { appId: 'com.obs-live-helper.test', files: ['public/**/*'] });
    // config-file-ts specifically calls glob.glob.sync(pattern). Keep that API working.
    await fs.writeFile(path.join(dir, 'fixture.ts'), 'export default { version: 1 };\n');
    const glob = fromTsConfig('glob');
    const pattern = path.join(dir, '*.ts').split(path.sep).join('/');
    assert.deepEqual(glob.glob.sync(pattern).map(file => path.basename(file)), ['fixture.ts']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
