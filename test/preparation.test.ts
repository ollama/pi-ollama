import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {Api, Model, Provider} from '@earendil-works/pi-ai';
import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent';
import ollama from '../index.ts';

test('a prompt waits for an in-progress model load and uses its verified context', async () => {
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
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.OLLAMA_HOST = 'http://example.test';
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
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
    hasUI: false, mode: 'json',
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
    selected = provider!.getModels()[0];
    const selection = handlers.get('model_select')!({}, ctx);
    await loadStarted;
    let promptFinished = false;
    const prompt = handlers.get('before_agent_start')!({messageType: 'user'}, ctx)
      .then(() => { promptFinished = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    const finishedBeforeLoad = promptFinished;
    finishLoad();
    await Promise.all([selection, prompt]);
    assert.equal(finishedBeforeLoad, false, 'The prompt must wait while context preparation is in progress');
    assert.equal(selected.contextWindow, 65536);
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
