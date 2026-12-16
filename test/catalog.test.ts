import assert from 'node:assert/strict';
import test from 'node:test';
import {advertisedContext, Catalog, modelFrom, serverURL, thinkingMap, type Entry} from '../src/catalog.ts';
import {explainError, MissingModelError, OllamaConnectionError} from '../src/errors.ts';

const local: Entry = {tag: {name: 'local:latest', digest: 'a'}, show: {
  capabilities: ['completion', 'tools', 'vision', 'thinking'],
  thinking: {values: [false, true], default: true},
  model_info: {'qwen.context_length': 262144},
}};

test('normalizes Ollama host and /v1 endpoint without losing a server prefix', () => {
  assert.equal(serverURL('localhost', '11434'), 'http://localhost:11434');
  assert.equal(serverURL('localhost'), 'http://localhost');
  assert.equal(serverURL('[::1]/ollama/v1', '11434'), 'http://[::1]:11434/ollama');
  assert.equal(serverURL('localhost:80', '11434'), 'http://localhost');
  assert.equal(serverURL('http://localhost', '11434'), 'http://localhost');
  assert.equal(serverURL('https://localhost:8443', '11434'), 'https://localhost:8443');
  assert.equal(serverURL('localhost:11434', '11434'), 'http://localhost:11434');
  assert.equal(serverURL('https://example.test/ollama/v1/'), 'https://example.test/ollama');
  assert.throws(() => serverURL('https://user:secret@example.test'), /without credentials/);
});

test('boolean and named thinking expose only controls the model advertises', () => {
  assert.deepEqual(thinkingMap(local.show), {off: 'none', minimal: null, low: null, medium: 'medium', high: null, xhigh: null, max: null});
  assert.deepEqual(thinkingMap({thinking: {values: ['low', 'high', 'max']}}), {off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max'});
});

test('loaded allocation wins over architecture maximum, only for the matching digest', () => {
  const model = modelFrom(local, 'http://localhost:11434', {name: 'local:latest', digest: 'a', context_length: 65536})!;
  assert.equal(model.contextWindow, 65536);
  assert.equal(model.compat?.maxTokensField, 'max_tokens');
  assert.deepEqual(model.input, ['text', 'image']);
  assert.equal(modelFrom(local, 'http://localhost:11434', {name: 'local:latest', digest: 'older', context_length: 65536})!.contextWindow, 262144);
  assert.equal(modelFrom(local, 'http://localhost:11434', {name: 'local:latest', digest: 'a', context_length: 524288})!.contextWindow, 262144);
  assert.equal(modelFrom({...local, show: {capabilities: ['embedding']}}, 'http://localhost:11434'), undefined);
});

test('active allocation supplies context when architecture metadata is missing', () => {
  const entry: Entry = {tag: {name: 'inkling-2-mini:latest', digest: 'a'}, show: {capabilities: ['completion']}};
  const allocation = {name: entry.tag.name, digest: 'a', context_length: 262144};
  const host = 'http://localhost:11434';
  assert.equal(modelFrom(entry, host, allocation)?.contextWindow, 262144);
  assert.equal(modelFrom(entry, host), undefined);
  assert.equal(modelFrom(entry, host, {...allocation, digest: 'older'}), undefined);
  for (const context_length of [0, -1, 1.5, NaN, Infinity]) {
    assert.equal(modelFrom(entry, host, {...allocation, context_length}), undefined);
  }
  assert.equal(modelFrom({...entry, show: {capabilities: ['embedding']}}, host, allocation), undefined);
});

test('context comes from the generation architecture, not a vision encoder', () => {
  assert.equal(advertisedContext({model_info: {'clip.context_length': 1024, 'general.architecture': 'qwen', 'qwen.context_length': 262144}}), 262144);
  assert.equal(advertisedContext({model_info: {'clip.context_length': 1024, 'qwen.context_length': 262144}}), undefined);
});

test('the 64K output budget respects smaller output limits independently of context', () => {
  const allocation = {name: local.tag.name, digest: 'a', context_length: 8192};
  assert.equal(modelFrom(local, 'http://localhost:11434', allocation)!.maxTokens, 65536);
  const known = modelFrom(local, 'http://localhost:11434', allocation, undefined, 32768)!;
  assert.equal(known.contextWindow, 8192);
  assert.equal(known.maxTokens, 32768);
  assert.equal(modelFrom(local, 'http://localhost:11434', allocation, undefined, 1048576)!.maxTokens, 65536);
  for (const invalid of [0, -1, 1.5, Infinity, NaN]) {
    assert.equal(modelFrom(local, 'http://localhost:11434', allocation, undefined, invalid)!.maxTokens, 65536);
  }
});

test('optional recommendations provide exact-model output limits and survive catalog publication', async () => {
  let available = true;
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === '/api/tags') return Response.json({models: [local.tag, {name: 'unlisted:latest'}]});
    if (url.pathname === '/api/show') return Response.json(local.show);
    if (url.pathname === '/api/ps') return Response.json({models: []});
    if (url.pathname === '/api/experimental/model-recommendations') return available
      ? Response.json({recommendations: [
        {model: local.tag.name, max_output_tokens: 32768},
        {model: 'unlisted:latest', max_output_tokens: -1},
      ]}) : new Response('Not found', {status: 404});
    throw new Error('Unexpected endpoint');
  };
  const catalog = new Catalog('http://localhost:11434', fetcher);
  await catalog.refresh();
  assert.deepEqual(catalog.models().map(model => [model.id, model.maxTokens]), [[local.tag.name, 32768], ['unlisted:latest', 65536]]);
  const published = new Catalog(catalog.host, fetcher);
  published.adopt(catalog.fork());
  assert.equal(published.models()[0].maxTokens, 32768);
  available = false;
  await published.refresh('http://another-server.test');
  assert.ok(published.models().every(model => model.maxTokens === 65536), 'Missing optional metadata must restore the default budget');
});

