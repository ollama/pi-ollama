import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {stderr, stdin} from 'node:process';
import {createInterface} from 'node:readline';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const piPackage = '@earendil-works/pi-coding-agent';
const piPackages = [piPackage, '@earendil-works/pi-ai', '@earendil-works/pi-tui'];
const loopback = '127.0.0.1';
const chatPath = '/v1/chat/completions';
const prompt = 'Reply with a brief greeting.';
const usage = 'npm run --silent test:e2e -- --host http://127.0.0.1:11434 [--model <installed-tag>] [--file-read] [--file-edit] [--pi-version <version>]';
const report = {startedAt: new Date().toISOString(), platform: process.platform, node: process.version,
  live: {outcome: 'Not run'}, unreachable: {outcome: 'Not run'}};

function requireCheck(condition, diagnostic) {
  if (!condition) throw new Error(diagnostic);
}

async function preparePi(root, manifest, requestedVersion) {
  const pinnedVersion = manifest.devDependencies[piPackage];
  const version = requestedVersion ?? pinnedVersion;
  let plugin = repo;
  if (version !== pinnedVersion) {
    const npmCli = process.env.npm_execpath;
    requireCheck(npmCli, 'Use npm run test:e2e to install a candidate Pi version.');
    plugin = join(root, 'candidate-plugin');
    await mkdir(plugin);
    const piVersions = Object.fromEntries(piPackages.map(name => [name, version]));
    const candidateManifest = {...manifest,
      devDependencies: {...manifest.devDependencies, ...piVersions},
      peerDependencies: {...manifest.peerDependencies, ...piVersions}};
    await Promise.all([
      cp(join(repo, 'index.ts'), join(plugin, 'index.ts')),
      cp(join(repo, 'src'), join(plugin, 'src'), {recursive: true}),
      cp(join(repo, 'package-lock.json'), join(plugin, 'package-lock.json')),
      writeFile(join(plugin, 'package.json'), JSON.stringify(candidateManifest)),
    ]);

    console.error(`Installing Pi ${version} for this smoke run.`);
    try {
      // The plugin copy resolves imports from the same installation as the Pi CLI.
      // Invoke npm via Node so the same command works with npm.cmd on Windows.
      execFileSync(process.execPath, [npmCli, 'install', '--prefix', plugin, '--global=false', '--include=dev',
        '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', '--fetch-retries=0', '--fetch-timeout=20000',
        '--cache', join(root, 'npm-cache')], {cwd: plugin, stdio: ['ignore', 2, 2], timeout: 90000});
    } catch (error) {
      throw new Error(error.code === 'ETIMEDOUT' ? `Installing Pi ${version} exceeded 90 seconds.`
        : `Could not install Pi ${version} in the temporary checkout. See the npm output for details.`);
    }
  }

  const packageDir = join(plugin, 'node_modules', piPackage);
  const installed = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
  requireCheck(installed.version === version, plugin === repo
    ? 'Installed Pi differs from the pinned dev dependency. Run npm ci.'
    : `Expected Pi ${version} in the temporary checkout, found ${installed.version}.`);
  const bin = typeof installed.bin === 'string' ? installed.bin : installed.bin?.pi;
  requireCheck(bin, `Pi ${version} does not declare a CLI executable.`);
  return {version, cli: join(packageDir, bin), module: installed.main && pathToFileURL(join(packageDir, installed.main)).href,
    extension: join(plugin, 'index.ts')};
}

async function ollamaJSON(host, path, signal, body) {
  let response;
  try {
    response = await fetch(host + path, {signal, redirect: 'error', ...(body && {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
    })});
  } catch {
    throw new Error(`Cannot reach Ollama at ${host}${path}. Check the endpoint and that Ollama is serving there.`);
  }
  requireCheck(response.ok, `Ollama at ${host} returned HTTP ${response.status} for ${path}.`);
  return response.json();
}

function isLocalModelTag(tag) {
  return typeof tag === 'string' && /^[\w][\w./-]*:[\w.-]+$/.test(tag) && !/[:-]cloud$/i.test(tag);
}

function localTag(entry) {
  return isLocalModelTag(entry.name) && entry.digest && !entry.remote_host && !entry.remote_model;
}

