import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {migrateLaunchModels} from '../src/launch-migration.ts';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {Catalog} from '../src/catalog.ts';
import {ollamaProvider} from '../src/provider.ts';

test('Launch metadata is backed up and only the managed untagged default is updated', async () => {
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
    const settings = {defaultProvider: 'ollama', defaultModel: 'generated', packages: ['keep-package'],
      theme: 'light', enabledModels: ['other/*', 'ollama/*']};
    const auth = {ollama: {type: 'api_key', key: 'fixture-cloud-key'}, other: {type: 'api_key', key: 'fixture-other-key'}};
    await writeFile(join(root, 'models.json'), original);
    await writeFile(join(root, 'settings.json'), JSON.stringify(settings));
    await writeFile(join(root, 'auth.json'), JSON.stringify(auth), {mode: 0o600});
    const migration = await migrateLaunchModels(root);
    assert.equal(migration.catalogChanged, true);
    assert.deepEqual(migration.defaultModel, {previous: 'generated', current: 'generated:latest'});
    const migrated = JSON.parse(await readFile(join(root, 'models.json'), 'utf8'));
    const expected = structuredClone(config) as any;
    delete expected.providers.ollama.baseUrl;
    expected.providers.ollama.models = [{...manual, baseUrl: config.providers.ollama.baseUrl}];
    assert.deepEqual(migrated, expected);
    assert.deepEqual(JSON.parse(await readFile(join(root, 'auth.json'), 'utf8')), {...auth,
      ollama: {...auth.ollama, env: {OLLAMA_HOST: 'http://localhost:11434'}},
    });
    assert.deepEqual(JSON.parse(await readFile(join(root, 'settings.json'), 'utf8')), {...settings, defaultModel: 'generated:latest'});
    assert.equal(await readFile(join(root, 'models.json.pre-ollama-plugin.bak'), 'utf8'), original);
    // Windows uses ACLs rather than POSIX file permissions.
    if (process.platform !== 'win32') assert.equal((await stat(join(root, 'models.json.pre-ollama-plugin.bak'))).mode & 0o777, 0o600);
    assert.equal(await readFile(join(root, 'models.json.pre-ollama-cloud.bak'), 'utf8'), original);
    const once = await readFile(join(root, 'models.json'), 'utf8');
    assert.equal((await migrateLaunchModels(root)).catalogChanged, false);
    assert.equal(await readFile(join(root, 'models.json'), 'utf8'), once);
  } finally { await rm(root, {recursive: true, force: true}); }
});

test('a backup recovers a retired Launch default and respects manual IDs', async t => {
  for (const {name, manual, savedId, expectedId} of [
    {name: 'removed provider', manual: false, savedId: 'bravo', expectedId: 'bravo:latest'},
    {name: 'manual ID wins', manual: true, savedId: 'bravo', expectedId: 'bravo'},
    {name: 'unmarked backup entry', manual: false, savedId: 'other-manual', expectedId: 'other-manual'},
  ]) await t.test(name, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-launch-backup-'));
    try {
      const models = JSON.stringify({providers: manual ? {ollama: {models: [{id: 'bravo'}]}} : {}});
      const backup = JSON.stringify({providers: {ollama: {models: [{id: 'bravo', _launch: true},
        {id: 'tagged:latest', _launch: true}, {id: 'other-manual'}]}}});
      const defaults = {defaultProvider: 'ollama', defaultModel: savedId, theme: 'light',
        packages: ['keep-package'], enabledModels: ['other/*', 'ollama/*']};
      const modelsPath = join(root, 'models.json');
      const backupPath = `${modelsPath}.pre-ollama-plugin.bak`;
      const settingsPath = join(root, 'settings.json');
      await writeFile(modelsPath, models);
      await writeFile(backupPath, backup);
      await writeFile(settingsPath, JSON.stringify(defaults));
      const result = await migrateLaunchModels(root);
      assert.equal(result.catalogChanged, false);
      assert.deepEqual([...result.managedAliases], manual ? [] : ['bravo']);
      if (savedId === expectedId) {
        assert.equal(result.defaultModel, undefined);
        assert.equal(await readFile(settingsPath, 'utf8'), JSON.stringify(defaults));
      } else {
        assert.deepEqual(result.defaultModel, {previous: savedId, current: expectedId});
        assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), {...defaults, defaultModel: expectedId});
      }
      assert.equal(await readFile(modelsPath, 'utf8'), models);
      assert.equal(await readFile(backupPath, 'utf8'), backup);
      const saved = await readFile(settingsPath, 'utf8');
      assert.equal((await migrateLaunchModels(root)).defaultModel, undefined);
      assert.equal(await readFile(settingsPath, 'utf8'), saved);
    } finally { await rm(root, {recursive: true, force: true}); }
  });
});

