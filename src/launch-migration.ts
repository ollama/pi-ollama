import {SettingsManager} from '@earendil-works/pi-coding-agent';
import {randomUUID} from 'node:crypto';
import {readFile, rename, stat, unlink, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {CLOUD_HOST, PROVIDER, serverURL} from './catalog.ts';
import {rememberServerHost} from './auth-migration.ts';
import {checkSettings} from './default-model.ts';

function managed(model: unknown): model is {id: string; _launch: true} {
  return !!model && typeof model === 'object' && '_launch' in model && model._launch === true
    && 'id' in model && typeof model.id === 'string';
}

type DefaultMigration = {previous: string; current: string};

async function migrateLaunchDefault(agentDir: string, models: unknown[]): Promise<DefaultMigration | undefined> {
  const settings = SettingsManager.create(process.cwd(), agentDir, {projectTrusted: false});
  const {defaultProvider, defaultModel: id} = settings.getGlobalSettings();
  if (defaultProvider !== PROVIDER || typeof id !== 'string' || !id || basename(id).includes(':')) return;
  const matching = models.filter(model => model && typeof model === 'object' && 'id' in model && model.id === id);
  if (!matching.length || !matching.every(managed)) return;

  checkSettings(settings);
  // An untagged Ollama name refers to the latest tag. The marker proves
  // this was a Launch alias rather than an exact, manually configured Pi ID.
  const current = `${id}:latest`;
  settings.setDefaultModelAndProvider(PROVIDER, current);
  await settings.flush();
  checkSettings(settings);
  return {previous: id, current};
}

async function backup(path: string, original: string): Promise<void> {
  try { await writeFile(path, original, {flag: 'wx', mode: 0o600}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** Retire Launch defaults without losing manual models or their server connection. */
export async function migrateLaunchModels(agentDir: string): Promise<false | {defaultModel?: DefaultMigration}> {
  const path = join(agentDir, 'models.json');
  let original: string;
  try { original = await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  let config;
  try { config = JSON.parse(original.replace(/^\uFEFF/, '')); }
  catch { return false; } // Leave malformed or manually authored JSONC to Pi.
  const provider = config?.providers?.ollama;
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return false;
  if (provider.models !== undefined && !Array.isArray(provider.models)) return false;
  const models: unknown[] = provider.models ?? [];
  const hasManaged = models.some(managed);
  const originalBackup = `${path}.pre-ollama-plugin.bak`;
  let previous;
  try { previous = JSON.parse((await readFile(originalBackup, 'utf8')).replace(/^\uFEFF/, ''))?.providers?.ollama; }
  catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // Earlier plugin versions removed the markers but backed up the original file.
  // Only recognize an unchanged endpoint; a later manual edit remains authoritative.
  const oldMigration = Array.isArray(previous?.models) && previous.models.some(managed)
    && typeof provider.baseUrl === 'string' && provider.baseUrl === previous.baseUrl;
  if (!hasManaged && !oldMigration) return false;
  const kept = models.filter(model => !managed(model));
  let host: string | undefined;
  if (typeof provider.baseUrl === 'string') {
    try { host = serverURL(provider.baseUrl); } catch { /* Preserve an unrecognized manual endpoint. */ }
  }
  const moveEndpoint = !!host && host !== CLOUD_HOST;
  const removeDummy = provider.apiKey === 'ollama';
  if (!hasManaged && !moveEndpoint && !removeDummy) return false;
  await backup(originalBackup, original);
  // Keep a separate restore point for users already migrated by an older plugin.
  await backup(`${path}.pre-ollama-cloud.bak`, original);
  provider.models = kept;
  if (moveEndpoint && await rememberServerHost(agentDir, host!)) {
    for (const model of kept) {
      if (model && typeof model === 'object' && !Array.isArray(model) && !('baseUrl' in model)) {
        Object.assign(model, {baseUrl: provider.baseUrl});
      }
    }
    delete provider.baseUrl;
  }
  if (removeDummy) delete provider.apiKey;
  if (!kept.length) {
    delete provider.models;
    if (provider.api === 'openai-completions') delete provider.api;
  }
  if (!Object.keys(provider).length) delete config.providers.ollama;
  else if (!provider.baseUrl && !kept.length && !provider.headers && !provider.compat
    && !Object.keys(provider.modelOverrides ?? {}).length && !provider.apiKey && !provider.oauth
    && provider.authHeader === undefined) {
    // Pi requires a settings field even when only a custom display name remains.
    provider.compat = {};
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  let defaultModel: DefaultMigration | undefined;
  try {
    const mode = (await stat(path)).mode & 0o777;
    await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', {flag: 'wx', mode});
    if (await readFile(path, 'utf8') !== original) {
      throw new Error('models.json changed while migrating Launch models. Run /reload to try again.');
    }
    // Save the canonical default before retiring the entry that identifies it.
    if (hasManaged) defaultModel = await migrateLaunchDefault(agentDir, models);
    if (defaultModel && await readFile(path, 'utf8') !== original) {
      throw new Error('models.json changed while migrating Launch models. Run /reload to try again.');
    }
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
  return {defaultModel};
}
