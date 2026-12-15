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

type LaunchMigration = {
  catalogChanged: boolean;
  managedAliases: Set<string>;
  defaultModel?: DefaultMigration;
};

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
export async function migrateLaunchModels(agentDir: string): Promise<LaunchMigration> {
  const result: LaunchMigration = {catalogChanged: false, managedAliases: new Set()};
  const path = join(agentDir, 'models.json');
  let original: string;
  try { original = await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result;
    throw error;
  }
  let config;
  try { config = JSON.parse(original.replace(/^\uFEFF/, '')); }
  catch { return result; } // Leave malformed or manually authored JSONC to Pi.
  if (!config || typeof config !== 'object' || Array.isArray(config)) return result;
  const provider = config.providers?.ollama;
  if (provider !== undefined && (!provider || typeof provider !== 'object' || Array.isArray(provider))) return result;
  if (provider?.models !== undefined && !Array.isArray(provider.models)) return result;
  const models: unknown[] = provider?.models ?? [];
  const hasManaged = models.some(managed);
  const originalBackup = `${path}.pre-ollama-plugin.bak`;
  let previous;
  try { previous = JSON.parse((await readFile(originalBackup, 'utf8')).replace(/^\uFEFF/, ''))?.providers?.ollama; }
  catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const backedUp: unknown[] = Array.isArray(previous?.models) ? previous.models : [];
  const kept = models.filter(model => !managed(model));
  const manualIds = new Set(kept.flatMap(model =>
    model && typeof model === 'object' && 'id' in model ? [model.id] : []));
  // The first backup retains Launch's markers after older plugins remove them.
  // A live manual definition takes precedence over that historical evidence.
  for (const model of [...models, ...backedUp]) {
    if (managed(model) && model.id && !basename(model.id).includes(':') && !manualIds.has(model.id)) {
      result.managedAliases.add(model.id);
    }
  }
  // Endpoint cleanup still requires an unchanged endpoint from the old backup.
  const oldMigration = backedUp.some(managed)
    && typeof provider?.baseUrl === 'string' && provider.baseUrl === previous.baseUrl;
  let host: string | undefined;
  if (typeof provider?.baseUrl === 'string') {
    try { host = serverURL(provider.baseUrl); } catch { /* Preserve an unrecognized manual endpoint. */ }
  }
  const moveEndpoint = !!host && host !== CLOUD_HOST;
  const removeDummy = provider?.apiKey === 'ollama';
  if (!hasManaged && !(oldMigration && (moveEndpoint || removeDummy))) return result;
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
  try {
    const mode = (await stat(path)).mode & 0o777;
    await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', {flag: 'wx', mode});
    if (await readFile(path, 'utf8') !== original) {
      throw new Error('models.json changed while migrating Launch models. Run /reload to try again.');
    }
    // Save the canonical default before retiring the entry that identifies it.
    if (hasManaged) result.defaultModel = await migrateLaunchDefault(agentDir, models);
    if (result.defaultModel && await readFile(path, 'utf8') !== original) {
      throw new Error('models.json changed while migrating Launch models. Run /reload to try again.');
    }
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
  result.catalogChanged = true;
  return result;
}
