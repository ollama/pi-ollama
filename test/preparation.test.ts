import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {InMemoryCredentialStore, InMemoryModelsStore, type Api, type Model, type Provider} from '@earendil-works/pi-ai';
import {ModelRuntime, resolveCliModel, type ExtensionAPI, type ExtensionContext} from '@earendil-works/pi-coding-agent';
import ollama from '../index.ts';

test('an Ollama tool-support rejection tells Pi users how to switch models or chat without tools', async t => {
  const agentDir = await mkdtemp(join(tmpdir(), 'pi-tool-guidance-'));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  t.after(async () => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    await rm(agentDir, {recursive: true, force: true});
  });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  await ollama({
    registerProvider() {}, registerTool() {}, registerCommand() {},
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) { handlers.set(name, handler); },
  } as unknown as ExtensionAPI);

  const message = {role: 'assistant', provider: 'ollama', model: 'phi3:latest', stopReason: 'error',
    errorMessage: '400: {"message":"registry.ollama.ai/library/phi3:latest does not support tools","type":"invalid_request_error","param":null,"code":null}'};
  const ctx = {mode: 'tui', hasUI: true} as ExtensionContext;
  const onMessageEnd = handlers.get('message_end')!;
  assert.deepEqual(onMessageEnd({message}, ctx), {message: {...message,
    errorMessage: 'Model "phi3:latest" does not support tool calling.\nUse /model to choose a model that supports tools, or relaunch Pi with --no-tools to chat.'}});
  for (const errorMessage of ['400: context_length_exceeded', '500: phi3:latest does not support tools',
    '400: {"message":"The selected endpoint does not support tools in this request"}']) {
    assert.equal(onMessageEnd({message: {...message, errorMessage}}, ctx), undefined);
  }
});