test('complete list metadata avoids detail lookups while Thinking, incomplete entries, and pinned aliases still verify details', async () => {
  const shown: string[] = [];
  let context = 131072;
  const catalog = new Catalog('http://localhost:11434', async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: [
      {name: 'listed:latest', digest: 'same', capabilities: ['completion', 'tools', 'vision'], details: {context_length: context}},
      {name: 'decision', capabilities: ['decision', 'vision']},
      {name: 'thinking', capabilities: ['completion', 'thinking'], details: {context_length: 131072}},
      {name: 'incomplete', capabilities: ['completion'], details: {context_length: 0}},
      {name: 'pinned:cloud', remote_model: 'pinned:release', capabilities: ['completion'], details: {context_length: 65536}},
    ]});
    if (path === '/api/ps') return Response.json({models: []});
    if (path === '/api/show') {
      const {model} = JSON.parse(String(init?.body));
      shown.push(model);
      return model === 'pinned:cloud' ? new Response('Gone', {status: 410})
        : Response.json({...local.show, thinking: {values: [false, 'high']}});
    }
    return new Response('Not found', {status: 404});
  });
  await catalog.refresh();
  assert.deepEqual(shown.sort(), ['incomplete', 'pinned:cloud', 'thinking']);
  const listed = catalog.models().find(model => model.id === 'listed:latest')!;
  assert.equal(listed.contextWindow, context);
  assert.deepEqual(listed.input, ['text', 'image']);
  assert.equal(catalog.models().find(model => model.id === 'thinking')!.thinkingLevelMap?.high, 'high');
  assert.match(catalog.discoveryNotice()!, /pinned:cloud — model details unavailable \(410\)/);
  context = 65536;
  await catalog.refresh();
  assert.equal(catalog.models().find(model => model.id === 'listed:latest')!.contextWindow, context,
    'Fresh list metadata must update context even when the model digest is unchanged');
});

test('a full catalog fetches detail metadata concurrently with at most eight outstanding requests', {timeout: 5000}, async () => {
  let active = 0, maximum = 0;
  const catalog = new Catalog('https://ollama.com', async input => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: Array.from({length: 25}, (_, i) => ({name: `model-${i}`}))});
    assert.equal(path, '/api/show');
    maximum = Math.max(maximum, ++active);
    await new Promise<void>(resolve => setImmediate(resolve));
    active--;
    return Response.json(local.show);
  }, true);
  await catalog.refresh();
  assert.equal(maximum, 8);
  assert.equal(active, 0);
  assert.equal(catalog.models().length, 25);
});

