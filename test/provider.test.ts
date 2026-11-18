import assert from 'node:assert/strict';
import test from 'node:test';
import {normalizeContext} from '@earendil-works/pi-ai';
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
