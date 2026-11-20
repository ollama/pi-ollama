import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import type {Provider} from '@earendil-works/pi-ai';
import {normalizeContext} from '@earendil-works/pi-ai';
import ollama from '../index.ts';
import {Catalog} from '../src/catalog.ts';
import {explainError, UnsupportedImagesError} from '../src/errors.ts';
import {ollamaProvider} from '../src/provider.ts';

test('both provider entry points reject a newly submitted image even after Pi filters the transcript', async () => {
  const catalog = new Catalog('http://localhost:11434', async input => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: [{name: 'text-only:404', remote_model: 'fixture'}]});
    if (path === '/api/ps') return Response.json({models: []});
    if (path === '/api/show') return Response.json({capabilities: ['completion'], model_info: {'fixture.context_length': 65536}});
    throw new Error('Unexpected fixture endpoint');
  });
  await catalog.refresh();
  const provider = ollamaProvider(catalog, new Catalog('https://ollama.com', globalThis.fetch, true), () => true);
  const model = catalog.models()[0];
  const filtered = normalizeContext({messages: [{role: 'user', content: 'Describe the attached image.', timestamp: 0}]});
  for (const method of ['stream', 'streamSimple'] as const) {
    assert.throws(() => provider[method](model, filtered), error => {
      assert.ok(error instanceof UnsupportedImagesError);
      assert.match(error.message, /cannot read images.*\/model.*Vision model/);
      assert.equal(explainError(error.message, catalog.host, model.id), error.message);
      assert.doesNotMatch(error.message, /ollama pull/);
      return true;
    });
  }
});

test('manual server keys use Pi resolution while stored Cloud keys stay off server requests', async t => {
  for (const entry of [
    {name: 'literal key after Launch migration', key: 'fixture-server-key', cloud: false},
    {name: 'environment key', key: '$PI_TEST_SERVER_KEY', cloud: false},
    {name: 'command key', key: '!printf fixture-server-key', cloud: false},
    {name: 'manual key with a saved Cloud key', key: 'fixture-server-key', cloud: true},
    {name: 'manual auth header with a saved Cloud key', key: 'fixture-server-key', cloud: true, authHeader: true},
    {name: 'saved Cloud key without a manual server key', key: undefined, cloud: true},
  ]) {
    await t.test(entry.name, async () => {
      const root = await mkdtemp(join(tmpdir(), 'pi-server-auth-'));
      const originalFetch = globalThis.fetch;
      const previous = {...process.env};
      const id = 'manual:latest';
      let provider!: Provider<'openai-completions'>;
      const calls: {host: string; key: string | null}[] = [];
      process.env.PI_CODING_AGENT_DIR = root;
      process.env.OLLAMA_HOST = 'http://server.example.test';
      process.env.PI_TEST_SERVER_KEY = 'fixture-server-key';
      delete process.env.OLLAMA_API_KEY;
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname === '/api/tags') return Response.json({models: [{name: id, digest: 'fixture'}]});
        if (url.pathname === '/api/ps') return Response.json({models: [{name: id, digest: 'fixture', context_length: 65536}]});
        if (url.pathname === '/api/show') return Response.json({capabilities: ['completion'], model_info: {'fixture.context_length': 65536}});
        assert.equal(url.pathname, '/v1/chat/completions');
        calls.push({host: url.origin, key: request.headers.get('Authorization')});
        const chunk = {id: 'fixture', object: 'chat.completion.chunk', created: 0, model: id,
          choices: [{index: 0, delta: {content: 'READY'}, finish_reason: null}]};
        const end = {...chunk, choices: [{index: 0, delta: {}, finish_reason: 'stop'}]};
        return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: ' + JSON.stringify(end) + '\n\ndata: [DONE]\n\n',
          {headers: {'Content-Type': 'text/event-stream'}});
      };
      try {
        await writeFile(join(root, 'models.json'), JSON.stringify({providers: {ollama: {
          baseUrl: 'http://server.example.test/v1', api: 'openai-completions', apiKey: entry.key,
          authHeader: entry.authHeader,
          models: [{id: 'generated', _launch: true}, {id, contextWindow: 8192, maxTokens: 512}],
        }}}));
        if (entry.cloud) await writeFile(join(root, 'auth.json'), JSON.stringify({ollama: {type: 'api_key', key: 'fixture-cloud-key'}}), {mode: 0o600});
        await ollama({
          registerProvider(value: Provider<'openai-completions'>) { provider = value; },
          registerTool() {},
          registerCommand() {},
          on() {},
        } as unknown as ExtensionAPI);
        const auth = await readFile(join(root, 'auth.json'), 'utf8');
        const config = await readFile(join(root, 'models.json'), 'utf8');
        const context = normalizeContext({messages: [{role: 'user', content: 'Reply READY.', timestamp: 0}]});
        const model = provider.getModels().find(model => model.id === id)!;
        for (const method of ['stream', 'streamSimple'] as const) {
          const response = await provider[method](model, context, {apiKey: 'fixture-cloud-key', maxTokens: 16,
            headers: entry.authHeader ? {Authorization: 'Bearer fixture-cloud-key'} : undefined}).result();
          assert.equal(response.stopReason, 'stop');
          assert.deepEqual(calls.at(-1), {host: 'http://server.example.test', key: entry.key ? 'Bearer fixture-server-key' : 'Bearer ollama'});
        }
        assert.equal(await readFile(join(root, 'auth.json'), 'utf8'), auth);
        assert.equal(await readFile(join(root, 'models.json'), 'utf8'), config);
      } finally {
        globalThis.fetch = originalFetch;
        for (const name of ['PI_CODING_AGENT_DIR', 'OLLAMA_HOST', 'PI_TEST_SERVER_KEY', 'OLLAMA_API_KEY']) {
          if (previous[name] === undefined) delete process.env[name];
          else process.env[name] = previous[name];
        }
        await rm(root, {recursive: true, force: true});
      }
    });
  }
});

