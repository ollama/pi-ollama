import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {migrateLaunchModels} from '../src/launch-migration.ts';

test('Launch model metadata is backed up while manual models, overrides, auth, and defaults survive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-launch-migration-'));
  try {
    const manual = {id: 'manual', contextWindow: 8192, maxTokens: 512};
    const config = {providers: {
      ollama: {baseUrl: 'http://localhost:11434/v1', apiKey: 'fixture-key', models: [
        {id: 'generated', _launch: true, contextWindow: 262144}, manual,
      ], modelOverrides: {generated: {contextWindow: 32768}}},
      other: {baseUrl: 'http://localhost:1/v1', models: [{id: 'keep'}]},
    }};
    const original = JSON.stringify(config);
    const settings = JSON.stringify({defaultProvider: 'ollama', defaultModel: 'generated', packages: ['keep-package']});
    await writeFile(join(root, 'models.json'), original);
    await writeFile(join(root, 'settings.json'), settings);
    assert.equal(await migrateLaunchModels(root), true);
    const migrated = JSON.parse(await readFile(join(root, 'models.json'), 'utf8'));
    assert.deepEqual(migrated, {...config, providers: {...config.providers,
      ollama: {...config.providers.ollama, models: [manual]},
    }});
    assert.equal(await readFile(join(root, 'settings.json'), 'utf8'), settings);
    assert.equal(await readFile(join(root, 'models.json.pre-ollama-plugin.bak'), 'utf8'), original);
    assert.equal((await stat(join(root, 'models.json.pre-ollama-plugin.bak'))).mode & 0o777, 0o600);
    const once = await readFile(join(root, 'models.json'), 'utf8');
    assert.equal(await migrateLaunchModels(root), false);
    assert.equal(await readFile(join(root, 'models.json'), 'utf8'), once);
  } finally { await rm(root, {recursive: true, force: true}); }
});

test('regenerated Launch definitions are removed without overwriting the first backup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-launch-migration-'));
  try {
    const first = JSON.stringify({providers: {ollama: {models: [{id: 'first', _launch: true}]}}});
    await writeFile(join(root, 'models.json'), first);
    await migrateLaunchModels(root);
    await writeFile(join(root, 'models.json'), JSON.stringify({providers: {ollama: {models: [
      {id: 'second', _launch: true}, {id: 'manual', _launch: false},
    ]}}}));
    assert.equal(await migrateLaunchModels(root), true);
    assert.deepEqual(JSON.parse(await readFile(join(root, 'models.json'), 'utf8')).providers.ollama.models,
      [{id: 'manual', _launch: false}]);
    assert.equal(await readFile(join(root, 'models.json.pre-ollama-plugin.bak'), 'utf8'), first);
  } finally { await rm(root, {recursive: true, force: true}); }
});

test('absent, manual, malformed, and commented configuration stays untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-launch-migration-'));
  try {
    assert.equal(await migrateLaunchModels(root), false);
    for (const original of [
      '', '{unfinished', '// user comment\n{"providers":{}}',
      JSON.stringify({providers: {ollama: {models: [{id: 'manual', contextWindow: 65536}]}}}),
    ]) {
      await writeFile(join(root, 'models.json'), original);
      assert.equal(await migrateLaunchModels(root), false);
      assert.equal(await readFile(join(root, 'models.json'), 'utf8'), original);
    }
  } finally { await rm(root, {recursive: true, force: true}); }
});
