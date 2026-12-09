import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {ExtensionAPI, ExtensionCommandContext, ExtensionToolContext, ToolDefinition} from '@earendil-works/pi-coding-agent';
import {DEFAULT_HOST} from '../src/catalog.ts';
import {registerWebTools} from '../src/web-tools.ts';

test('web on requires a verified account and preserves other tools through sign-in and cancellation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-web-signin-'));
  const previous = {...process.env};
  const vars = ['PI_CODING_AGENT_DIR', 'OLLAMA_API_KEY', 'OLLAMA_RUN_EXECUTABLE', 'OLLAMA_RUN_CLI'] as const;
  t.after(async () => {
    for (const key of vars) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(directory, {recursive: true, force: true});
  });
  process.env.PI_CODING_AGENT_DIR = directory;
  process.env.OLLAMA_RUN_EXECUTABLE = '/fixture/ollama';
  delete process.env.OLLAMA_API_KEY;
  process.env.OLLAMA_RUN_CLI = 'true';
  const legacy = ['read', 'web_search', 'web_fetch', 'ollama_web_search', 'ollama_web_fetch'];
  const bundled = ['ollama_cloud_web_search', 'ollama_cloud_web_fetch'];
  const available = new Set(legacy);
  let active = [...legacy];
  let status = 401;
  let signinCalls = 0;
  let allow = false;
  let finish = false;
  let execCode = 0;
  const notices: string[] = [];
  const prompts: string[] = [];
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
    events: {emit() {}},
    async exec(file: string, args: string[]) {
      assert.equal(file, '/fixture/ollama');
      assert.deepEqual(args, ['signin']);
      signinCalls++;
      return {code: execCode, stdout: 'https://ollama.com/connect?key=fixture'};
    },
    getAllTools: () => [...available].map(name => ({name})),
    getActiveTools: () => active,
    setActiveTools(names: string[]) { active = names; },
  } as unknown as ExtensionAPI, DEFAULT_HOST, async (input, init) => {
    const direct = !!process.env.OLLAMA_API_KEY;
    assert.equal(String(input), (direct ? 'https://ollama.com' : DEFAULT_HOST) + '/api/me');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('Authorization'), direct ? 'Bearer bad-test-key' : null);
    return Response.json(status === 200 ? {name: 'user'} : {}, {status});
  });
  const ctx = {mode: 'tui', ui: {
    notify(message: string) { notices.push(message); },
    async confirm(title: string, message: string) {
      prompts.push(title);
      if (title === 'Sign in to use web search?') return allow;
      assert.equal(message, 'https://ollama.com/connect?key=fixture');
      if (finish) status = 200;
      return true;
    },
  }} as unknown as ExtensionCommandContext;
  assert.deepEqual(active, legacy);
  assert.ok(command);
  await command.handler('on', ctx);
  assert.deepEqual(prompts, ['Sign in to use web search?']);
  assert.equal(signinCalls, 0);
  assert.deepEqual(active, legacy);
  allow = true;
  execCode = 1;
  await command.handler('on', ctx);
  assert.match(notices.at(-1)!, /Run ollama signin/);
  assert.deepEqual(active, legacy);
  execCode = 0;
  await command.handler('on', ctx);
  assert.match(notices.at(-1)!, /Finish signing in/);
  assert.deepEqual(active, legacy);
  finish = true;
  await command.handler('on', ctx);
  assert.equal(signinCalls, 3);
  assert.deepEqual(active, [...legacy, ...bundled]);
  await command.handler('on', ctx);
  assert.equal(signinCalls, 3);
  status = 503;
  await command.handler('on', ctx);
  assert.match(notices.at(-1)!, /503/);
  assert.equal(signinCalls, 3);
  assert.deepEqual(active, legacy);
  status = 401;
  process.env.OLLAMA_API_KEY = 'bad-test-key';
  await command.handler('on', ctx);
  assert.match(notices.at(-1)!, /Update OLLAMA_API_KEY/);
  assert.equal(signinCalls, 3);
  assert.deepEqual(active, legacy);
  delete process.env.OLLAMA_API_KEY;
  await command.handler('on', {...ctx, mode: 'rpc'});
  assert.match(notices.at(-1)!, /Run ollama signin/);
  assert.deepEqual(active, legacy);
  status = 200;
  await command.handler('on', ctx);
  await command.handler('off', ctx);
  assert.deepEqual(active, legacy);
});

