import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {arch, platform, release, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const oldVersion = '0.84.4';
const newVersion = '1.6.0';
const cliPackage = '@earendil-works/pi-coding-agent';
const legacySource = 'npm:@ollama/pi-web-search@0.0.5';
const gitSource = 'git:github.com/ollama/pi-ollama@';
const legacy = ['web_search', 'web_fetch'];
const bundled = ['ollama_cloud_web_search', 'ollama_cloud_web_fetch'];
const toolNames = [...legacy, ...bundled];
const host = 'http://127.0.0.1:49177';
const model = 'fixture-ollama:latest';
const fixtureKey = 'synthetic-ollama-upgrade-key';
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const writeJSON = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');

function installFixture(trace) {
  // Override network fetches before either Pi loads. Every allowed request is mocked.
  const fixtureFetch = async (input, init) => {
    const request = new Request(input, init);
    const {origin, pathname} = new URL(request.url);
    const record = fields => appendFileSync(trace, JSON.stringify({origin, pathname, ...fields}) + '\n');
    if (origin === host) {
      if (pathname.startsWith('/api/')) record({catalog: true});
      switch (pathname) {
        case '/api/me': return Response.json({error: 'Local fixture is not signed in'}, {status: 401});
        case '/api/tags': return Response.json({models: [{name: model, digest: 'fixture-digest'}]});
        case '/api/ps': return Response.json({models: [{name: model, context_length: 65536}]});
        case '/api/show': return Response.json({capabilities: ['completion', 'tools'],
          model_info: {'fixture.context_length': 65536}});
        case '/v1/chat/completions': {
          const body = await request.json();
          assert.equal(body.model, model);
          record({model: body.model, tools: body.tools?.map(tool => tool.function.name).filter(name => toolNames.includes(name))});
          const toolCalls = body.messages.at(-1).role !== 'tool';
          const delta = toolCalls ? {tool_calls: toolNames.map((name, index) => ({
            index, id: 'fixture-' + name, type: 'function',
            function: {name, arguments: JSON.stringify(name.endsWith('search') ?
              {query: 'example domain', max_results: 1} : {url: 'https://example.com/'})},
          }))} : {content: 'READY'};
          const chunk = {id: 'fixture', object: 'chat.completion.chunk', created: 0, model,
            choices: [{index: 0, delta, finish_reason: null}]};
          const final = {...chunk, choices: [{index: 0, delta: {}, finish_reason: toolCalls ? 'tool_calls' : 'stop'}]};
          return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: ' + JSON.stringify(final) + '\n\ndata: [DONE]\n\n',
            {headers: {'Content-Type': 'text/event-stream'}});
        }
      }
    }
    if (origin === 'https://ollama.com' && pathname === '/api/tags') return Response.json({models: []});
    const cloudTool = origin === 'https://ollama.com' && /^\/api\/web_(search|fetch)$/.test(pathname);
    const legacyTool = origin === 'http://localhost:11434' && /^\/api\/experimental\/web_(search|fetch)$/.test(pathname);
    if (cloudTool || legacyTool) {
      const auth = request.headers.get('Authorization');
      assert.equal(auth, cloudTool ? 'Bearer ' + fixtureKey : null);
      assert.equal(request.method, 'POST');
      record({mocked: true, keySource: cloudTool ? 'saved Pi login' : 'none'});
      return pathname.endsWith('search')
        ? Response.json({results: [{title: 'Example', url: 'https://example.com/', content: 'Fixture result'}]})
        : Response.json({title: 'Example', content: 'Fixture page', links: []});
    }
    record({blocked: true});
    throw new Error('Unexpected outbound fetch blocked by upgrade fixture: ' + origin + pathname);
  };
  // Pi installs Undici's fetch during bootstrap. Keep the fixture in place in this child.
  Object.defineProperty(globalThis, 'fetch', {configurable: true, get: () => fixtureFetch, set() {}});
}