test('fresh and previously migrated Launch defaults no longer override Cloud URLs or credentials', async () => {
  for (const alreadyMigrated of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), 'pi-launch-cloud-'));
    try {
      const original = JSON.stringify({providers: {ollama: {
        baseUrl: 'http://server.example.test:11434/prefix/v1', api: 'openai-completions', apiKey: 'ollama',
        models: [{id: 'generated', _launch: true}],
      }}});
      let before = original;
      if (alreadyMigrated) {
        await writeFile(join(root, 'models.json.pre-ollama-plugin.bak'), original, {mode: 0o600});
        const config = JSON.parse(original);
        config.providers.ollama.models = [];
        before = JSON.stringify(config);
      }
      await writeFile(join(root, 'models.json'), before);
      await writeFile(join(root, 'auth.json'), JSON.stringify({ollama: {type: 'api_key', key: 'fixture-cloud-key'}}), {mode: 0o600});
      assert.equal((await migrateLaunchModels(root)).catalogChanged, true);
      assert.deepEqual(JSON.parse(await readFile(join(root, 'models.json'), 'utf8')), {providers: {}});
      const host = JSON.parse(await readFile(join(root, 'auth.json'), 'utf8')).ollama.env.OLLAMA_HOST;
      assert.equal(host, 'http://server.example.test:11434/prefix');
      const cloud = new Catalog('https://ollama.com', async input => new URL(String(input)).pathname === '/api/tags'
        ? Response.json({models: [{name: 'fixture-cloud', digest: 'a'}]})
        : Response.json({capabilities: ['completion'], model_info: {'fixture.context_length': 65536}}), true);
      await cloud.refresh();
      const runtime = await ModelRuntime.create({authPath: join(root, 'auth.json'), modelsPath: join(root, 'models.json'), refreshOnCreate: false});
      runtime.registerNativeProvider(ollamaProvider(new Catalog(host), cloud, () => false));
      assert.equal(runtime.getModel('ollama', 'cloud/fixture-cloud')?.baseUrl, 'https://ollama.com/v1');
      assert.equal((await runtime.getAuth('ollama'))?.auth.apiKey, 'fixture-cloud-key');
      assert.equal(runtime.getError(), undefined);
      assert.equal(await readFile(join(root, 'models.json.pre-ollama-plugin.bak'), 'utf8'), original);
      assert.equal(await readFile(join(root, 'models.json.pre-ollama-cloud.bak'), 'utf8'), before);
      if (process.platform !== 'win32') assert.equal((await stat(join(root, 'models.json.pre-ollama-cloud.bak'))).mode & 0o777, 0o600);
      assert.equal((await migrateLaunchModels(root)).catalogChanged, false);
    } finally { await rm(root, {recursive: true, force: true, maxRetries: 3}); }
  }
});

test('manual endpoints and explicit model addresses survive even with an old Launch backup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-launch-manual-'));
  try {
    const old = {providers: {ollama: {baseUrl: 'http://old.example.test/v1', apiKey: 'ollama',
      models: [{id: 'generated', _launch: true}]}}};
    await writeFile(join(root, 'models.json.pre-ollama-plugin.bak'), JSON.stringify(old));
    const manual = JSON.stringify({providers: {ollama: {baseUrl: 'http://changed.example.test/v1', apiKey: 'fixture-custom-key',
      models: [{id: 'manual', baseUrl: 'http://explicit.example.test/v1'}]}}});
    await writeFile(join(root, 'models.json'), manual);
    assert.equal((await migrateLaunchModels(root)).catalogChanged, false);
    assert.equal(await readFile(join(root, 'models.json'), 'utf8'), manual);
    const generated = JSON.parse(manual);
    generated.providers.ollama.models.push({id: 'generated', _launch: true});
    await writeFile(join(root, 'models.json'), JSON.stringify(generated));
    const settings = JSON.stringify({defaultProvider: 'ollama', defaultModel: 'manual', theme: 'light'});
    await writeFile(join(root, 'settings.json'), settings);
    assert.equal((await migrateLaunchModels(root)).catalogChanged, true);
    assert.equal(await readFile(join(root, 'settings.json'), 'utf8'), settings);
    const kept = JSON.parse(await readFile(join(root, 'models.json'), 'utf8')).providers.ollama;
    assert.equal(kept.models[0].baseUrl, 'http://explicit.example.test/v1');
    assert.equal(kept.apiKey, 'fixture-custom-key');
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
    assert.equal((await migrateLaunchModels(root)).catalogChanged, true);
    assert.deepEqual(JSON.parse(await readFile(join(root, 'models.json'), 'utf8')).providers.ollama.models,
      [{id: 'manual', _launch: false}]);
    assert.equal(await readFile(join(root, 'models.json.pre-ollama-plugin.bak'), 'utf8'), first);
  } finally { await rm(root, {recursive: true, force: true}); }
});

test('absent, manual, malformed, and commented configuration stays untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-launch-migration-'));
  try {
    assert.equal((await migrateLaunchModels(root)).catalogChanged, false);
    for (const original of [
      '', '{unfinished', '// user comment\n{"providers":{}}',
      JSON.stringify({providers: {ollama: {models: [{id: 'manual', contextWindow: 65536}]}}}),
    ]) {
      await writeFile(join(root, 'models.json'), original);
      assert.equal((await migrateLaunchModels(root)).catalogChanged, false);
      assert.equal(await readFile(join(root, 'models.json'), 'utf8'), original);
    }
  } finally { await rm(root, {recursive: true, force: true}); }
});
