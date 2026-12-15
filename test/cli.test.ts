import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';

// Real Pi CLI and filesystem, with a controlled Ollama endpoint. This verifies
// client compatibility, not real model inference or interactive terminal input.
test('installed plugin handles images, tools, controls, continuation and errors in the Pi CLI', {timeout: 180000}, async t => {
  const repo = resolve(import.meta.dirname, '../..');
  const cli = join(repo, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
  const root = await mkdtemp(join(tmpdir(), 'pi Windows paths '));
  const agent = join(root, 'agent');
  const project = join(root, 'project with spaces');
  const probe = join(root, 'requests.jsonl');
  const session = join(root, 'sessions', 'conversation.jsonl');
  const local = 'fixture-vision:latest';
  const cloud = 'fixture:cloud';
  const requests: Record<string, any>[] = [];
  const paths: string[] = [];
  let status = 200;
  let signedIn = false;
  let tool: {name: string; parameters: Record<string, string>} | undefined;
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      paths.push(req.url ?? '');
      for await (const part of req) raw += part;
      const body = raw ? JSON.parse(raw) : {};
      let value: unknown;
      switch (req.url) {
        case '/api/me': res.statusCode = signedIn ? 200 : 401; value = signedIn ? {name: 'fixture'} : {error: 'Unauthorized'}; break;
        case '/api/tags': value = {models: [{name: local}, {name: cloud, remote_model: 'fixture'}]}; break;
        case '/api/ps': value = {models: [{name: local, context_length: 65536}]}; break;
        case '/api/show': value = {capabilities: ['completion', 'tools', 'vision'],
          thinking: {values: body.model === local ? [false, true] : ['low', 'high']},
          model_info: {'fixture.context_length': 262144}}; break;
        case '/api/experimental/web_search':
          assert.equal(req.headers.authorization, undefined);
          assert.deepEqual(body, {query: 'Example Domain', max_results: 5});
          value = {results: [{title: 'Example Domain', url: 'https://example.com/', content: 'WEB-RESULT-42'}]};
          break;
        case '/v1/chat/completions': {
          requests.push(body);
          if (status !== 200) {
            res.statusCode = status;
            value = {error: {message: ({401: 'Unauthorized', 403: 'Forbidden', 404: 'model not found',
              429: 'Usage limit exceeded', 503: 'Service unavailable'} as Record<number, string>)[status], type: 'api_error'}};
            break;
          }
          const last = body.messages.at(-1);
          const callTool = last.role === 'tool' ? undefined : tool;
          const delta = callTool ? {tool_calls: [{index: 0, id: 'fixture-tool', type: 'function',
            function: {name: callTool.name, arguments: JSON.stringify(callTool.parameters)}}]}
            : {content: 'READY'};
          const chunk = {id: 'fixture', object: 'chat.completion.chunk', created: 0, model: body.model,
            choices: [{index: 0, delta, finish_reason: null}]};
          const end = {...chunk, choices: [{index: 0, delta: {}, finish_reason: callTool ? 'tool_calls' : 'stop'}]};
          res.writeHead(200, {'Content-Type': 'text/event-stream'});
          res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: ' + JSON.stringify(end) + '\n\ndata: [DONE]\n\n');
          return;
        }
        default: res.statusCode = 404; value = {error: 'Unexpected fixture endpoint'};
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(value));
    } catch (error) { res.statusCode = 500; res.end(String(error)); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const host = `http://127.0.0.1:${address.port}`;
  const env = {...process.env, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'),
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: join(root, 'sessions'),
    OLLAMA_HOST: host, PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0', PI_CLI_PROBE: probe};
  delete (env as NodeJS.ProcessEnv).OLLAMA_API_KEY;
  delete (env as NodeJS.ProcessEnv).OLLAMA_PI_LAUNCH;
  const run = (args: string[], endpoint = host, overrides?: NodeJS.ProcessEnv) => new Promise<{code: number | null; output: string}>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args],
      {cwd: project, env: {...env, OLLAMA_HOST: endpoint, ...overrides}, stdio: ['ignore', 'pipe', 'pipe']});
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Pi CLI timed out')); }, 30000);
    child.stdout.on('data', value => { output += value; });
    child.stderr.on('data', value => { output += value; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({code, output}); });
  });
  const observer = join(root, 'observer.ts');
  const base = ['--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'read', '-e', observer];
  const turn = async (args: string[], prompt = 'Remember WINDOWS-42. Reply READY.') => {
    const sessionArgs = args.includes('--continue') ? [] : ['--session', session];
    const result = await run([...base, ...sessionArgs, ...args, '-p', prompt]);
    const diagnostics = result.code ? JSON.stringify({args, paths,
      settings: JSON.parse(await readFile(join(agent, 'settings.json'), 'utf8')),
      probes: await readFile(probe, 'utf8').catch(() => ''),
      session: (await readFile(session, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => {
        const e = JSON.parse(line);
        return {type: e.type, cwd: e.cwd, provider: e.provider ?? e.message?.provider, model: e.modelId ?? e.message?.model};
      })}) : '';
    assert.equal(result.code, 0, result.output + '\n' + diagnostics);
    assert.match(result.output, /READY/);
  };
  try {
    for (const dir of [agent, project, env.HOME, env.PI_CODING_AGENT_SESSION_DIR]) await mkdir(dir, {recursive: true});
    await writeFile(join(agent, 'settings.json'), JSON.stringify({lastChangelogVersion: '1.8.0', hideThinkingBlock: true,
      retry: {enabled: false, provider: {maxRetries: 0, timeoutMs: 10000}}}));
    await writeFile(join(project, 'marker with spaces.txt'), 'READ-WINDOWS-72');
    const image = join(project, 'image with spaces.png');
    await writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg==', 'base64'));
    await writeFile(observer, `import {appendFileSync} from 'node:fs';
export default function(pi) {
pi.on('session_start', (e,ctx) => appendFileSync(process.env.PI_CLI_PROBE,JSON.stringify({event:'start',model:ctx.model?.id})+'\\n'));
pi.on('before_provider_request', (e,ctx) => appendFileSync(process.env.PI_CLI_PROBE,
JSON.stringify({model:ctx.model?.id,contextWindow:ctx.model?.contextWindow})+'\\n')); }`);
    const installed = await run(['install', repo]);
    assert.equal(installed.code, 0, installed.output);
    const saved = await readFile(join(agent, 'settings.json'), 'utf8');
    assert.ok(JSON.parse(saved).packages.length, 'Pi persists the local package installation');

    await t.test('startup distinguishes an unreachable server from a missing model', async () => {
      const unused = createServer();
      await new Promise<void>(resolve => unused.listen(0, '127.0.0.1', resolve));
      const address = unused.address();
      await new Promise<void>(resolve => unused.close(() => resolve()));
      assert.ok(address && typeof address !== 'string');
      const endpoint = `http://127.0.0.1:${address.port}`;
      const args = [...base, '--offline', '--no-session', '-p', 'Reply READY.', '--model'];

      const offline = await run([...args, `ollama/${local}`], endpoint);
      assert.equal(offline.code, 1, offline.output);
      assert.ok(offline.output.includes(`Cannot connect to Ollama at ${endpoint}.\nStart Ollama or point OLLAMA_HOST at a running Ollama server, then retry.`), offline.output);
      assert.doesNotMatch(offline.output, /not found/);

      const missing = await run([...args, 'ollama/fixture-missing:latest']);
      assert.equal(missing.code, 1, missing.output);
      assert.match(missing.output, /ollama pull fixture-missing:latest/);
      assert.doesNotMatch(missing.output, /Cannot connect to Ollama/);

      const runArgs = [...base, '--offline', '--no-session', '-p', 'Reply READY.', '--provider', 'ollama', '--model'];
      const runEnv = {OLLAMA_RUN_CLI: 'true', OLLAMA_TASK_NO_CLOUD: '1', OLLAMA_TASK_SOURCE_LABELS: 'true'};
      const localId = 'fixture-vision:local';
      const bundledLocal = await run([...runArgs, localId], endpoint, {...runEnv, OLLAMA_TASK_MODEL: localId});
      assert.equal(bundledLocal.code, 1, bundledLocal.output);
      assert.match(bundledLocal.output, /Cannot connect to Ollama at/);

      const bundledCloud = await run([...runArgs, cloud], endpoint, {...runEnv, OLLAMA_TASK_MODEL: cloud});
      assert.equal(bundledCloud.code, 1, bundledCloud.output);
      assert.match(bundledCloud.output, /Unknown provider "ollama"/);
      assert.doesNotMatch(bundledCloud.output, /Cannot connect to Ollama/);
    });

    await t.test('local PNG and thinking off', async () => {
      await turn(['--model', `ollama/${local}`, '--thinking', 'off', '@' + image]);
      assert.ok(JSON.stringify(requests.at(-1)?.messages).includes('data:image/'), 'Local route receives the PNG');
      assert.equal(requests.at(-1)?.reasoning_effort, 'none');
    });
    await t.test('file reads and thinking on', async () => {
      tool = {name: 'read', parameters: {path: 'marker with spaces.txt'}};
      try {
        await turn(['--thinking', 'medium'], 'Read marker with spaces.txt with the read tool.');
        assert.ok(requests.at(-1)?.messages.some((m: any) => m.role === 'tool' && JSON.stringify(m.content).includes('READ-WINDOWS-72')),
          'A real Pi read result reaches the next provider request');
        assert.equal(requests.at(-1)?.reasoning_effort, 'medium');
      } finally { tool = undefined; }
    });
    await t.test('local reopening and --continue preserve the model and thinking', async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await turn(attempt % 2 ? ['--continue'] : []);
        assert.equal(requests.at(-1)?.model, local);
        assert.equal(requests.at(-1)?.reasoning_effort, 'medium');
        assert.ok(JSON.stringify(requests.at(-1)?.messages).includes('WINDOWS-42'));
      }
    });
    await t.test('server Cloud PNG and low/high controls', async () => {
      await turn(['--model', `ollama/${cloud}`, '--thinking', 'low', '@' + image]);
      assert.equal(requests.at(-1)?.model, cloud);
      assert.equal(requests.at(-1)?.reasoning_effort, 'low');
      assert.ok(JSON.stringify(requests.at(-1)?.messages).includes('data:image/'), 'Server Cloud route receives the PNG');
      await turn(['--model', `ollama/${cloud}`, '--thinking', 'high']);
      assert.equal(requests.at(-1)?.reasoning_effort, 'high');
    });
    await t.test('active context and unchanged default', async () => {
      const metadata = (await readFile(probe, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert.ok(metadata.some(m => m.model === local && m.contextWindow === 65536), 'Pi uses active allocation rather than advertised maximum');
      assert.equal(JSON.parse(await readFile(join(agent, 'settings.json'), 'utf8')).defaultModel,
        JSON.parse(saved).defaultModel, 'Explicit test selections preserve the user default');
    });
    await t.test('reopening preserves the switched model and history', async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await turn(attempt % 2 ? ['--continue'] : []);
        assert.equal(requests.at(-1)?.model, cloud, 'Restarting Pi preserves the switched model');
        assert.equal(requests.at(-1)?.reasoning_effort, 'high');
        assert.ok(JSON.stringify(requests.at(-1)?.messages).includes('WINDOWS-42'), 'The continued conversation retains earlier input');
      }
    });
    await t.test('request errors provide guidance and fail the command', async () => {
      for (const [code, guidance] of [[401, /ollama signin/], [403, /access/i], [404, /\/model/], [429, /usage/i], [503, /Try again/]] as const) {
        status = code;
        const before = requests.length;
        const result = await run([...base, '--no-session', '--model', `ollama/${cloud}`, '-p', 'Reply READY.']);
        assert.equal(result.code, 1, result.output);
        assert.match(result.output, guidance);
        assert.equal(requests.length, before + 1, 'Disabled retries produce one failing request');
      }
    });
    await t.test('web tools can be toggled with the standalone tools enabled', async () => {
      signedIn = true;
      Object.assign(env, {PI_OFFLINE: '1'});
      status = 200;
      const legacy = join(root, 'standalone-web.ts');
      await writeFile(legacy, `import {Type} from 'typebox';
export default function(pi) {
  for (const name of ['web_search', 'web_fetch']) {
    pi.registerTool({name, label: name, description: 'Standalone web tool', parameters: Type.Object({}),
      async execute() { return {content: [], details: {}}; }});
  }
}`);
      const args = ['--no-session', '--no-context-files', '--model', `ollama/${local}`];
      const declaredWebTools = (request: Record<string, any>) => request.tools
        .map((tool: {function: {name: string}}) => tool.function.name)
        .filter((name: string) => name.includes('web_')).sort();
      const before = requests.length;
      const result = await run([...args, '-e', legacy, '-p', 'Reply READY.', '/web on', 'Reply READY.', '/web off', 'Reply READY.']);
      assert.equal(result.code, 0, result.output);
      assert.deepEqual(requests.slice(before).map(declaredWebTools), [
        ['web_fetch', 'web_search'],
        ['ollama_cloud_web_fetch', 'ollama_cloud_web_search', 'web_fetch', 'web_search'],
        ['web_fetch', 'web_search'],
      ]);

      const headless = await run([...args, '--tools', '+ollama_cloud_web_search,+ollama_cloud_web_fetch', '-p', 'Reply READY.']);
      assert.equal(headless.code, 0, headless.output);
      assert.equal(requests.length, before + 4);
      assert.deepEqual(declaredWebTools(requests.at(-1)!), ['ollama_cloud_web_fetch', 'ollama_cloud_web_search']);

      tool = {name: 'ollama_cloud_web_search', parameters: {query: 'Example Domain'}};
      try {
        const search = await run([...args, '-e', legacy, '-p', '/web on', 'Search for Example Domain.']);
        assert.equal(search.code, 0, search.output);
        assert.ok(requests.at(-1)?.messages.some((message: any) => message.role === 'tool' &&
          JSON.stringify(message.content).includes('WEB-RESULT-42')), 'Pi gets web results through the server without a Pi login');
      } finally { tool = undefined; }
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, {recursive: true, force: true, maxRetries: 3});
  }
});