test('copied aliases use one matching digest allocation while mismatches and ambiguous runners stay unknown', async () => {
  let allocations = [{name: 'original:latest', digest: 'a', context_length: 65536}];
  const catalog = new Catalog('http://localhost:11434', async input => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: [local.tag]});
    if (path === '/api/show') return Response.json(local.show);
    if (path === '/api/ps') return Response.json({models: allocations});
    throw new Error('No model load is needed for an already allocated alias');
  });
  await catalog.refresh();
  await catalog.prepare(local.tag.name);
  assert.equal(catalog.allocation(local.tag.name), 65536);
  assert.equal(catalog.models()[0].contextWindow, 65536);
  catalog.guard(catalog.models()[0]);

  allocations = [{name: 'original:latest', digest: 'different', context_length: 65536}];
  await catalog.refresh();
  assert.equal(catalog.allocation(local.tag.name), undefined);
  assert.throws(() => catalog.guard(catalog.models()[0]), /active context.*unknown/);

  allocations = [{name: 'original:latest', digest: 'a', context_length: 65536},
    {name: 'second:latest', digest: 'a', context_length: 32768}];
  await catalog.refresh();
  assert.equal(catalog.allocation(local.tag.name), undefined);
  assert.throws(() => catalog.guard(catalog.models()[0]), /active context.*unknown/);

  allocations.push({name: local.tag.name, digest: 'a', context_length: 16384});
  await catalog.refresh();
  assert.equal(catalog.models()[0].contextWindow, 16384);
  catalog.guard(catalog.models()[0]);
});

test('a forbidden stored Cloud tag leaves local discovery available', async () => {
  let forbidden = 'remote-alias';
  const fetcher: typeof fetch = async (input, init) => {
    switch (new URL(String(input)).pathname) {
      case '/api/tags': return Response.json({models: [local.tag, {name: 'remote-alias', remote_model: 'remote:cloud'}]});
      case '/api/ps': return Response.json({models: []});
      case '/api/show':
        if (JSON.parse(String(init?.body)).model === forbidden) {
          return Response.json({error: 'ollama cloud is disabled: remote model details are unavailable'}, {status: 403});
        }
        return Response.json(local.show);
      default: return new Response(null, {status: 404});
    }
  };
  const catalog = new Catalog('http://localhost:11434', fetcher);
  await catalog.refresh();
  assert.deepEqual(catalog.models().map(model => model.id), [local.tag.name]);
  assert.match(catalog.discoveryNotice()!, /remote-alias — model details unavailable \(403\)/);

  forbidden = local.tag.name;
  await assert.rejects(new Catalog('http://localhost:11434', fetcher).refresh(), /HTTP 403/);
});

test('catalog notices identify retired Cloud versions', async () => {
  let unavailable = true;
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: [
      local.tag, {name: 'removed'}, {name: 'retired:cloud', remote_model: 'retired:preview'},
      {name: 'other-retired:cloud'}, {name: 'unknown:cloud'},
    ]});
    if (path === '/api/ps') return Response.json({models: []});
    if (path === '/api/show') {
      const {model} = JSON.parse(String(init?.body));
      if (unavailable && model === 'removed') return Response.json({error: 'not found'}, {status: 404});
      if (unavailable && model === 'retired:cloud') return Response.json({
        error: 'retired:0731 was retired on September 25, 2026. Try fixture-replacement.v2:cloud. (ref: fixture-id)',
      }, {status: 410});
      if (unavailable && model === 'other-retired:cloud') return Response.json({error: 'other-retired:0731 was retired.'}, {status: 410});
      if (unavailable && model === 'unknown:cloud') return new Response('Gone', {status: 410});
      return Response.json(local.show);
    }
    throw new Error('Unexpected endpoint');
  };
  const catalog = new Catalog('http://localhost:11434', fetcher);
  await catalog.refresh();
  assert.deepEqual(catalog.models().map(model => model.id), [local.tag.name]);
  const notice = catalog.discoveryNotice()!;
  assert.match(notice, /1 model available\. Couldn’t list 4 entries/);
  assert.match(notice, /removed — model details unavailable \(404\)/);
  assert.ok(notice.split('\n').includes('• retired:cloud — Cloud version retired:0731 was retired.'));
  assert.match(notice, /• other-retired:cloud — Cloud version other-retired:0731 was retired\.\n/);
  assert.match(notice, /• unknown:cloud — model details unavailable \(410\)/);
  assert.doesNotMatch(notice, /fixture-replacement|fixture-id|retired:preview/);
  const published = new Catalog('http://localhost:11434', fetcher);
  published.adopt(catalog.fork());
  assert.equal(published.discoveryNotice(), notice);
  unavailable = false;
  await catalog.refresh();
  assert.equal(catalog.models().length, 5);
  assert.equal(catalog.discoveryNotice(), undefined);
});