async function pickModel(host, needsTools) {
  requireCheck(stdin.isTTY && stderr.isTTY, 'Pass --model <installed-tag> when running without an interactive terminal.');
  const {models} = await ollamaJSON(host, '/api/tags', AbortSignal.timeout(10000));
  const available = models
    .filter(entry => localTag(entry) && (!entry.capabilities?.length ||
      (entry.capabilities.includes('completion') && (!needsTools || entry.capabilities.includes('tools')))))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b));
  requireCheck(available.length, `No installed local ${needsTools ? 'tool-capable ' : ''}chat models found at ${host}.`);

  console.error(`Installed local models at ${host}`);
  available.forEach((name, index) => console.error(`  ${index + 1}. ${name}`));
  const input = createInterface({input: stdin, output: stderr, prompt: 'Choose a model by number: '});
  input.once('SIGINT', () => input.close());
  try {
    input.prompt();
    for await (const line of input) {
      const choice = line.trim();
      if (/^[0-9]+$/.test(choice) && available[Number(choice) - 1]) return available[Number(choice) - 1];
      console.error(`Enter a number from 1 to ${available.length}.`);
      input.prompt();
    }
  } finally {
    input.close();
  }
  throw new Error('Model selection cancelled.');
}

async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return `http://${loopback}:${server.address().port}`;
}

async function close(server) {
  const closed = new Promise((resolve, reject) =>
    server.close(error => error ? reject(error) : resolve()));
  server.closeAllConnections();
  await closed;
}

async function relayResponse(upstream, response, signal, chat) {
  response.writeHead(upstream.status, {'content-type': upstream.headers.get('content-type') ?? 'application/json'});
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of upstream.body ?? []) {
    if (chat && upstream.ok) {
      pending += decoder.decode(chunk, {stream: true});
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          chat.streamDone = true;
        } else {
          const event = JSON.parse(data);
          if (typeof event.model === 'string' && /^[\w./:-]+$/.test(event.model)) {
            if (!chat.responseModels.includes(event.model)) chat.responseModels.push(event.model);
          }
          chat.normalStop ||= event.choices?.some(choice => choice.finish_reason === 'stop') ?? false;
          chat.toolStop ||= event.choices?.some(choice => choice.finish_reason === 'tool_calls') ?? false;
        }
      }
    }
    if (!response.write(chunk)) await once(response, 'drain', {signal});
  }
  response.end();
}

function localRelay(host, model, digest, evidence, file) {
  return createServer(async (request, response) => {
    const abort = new AbortController();
    response.once('close', () => abort.abort());
    try {
      const {url, method} = request;
      // Avoid asking the user's daemon for its signed-in account. Local
      // discovery and inference still go through to the supplied server.
      if (url === '/api/me' && method === 'POST') {
        response.writeHead(401, {'content-type': 'application/json'}).end('{}');
        return;
      }
      const read = method === 'GET' && ['/api/tags', '/api/ps', '/api/experimental/model-recommendations'].includes(url);
      const post = method === 'POST' && ['/api/show', '/api/generate', chatPath].includes(url);
      requireCheck(read || post, 'Pi requested an unsupported relay route.');
      const chat = url === chatPath ?
        {requestedModel: model, responseModels: [], normalStop: false, toolStop: false, streamDone: false} : undefined;
      let body;
      if (post) {
        request.setEncoding('utf8');
        body = '';
        for await (const chunk of request) body += chunk;
        const payload = JSON.parse(body);
        requireCheck(payload.model === model, 'Pi requested a different model.');
        requireCheck(url !== '/api/generate' || payload.prompt === '', 'Pi requested generation outside the chat turn.');
        requireCheck(url !== chatPath || payload.stream === true, 'Pi did not request a streamed chat turn.');
        if (file && chat) {
          chat[`${file.tool}Only`] = payload.tools?.length === 1 && payload.tools[0].function?.name === file.tool;
          chat[`${file.tool}Results`] = (payload.messages ?? [])
            .filter(message => message.role === 'tool' && (file.tool === 'edit' || hasMarker(message.content, file.marker)))
            .map(message => message.tool_call_id);
        }
      }
      if (chat) evidence.chats.push(chat);
      const upstream = await fetch(host + url, {method, body, redirect: 'error', signal: abort.signal,
        headers: post ? {'content-type': 'application/json'} : {}});
      if (url === '/api/tags' && upstream.ok) {
        const {models} = await upstream.json();
        const entry = models.find(item => item.name === model && localTag(item) && item.digest === digest);
        requireCheck(entry, 'The local model tag or digest changed during Pi discovery.');
        evidence.discovered = true;
        // Pi can probe tags that are remote aliases. Scope discovery to the
        // real server's entry for the exact local model under test.
        response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({models: [entry]}));
        return;
      }
      if (chat) chat.status = upstream.status;
      await relayResponse(upstream, response, abort.signal, chat);
    } catch (error) {
      if (!abort.signal.aborted) evidence.relayErrors.push(error instanceof SyntaxError ? 'Invalid relay JSON.' : error.message);
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    }
  });
}