test('a prompt waits for an in-progress model load and uses its verified context', {timeout: 10000}, async () => {
  const agentDir = await mkdtemp(join(tmpdir(), 'pi-preparation-test-'));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousHost = process.env.OLLAMA_HOST;
  const originalFetch = globalThis.fetch;
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
  let provider: Provider<'openai-completions'>;
  let selected: Model<Api>;
  let loaded = false;
  let finishLoad!: () => void;
  let announceLoad!: () => void;
  const loadStarted = new Promise<void>(resolve => { announceLoad = resolve; });
  const loadAllowed = new Promise<void>(resolve => { finishLoad = resolve; });
  const statuses: (string | undefined)[] = [];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.OLLAMA_HOST = 'http://example.test';
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/me') return Response.json({name: 'fixture'});
    if (path === '/api/tags') return Response.json({models: [{name: 'local:latest', digest: 'a'}]});
    if (path === '/api/show') return Response.json({capabilities: ['completion'], model_info: {'model.context_length': 262144}});
    if (path === '/api/ps') return Response.json({models: loaded ? [{name: 'local:latest', digest: 'a', context_length: 65536}] : []});
    if (path === '/api/generate') {
      announceLoad();
      await loadAllowed;
      loaded = true;
      return Response.json({done: true});
    }
    throw new Error('Unexpected endpoint');
  };
  const ctx = {
    get model() { return selected; },
    hasUI: true, mode: 'tui',
    ui: {setStatus(_key: string, value?: string) { statuses.push(value); }},
    modelRegistry: {
      async refresh() {},
      find: () => provider.getModels().find(model => model.id === selected.id),
    },
  } as unknown as ExtensionContext;
  const pi = {
    registerProvider(value: Provider<'openai-completions'>) { if (value.id === 'ollama') provider = value; },
    registerTool() {},
    registerCommand() {},
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) { handlers.set(name, handler); },
    async setModel(model: Model<Api>) {
      selected = model;
      await handlers.get('model_select')!({}, ctx);
    },
  } as unknown as ExtensionAPI;
  try {
    await ollama(pi);
    const local = provider!.getModels().find(model => model.id === 'local:latest');
    assert.ok(local, 'Expected the local fixture model in the catalog');
    selected = local;
    const selection = handlers.get('model_select')!({}, ctx);
    await loadStarted;
    assert.deepEqual(statuses, ['Checking Ollama context…', 'Loading local:latest in Ollama…']);
    let promptFinished = false;
    const prompt = handlers.get('before_agent_start')!({messageType: 'user'}, ctx)
      .then(() => { promptFinished = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    const finishedBeforeLoad = promptFinished;
    finishLoad();
    await Promise.all([selection, prompt]);
    assert.equal(finishedBeforeLoad, false, 'The prompt must wait while context preparation is in progress');
    assert.equal(selected.contextWindow, 65536);
    assert.equal(statuses.at(-1), undefined, 'The status clears when preparation completes');
  } finally {
    finishLoad();
    globalThis.fetch = originalFetch;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    if (previousHost === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = previousHost;
    await rm(agentDir, {recursive: true, force: true});
  }
});

test('a disconnected server suggests a Cloud model only when an API key is configured', {timeout: 10000}, async t => {
  const agentDir = await mkdtemp(join(tmpdir(), 'pi-connection-hint-'));
  const previousEnv = {...process.env};
  t.after(async () => {
    for (const name of ['PI_CODING_AGENT_DIR', 'OLLAMA_HOST', 'OLLAMA_API_KEY', 'OLLAMA_LAUNCH_PI']) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
    await rm(agentDir, {recursive: true, force: true, maxRetries: 3});
  });
  const host = 'http://stopped.example.test:11434';
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.OLLAMA_HOST = host;
  delete process.env.OLLAMA_API_KEY;
  delete process.env.OLLAMA_LAUNCH_PI;
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });

  const model = {provider: 'ollama', id: 'fixture:latest', baseUrl: `${host}/v1`};
  const notices: string[] = [];
  const ctx = {
    model, mode: 'tui', hasUI: true, scopedModels: [],
    ui: {setStatus() {}, notify(message: string) { notices.push(message); }},
  } as unknown as ExtensionContext;
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
  const pi = {
    registerProvider() {}, registerTool() {}, registerCommand() {},
    getSettings: () => ({defaultProvider: model.provider, defaultModel: model.id}),
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) { handlers.set(name, handler); },
  } as unknown as ExtensionAPI;
  await ollama(pi);

  const summary = `Cannot connect to Ollama at ${host}.`;
  const cloudHint = `${summary}\nOpen /model. Choose a model that starts with cloud/ to connect directly to Ollama Cloud.`;
  await handlers.get('session_start')!({reason: 'startup'}, ctx);
  assert.equal(notices.pop(), `${summary}\nStart Ollama and check OLLAMA_HOST or the configured server address, then try again.`);

  // Simulate /login saving a credential after Pi has already started.
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ollama: {type: 'api_key', key: 'fixture-cloud-key'}}), {mode: 0o600});
  await handlers.get('model_select')!({source: 'set', model}, ctx);
  assert.equal(notices.pop(), cloudHint);
  await handlers.get('session_start')!({reason: 'startup'}, ctx);
  assert.equal(notices.pop(), cloudHint);

  for (const [id, expected] of [
    [model.id, cloudHint],
    ['cloud/fixture', 'Cannot reach Ollama Cloud. Check your connection and try again.'],
  ]) {
    const message = {role: 'assistant', provider: model.provider, model: id, stopReason: 'error', errorMessage: 'fetch failed'};
    assert.deepEqual(await handlers.get('message_end')!({message}, ctx),
      {message: {...message, errorMessage: `${expected}\nDetails: fetch failed`}});
  }
});