test('notice explains missing metadata while chat-only models stay available', async () => {
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: [{name: 'chat-only'}, {name: 'no-metadata'}]});
    if (path === '/api/ps') return Response.json({models: []});
    if (path === '/api/show') {
      const {model} = JSON.parse(String(init?.body));
      return Response.json(model === 'chat-only' ? {...local.show, capabilities: ['completion']} : {});
    }
    throw new Error('Unexpected endpoint');
  };
  const catalog = new Catalog('http://localhost:11434', fetcher);
  await catalog.refresh();
  assert.deepEqual(catalog.models().map(model => model.id), ['chat-only']);
  assert.equal(catalog.discoveryNotice(), 'Ollama: 1 model available. Couldn’t list 1 entry:\n• no-metadata — missing model metadata');
});

test('decision and embedding models are omitted without a failed-discovery notice', async () => {
  const catalog = new Catalog('http://localhost:11434', async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: [local.tag, {name: 'clef:27b:cloud'}, {name: 'embedding:latest'}]});
    if (path === '/api/ps') return Response.json({models: []});
    if (path === '/api/show') {
      const {model} = JSON.parse(String(init?.body));
      if (model === 'clef:27b:cloud') return Response.json({capabilities: ['decision', 'vision'],
        model_info: {'general.architecture': 'qwen35', 'qwen35.context_length': 65536}});
      if (model === 'embedding:latest') return Response.json({capabilities: ['embedding']});
      return Response.json(local.show);
    }
    throw new Error('Unexpected endpoint');
  });
  await catalog.refresh();
  assert.deepEqual(catalog.models().map(model => model.id), [local.tag.name]);
  assert.equal(catalog.discoveryNotice(), undefined);
});

test('selected-model preparation loads only that model with no prompt generation', async () => {
  const calls: {path: string; data: unknown}[] = [];
  let loaded = false;
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const data = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({path, data});
    if (path === '/api/tags') return Response.json({models: [local.tag, {name: 'other:latest'}]});
    if (path === '/api/show') return Response.json(local.show);
    if (path === '/api/ps') return Response.json({models: loaded ? [{name: local.tag.name, digest: 'a', context_length: 65536}] : []});
    if (path === '/api/generate') { loaded = true; return Response.json({done: true, done_reason: 'load'}); }
    throw new Error('Unexpected endpoint');
  };
  const catalog = new Catalog('http://localhost:11434', fetcher);
  await catalog.refresh();
  calls.length = 0;
  const loading: string[] = [];
  assert.throws(() => catalog.guard(catalog.models()[0]), /unknown/);
  await catalog.prepare(local.tag.name, undefined, () => { loading.push(local.tag.name); });
  assert.equal(catalog.models()[0].contextWindow, 65536);
  assert.deepEqual(loading, [local.tag.name]);
  assert.deepEqual(calls.map(call => call.path), ['/api/ps', '/api/generate', '/api/ps']);
  assert.deepEqual(calls.filter(c => c.path === '/api/generate'), [{path: '/api/generate', data: {model: 'local:latest', prompt: '', stream: false}}]);
  catalog.guard(catalog.models()[0]);
  assert.throws(() => catalog.guard({...catalog.models()[0], contextWindow: 262144}), /65536/);
  calls.length = 0;
  loading.length = 0;
  await catalog.prepare(local.tag.name, undefined, () => { loading.push(local.tag.name); });
  assert.deepEqual(calls.map(call => call.path), ['/api/ps']);
  assert.deepEqual(loading, []);
});

