import assert from 'node:assert/strict';
import test from 'node:test';
import type {ProviderAuthInteraction} from '@earendil-works/pi-ai';
import {normalizeContext} from '@earendil-works/pi-ai';
import {account, checkedKey, cloudAuth, serverAuth, trustedSigninURL} from '../src/auth.ts';
import {Catalog, CLOUD_HOST, CLOUD_PROVIDER} from '../src/catalog.ts';
import {explainCloudError} from '../src/errors.ts';
import {ollamaProvider} from '../src/provider.ts';
import {maskInputLine} from '../src/key-input.ts';

function interaction(notices: unknown[], key = 'fixture-key', signal = new AbortController().signal): ProviderAuthInteraction {
  return {signal, prompt: async () => key, notify: event => { notices.push(event); }};
}

test('API-key input rendering hides the key while preserving terminal cursor markers and styling', () => {
  const cursor = '\x1b_pi:c\x07';
  const line = '\x1b[7mfixture-private-key\x1b[0m' + cursor;
  const rendered = maskInputLine(line);
  assert.doesNotMatch(rendered, /fixture|private|key/);
  assert.ok(rendered.includes(cursor));
  assert.ok(rendered.includes('\x1b[7m') && rendered.includes('\x1b[0m'));
  assert.doesNotMatch(maskInputLine('\x1bXfixture-private-key'), /fixture|private|key/);
  assert.doesNotMatch(maskInputLine('\x1b]8;;fixture-private-key\x07'), /fixture|private|key/);
});

test('server login uses the configured server and stores its address without copying its credentials', async () => {
  const calls: {url: string; authorization: string | null}[] = [];
  const notices: unknown[] = [];
  const auth = serverAuth(() => 'http://server.example.test:11434', async (input, init) => {
    calls.push({url: String(input), authorization: new Headers(init?.headers).get('Authorization')});
    return Response.json({name: 'fixture-account'});
  });
  const credential = await auth.apiKey!.login!(interaction(notices));
  assert.deepEqual(credential, {type: 'api_key', env: {OLLAMA_HOST: 'http://server.example.test:11434'}});
  assert.deepEqual(calls, [{url: 'http://server.example.test:11434/api/me', authorization: null}]);
  assert.doesNotMatch(JSON.stringify(notices), /fixture-account|auth_url/);
});

test('browser sign-in polls the same server and finishes when that server reports signed in', async () => {
  let calls = 0;
  const notices: unknown[] = [];
  const auth = serverAuth(() => 'http://server.example.test', async () => ++calls === 1
    ? Response.json({signin_url: 'https://ollama.com/connect?name=fixture&key=fixture'}, {status: 401})
    : Response.json({name: 'fixture-account'}));
  const result = await auth.apiKey!.login!(interaction(notices));
  assert.equal(calls, 2);
  assert.equal(result.key, undefined);
  assert.ok(notices.some(value => (value as {type: string}).type === 'auth_url'));
});

test('sign-in cancellation stops polling and untrusted browser URLs are never offered', async () => {
  const controller = new AbortController();
  let calls = 0;
  const auth = serverAuth(() => 'http://server.example.test', async () => {
    calls++;
    return Response.json({signin_url: 'https://ollama.com/connect?name=fixture&key=fixture'}, {status: 401});
  });
  await assert.rejects(auth.apiKey!.login!({signal: controller.signal, prompt: async () => '', notify: event => {
    if (event.type === 'auth_url') controller.abort();
  }}), {name: 'AbortError'});
  assert.equal(calls, 1);
  for (const value of ['https://evil.example/connect', 'http://ollama.com/connect', 'https://user:password@ollama.com/connect']) {
    assert.throws(() => trustedSigninURL(value), /valid sign-in link/);
  }
});

test('Cloud login validates a secret key only with Cloud before returning a credential', async () => {
  const notices: unknown[] = [];
  const auth = cloudAuth(async (input, init) => {
    assert.equal(String(input), CLOUD_HOST + '/api/me');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-key');
    assert.equal(init?.redirect, 'error');
    return Response.json({Name: 'fixture-account'});
  });
  const credential = await auth.apiKey!.login!(interaction(notices));
  assert.deepEqual(credential, {type: 'api_key', key: 'fixture-key'});
  assert.doesNotMatch(JSON.stringify(notices), /fixture-key|fixture-account/);
  const resolved = await auth.apiKey!.resolve({signal: new AbortController().signal,
    ctx: {env: async () => 'environment-key', fileExists: async () => false}});
  assert.equal(resolved?.auth.apiKey, 'environment-key');
});

test('invalid keys and unavailable account checks do not echo credentials or account response bodies', async () => {
  await assert.rejects(account(CLOUD_HOST, new AbortController().signal, 'fixture-key', async () =>
    Response.json({error: 'fixture-key should never be echoed'}, {status: 401})), error => {
    assert.match(String(error), /rejected the API key/);
    assert.doesNotMatch(String(error), /fixture-key/);
    return true;
  });
  assert.throws(() => checkedKey('fixture\nkey'), /without spaces or line breaks/);
  assert.match(explainCloudError('401 Unauthorized'), /\/login ollama-cloud/);
  assert.doesNotMatch(explainCloudError('401 Unauthorized'), /ollama signin|configured Ollama server/);
});

test('direct Cloud discovers service model IDs and context without local allocation or model loading', async () => {
  const paths: string[] = [];
  const catalog = new Catalog(CLOUD_HOST, async input => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path === '/api/tags') return Response.json({models: [{name: 'fixture-cloud', digest: 'a'}]});
    if (path === '/api/show') return Response.json({capabilities: ['completion', 'vision', 'thinking'],
      thinking: {values: ['low', 'high']}, model_info: {'fixture.context_length': 131072}});
    throw new Error('No local endpoint may be used');
  }, true);
  await catalog.refresh();
  await catalog.prepare('fixture-cloud');
  const model = catalog.models()[0];
  assert.equal(model.id, 'fixture-cloud');
  assert.equal(model.provider, CLOUD_PROVIDER);
  assert.equal(model.contextWindow, 131072);
  assert.equal(model.baseUrl, CLOUD_HOST + '/v1');
  assert.deepEqual(paths.sort(), ['/api/show', '/api/tags']);
  const provider = ollamaProvider(catalog, () => false);
  for (const method of ['stream', 'streamSimple'] as const) {
    assert.throws(() => provider[method]({...model, baseUrl: 'https://other.example/v1'}, normalizeContext({messages: []})), /only be used with/);
  }
  await assert.rejects(catalog.prepare('missing-model'), error => {
    assert.doesNotMatch(String(error), /ollama pull/);
    return true;
  });
});