test('one provider keeps local and Cloud model identities distinct and never forwards the Cloud key to the server', async () => {
  const nativeId = 'gemma4:31b';
  const metadata = async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: [{name: nativeId, digest: 'a'}]});
    if (path === '/api/show') return Response.json({capabilities: ['completion'], model_info: {'fixture.context_length': 65536}});
    if (path === '/api/ps') return Response.json({models: [{name: nativeId, digest: 'a', context_length: 65536}]});
    throw new Error('Unexpected metadata endpoint');
  };
  const server = new Catalog('http://server.example.test', metadata);
  const cloud = new Catalog('https://ollama.com', metadata, true);
  await Promise.all([server.refresh(), cloud.refresh()]);
  const provider = ollamaProvider(server, cloud, () => false);
  const models = provider.getModels();
  assert.deepEqual(models.map(model => model.id), ['cloud/' + nativeId, nativeId]);
  assert.ok(models.every(model => model.provider === 'ollama'));
  const localAuth = {signal: new AbortController().signal,
    ctx: {env: async () => undefined, fileExists: async () => false}};
  assert.deepEqual(await provider.auth.apiKey!.resolve(localAuth), {auth: {apiKey: 'ollama'}, source: 'Ollama server'});
  assert.equal((await provider.auth.apiKey!.check!(localAuth))?.source, 'Ollama server');
  const originalFetch = globalThis.fetch;
  const calls: {url: string; authorization: string | null; model: string}[] = [];
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const payload = await req.json() as {model: string};
    calls.push({url: req.url, authorization: req.headers.get('Authorization'), model: payload.model});
    const chunk = {id: 'fixture', object: 'chat.completion.chunk', created: 0, model: nativeId,
      choices: [{index: 0, delta: {content: 'READY'}, finish_reason: null}]};
    const end = {...chunk, choices: [{index: 0, delta: {}, finish_reason: 'stop'}]};
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: ' + JSON.stringify(end) + '\n\ndata: [DONE]\n\n',
      {headers: {'Content-Type': 'text/event-stream'}});
  };
  try {
    const context = normalizeContext({messages: [{role: 'user', content: 'Reply READY.', timestamp: 0}]});
    for (const method of ['stream', 'streamSimple'] as const) {
      assert.throws(() => provider[method](models[0], context, {apiKey: 'ollama'}), /\/login ollama/);
      for (const model of models) {
        let observedModel: unknown;
        const response = await provider[method](model, context, {apiKey: 'fixture-cloud-key', maxTokens: 16,
          onPayload(payload) { observedModel = (payload as {model: string}).model; }}).result();
        assert.equal(response.stopReason, 'stop');
        assert.equal(response.model, model.id, 'History keeps Pi’s selected model ID');
        assert.equal(observedModel, nativeId, 'Request hooks see the upstream model ID');
        const call = calls.at(-1)!;
        assert.equal(call.model, nativeId);
        assert.equal(call.authorization, model.id.startsWith('cloud/') ? 'Bearer fixture-cloud-key' : 'Bearer ollama');
        assert.equal(new URL(call.url).origin, model.id.startsWith('cloud/') ? 'https://ollama.com' : server.host);
      }
    }
  } finally { globalThis.fetch = originalFetch; }
});
