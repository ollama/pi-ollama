import {randomUUID} from 'node:crypto';
import {readFile, rename, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {getAgentDir, ModelRuntime, readStoredCredential} from '@earendil-works/pi-coding-agent';
import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent';
import type {Provider} from '@earendil-works/pi-ai';
import {CLOUD_PREFIX, PROVIDER} from './catalog.ts';

export function requestedModel(args: readonly string[]): string | undefined {
  let selected: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break;
    if (args[i] === '--model' || args[i] === '-m') selected = args[++i];
    else if (args[i].startsWith('--model=')) selected = args[i].slice('--model='.length);
  }
  return selected;
}

export function wantsCloudMetadata(args: readonly string[]): boolean {
  const model = requestedModel(args);
  return !!model && (model.startsWith('ollama/cloud/') || model.startsWith(CLOUD_PREFIX));
}

export function hasCloudKey(): boolean {
  const credential = readStoredCredential(PROVIDER);
  return !!(process.env.OLLAMA_API_KEY || credential?.type === 'api_key' && credential.key && credential.key !== 'ollama');
}

async function state(path: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    throw new Error('Expected an object');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('Could not read the saved Ollama model. Check ollama-state.json in your Pi agent directory.');
  }
}

export async function lastOllamaModel(agentDir = getAgentDir()): Promise<string | undefined> {
  const saved = await state(join(agentDir, 'ollama-state.json'));
  return typeof saved.lastModel === 'string' ? saved.lastModel : undefined;
}

export async function rememberOllamaModel(model: string, agentDir = getAgentDir()): Promise<void> {
  const path = join(agentDir, 'ollama-state.json');
  const saved = await state(path);
  if (saved.lastModel === model) return;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({...saved, lastModel: model}, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
  }
}

export function launchFailure(message: string): never {
  process.stderr.write(`Ollama: ${message}\n`);
  process.exit(1);
}

async function signIn(ctx: ExtensionContext, provider: Provider): Promise<void> {
  const runtime = await ModelRuntime.create({modelsPath: null, refreshOnCreate: false});
  runtime.registerNativeProvider(provider);
  await runtime.login(PROVIDER, 'api_key', {
    prompt: async () => { throw new Error('Use /login ollama in interactive Pi to enter an API key.'); },
    notify(event) {
      if (event.type === 'info' || event.type === 'progress') ctx.ui.notify(event.message, 'info');
    },
  });
  const refreshed = await ctx.modelRegistry.refresh({providers: [PROVIDER], allowNetwork: true});
  const error = refreshed.errors.get(PROVIDER);
  if (error) throw error;
}

/** Launch selects Ollama only for this invocation. Pi's own resume/default rules win. */
export async function selectForLaunch(pi: ExtensionAPI, ctx: ExtensionContext, provider: Provider): Promise<void> {
  if (!pi.getFlag('ollama') || requestedModel(process.argv)
    || ctx.sessionManager.getBranch().some(entry => entry.type === 'message')) return;
  const settings = pi.getSettings();
  const preferred = await lastOllamaModel() ?? (settings.defaultProvider === PROVIDER ? settings.defaultModel : undefined);
  let selected = preferred ? ctx.modelRegistry.find(PROVIDER, preferred) : undefined;
  if (!selected && ctx.mode !== 'tui') {
    launchFailure(preferred ? `Saved model "${preferred}" is unavailable. Pass --model ollama/<model>, or run pi --ollama to choose another model.`
      : 'Choose a model with --model ollama/<model>, or run pi --ollama once to save a choice.');
  }
  if (!selected && preferred) ctx.ui.notify(`Saved Ollama model "${preferred}" is unavailable. Choose another model.`, 'info');
  while (!selected) {
    const models = ctx.modelRegistry.getAll().filter(model => model.provider === PROVIDER);
    if (!hasCloudKey() && !models.length) {
      await signIn(ctx, provider);
      continue;
    }
    const labels = models.map(model => `${model.id} — ${model.name}`);
    const signin = 'Sign in to Ollama Cloud';
    const options = hasCloudKey() ? labels : [signin, ...labels];
    if (!options.length) throw new Error('No Ollama models are available. Check your connection and use /model to try again.');
    const choice = await ctx.ui.select('Choose an Ollama model', options);
    if (!choice) return;
    if (choice === signin) { await signIn(ctx, provider); continue; }
    selected = models[labels.indexOf(choice)];
  }
  if (selected.id.startsWith(CLOUD_PREFIX) && !hasCloudKey()) {
    if (ctx.mode !== 'tui') launchFailure('Ollama Cloud needs an API key. Run /login ollama in Pi, or set OLLAMA_API_KEY.');
    await signIn(ctx, provider);
    selected = ctx.modelRegistry.find(PROVIDER, selected.id) ?? selected;
  }
  if (!await pi.setModel(selected)) throw new Error('Could not select the Ollama model. Use /login ollama or check your server connection.');
  await rememberOllamaModel(selected.id);
}