test('a fixed llama-server context skips the cold preload and an unknown context still verifies the runner', async () => {
  const details = {format: 'gguf', runner: 'llamacpp', context_length: 262144};
  const tag = {...local.tag, capabilities: ['completion'], details};
  const calls: string[] = [];
  let parameters = 'temperature                    0.8\nnum_ctx                        32768';
  let activeContext: number | undefined;
  const catalog = new Catalog('http://localhost:11434', async input => {
    const {pathname} = new URL(String(input));
    calls.push(pathname);
    if (pathname === '/api/tags') return Response.json({models: [tag]});
    if (pathname === '/api/ps') return Response.json({models: activeContext ? [{...tag, context_length: activeContext}] : []});
    if (pathname === '/api/show') return Response.json({...local.show, details, parameters});
    if (pathname === '/api/generate') { activeContext = 8192; return Response.json({done: true, done_reason: 'load'}); }
    return new Response('Not found', {status: 404});
  });
  await catalog.refresh();
  calls.length = 0;
  await catalog.prepare(tag.name);
  assert.deepEqual(calls, ['/api/ps', '/api/show']);
  assert.equal(catalog.allocation(tag.name), undefined, 'A configured limit is not a loaded allocation');
  const cold = catalog.models()[0];
  assert.equal(cold.contextWindow, 32768);
  catalog.guard(cold);
  assert.throws(() => catalog.guard({...cold, contextWindow: 65536}), /Modelfile sets a context limit of 32768/);

  activeContext = 16384;
  calls.length = 0;
  await catalog.prepare(tag.name);
  assert.deepEqual(calls, ['/api/ps']);
  assert.equal(catalog.models()[0].contextWindow, 16384);
  assert.throws(() => catalog.guard(cold), /Ollama allocated 16384/);

  activeContext = undefined;
  parameters = 'num_ctx                        0';
  calls.length = 0;
  await catalog.prepare(tag.name);
  assert.deepEqual(calls, ['/api/ps', '/api/show', '/api/generate', '/api/ps']);
  assert.equal(catalog.models()[0].contextWindow, 8192);
  catalog.guard(catalog.models()[0]);
});

test('errors give route-appropriate recovery and preserve overflow/retry diagnostics', () => {
  assert.match(explainError('401 Unauthorized', 'http://localhost:11434'), /\/login ollama/);
  assert.match(explainError("404 model 'gone' not found", 'http://localhost:11434'), /\/model/);
  assert.match(explainError("404 model 'gone' not found", 'http://localhost:11434', 'local:latest'), /ollama pull local:latest/);
  assert.doesNotMatch(explainError('401 Unauthorized', 'http://localhost:11434', 'local:latest'), /ollama pull/);
  assert.doesNotMatch(explainError('410 Gone', 'http://localhost:11434', 'local:latest'), /ollama pull/);
  assert.doesNotMatch(explainError('410 model retired not found', 'http://localhost:11434', 'local:latest'), /ollama pull/);
  assert.match(explainError('connect ECONNREFUSED', 'http://localhost:11434'), /Start Ollama/);
  assert.equal(explainError('context_length_exceeded', 'host'), 'context_length_exceeded');
  assert.ok(explainError('429 rate limit', 'host').endsWith('\nDetails: 429 rate limit'));
  const friendly = explainError('401 Unauthorized', 'host');
  assert.equal(explainError(friendly, 'host'), friendly);
});

test('usage-limit and unavailable guidance preserves retry diagnostics and is idempotent', () => {
  for (const [original, action] of [
    ['429: Usage limit exceeded.', /Check your account.*usage.*limits.*retrying/],
    ['503: Service unavailable.', /Try again shortly.*server or proxy/],
  ] as const) {
    const message = explainError(original, 'http://localhost:11434');
    assert.match(message, action);
    assert.ok(message.endsWith(`\nDetails: ${original}`));
    assert.equal(explainError(message, 'http://localhost:11434'), message);
    assert.doesNotMatch(message, /ollama pull/);
  }
  assert.equal(explainError('400: context_length_exceeded', 'host'), '400: context_length_exceeded');
});

