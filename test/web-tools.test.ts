import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {ExtensionAPI, ExtensionCommandContext, ExtensionToolContext, ToolDefinition} from '@earendil-works/pi-coding-agent';
import {registerWebTools} from '../src/web-tools.ts';

test('the bundled web toggle leaves the installed legacy tools active', async () => {
  const legacy = ['web_search', 'web_fetch', 'ollama_web_search', 'ollama_web_fetch'];
  const bundled = ['ollama_cloud_web_search', 'ollama_cloud_web_fetch'];
  const available = new Set(legacy);
  let active = [...legacy];
  let command: Parameters<ExtensionAPI['registerCommand']>[1] | undefined;
  registerWebTools({
    registerTool(tool: ToolDefinition) {
      assert.ok(!available.has(tool.name), `Tool ID already registered: ${tool.name}`);
      available.add(tool.name);
      if (tool.defaultActive !== false) active.push(tool.name);
    },
    registerCommand(name: string, handler: Parameters<ExtensionAPI['registerCommand']>[1]) {
      if (name === 'web') command = handler;
    },
    getAllTools: () => [...available].map(name => ({name})),
    getActiveTools: () => active,
    setActiveTools(names: string[]) { active = names; },
  } as unknown as ExtensionAPI);
  const ctx = {ui: {notify() {}}} as unknown as ExtensionCommandContext;
  assert.deepEqual(active, legacy);
  assert.ok(command);
  await command.handler('on', ctx);
  assert.deepEqual(active, [...legacy, ...bundled]);
  await command.handler('off', ctx);
  assert.deepEqual(active, legacy);
});

test('web tools keep Ollama Cloud credentials on the fixed web endpoints', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-web-auth-'));
  const variables = ['PI_CODING_AGENT_DIR', 'OLLAMA_API_KEY', 'OLLAMA_HOST'] as const;
  const previous = {...process.env};
  t.after(async () => {
    for (const variable of variables) {
      if (previous[variable] === undefined) delete process.env[variable];
      else process.env[variable] = previous[variable];
    }
    await rm(directory, {recursive: true, force: true});
  });
  const saveKey = (key: string) => writeFile(join(directory, 'auth.json'),
    JSON.stringify({ollama: {type: 'api_key', key, env: {OLLAMA_HOST: 'http://server.example.test'}}}), {mode: 0o600});
  process.env.PI_CODING_AGENT_DIR = directory;
  process.env.OLLAMA_API_KEY = 'fixture-environment-key';
  process.env.OLLAMA_HOST = 'http://server.example.test';
  await saveKey('fixture-login-key');

  const tools = new Map<string, ToolDefinition>();
  const calls: {url: string; authorization: string | null; method?: string; redirect?: RequestRedirect; body: unknown}[] = [];
  let status = 200;
  registerWebTools({
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
    registerCommand() {},
  } as unknown as ExtensionAPI, async (input, init) => {
    const url = String(input);
    calls.push({url, authorization: new Headers(init?.headers).get('Authorization'), method: init?.method,
      redirect: init?.redirect, body: JSON.parse(String(init?.body))});
    if (status === 401) return Response.json({error: 'fixture-login-key'}, {status});
    if (url.endsWith('/web_search')) {
      return Response.json({results: [{title: 'Example', url: 'https://example.com/', content: 'A result'}]});
    }
    return Response.json({title: 'Example Domain', content: 'A page', links: null});
  });
  const search = () => tools.get('ollama_cloud_web_search')!.execute('search', {query: 'Example Domain'}, undefined, undefined, {} as ExtensionToolContext);
  const fetch = () => tools.get('ollama_cloud_web_fetch')!.execute('fetch', {url: 'https://example.com/'}, undefined, undefined, {} as ExtensionToolContext);

  assert.deepEqual((await search()).details, {
    results: [{title: 'Example', url: 'https://example.com/', content: 'A result'}],
  });
  assert.deepEqual(calls.at(-1), {url: 'https://ollama.com/api/web_search', authorization: 'Bearer fixture-login-key',
    method: 'POST', redirect: 'error', body: {query: 'Example Domain', max_results: 5}});
  assert.deepEqual((await fetch()).details, {title: 'Example Domain', content: 'A page', links: []});
  assert.deepEqual(calls.at(-1), {url: 'https://ollama.com/api/web_fetch', authorization: 'Bearer fixture-login-key',
    method: 'POST', redirect: 'error', body: {url: 'https://example.com/'}});

  status = 401;
  await assert.rejects(search(), (error: Error) => {
    assert.match(error.message, /\/login ollama/);
    assert.doesNotMatch(error.message, /fixture-login-key/);
    return true;
  });
  assert.equal(calls.length, 3, 'Rejected credentials must not retry through another key or endpoint');
  status = 200;

  await rm(join(directory, 'auth.json'));
  await search();
  assert.equal(calls.at(-1)?.authorization, 'Bearer fixture-environment-key');
  delete process.env.OLLAMA_API_KEY;
  await assert.rejects(search(), /\/login ollama/);
  await saveKey('ollama');
  await assert.rejects(fetch(), /\/login ollama/);
  assert.equal(calls.length, 4, 'Missing or local placeholder credentials must not reach the network');
});
