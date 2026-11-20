import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {ExtensionContext, SessionEntry} from '@earendil-works/pi-coding-agent';
import {rememberLastModel} from '../src/remember-model.ts';

test('interactive model choices become the next default without changing temporary runs', async t => {
  for (const scenario of ['new selection', 'another provider', 'same model picked', 'resumed and used',
    'opened and closed', 'startup recovery', 'internal refresh', 'explicit model', 'explicit provider',
    'explicit then picker', 'headless', 'reload', 'malformed settings']) await t.test(scenario, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-remember-model-'));
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    const path = join(root, 'settings.json');
    const initial = {defaultProvider: 'other', defaultModel: 'saved', theme: 'light',
      packages: ['keep-package'], customSetting: {keep: ['untouched']}};
    const before = scenario === 'malformed settings' ? '{unfinished' : JSON.stringify(initial);
    const auth = '{"other":{"type":"api_key","key":"unchanged-fixture-key"}}';
    let model = {provider: 'ollama', id: 'local:latest'};
    const branch: SessionEntry[] = [];
    const notices: string[] = [];
    const change = () => branch.push({type: 'model_change', id: String(branch.length), parentId: branch.at(-1)?.id ?? null,
      timestamp: new Date().toISOString(), provider: model.provider, modelId: model.id});
    change();
    const ctx = {
      cwd: join(root, 'project'), mode: scenario === 'headless' ? 'print' : 'tui', hasUI: scenario !== 'headless',
      get model() { return model; }, scopedModels: [], sessionManager: {getBranch: () => branch},
      ui: {notify(message: string) { notices.push(message); }},
    } as unknown as ExtensionContext;
    const args = scenario.startsWith('explicit') ? [scenario === 'explicit provider' ? '--provider' : '--model', 'ollama/local:latest'] : [];
    const tracker = rememberLastModel(args);
    try {
      await writeFile(path, before);
      await writeFile(join(root, 'auth.json'), auth);
      if (scenario === 'startup recovery') await tracker.select(ctx, false);
      tracker.start(ctx);
      switch (scenario) {
        case 'new selection': case 'explicit then picker': case 'malformed settings':
          model = {provider: 'ollama', id: 'cloud/fixture'};
          change(); await tracker.select(ctx, false); break;
        case 'another provider':
          model = {provider: 'anthropic', id: 'fixture'};
          change(); await tracker.select(ctx, false); break;
        case 'same model picked': change(); break;
        case 'resumed and used': case 'explicit model': case 'explicit provider': case 'reload': tracker.use(ctx); break;
        case 'internal refresh': change(); tracker.internal(ctx); await tracker.select(ctx, true); break;
        case 'headless': model = {provider: 'ollama', id: 'cloud/fixture'}; change(); tracker.use(ctx); await tracker.select(ctx, false); break;
      }
      await tracker.shutdown({type: 'session_shutdown', reason: scenario === 'reload' ? 'reload' : 'quit'}, ctx);
      const saves = ['new selection', 'another provider', 'same model picked', 'resumed and used', 'explicit then picker'].includes(scenario);
      const after = await readFile(path, 'utf8');
      if (saves) assert.deepEqual(JSON.parse(after), {...initial, defaultProvider: model.provider, defaultModel: model.id});
      else assert.equal(after, before);
      assert.equal(await readFile(join(root, 'auth.json'), 'utf8'), auth);
      assert.equal(notices.length > 0, scenario === 'malformed settings');
    } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
      await rm(root, {recursive: true, force: true, maxRetries: 3});
    }
  });
});
