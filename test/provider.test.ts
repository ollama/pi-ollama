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
  const provider = ollamaProvider(catalog, () => true);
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