function hasMarker(content, marker) {
  return typeof content === 'string' ? content.includes(marker)
    : Array.isArray(content) && content.some(part => part.type === 'text' && part.text?.includes(marker));
}

async function summarizeFileTool(events, project, file, assistantEvent) {
  const attempts = events.filter(event => event.type === 'tool_execution_start');
  const onFixture = event => event.toolName === file.tool && event.toolCallId &&
    typeof event.args?.path === 'string' && resolve(project, event.args.path) === join(project, file.name);
  const started = attempts.find(onFixture);
  const finished = started && events.slice(events.indexOf(started) + 1).find(event =>
    event.type === 'tool_execution_end' && event.toolName === file.tool && event.toolCallId === started.toolCallId);
  const result = {
    file: file.name, toolCallId: started?.toolCallId, started: !!started,
    succeeded: finished?.isError === false, outOfScope: attempts.some(event => !onFixture(event)),
  };
  const finishedBeforeReply = !!finished && events.indexOf(assistantEvent) > events.indexOf(finished);
  if (file.tool === 'read') {
    return {...result, markerInToolResult: hasMarker(finished?.result?.content, file.marker),
      assistantFinishedAfterRead: finishedBeforeReply};
  }
  const contents = await readFile(join(project, file.name), 'utf8');
  return {...result, fileMatchesEdit: contents === `${file.marker}\n`, assistantFinishedAfterEdit: finishedBeforeReply};
}

async function runPi(root, endpoint, model, timeout, runtime, file) {
  const home = join(root, 'home');
  const agent = join(root, 'agent');
  const project = join(root, 'project');
  const connections = join(root, 'connections.log');
  await Promise.all([home, agent, project].map(dir => mkdir(dir, {recursive: true})));
  const edit = file?.tool === 'edit';
  if (file) requireCheck(runtime.module, 'This Pi package does not expose the module needed for the scoped file check.');
  if (file) await writeFile(join(project, file.name), (edit ? file.original : file.marker) + '\n');
  await writeFile(connections, '');
  await writeFile(join(agent, 'settings.json'), JSON.stringify({lastChangelogVersion: runtime.version,
    retry: {enabled: false, provider: {maxRetries: 0, timeoutMs: 75000}}}));

  const toolPrompt = edit ? `Use the edit tool to replace ${JSON.stringify(file.original)} with ${JSON.stringify(file.marker)} in ${file.name}. Then reply with a short confirmation.`
    : `Use the read tool to read ${file?.name} in the current directory. Then reply with the marker from that file.`;
  const toolArgs = file ? ['--no-builtin-tools'] : ['--no-tools'];
  const args = ['--import', new URL('./network.mjs', import.meta.url).href,
    runtime.cli, '--mode', 'json', '--no-session',
    ...toolArgs, '--no-extensions',
    '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '-e', runtime.extension,
    ...(file ? ['-e', fileURLToPath(new URL('./scoped-file.mjs', import.meta.url))] : []),
    '--model', `ollama/${model}`, '--thinking', 'off', file ? toolPrompt : prompt];
  const child = spawn(process.execPath, args, {
    cwd: project, stdio: ['ignore', 'pipe', 'pipe'],
    env: {HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home,
      PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: join(root, 'sessions'),
      PI_SMOKE_CONNECTIONS: connections, OLLAMA_HOST: endpoint, PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0',
      ...(file ? {PI_SMOKE_PI_MODULE: runtime.module, PI_SMOKE_FILE: join(project, file.name), PI_SMOKE_FILE_TOOL: file.tool} : {}),
      ...(process.platform === 'win32' ? {SystemRoot: process.env.SystemRoot} : {})},
  });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
  let code, signal;
  try {
    [code, signal] = await once(child, 'close');
  } finally {
    clearTimeout(timer);
  }
  const transcript = stdout.trim().split('\n').filter(Boolean);
  const events = transcript.flatMap(line => {
    try { return [JSON.parse(line)]; }
    catch { return []; }
  });
  const assistantEvent = events.findLast(event => event.type === 'message_end' && event.message?.role === 'assistant');
  const assistant = assistantEvent?.message;
  const network = (await readFile(connections, 'utf8')).trim().split('\n');
  const ready = events.some(event => event.type === 'agent_settled' && !event.aborted);
  const hasText = assistant?.content?.some(part => part.type === 'text' && part.text.trim()) ?? false;
  const diagnostic = assistant?.errorMessage ?? stderr;
  return {code, signal, timedOut, jsonOnly: transcript.length === events.length, settled: ready, hasText,
    provider: assistant?.provider, model: assistant?.model, stopReason: assistant?.stopReason,
    attempts: network.filter(event => event === 'attempt').length, refused: network.filter(event => event === 'refused').length,
    blockedConnections: network.filter(event => event === 'blocked').length,
    ...(file ? {[file.tool]: await summarizeFileTool(events, project, file, assistantEvent)} : {}),
    diagnostic: diagnostic.includes('Cannot connect to Ollama at') ? 'ollama-connection-error'
      : /no models?|model.+not found/i.test(diagnostic) ? 'model-unavailable' : diagnostic.trim() ? 'other-pi-diagnostic' : undefined};
}