test('web tools choose the API key or the configured server and keep credentials on the Cloud route', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-web-auth-'));
  const variables = ['PI_CODING_AGENT_DIR', 'OLLAMA_API_KEY'] as const;
  const previous = {...process.env};
  t.after(async () => {
    for (const variable of variables) {
      if (previous[variable] === undefined) delete process.env[variable];
      else process.env[variable] = previous[variable];
    }
    await rm(directory, {recursive: true, force: true});
  });
  const serverHost = 'http://server.example.test:11434/ollama';
  const authPath = join(directory, 'auth.json');
  const saveKey = (key: string) => writeFile(authPath, JSON.stringify({ollama: {type: 'api_key', key}}), {mode: 0o600});
  process.env.PI_CODING_AGENT_DIR = directory;
  process.env.OLLAMA_API_KEY = 'fixture-environment-key';
  await saveKey('fixture-login-key');

  const tools = new Map<string, ToolDefinition>();
  const calls: {url: string; authorization: string | null; method?: string; redirect?: RequestRedirect; body: unknown}[] = [];
  let status: number | 'offline' = 200;
  registerWebTools({
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
    registerCommand() {},
    getActiveTools: () => ['read', 'ollama_cloud_web_search', 'ollama_cloud_web_fetch'],
    setActiveTools(names: string[]) { assert.deepEqual(names, ['read']); },
    events: {emit() {}},
  } as unknown as ExtensionAPI, serverHost, async (input, init) => {
    const url = String(input);
    calls.push({url, authorization: new Headers(init?.headers).get('Authorization'), method: init?.method,
      redirect: init?.redirect, body: JSON.parse(String(init?.body))});
    if (status === 'offline') throw new TypeError('fetch failed');
    if (status === 401) return Response.json({error: 'fixture-login-key', signin_url: 'https://example.com/signin'}, {status});
    if (url.endsWith('/web_search')) {
      return Response.json({results: [{title: 'Example', url: 'https://example.com/', content: 'A result'}]});
    }
    return Response.json({title: 'Example Domain', content: 'A page', links: null});
  });
  const search = () => tools.get('ollama_cloud_web_search')!.execute('search', {query: 'Example Domain'}, undefined, undefined, {} as ExtensionToolContext);
  const fetch = () => tools.get('ollama_cloud_web_fetch')!.execute('fetch', {url: 'https://example.com/'}, undefined, undefined, {} as ExtensionToolContext);

  const searchDetails = {
    results: [{title: 'Example', url: 'https://example.com/', content: 'A result'}],
  };
  const fetchDetails = {title: 'Example Domain', content: 'A page', links: []};
  const searchRequest = {method: 'POST', redirect: 'error', body: {query: 'Example Domain', max_results: 5}};
  const fetchRequest = {method: 'POST', redirect: 'error', body: {url: 'https://example.com/'}};
  assert.deepEqual((await search()).details, searchDetails);
  assert.deepEqual((await fetch()).details, fetchDetails);
  assert.deepEqual(calls, [
    {...searchRequest, url: 'https://ollama.com/api/web_search', authorization: 'Bearer fixture-login-key'},
    {...fetchRequest, url: 'https://ollama.com/api/web_fetch', authorization: 'Bearer fixture-login-key'},
  ]);

  status = 401;
  await assert.rejects(search(), (error: Error) => {
    assert.match(error.message, /\/login ollama/);
    assert.doesNotMatch(error.message, /fixture-login-key/);
    return true;
  });
  assert.equal(calls.length, 3, 'Rejected credentials must not retry through another key or endpoint');
  status = 200;

  await saveKey('ollama');
  await search();
  assert.deepEqual(calls.slice(3), [
    {...searchRequest, url: 'https://ollama.com/api/web_search', authorization: 'Bearer fixture-environment-key'},
  ]);

  delete process.env.OLLAMA_API_KEY;
  const serverSearch = {...searchRequest, url: `${serverHost}/api/experimental/web_search`, authorization: null};
  const serverFetch = {...fetchRequest, url: `${serverHost}/api/experimental/web_fetch`, authorization: null};
  assert.deepEqual((await fetch()).details, fetchDetails, 'A local placeholder uses the server');
  await rm(authPath);
  assert.deepEqual((await search()).details, searchDetails);
  assert.deepEqual(calls.slice(4), [serverFetch, serverSearch]);

  status = 401;
  await assert.rejects(search(), /ollama signin.*\/login ollama.*OLLAMA_API_KEY/);
  status = 'offline';
  await assert.rejects(fetch(), /Cannot reach the Ollama server.*OLLAMA_HOST.*\/login ollama/);
  assert.deepEqual(calls.slice(6), [serverSearch, serverFetch], 'A server error must not switch routes');
});
