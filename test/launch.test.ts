import assert from 'node:assert/strict';
import test from 'node:test';
import {copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import type {ExtensionAPI, ExtensionContext, ScopedModel} from '@earendil-works/pi-coding-agent';
import {ModelRuntime, SettingsManager} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore, InMemoryModelsStore} from '@earendil-works/pi-ai';
import {launchDefaultSetup, requestedModel, wantsCloudMetadata} from '../src/launch.ts';
import {saveDefaultModel} from '../src/default-model.ts';

async function saveModel(model: string, agentDir: string, cwd = process.cwd()) {
  const settings = SettingsManager.create(cwd, agentDir, {projectTrusted: false});
  const models = await ModelRuntime.create({modelsPath: join(agentDir, 'models.json'),
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), refreshOnCreate: false});
  return saveDefaultModel(model, {settings, models});
}

test('the save-default entry imports from a checkout without dependencies or Pi loader aliases', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-default-entry-'));
  try {
    const entry = join(root, 'entry.mjs');
    await copyFile(new URL('../src/default-model.js', import.meta.url), entry);
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval',
      'const api = await import(process.argv[1]); if (typeof api.saveDefaultModel !== "function") process.exit(1);',
      pathToFileURL(entry).href], {cwd: root, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('saving a personal default resolves local IDs offline and preserves other profile and project settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-save-default-'));
  const agentDir = join(root, 'custom profile');
  const cwd = join(root, 'project');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Saving a default must not use the network'); };
  const unrelated = {theme: 'light', packages: [{source: '/custom/plugin', extensions: []}],
    extensions: ['-/custom/plugin/index.ts'], retry: {enabled: false}, customSetting: {keep: true}};
  const models = JSON.stringify({providers: {ollama: {api: 'openai-completions', baseUrl: 'http://localhost:11434/v1',
    apiKey: '!never-run-this-command', models: [{id: 'team/custom'}]}}});
  const auth = '{"ollama":{"type":"api_key","key":"keep"}}';
  try {
    await mkdir(agentDir);
    await mkdir(join(cwd, '.pi'), {recursive: true});
    await writeFile(join(cwd, '.pi', 'settings.json'), '{invalid-project-settings');
    await writeFile(join(agentDir, 'models.json'), models);
    await writeFile(join(agentDir, 'auth.json'), auth);
    for (const [model, expected, enabledModels] of [
      ['qwen3', 'qwen3:latest', ['other/keep']],
      ['registry.example:5000/team/qwen', 'registry.example:5000/team/qwen:latest', ['other/keep']],
      ['team/qwen:custom', 'team/qwen:custom', []],
      ['team/custom', 'team/custom', ['ollama/team/custom']],
      ['cloud/kimi-k2:cloud', 'cloud/kimi-k2:cloud', ['other/keep']],
    ] as const) {
      await writeFile(join(agentDir, 'settings.json'), JSON.stringify({...unrelated, defaultProvider: 'other', defaultModel: 'previous', enabledModels}));
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.equal(await saveModel(model, agentDir, cwd), expected);
        const scope = enabledModels.length && !enabledModels.some(pattern => pattern === `ollama/${expected}`)
          ? [...enabledModels, `ollama/${expected}`] : enabledModels;
        assert.deepEqual(JSON.parse(await readFile(join(agentDir, 'settings.json'), 'utf8')),
          {...unrelated, defaultProvider: 'ollama', defaultModel: expected, enabledModels: scope});
      }
    }
    assert.equal(await readFile(join(agentDir, 'models.json'), 'utf8'), models);
    assert.equal(await readFile(join(agentDir, 'auth.json'), 'utf8'), auth);
    assert.equal(await readFile(join(cwd, '.pi', 'settings.json'), 'utf8'), '{invalid-project-settings');
    assert.deepEqual((await readdir(agentDir)).sort(), ['auth.json', 'models.json', 'settings.json']);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, {recursive: true, force: true});
  }
});

test('saving a default rejects malformed personal settings without rewriting them', async () => {
  const agentDir = await mkdtemp(join(tmpdir(), 'pi-invalid-default-'));
  const path = join(agentDir, 'settings.json');
  try {
    for (const original of ['{unfinished', 'null', '[]', '{"enabledModels":"ollama/*"}', '{"enabledModels":[1]}']) {
      await writeFile(path, original);
      await assert.rejects(saveModel('qwen3:latest', agentDir), /Could not save Pi/);
      assert.equal(await readFile(path, 'utf8'), original);
    }
    await writeFile(path, '{}');
    await assert.rejects(saveModel('', agentDir), /model ID is required/);
    await writeFile(join(agentDir, 'models.json'), '{unfinished');
    await assert.rejects(saveModel('custom', agentDir), /Failed to parse models.json/);
    assert.equal(await readFile(path, 'utf8'), '{}', 'An unreadable custom catalog must not turn an exact ID into shorthand');
  } finally {
    await rm(agentDir, {recursive: true, force: true});
  }
});

test('explicit model arguments retain their order and only direct Cloud requests need public Cloud metadata', () => {
  assert.equal(requestedModel(['--model', 'ollama/local:latest', '--model=ollama/cloud/fixture']), 'ollama/cloud/fixture');
  assert.equal(wantsCloudMetadata(['--model', 'ollama/cloud/fixture']), true);
  assert.equal(wantsCloudMetadata(['--provider', 'ollama', '--model=cloud/fixture']), true);
  assert.equal(wantsCloudMetadata(['--model', 'other/cloud/model']), false);
  assert.equal(wantsCloudMetadata(['--model', 'ollama/local:latest']), false);
  assert.equal(requestedModel(['-m', 'ollama/local:latest', '--', '--model', 'ignored']), 'ollama/local:latest');
});