async function check(result, run) {
  const start = Date.now();
  try {
    await run(result);
    result.outcome = 'Pass';
  } catch (error) {
    result.outcome = 'Fail';
    result.diagnostic = error.message;
  } finally {
    result.durationMs = Date.now() - start;
  }
}

async function runLocalTurn(result, root, host, model, digest, runtime, file) {
  result.route = {upstream: host, method: 'POST', path: chatPath, discovered: false, chats: [], relayErrors: []};
  const relay = localRelay(host, model, digest, result.route, file);
  const endpoint = await listen(relay);
  try {
    result.pi = await runPi(root, endpoint, model, 90000, runtime, file);
  } finally {
    await close(relay);
  }
  const {pi, route} = result;
  requireCheck(!pi.timedOut && pi.code === 0 && pi.jsonOnly && pi.settled && pi.hasText &&
    pi.provider === 'ollama' && pi.model === model && pi.stopReason === 'stop',
  'Pi did not complete a normal chat turn with the selected Ollama model. See the Pi event summary.');
  const finalChat = route.chats.at(-1);
  requireCheck(pi.attempts > 0 && !pi.blockedConnections && route.discovered && !route.relayErrors.length &&
    finalChat?.normalStop && route.chats.every(chat => chat.status === 200 && chat.responseModels.length === 1 &&
      chat.responseModels[0] === model && chat.streamDone),
  'The request trace did not establish completed streams from the supplied Ollama endpoint.');
  if (file) {
    const tool = pi[file.tool];
    requireCheck(!tool.outOfScope, 'Pi attempted a tool action outside the smoke test scratch file.');
    const verified = file.tool === 'read' ? tool.markerInToolResult && tool.assistantFinishedAfterRead
      : tool.fileMatchesEdit && tool.assistantFinishedAfterEdit;
    requireCheck(tool.started && tool.succeeded && verified, file.tool === 'read'
      ? 'Pi did not return the scratch marker in a successful read tool result before completing its reply.'
      : 'Pi did not make the expected scratch file edit before completing its reply.');
    requireCheck(route.chats.every(chat => chat[`${file.tool}Only`]) && route.chats.slice(0, -1).some(chat => chat.toolStop) &&
      finalChat[`${file.tool}Results`].includes(tool.toolCallId),
    `The request trace did not show Ollama receiving the matching ${file.tool} result before the final reply.`);
  } else {
    requireCheck(route.chats.length === 1, 'Expected exactly one chat request for the smoke turn.');
  }
  const running = await ollamaJSON(host, '/api/ps', AbortSignal.timeout(4000));
  result.loadedDigest = running.models.find(item => item.digest === digest)?.digest;
  requireCheck(result.loadedDigest, 'Ollama did not report the expected digest in its local model runner.');
}

