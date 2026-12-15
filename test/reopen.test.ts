import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {ModelRegistry, ModelRuntime} from '@earendil-works/pi-coding-agent';
import type {ExtensionAPI, ExtensionContext, SessionEntry} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore, InMemoryModelsStore} from '@earendil-works/pi-ai';
import type {Api, Model, Provider} from '@earendil-works/pi-ai';
import ollama from '../index.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {promise, resolve};
}

test('Pi restores Ollama models when startup availability is still pending', {timeout: 15000}, async t => {
  // Pi 1.5.2 starts an automatic refresh at provider registration, then awaits
  // another refresh. Reordered filesystem completions on Windows can let the
  // awaited pass return before the newer pass publishes an auth snapshot.
  const {ModelConfig} = await import(new URL('./core/model-config.js', import.meta.resolve('@earendil-works/pi-coding-agent')).href) as {
    ModelConfig: {load(path?: string): Promise<unknown>};
  };
  for (const scenario of [
    {name: 'local and explicit thinking', id: 'fixture:latest', thinking: 'medium', args: ['--thinking', 'medium']},
    {name: 'server Cloud and another provider fallback', id: 'fixture:cloud', thinking: 'high', args: [], interactive: true},
    {name: 'direct Cloud', id: 'cloud/fixture', thinking: 'high', args: []},
    {name: 'legacy Cloud conversation', id: 'cloud/fixture', thinking: 'high', args: [], legacy: true},
    {name: 'Launch-managed conversation uses the tagged ID from the old catalog marker',
      id: 'fixture:latest', thinking: 'high', args: [], retiredLaunchAlias: true},
    {name: 'explicit model overrides a Launch-managed conversation',
      id: 'fixture:latest', thinking: 'off', args: ['--model', 'other/keep'], retiredLaunchAlias: true, skip: true},
    {name: 'explicit model stays selected', id: 'fixture:latest', thinking: 'off', args: ['--model', 'other/keep'], skip: true},
    {name: 'another provider conversation stays selected', id: 'fixture:latest', thinking: 'off', args: [], skip: true, other: true},
    {name: 'new session uses the saved Ollama default', id: 'fixture:cloud', thinking: 'low', args: ['--thinking', 'low'], fresh: true},
    {name: 'new session restores a migrated Launch default from Pi’s stale settings', id: 'fixture:latest', thinking: 'off', args: [], fresh: true, launchAlias: true},
    {name: 'new session respects the model scope', id: 'fixture:cloud', thinking: 'off', args: ['--models', 'other/keep'], fresh: true, scoped: true, skip: true},
    {name: 'offline launch selects a local model over another provider default', id: 'fixture:latest',
      thinking: 'off', args: [], fresh: true, interactive: true, offline: true, launch: true},
    {name: 'offline launch respects an explicit model', id: 'fixture:latest', thinking: 'off',
      args: ['--model', 'other/keep'], fresh: true, interactive: true, offline: true, launch: true, skip: true},
    {name: 'standalone offline Pi keeps its default', id: 'fixture:latest', thinking: 'off',
      args: [], fresh: true, interactive: true, offline: true, skip: true},
  ]) await t.test(scenario.name, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-reopen-'));
    const previousEnv = {...process.env};
    const originalArgv = process.argv;
    const originalFetch = globalThis.fetch;
    const originalLoad = ModelConfig.load;
    const releaseConfig = deferred(), backgroundChecking = deferred(), releaseAuth = deferred();
    let runtime: ModelRuntime | undefined;
    let provider!: Provider<'openai-completions'>;
    let selected: Model<Api>;
    let thinking: ReturnType<ExtensionAPI['getThinkingLevel']> = 'off';
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
    process.env.PI_CODING_AGENT_DIR = root;
    process.env.OLLAMA_HOST = scenario.offline ? 'http://127.0.0.1:11434' : 'http://server.example.test';
    delete process.env.OLLAMA_API_KEY;
    if (scenario.launch) process.env.OLLAMA_LAUNCH_PI = '1'; else delete process.env.OLLAMA_LAUNCH_PI;
    if (scenario.offline) process.env.PI_OFFLINE = '1'; else delete process.env.PI_OFFLINE;
    process.argv = [process.execPath, 'pi', ...(scenario.fresh ? [] : ['--continue']), ...scenario.args];
    const ollamaDefault = scenario.fresh && !scenario.offline;
    const defaults = {defaultProvider: ollamaDefault ? 'ollama' : 'other',
      defaultModel: scenario.launchAlias ? 'fixture' : ollamaDefault ? scenario.id : 'keep', theme: 'light'};
    const settings = JSON.stringify(defaults);
    const auth = JSON.stringify(scenario.id.startsWith('cloud/') ? {ollama: {type: 'api_key', key: 'fixture-cloud-key'}} : {});
    const timestamp = new Date().toISOString();
    const branch: SessionEntry[] = [
      {type: 'model_change', id: 'saved-model', parentId: null, timestamp,
        provider: scenario.other || scenario.fresh ? 'other' : scenario.legacy ? 'ollama-cloud' : 'ollama',
        modelId: scenario.fresh ? 'keep' : (scenario.legacy || scenario.retiredLaunchAlias) ? 'fixture' : scenario.id},
      {type: 'thinking_level_change', id: 'saved-thinking', parentId: 'saved-model', timestamp, thinkingLevel: scenario.args.length ? 'off' : 'high'},
    ];
    if (!scenario.fresh) branch.push({type: 'message', id: 'prior-prompt', parentId: 'saved-thinking', timestamp,
      message: {role: 'user', content: 'Earlier prompt', timestamp: Date.now()}});
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === '/api/me') return Response.json({error: 'Unauthorized'}, {status: 401});
      if (url.pathname === '/api/tags') return Response.json({models: url.origin === 'https://ollama.com'
        ? [{name: 'fixture'}] : [{name: 'fixture:latest'}, {name: 'fixture:cloud', remote_model: 'fixture'}]});
      if (url.pathname === '/api/ps') return Response.json({models: [{name: 'fixture:latest', context_length: 65536}]});
      if (url.pathname === '/api/show') return Response.json({capabilities: ['completion'],
        thinking: {values: [false, true, 'low', 'high']}, model_info: {'fixture.context_length': 262144}});
      throw new Error('Unexpected fixture endpoint');
    };
    const ctx = {
      get model() { return selected; },
      cwd: root, hasUI: false, mode: scenario.interactive ? 'tui' : 'print',
      get scopedModels() { return scenario.scoped ? [{model: selected}] : []; },
      ui: {notify() {}}, sessionManager: {getBranch: () => branch},
      get modelRegistry() { return new ModelRegistry(runtime!); },
    } as unknown as ExtensionContext;
    const pi = {
      registerTool() {},
      registerCommand() {},
      registerProvider(value: Provider<'openai-completions'>) { provider = value; },
      getSettings: () => defaults,
      on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) { handlers.set(name, handler); },
      async setModel(model: Model<Api>) {
        if (!runtime!.hasConfiguredAuth(model.provider)) return false;
        const previousModel = selected;
        selected = model;
        thinking = 'off';
        if (model.provider !== previousModel.provider || model.id !== previousModel.id) {
          await handlers.get('model_select')!({model, previousModel, source: 'set'}, ctx);
        }
        return true;
      },
      getThinkingLevel: () => thinking,
      setThinkingLevel(value: typeof thinking) { thinking = value; },
    } as unknown as ExtensionAPI;
    try {
      await writeFile(join(root, 'settings.json'), settings);
      if (scenario.launchAlias) {
        await writeFile(join(root, 'models.json'), JSON.stringify({providers: {ollama: {
          models: [{id: 'fixture', _launch: true}],
        }}}));
      }
      if (scenario.retiredLaunchAlias) {
        await writeFile(join(root, 'models.json'), JSON.stringify({providers: {}}));
        await writeFile(join(root, 'models.json.pre-ollama-plugin.bak'), JSON.stringify({providers: {ollama: {
          models: [{id: 'fixture', _launch: true}],
        }}}));
      }
      await writeFile(join(root, 'auth.json'), auth, {mode: 0o600});
      await ollama(pi);
      const credentials = new InMemoryCredentialStore();
      if (scenario.id.startsWith('cloud/')) await credentials.modify('ollama', async () => ({type: 'api_key', key: 'fixture-cloud-key'}));
      runtime = await ModelRuntime.create({credentials,
        modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false});
      selected = {...provider.getModels()[0], provider: scenario.name.includes('fallback') || scenario.skip || scenario.fresh ? 'other' : 'unknown', id: 'keep'};
      let loads = 0, checks = 0;
      ModelConfig.load = async path => {
        const n = ++loads;
        const value = await originalLoad(path);
        if (n === 1) await releaseConfig.promise;
        return value;
      };
      const originalCheck = provider.auth.apiKey!.check!;
      runtime.registerNativeProvider({...provider, auth: {apiKey: {...provider.auth.apiKey!, async check(input) {
        const n = ++checks;
        if (n <= 2) { releaseConfig.resolve(); await backgroundChecking.promise; }
        else if (n <= 4) { backgroundChecking.resolve(); await releaseAuth.promise; }
        return originalCheck(input);
      }}}});
      await runtime.refresh({allowNetwork: false});
      assert.ok(runtime.getModel('ollama', scenario.id), 'The saved model is discovered');
      assert.equal(runtime.hasConfiguredAuth('ollama'), false, 'The startup race is forced before the plugin hook');
      assert.equal(runtime.getAvailableSnapshot().filter(model => model.provider === 'ollama').length, 0);
      const initial = selected;
      await handlers.get('session_start')!({reason: 'startup'}, ctx);
      if (scenario.skip) {
        assert.equal(selected, initial, 'Recovery must respect a model override, scope, or another provider conversation');
      } else {
        assert.equal(selected.provider, 'ollama');
        assert.equal(selected.id, scenario.id);
        assert.equal(thinking, scenario.thinking);
        assert.equal(runtime.hasConfiguredAuth('ollama'), true);
      }
      const savedSettings = await readFile(join(root, 'settings.json'), 'utf8');
      if (scenario.launchAlias) {
        assert.deepEqual(JSON.parse(savedSettings), {...defaults, defaultModel: scenario.id});
      } else {
        assert.equal(savedSettings, settings);
      }
      if (scenario.interactive && !scenario.skip) {
        const choice = runtime.getModel('ollama', 'fixture:latest')!;
        assert.equal(await pi.setModel(choice), true);
        assert.equal(selected.id, choice.id);
        assert.equal(await readFile(join(root, 'settings.json'), 'utf8'), settings,
          'A session model switch leaves the saved default intact');
      }
      assert.equal(await readFile(join(root, 'auth.json'), 'utf8'), auth);
    } finally {
      releaseConfig.resolve(); releaseAuth.resolve(); backgroundChecking.resolve();
      if (runtime) await runtime.getAvailable();
      ModelConfig.load = originalLoad;
      globalThis.fetch = originalFetch;
      process.argv = originalArgv;
      for (const name of ['PI_CODING_AGENT_DIR', 'OLLAMA_HOST', 'OLLAMA_API_KEY', 'OLLAMA_LAUNCH_PI', 'PI_OFFLINE']) {
        if (previousEnv[name] === undefined) delete process.env[name]; else process.env[name] = previousEnv[name];
      }
      await rm(root, {recursive: true, force: true, maxRetries: 3});
    }
  });
});
