import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs, promisify} from 'node:util';

const exec = promisify(execFile);
const checkout = fileURLToPath(new URL('../../', import.meta.url));
const defaultConfig = fileURLToPath(new URL('./coverage-models.json', import.meta.url));
const smoke = fileURLToPath(new URL('./smoke.mjs', import.meta.url));
const toolChecks = {read: 'fileRead', edit: 'fileEdit'};
const notRun = {outcome: 'Not run'};
const usage = 'npm run --silent test:e2e:coverage -- --host http://127.0.0.1:11434 [--config <file>] [--report-dir <dir>]';

function validateModels(models) {
  if (!Array.isArray(models) || models.length === 0) throw new Error('The coverage list needs at least one model.');
  const selected = new Set();
  for (const entry of models) {
    const {model, tools} = entry ?? {};
    if (typeof model !== 'string' || !/^[\w][\w./-]*:[\w.-]+$/.test(model) || /[:-]cloud$/i.test(model) || selected.has(model) ||
        !Array.isArray(tools) || tools.some(tool => typeof tool !== 'string' || !Object.hasOwn(toolChecks, tool)) ||
        new Set(tools).size !== tools.length) {
      throw new Error('Each coverage entry needs a unique local model tag and a list of distinct read or edit tools.');
    }
    selected.add(model);
  }
}

async function inspectOllama(host) {
  const signal = AbortSignal.timeout(10000);
  async function get(path) {
    const response = await fetch(host + path, {redirect: 'error', signal});
    if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status} for ${path}.`);
    return response.json();
  }
  const [version, tags] = await Promise.all([get('/api/version'), get('/api/tags')]);
  if (typeof version.version !== 'string' || !Array.isArray(tags.models)) throw new Error('Invalid Ollama model inventory.');
  return {version: version.version, models: tags.models};
}

function checksFor(tools, result) {
  return Object.fromEntries(tools.map(tool => [tool, result[toolChecks[tool]] ?? notRun]));
}

function blocked({model, tools}, diagnostic) {
  return {model, chat: {outcome: 'Blocked', diagnostic}, unusedPort: notRun,
    tools: Object.fromEntries(tools.map(tool => [tool, {outcome: 'Blocked', diagnostic}])), exitCode: 1};
}

async function runModel(host, server, spec) {
  const {model, tools} = spec;
  const installed = server.models.find(tag => tag.name === model && tag.digest && !tag.remote_model && !tag.remote_host);
  if (!installed) return blocked(spec, `Install the local model ${model} on the machine running Ollama before testing it.`);

  console.error(`Testing ${model} with Pi`);
  const flags = tools.map(tool => `--file-${tool}`);
  let output;
  try {
    output = await exec(process.execPath, [smoke, '--host', host, '--model', model, ...flags],
      {cwd: checkout, timeout: 330000, maxBuffer: 1024 * 1024});
  } catch (error) {
    output = error;
  }

  let result;
  try {
    result = JSON.parse(output.stdout);
    if (!Number.isInteger(result.exitCode)) throw new Error('Malformed smoke report.');
  } catch {
    return {model, chat: {outcome: 'Fail', diagnostic: 'The Pi smoke process exited before producing a JSON report.'},
      unusedPort: notRun, tools: checksFor(tools, {}), exitCode: 1};
  }
  const changed = result.exitCode === 0 && (result.digest !== installed.digest || result.serverVersion !== server.version);
  return {model, digest: result.digest, piVersion: result.piVersion, pluginVersion: result.pluginVersion,
    pluginRevision: result.pluginRevision, pluginSourceModified: result.pluginSourceModified,
    serverVersion: result.serverVersion, chat: result.live, unusedPort: result.unreachable, tools: checksFor(tools, result),
    error: changed ? 'The Ollama version or model digest changed during coverage.' : result.error,
    exitCode: changed || (output instanceof Error && result.exitCode === 0) ? 1 : result.exitCode};
}

function markdown(report) {
  const format = value => String(value ?? '—').replace(/[\r\n|]/g, ' ');
  const tableRows = report.models.map(entry => {
    const columns = [entry.model, entry.piVersion, entry.chat?.outcome, entry.tools.read?.outcome,
      entry.tools.edit?.outcome, entry.unusedPort?.outcome];
    return `| ${columns.map(format).join(' | ')} |`;
  });
  const rows = [
    '# Pi integration coverage',
    '',
    `Ollama ${format(report.ollamaVersion)} at ${report.endpoint} · ${report.exitCode === 0 ? 'Pass' : 'Incomplete or failed'}`,
    '',
    '| Model | Pi | Chat | File read | File edit | Unused port |',
    '| --- | --- | --- | --- | --- | --- |',
    ...tableRows,
  ];
  const notes = report.models.flatMap(entry => [...new Set([entry.error, entry.chat?.diagnostic, entry.tools.read?.diagnostic,
    entry.tools.edit?.diagnostic, entry.unusedPort?.outcome === 'Fail' && entry.unusedPort.diagnostic].filter(Boolean))]
    .map(note => `- ${entry.model} — ${format(note)}`));
  return [...rows, ...(notes.length ? ['', ...notes] : []), ''].join('\n');
}

async function main() {
  const {values} = parseArgs({options: {host: {type: 'string'}, config: {type: 'string'}, 'report-dir': {type: 'string'}}});
  if (!values.host) throw new Error(usage);
  const host = new URL(values.host);
  if (host.protocol !== 'http:' || host.hostname !== '127.0.0.1' || host.username || host.password ||
      host.pathname !== '/' || host.search || host.hash) throw new Error('Use an HTTP endpoint on 127.0.0.1 with no path or credentials.');
  const models = JSON.parse(await readFile(values.config ?? defaultConfig, 'utf8'));
  validateModels(models);
  const report = {startedAt: new Date().toISOString(), client: 'Pi', endpoint: host.origin, models: []};

  let server;
  try {
    server = await inspectOllama(host.origin);
    report.ollamaVersion = server.version;
  } catch {
    report.models = models.map(spec => blocked(spec, `Start Ollama at ${host.origin} with the selected models installed.`));
  }
  if (server) {
    for (const spec of models) {
      report.models.push(await runModel(host.origin, server, spec));
    }
  }
  report.exitCode = report.models.every(entry => entry.exitCode === 0) ? 0 : 1;
  const artifacts = join(checkout, 'artifacts');
  const requestedDir = values['report-dir'];
  await mkdir(requestedDir ?? artifacts, {recursive: true, mode: 0o700});
  const dir = requestedDir ? resolve(requestedDir) : await mkdtemp(join(artifacts, 'pi-coverage-'));
  const json = JSON.stringify(report, null, 2) + '\n';
  await Promise.all([
    writeFile(join(dir, 'report.json'), json, {mode: 0o600}),
    writeFile(join(dir, 'report.md'), markdown(report), {mode: 0o600}),
  ]);
  console.error(`Saved ${join(dir, 'report.json')} and report.md`);
  process.stdout.write(json);
  process.exitCode = report.exitCode;
}

if (process.argv.includes('--help')) {
  console.log(usage);
} else {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