test('first Launch saves one choice in Pi; defaults, explicit arguments and ordinary Pi stay unchanged', async t => {
  for (const scenario of ['first choice', 'ordinary', 'existing default', '--model', '-m', '--model=', 'resumed conversation',
    'native save', 'another process', 'unrelated edit', 'scoped models', 'empty scoped models', 'scoped wildcard', 'scoped thinking', 'invalid settings']) {
    await t.test(scenario, async () => {
      const root = await mkdtemp(join(tmpdir(), 'pi-default-'));
      const beforeAgent = process.env.PI_CODING_AGENT_DIR;
      const beforeRequest = process.env.OLLAMA_LAUNCH_PI;
      process.env.PI_CODING_AGENT_DIR = root;
      process.env.OLLAMA_LAUNCH_PI = scenario === 'ordinary' ? '0' : '1';
      const original: Record<string, unknown> = {theme: 'light', packages: ['existing'], retry: {enabled: false},
        ...(scenario === 'existing default' ? {defaultProvider: 'other', defaultModel: 'keep'} : {}),
        ...(['scoped models', 'empty scoped models'].includes(scenario) ? {enabledModels: ['other/keep']} : {}),
        ...(scenario === 'scoped wildcard' ? {enabledModels: ['ollama/*']} : {}),
        ...(scenario === 'scoped thinking' ? {enabledModels: ['ollama/resolved:cloud:high']} : {})};
      let live = {...original};
      let sessionReady = false;
      const path = join(root, 'settings.json');
      await writeFile(path, JSON.stringify(original));
      const pi = {getSettings: () => { assert.ok(sessionReady, 'Pi actions are unavailable during extension loading'); return {...live}; }} as unknown as ExtensionAPI;
      const branch = [{type: 'model_change', id: 'startup', provider: 'ollama', modelId: 'resolved:cloud'}];
      const ctx = {mode: 'tui', model: {provider: 'ollama', id: 'resolved:cloud'}, modelRegistry: {getAvailable: () => [{}]}, ui: {notify: () => {}},
        sessionManager: {getBranch: () => scenario === 'resumed conversation' ? [{type: 'message'}] : branch}} as unknown as ExtensionContext;
      const scopedModels = scenario === 'scoped models' ? [{model: {provider: 'other', id: 'keep'}}] as ScopedModel[]
        : scenario.startsWith('scoped ') ? [{model: {provider: 'ollama', id: 'resolved:cloud'}}] as ScopedModel[] : [];
      const choice = {provider: 'ollama', id: 'resolved:cloud'};
      const args = scenario === '--model=' ? ['--model=ollama/resolved:cloud'] : scenario.startsWith('-') ? [scenario, 'ollama/resolved:cloud'] : [];
      try {
        const setup = launchDefaultSetup(pi, args);
        sessionReady = true;
        assert.equal(process.env.OLLAMA_LAUNCH_PI, undefined, 'The handoff must not reach child Pi processes');
        const arm = setup?.start(ctx);
        assert.equal(await setup?.select(choice), setup ? false : undefined, 'Startup model refreshes must not save a default');
        arm?.();
        if (scenario === 'first choice') {
          assert.equal(setup?.firstChoice(ctx), undefined, 'Startup fallback is not a user choice');
          branch.push({...branch[0], id: 'user-choice'});
          branch.push({...branch[0], id: 'later-choice', modelId: 'later:latest'});
          assert.deepEqual(setup?.firstChoice(ctx), choice, 'A same-model picker choice comes before a later switch');
          setup?.rejectChoice(ctx, ctx.model);
          assert.deepEqual(setup?.firstChoice(ctx), {provider: 'ollama', id: 'later:latest'},
            'A model that failed preparation cannot become the default on a later switch');
          branch.pop();
          branch.push({...branch[0], id: 'retry-choice'});
          assert.deepEqual(setup?.firstChoice(ctx), choice, 'Selecting the failed model again retries it');
        }
        let expected = {...original};
        if (scenario === 'native save' || scenario === 'another process') {
          expected = {...original, defaultProvider: 'other', defaultModel: 'new-user-choice'};
          await writeFile(path, JSON.stringify(expected));
          if (scenario === 'native save') {
            live = {...expected};
            assert.equal(setup?.firstChoice(ctx), undefined);
            assert.equal(setup?.waiting, false, 'A native save ends first-launch setup');
          }
        }
        if (scenario === 'unrelated edit') {
          expected = {...original, theme: 'dark', packages: ['existing', 'new-package']};
          await writeFile(path, JSON.stringify(expected));
        }
        if (scenario === 'invalid settings') {
          await writeFile(path, '{unfinished');
          await assert.rejects(setup!.select(choice), /Could not save Pi/);
          assert.equal(await readFile(path, 'utf8'), '{unfinished');
          return;
        }
        const saved = await setup?.select(choice, scopedModels);
        const shouldSave = ['first choice', 'unrelated edit', 'scoped models', 'empty scoped models', 'scoped wildcard', 'scoped thinking'].includes(scenario);
        assert.equal(saved, setup ? shouldSave : undefined);
        if (shouldSave) expected = {...expected, defaultProvider: 'ollama', defaultModel: 'resolved:cloud'};
        if (scenario === 'scoped models') expected.enabledModels = ['other/keep', 'ollama/resolved:cloud'];
        assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), expected);
        assert.equal(await setup?.select({provider: 'ollama', id: 'later:latest'}), setup ? false : undefined);
        assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), expected, 'Later model switches must stay temporary');
      } finally {
        if (beforeAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = beforeAgent;
        if (beforeRequest === undefined) delete process.env.OLLAMA_LAUNCH_PI; else process.env.OLLAMA_LAUNCH_PI = beforeRequest;
        await rm(root, {recursive: true, force: true});
      }
    });
  }
});