for (const runSession of [false, true]) test(`an unknown local model stays on the configured server when Cloud models are listed (${runSession ? 'ollama run' : 'standalone'})`, {timeout: 10000}, async t => {
  const agentDir = await mkdtemp(join(tmpdir(), 'pi-unknown-model-'));
  const previousEnv = {...process.env};
  const names = ['PI_CODING_AGENT_DIR', 'OLLAMA_HOST', 'OLLAMA_API_KEY', 'OLLAMA_LAUNCH_PI', 'OLLAMA_RUN_CLI',
    'OLLAMA_TASK_MODEL', 'OLLAMA_TASK_NO_CLOUD', 'OLLAMA_NO_CLOUD', 'PI_OFFLINE'];
  t.after(async () => {
    for (const name of names) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
    await rm(agentDir, {recursive: true, force: true, maxRetries: 3});
  });
  const host = 'http://example.test:11434';
  for (const name of names) delete process.env[name];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.OLLAMA_HOST = host;
  // ollama run lists Cloud models first with a saved key and no server sign-in.
  if (runSession) Object.assign(process.env, {OLLAMA_RUN_CLI: 'true', OLLAMA_API_KEY: 'fixture-cloud-key'});
  const installed = ['local:latest'];
  const cloudPaths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const cloud = url.origin === 'https://ollama.com';
    if (cloud) cloudPaths.push(url.pathname);
    if (url.pathname === '/api/me') return runSession ? Response.json({error: 'Unauthorized'}, {status: 401}) : Response.json({name: 'fixture'});
    if (url.pathname === '/api/tags') return Response.json({models: (cloud ? ['fixture'] : installed).map(name => ({name}))});
    if (url.pathname === '/api/show') return Response.json({capabilities: ['completion'], model_info: {'model.context_length': 65536}});
    if (url.pathname === '/api/ps') return cloud ? Response.json({error: 'Unauthorized'}, {status: 401})
      : Response.json({models: installed.map(name => ({name, context_length: 65536}))});
    return Response.json({error: 'Unexpected endpoint'}, {status: 404});
  });

  let provider!: Provider<'openai-completions'>;
  let selected: Model<Api>;
  const notices: string[] = [];
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
  const ctx = {
    get model() { return selected; },
    mode: 'tui', hasUI: true, scopedModels: [],
    ui: {setStatus() {}, notify(message: string) { notices.push(message); }},
    modelRegistry: {
      async refresh() {},
      find: (_provider: string, id: string) => provider.getModels().find(model => model.id === id),
    },
  } as unknown as ExtensionContext;
  await ollama({
    registerProvider(value: Provider<'openai-completions'>) { if (value.id === 'ollama') provider = value; },
    registerTool() {}, registerCommand() {}, events: {emit() {}, on() {}},
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) { handlers.set(name, handler); },
    async setModel(model: Model<Api>) { selected = model; return true; },
  } as unknown as ExtensionAPI);

  // Pi builds an unknown model from the provider's first model, which is a Cloud model here.
  const runtime = await ModelRuntime.create({credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false});
  runtime.registerNativeProvider(provider);
  await runtime.refresh({allowNetwork: false});
  const resolved = resolveCliModel({cliModel: 'ollama/missing:1b', modelRuntime: runtime}).model;
  assert.equal(resolved?.baseUrl, 'https://ollama.com/v1', 'Pi copies the Cloud endpoint');
  selected = resolved;

  await handlers.get('model_select')!({source: 'set'}, ctx);
  assert.match(notices.pop() ?? '', /^Model "missing:1b" isn’t installed on this Ollama server\.[^]*ollama pull missing:1b/);
  assert.ok(provider.getModels().some(model => model.id === 'local:latest'), 'Installed models stay listed');

  // A model downloaded after startup must also use the server, not the copied endpoint.
  installed.push('missing:1b');
  await handlers.get('model_select')!({source: 'set'}, ctx);
  assert.deepEqual(notices, []);
  assert.equal(selected.baseUrl, `${host}/v1`);
  assert.ok(!cloudPaths.includes('/api/ps'), 'The local catalog never queries ollama.com');
});