async function runUpgrade() {
  const repo = resolve(import.meta.dirname, '../..');
  const root = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'Pi web upgrade '));
  const agent = join(root, 'agent');
  const project = join(root, 'project with spaces');
  const runtime = join(root, 'runtime');
  const cwd = join(root, 'home');
  const trace = join(root, 'network.jsonl');
  const snapshots = join(root, 'tools.jsonl');
  const observer = join(root, 'observe.ts');
  const settingsPath = join(agent, 'settings.json');
  const authPath = join(agent, 'auth.json');
  const legacyDir = join(agent, 'npm', 'node_modules', '@ollama', 'pi-web-search');
  const pluginDir = join(agent, 'git', 'github.com', 'ollama', 'pi-ollama');
  const npm = process.env.PI_UPGRADE_NPM_CLI ?? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  const report = {time: new Date().toISOString(), platform: platform() + ' ' + release() + ' ' + arch(),
    node: process.version, mode: 'headless Pi RPC', stages: {}, modelsAndWeb: 'mocked'};
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|OS|PROCESSOR_ARCHITECTURE|PROGRAMFILES(\(X86\))?)$/i.test(name)));
  Object.assign(env, {
    HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, TMP: root, TEMP: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: join(root, 'sessions'),
    PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0', OLLAMA_HOST: host,
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'url.' + pathToFileURL(repo).href + '.insteadOf',
    GIT_CONFIG_VALUE_0: 'https://github.com/ollama/pi-ollama',
    GIT_CONFIG_KEY_1: 'protocol.file.allow', GIT_CONFIG_VALUE_1: 'always',
    npm_config_cache: process.env.PI_UPGRADE_NPM_CACHE ?? join(root, 'npm-cache'), npm_config_ignore_scripts: 'true',
    PI_UPGRADE_SNAPSHOTS: snapshots,
  });
  const run = (exe, args, where = project, timeout = 120000) => {
    const r = spawnSync(exe, args, {cwd: where, env, timeout, encoding: 'utf8'});
    assert.equal(r.status, 0, String(r.error ?? '') + '\n' + r.stdout + '\n' + r.stderr);
    return r.stdout.trim();
  };
  const git = (args, where = repo) => run('git', args, where);
  let cli;
  let versionInUse;
  function usePi(version) {
    run(process.execPath, [npm, 'install', '--prefix', runtime, '--ignore-scripts', '--no-audit',
      '--no-fund', '--no-package-lock', '--save-exact', cliPackage + '@' + version]);
    const pkgDir = join(runtime, 'node_modules', cliPackage);
    const manifest = json(join(pkgDir, 'package.json'));
    assert.equal(manifest.version, version);
    cli = join(pkgDir, manifest.bin.pi);
    assert.equal(run(process.execPath, [cli, '--version']), version);
    versionInUse = version;
    return {version, binary: cli, binarySha256: sha(cli)};
  }
  const install = spec => run(process.execPath, [cli, 'install', spec]);
  const sources = () => json(settingsPath).packages.map(entry => typeof entry === 'string' ? entry : entry.source);
  const log = path => readFileSync(path, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const onlyWeb = names => names.filter(name => toolNames.includes(name)).sort();
  const snapshotsNamed = label => log(snapshots).findLast(row => row.label === label);

  async function rpc(body) {
    const options = versionInUse === newVersion ? ['--no-mcp', '--no-context-files'] : [];
    const child = spawn(process.execPath, ['--import', pathToFileURL(import.meta.filename).href, cli, '--mode', 'rpc',
      '--no-session', ...options, '-e', observer],
      {cwd: project, env: {...env, PI_UPGRADE_TRACE: trace}, stdio: ['pipe', 'pipe', 'pipe']});
    let exited = false;
    let output = '';
    let count = 0;
    const events = [];
    const close = new Promise(resolve => child.on('close', code => { exited = true; resolve(code); }));
    child.on('error', error => { output += String(error) + '\n'; });
    child.stdin.on('error', error => { output += String(error) + '\n'; });
    child.stderr.on('data', value => { output += value.toString(); });
    createInterface({input: child.stdout}).on('line', line => {
      try { events.push(JSON.parse(line)); }
      catch { output += line + '\n'; }
    });
    async function waitFor(fn) {
      const end = Date.now() + 20000;
      while (Date.now() < end && !exited) {
        const result = events.find(fn);
        if (result) return result;
        await delay(25);
      }
      throw new Error('Pi RPC did not reach the expected event: ' + output);
    }
    async function call(type, data = {}) {
      const id = String(++count);
      child.stdin.write(JSON.stringify({id, type, ...data}) + '\n');
      const response = await waitFor(e => e.type === 'response' && e.id === id);
      assert.equal(response.success, true, JSON.stringify(response));
      return response.data;
    }
    let error;
    try { await body({call, waitFor, events}); }
    catch (e) { error = e; }
    finally {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 3000);
      const code = await close;
      clearTimeout(timer);
      output += '\n' + events.filter(e => /error/i.test(e.type)).map(e => JSON.stringify(e)).join('\n');
      return {code, output, error};
    }
  }
  function requireHealthy(result) {
    assert.doesNotMatch(result.output, /Failed to load extension|Tool "[^"]+" conflicts|Error:/i);
    if (result.error) throw new Error(String(result.error) + '\n' + result.output, {cause: result.error});
    assert.equal(result.code, 0, result.output);
  }
  try {
    for (const dir of [agent, project, runtime, cwd, env.PI_CODING_AGENT_SESSION_DIR]) mkdirSync(dir, {recursive: true});
    writeJSON(settingsPath, {hideThinkingBlock: true, retry: {enabled: false, provider: {maxRetries: 0}},
      cacheWarming: 'off', extensions: ['-builtin:mcp', '-builtin:llama.cpp', '-builtin:tool-search', '-builtin:codemode']});
    writeJSON(authPath, {ollama: {type: 'api_key', key: fixtureKey}});
    const savedAuth = sha(authPath);
    writeFileSync(observer, [
      'import {appendFileSync} from "node:fs";',
      'export default function(pi) {',
      '  pi.registerCommand("upgrade-snapshot", {description: "Observe tool ownership and visibility", async handler(label) {',
      '    appendFileSync(process.env.PI_UPGRADE_SNAPSHOTS, JSON.stringify({label, active: pi.getActiveTools(),',
      '      registered: pi.getAllTools().map(t => ({name: t.name, path: t.sourceInfo?.path}))}) + "\\n");',
      '  }});',
      '}',
    ].join('\n'));
    const old = usePi(oldVersion);
    install(legacySource);
    const savedLegacy = sha(join(legacyDir, 'index.ts'));
    assert.equal(json(join(legacyDir, 'package.json')).version, '0.0.5');
    assert.deepEqual(sources(), [legacySource]);
    requireHealthy(await rpc(async ({call}) => { await call('prompt', {message: '/upgrade-snapshot old'}); }));
    assert.deepEqual(onlyWeb(snapshotsNamed('old').active), [...legacy].sort());
    report.stages.beforeUpgrade = {status: 'Pass', ...old, legacySource, active: onlyWeb(snapshotsNamed('old').active)};
    console.log('Pi ' + oldVersion + ' opened with the real legacy package enabled.');

    const upgraded = usePi(newVersion);
    assert.equal(upgraded.binary, old.binary);
    assert.notEqual(upgraded.binarySha256, old.binarySha256);
    const base = 'e6ad1691e03a456b6d7642da3287b6d810ceb6bf';
    const candidate = git(['rev-parse', 'HEAD^']);
    install(gitSource + base);
    assert.equal(git(['rev-parse', 'HEAD'], pluginDir), base);
    assert.ok(sources().includes(legacySource));
    const broken = await rpc(async ({call}) => { await call('get_state'); });
    const conflicts = legacy.filter(name => broken.output.includes('Tool "' + name + '" conflicts'));
    assert.match(broken.output, /Failed to load extension/);
    assert.deepEqual(conflicts, legacy, broken.output);
    report.stages.preFix = {status: 'Reproduced duplicate-tool load failure', ...upgraded, plugin: base,
      processExit: broken.code, conflicts};
    console.log('Pi ' + newVersion + ' reproduced both duplicate-tool diagnostics with the pre-fix Git package.');

    install(gitSource + candidate);
    assert.equal(git(['rev-parse', 'HEAD'], pluginDir), candidate);
    assert.deepEqual(sources(), [legacySource, gitSource + candidate]);
    const fixed = await rpc(async ({call, waitFor, events}) => {
      await call('prompt', {message: '/upgrade-snapshot initial'});
      const initial = snapshotsNamed('initial');
      assert.deepEqual(onlyWeb(initial.active), [...legacy].sort());
      for (const name of toolNames) {
        const source = initial.registered.find(t => t.name === name)?.path?.replaceAll('\\', '/');
        assert.ok(source?.includes(legacy.includes(name) ? '/npm/node_modules/@ollama/pi-web-search/' :
          '/git/github.com/ollama/pi-ollama/'), name + ' came from ' + source);
      }
      const available = async () => (await call('get_available_models')).models.some(m =>
        m.provider === 'ollama' && m.id === model && m.baseUrl === host + '/v1');
      let ready = await available();
      for (let i = 0; i < 4 && !ready; i++) {
        await delay(250);
        ready = await available();
      }
      assert.ok(ready, 'The mock Ollama server model was absent from Pi’s available models');
      await call('set_model', {provider: 'ollama', modelId: model});
      await call('prompt', {message: '/web on'});
      await call('prompt', {message: '/upgrade-snapshot on'});
      assert.deepEqual(onlyWeb(snapshotsNamed('on').active), [...toolNames].sort());
      await call('prompt', {message: 'Run the four synthetic web calls.'});
      await waitFor(e => e.type === 'agent_settled');
      const finished = events.filter(e => e.type === 'tool_execution_end');
      assert.deepEqual(finished.filter(e => !e.isError).map(e => e.toolName).sort(), [...toolNames].sort());
      await call('prompt', {message: '/web off'});
      await call('prompt', {message: '/upgrade-snapshot off'});
      assert.deepEqual(onlyWeb(snapshotsNamed('off').active), [...legacy].sort());
    });
    requireHealthy(fixed);
    assert.equal(sha(authPath), savedAuth);
    assert.equal(sha(join(legacyDir, 'index.ts')), savedLegacy);
    const requests = log(trace).filter(e => e.mocked || e.model);
    const inference = requests.filter(e => e.model);
    assert.ok(inference.length >= 2 && inference.every(e => e.origin === host && e.model === model));
    assert.deepEqual(onlyWeb(inference[0].tools), [...toolNames].sort());
    assert.deepEqual(requests.filter(e => e.mocked).map(e => e.origin + e.pathname).sort(), [
      'http://localhost:11434/api/experimental/web_fetch', 'http://localhost:11434/api/experimental/web_search',
      'https://ollama.com/api/web_fetch', 'https://ollama.com/api/web_search',
    ].sort());
    report.stages.fixed = {status: 'Pass', plugin: candidate, model, host, unchangedLegacyAndAuth: true,
      beforeOn: onlyWeb(snapshotsNamed('initial').active), afterOn: onlyWeb(snapshotsNamed('on').active),
      afterOff: onlyWeb(snapshotsNamed('off').active), mockedRequests: requests};
  } catch (error) {
    report.failure = String(error);
    if (existsSync(trace)) report.fixtureTraffic = log(trace);
    throw error;
  } finally {
    console.log(JSON.stringify(report, null, 2));
    if (process.env.PI_UPGRADE_RESULT) writeJSON(process.env.PI_UPGRADE_RESULT, report);
    rmSync(root, {recursive: true, force: true, maxRetries: 3});
  }
}

if (process.env.PI_UPGRADE_TRACE) installFixture(process.env.PI_UPGRADE_TRACE);
else await runUpgrade();