async function main() {
  const {values: {host: address, model: requestedModel, 'file-read': fileRead, 'file-edit': fileEdit,
    'pi-version': requestedVersion}} = parseArgs({options: {
    host: {type: 'string'}, model: {type: 'string'}, 'file-read': {type: 'boolean'}, 'file-edit': {type: 'boolean'},
    'pi-version': {type: 'string'},
  }});
  const fileChecks = [fileRead && {tool: 'read', key: 'fileRead'}, fileEdit && {tool: 'edit', key: 'fileEdit'}].filter(Boolean);
  for (const file of fileChecks) report[file.key] = {outcome: 'Not run'};
  requireCheck(address, `Supply a loopback endpoint. Usage: ${usage}`);
  requireCheck(requestedModel === undefined || isLocalModelTag(requestedModel),
    'Pass the full tag of an installed local model to --model.');
  requireCheck(requestedVersion === undefined || /^\d+\.\d+\.\d+(?:-[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i.test(requestedVersion),
    'Pass an exact Pi release to --pi-version, for example 1.8.0.');
  const host = new URL(address);
  requireCheck(host.protocol === 'http:' && host.hostname === loopback && !host.username && !host.password &&
    host.pathname === '/' && !host.search && !host.hash, 'Use an HTTP endpoint on 127.0.0.1, with no URL path or credentials.');
  const model = requestedModel ?? await pickModel(host.origin, fileChecks.length > 0);
  const manifest = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
  if (requestedVersion !== undefined) report.requestedPiVersion = requestedVersion;
  report.pluginVersion = manifest.version;
  report.pluginRevision = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: repo, encoding: 'utf8'}).trim();
  report.pluginSourceModified = !!execFileSync('git', ['status', '--porcelain', '--', 'index.ts', 'src', 'package-lock.json'],
    {cwd: repo, encoding: 'utf8'}).trim();
  report.endpoint = host.origin;
  report.model = model;

  const root = await mkdtemp(join(tmpdir(), 'pi-ollama-smoke-'));
  let supportsTools;
  try {
    const runtime = await preparePi(root, manifest, requestedVersion);
    report.piVersion = runtime.version;
    await check(report.live, async result => {
      const preflight = AbortSignal.timeout(10000);
      const [{version: serverVersion}, {models}] = await Promise.all([
        ollamaJSON(host.origin, '/api/version', preflight),
        ollamaJSON(host.origin, '/api/tags', preflight),
      ]);
      const entry = models.find(item => item.name === model && localTag(item));
      const modelHint = `Select an already-installed local completion model tagged ${model} on ${host.origin}.`;
      requireCheck(entry, modelHint);
      const show = await ollamaJSON(host.origin, '/api/show', preflight, {model});
      requireCheck(!show.remote_host && !show.remote_model && show.capabilities?.includes('completion'), modelHint);
      supportsTools = show.capabilities.includes('tools');
      report.serverVersion = serverVersion;
      report.digest = entry.digest;
      await runLocalTurn(result, join(root, 'live'), host.origin, model, entry.digest, runtime);
    });

    await check(report.unreachable, async result => {
      const reservation = createServer();
      const endpoint = await listen(reservation);
      await close(reservation);
      result.endpoint = endpoint;
      result.pi = await runPi(join(root, 'unreachable'), endpoint, model, 15000, runtime);
      const {pi} = result;
      requireCheck(!pi.timedOut && !pi.signal && Number.isInteger(pi.code) && pi.code !== 0 &&
        pi.attempts > 0 && pi.refused > 0 && !pi.blockedConnections && !pi.hasText && pi.stopReason !== 'stop',
      'The unused-port attempt did not prove a nonzero Pi exit after connection refusal with no fallback.');
      result.diagnostic = `Cannot connect to Ollama at ${endpoint}. Check --host and that Ollama is serving there (ECONNREFUSED).`;
    });

    if (report.live.outcome === 'Pass' && report.unreachable.outcome === 'Pass') {
      for (const file of fileChecks) {
        if (!supportsTools) {
          report[file.key] = {outcome: 'Blocked', diagnostic: `${model} does not advertise tool support. Choose a tool-capable local model.`};
        } else {
          await check(report[file.key], result => runLocalTurn(result, join(root, file.key), host.origin, model,
            report.digest, runtime, {...file, name: 'marker.txt', marker: `PI-SMOKE-${randomUUID()}`, original: 'before'}));
        }
      }
    }
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

if (!process.argv.includes('--help')) {
  try {
    await main();
  } catch (error) {
    report.error = error.code === 'ENOENT' ? 'Use a Git checkout with the pinned dependencies installed via npm ci.' : error.message;
  }
  const attempts = [['Live chat', report.live], ['Unused port', report.unreachable]];
  if (report.fileRead) attempts.push(['File read', report.fileRead]);
  if (report.fileEdit) attempts.push(['File edit', report.fileEdit]);
  const passed = attempts.every(([, attempt]) => attempt.outcome === 'Pass') && !report.error;
  report.exitCode = passed ? 0 : 1;
  process.exitCode = report.exitCode;
  for (const [label, attempt] of attempts) {
    console.error(`${label} ${attempt.outcome}${attempt.diagnostic ? ' — ' + attempt.diagnostic : ''}`);
  }
  if (report.error) console.error(report.error);
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(usage);
}
