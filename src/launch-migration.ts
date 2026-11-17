import {randomUUID} from 'node:crypto';
import {readFile, rename, stat, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

/** Retire only Launch-owned model definitions; Pi keeps every user-authored layer. */
export async function migrateLaunchModels(agentDir: string): Promise<boolean> {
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
  const models = config?.providers?.ollama?.models;
  if (!Array.isArray(models)) return false;
  const kept = models.filter(model => !(model && typeof model === 'object'
    && model._launch === true && typeof model.id === 'string'));
  if (kept.length === models.length) return false;

  const backup = `${path}.pre-ollama-plugin.bak`;
  try { await writeFile(backup, original, {flag: 'wx', mode: 0o600}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  config.providers.ollama.models = kept;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const mode = (await stat(path)).mode & 0o777;
    await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', {flag: 'wx', mode});
    if (await readFile(path, 'utf8') !== original) {
      throw new Error('models.json changed while migrating Launch models. Run /reload to try again.');
    }
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
  return true;
}