test('late discovery cannot erase a newer verified context, while fresh snapshots can invalidate it', async () => {
  let loaded = false;
  const fetcher: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: [local.tag]});
    if (path === '/api/show') return Response.json(local.show);
    if (path === '/api/ps') return Response.json({models: loaded
      ? [{name: local.tag.name, digest: 'a', context_length: 65536}] : []});
    if (path === '/api/generate') { loaded = true; return Response.json({done: true}); }
    throw new Error('Unexpected endpoint');
  };
  const catalog = new Catalog('http://localhost:11434', fetcher);
  await catalog.refresh();
  const stale = catalog.fork();
  await stale.refresh();
  await catalog.prepare(local.tag.name);
  catalog.adopt(stale);
  assert.equal(catalog.models()[0].contextWindow, 65536);
  catalog.guard(catalog.models()[0]);

  loaded = false;
  const fresh = catalog.fork();
  await fresh.refresh();
  catalog.adopt(fresh);
  assert.throws(() => catalog.guard(catalog.models()[0]), /active context.*unknown/);
});

test('a load failure retains its cause instead of becoming unknown context, and clears after recovery', async () => {
  let available = false;
  let loaded = false;
  const fetcher: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: [local.tag]});
    if (path === '/api/show') return Response.json(local.show);
    if (path === '/api/ps') return Response.json({models: loaded
      ? [{name: local.tag.name, digest: 'a', context_length: 65536}] : []});
    if (path === '/api/generate') {
      if (!available) return Response.json({error: 'model not found'}, {status: 404});
      loaded = true;
      return Response.json({done: true});
    }
    throw new Error('Unexpected endpoint');
  };
  const catalog = new Catalog('http://localhost:11434', fetcher);
  await catalog.refresh();
  await assert.rejects(catalog.prepare(local.tag.name), {name: 'Error', message: /isn’t installed on this Ollama server/});
  assert.throws(() => catalog.guard(catalog.models()[0]), /ollama pull local:latest/);
  available = true;
  await catalog.prepare(local.tag.name);
  catalog.guard(catalog.models()[0]);
});

test('missing local models offer a pull command while Cloud aliases do not', async () => {
  const catalog = new Catalog('http://localhost:11434', async () => Response.json({models: []}));
  await catalog.refresh();
  await assert.rejects(catalog.prepare('missing-local:latest'), error => {
    assert.ok(error instanceof MissingModelError);
    assert.match(error.message, /ollama pull missing-local:latest/);
    assert.match(error.message, /After downloading, run \/reload in Pi/);
    assert.equal(explainError(error.message, catalog.host), error.message);
    return true;
  });
  for (const id of ['missing:cloud', 'gpt-oss:120b-cloud']) {
    await assert.rejects(catalog.prepare(id), error => {
      assert.ok(error instanceof MissingModelError);
      assert.doesNotMatch(error.message, /ollama pull/);
      return true;
    });
  }
});

test('connection loss blocks the cached context with a typed recovery error until preparation succeeds', async () => {
  let connected = true;
  const fetcher: typeof fetch = async input => {
    if (!connected) throw new TypeError('fetch failed');
    const path = new URL(String(input)).pathname;
    if (path === '/api/tags') return Response.json({models: [local.tag]});
    if (path === '/api/show') return Response.json(local.show);
    if (path === '/api/ps') return Response.json({models: [{name: local.tag.name, digest: 'a', context_length: 65536}]});
    throw new Error('Unexpected endpoint');
  };
  const catalog = new Catalog('http://localhost:11434', fetcher);
  await catalog.refresh();
  await catalog.prepare(local.tag.name);
  const selected = catalog.models()[0];
  connected = false;
  await assert.rejects(catalog.prepare(local.tag.name), error => {
    assert.ok(error instanceof OllamaConnectionError);
    assert.match(error.message, /Start Ollama.*OLLAMA_HOST.*try again/);
    assert.equal(explainError(error.message, catalog.host), error.message);
    return true;
  });
  assert.equal(selected.contextWindow, 65536);
  assert.throws(() => catalog.guard(selected), OllamaConnectionError);
  connected = true;
  await catalog.prepare(local.tag.name);
  catalog.guard(selected);
});
