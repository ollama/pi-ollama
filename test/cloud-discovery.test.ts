import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import type {Provider} from '@earendil-works/pi-ai';
import ollama from '../index.ts';

test('Cloud discovery works with server sign-in, a saved key, or an environment key without pulling models', async t => {
  const connections = ['server', 'saved-key', 'environment-key', 'key-and-server', 'offline', 'no-cloud',
    'run-no-cloud', 'run-task-no-cloud'] as const;
  for (const connection of connections) await t.test(connection, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-cloud-discovery-'));
    const previous = {...process.env};
    const originalFetch = globalThis.fetch;
    const calls: {host: string; path: string; method: string}[] = [];
    const cloudNames = ['new-cloud', 'tagged:20b', 'installed'];
    const offline = connection === 'offline';
    const runSession = connection === 'run-no-cloud' || connection === 'run-task-no-cloud';
    const noCloud = connection === 'no-cloud' || runSession;
    let serverRunning = noCloud || offline || connection === 'server' || connection === 'key-and-server';
    let signedIn = true;
    let installed = [{name: 'local:latest'}, {name: 'installed:cloud', remote_model: 'installed'}];
    let provider!: Provider<'openai-completions'>;
    process.env.PI_CODING_AGENT_DIR = root;
    const serverHost = offline ? 'http://127.0.0.1:11434' : 'http://server.example.test';
    process.env.OLLAMA_HOST = serverHost;
    if (offline || runSession) process.env.PI_OFFLINE = '1';
    else delete process.env.PI_OFFLINE;
    if (connection === 'no-cloud' || connection === 'run-no-cloud') process.env.OLLAMA_NO_CLOUD = '1';
    else delete process.env.OLLAMA_NO_CLOUD;
    process.env.OLLAMA_RUN_CLI = runSession ? 'true' : 'false';
    process.env.OLLAMA_TASK_NO_CLOUD = connection === 'run-task-no-cloud' ? '1' : '0';
    delete process.env.OLLAMA_TASK_MODEL;
    delete process.env.OLLAMA_TASK_SOURCE_LABELS;
    delete process.env.OLLAMA_API_KEY;
    delete process.env.OLLAMA_LAUNCH_PI;
    if (connection === 'environment-key' || connection === 'key-and-server') process.env.OLLAMA_API_KEY = 'fixture-cloud-key';
    const settings = JSON.stringify({defaultProvider: 'other', defaultModel: 'keep', theme: 'light'});
    const auth = JSON.stringify(offline || noCloud || connection === 'saved-key' ? {ollama: {type: 'api_key', key: 'fixture-cloud-key'}} : {});
    const manual = JSON.stringify({providers: {ollama: {models: [{id: 'manual:latest', contextWindow: 8192, maxTokens: 256}]}}});
    await Promise.all([
      writeFile(join(root, 'settings.json'), settings), writeFile(join(root, 'auth.json'), auth, {mode: 0o600}),
      writeFile(join(root, 'models.json'), manual), writeFile(join(root, 'existing-session.jsonl'), 'existing history\n'),
    ]);
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      calls.push({host: url.origin, path: url.pathname, method: request.method});
      if (url.origin === serverHost) {
        assert.equal(request.headers.get('Authorization'), null, 'Cloud keys must not be sent to server discovery');
        if (!serverRunning) throw new TypeError('Server is not running');
        if (url.pathname === '/api/me') {
          assert.equal(request.method, 'POST');
          return Response.json(signedIn ? {name: 'fixture-account'} : {error: 'Unauthorized'}, {status: signedIn ? 200 : 401});
        }
        if (url.pathname === '/api/tags') return Response.json({models: installed});
        if (url.pathname === '/api/ps') return Response.json({models: [{name: 'local:latest', context_length: 65536}]});
      } else {
        assert.equal(url.origin, 'https://ollama.com');
        if (url.pathname === '/api/tags') return Response.json({models: cloudNames.map(name => ({name}))});
      }
      if (url.pathname === '/api/show') return Response.json({capabilities: ['completion', 'tools', 'vision'],
        thinking: {values: ['low', 'high']}, model_info: {'fixture.context_length': 131072}});
      throw new Error('Unexpected fixture endpoint: ' + url.pathname);
    };
    try {
      await ollama({
        registerProvider(value: Provider<'openai-completions'>) { provider = value; },
        registerTool() {},
        registerCommand() {},
        on() {},
      } as unknown as ExtensionAPI);
      const runtime = await ModelRuntime.create({authPath: join(root, 'auth.json'), modelsPath: join(root, 'models.json'), refreshOnCreate: false});
      runtime.registerNativeProvider(provider);
      await runtime.refresh({providers: ['ollama'], allowNetwork: false});
      const models = () => runtime.getAvailableSnapshot().filter(model => model.provider === 'ollama');
      if (offline || noCloud) {
        assert.deepEqual(models().map(model => model.id).sort(), ['local:latest', 'manual:latest']);
        const localPaths = runSession ? ['/api/tags'] : ['/api/tags', '/api/ps', '/api/show'];
        const localCalls = localPaths.map(path => [serverHost, path]);
        assert.deepEqual(calls.map(call => [call.host, call.path]), localCalls);
        if (noCloud) {
          calls.length = 0;
          installed.push({name: 'refreshed:latest'});
          await runtime.refresh({providers: ['ollama'], allowNetwork: true});
          assert.deepEqual(models().map(model => model.id).sort(), ['local:latest', 'manual:latest', 'refreshed:latest']);
          assert.deepEqual(calls.map(call => [call.host, call.path]), localCalls,
            'Refreshing discovers local models without probing Cloud');
          assert.equal(await readFile(join(root, 'auth.json'), 'utf8'), auth);
        }
        return;
      }
      const expected = connection === 'server' ? ['installed:cloud', 'local:latest', 'manual:latest', 'new-cloud:cloud', 'tagged:20b:cloud']
        : ['cloud/installed', 'cloud/new-cloud', 'cloud/tagged:20b', 'manual:latest',
          ...(connection === 'key-and-server' ? ['installed:cloud', 'local:latest', 'new-cloud:cloud', 'tagged:20b:cloud'] : [])];
      assert.deepEqual(models().map(model => model.id).sort(), expected.sort());
      assert.ok(models().every(model => model.provider === 'ollama'), 'Local and Cloud share one picker provider');
      const discovered = models().find(model => model.id === (connection === 'server' ? 'new-cloud:cloud' : 'cloud/new-cloud'))!;
      assert.equal(discovered.baseUrl, connection === 'server' ? 'http://server.example.test/v1' : 'https://ollama.com/v1');
      assert.deepEqual(discovered.input, ['text', 'image']);
      assert.equal(discovered.contextWindow, 131072);
      assert.equal(discovered.thinkingLevelMap?.high, 'high');
      if (connection === 'key-and-server') {
        serverRunning = false;
        await runtime.refresh({providers: ['ollama'], allowNetwork: true});
        assert.deepEqual(models().map(model => model.id).sort(), ['cloud/installed', 'cloud/new-cloud', 'cloud/tagged:20b', 'manual:latest']);
        assert.ok(runtime.getModel('ollama', 'local:latest'), 'The saved model remains known while unavailable');
        serverRunning = true;
        await runtime.refresh({providers: ['ollama'], allowNetwork: true});
        assert.deepEqual(models().map(model => model.id).sort(), expected);
      }
      if (connection === 'server') {
        assert.equal(models().filter(model => model.id === 'installed:cloud').length, 1, 'Installed aliases are not duplicated');
        process.env.OLLAMA_API_KEY = 'fixture-cloud-key';
        await runtime.refresh({providers: ['ollama'], allowNetwork: true});
        assert.ok(models().some(model => model.id === 'new-cloud:cloud'), 'Adding a key preserves server model references');
        assert.ok(models().some(model => model.id === 'cloud/new-cloud'), 'Adding a key also enables direct Cloud');
        delete process.env.OLLAMA_API_KEY;
        signedIn = false;
        await runtime.refresh({providers: ['ollama'], allowNetwork: true});
        assert.deepEqual(models().map(model => model.id).sort(), ['installed:cloud', 'local:latest', 'manual:latest']);
        signedIn = true;
        installed = [];
      }
      cloudNames.push('added-later');
      await runtime.refresh({providers: ['ollama'], allowNetwork: true});
      assert.ok(models().some(model => model.id === (connection === 'server' ? 'added-later:cloud' : 'cloud/added-later')),
        'Native refresh discovers newly available Cloud models');
      if (connection === 'server') assert.deepEqual(models().map(model => model.id).sort(),
        ['added-later:cloud', 'installed:cloud', 'manual:latest', 'new-cloud:cloud', 'tagged:20b:cloud'],
        'A signed-in server with no pulled models still exposes the Cloud catalog');
      assert.ok(calls.every(call => !['/api/pull', '/api/generate'].includes(call.path)), 'Discovery never pulls or loads models');
      for (const [name, original] of [['settings.json', settings], ['auth.json', auth], ['models.json', manual], ['existing-session.jsonl', 'existing history\n']]) {
        assert.equal(await readFile(join(root, name), 'utf8'), original, name + ' is preserved');
      }
    } finally {
      globalThis.fetch = originalFetch;
      for (const name of ['PI_CODING_AGENT_DIR', 'PI_OFFLINE', 'OLLAMA_NO_CLOUD', 'OLLAMA_HOST', 'OLLAMA_API_KEY', 'OLLAMA_LAUNCH_PI',
        'OLLAMA_RUN_CLI', 'OLLAMA_TASK_NO_CLOUD', 'OLLAMA_TASK_MODEL', 'OLLAMA_TASK_SOURCE_LABELS']) {
        if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
      }
      await rm(root, {recursive: true, force: true, maxRetries: 3});
    }
  });
});
