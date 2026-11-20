import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {migrateCloudCredential} from '../src/auth-migration.ts';

test('the old Cloud credential moves into Ollama without losing server settings or other credentials', async () => {
  const agentDir = await mkdtemp(join(tmpdir(), 'pi-auth-migration-'));
  const path = join(agentDir, 'auth.json');
  try {
    const other = {type: 'api_key', key: 'fixture-other-key'};
    await writeFile(path, JSON.stringify({ollama: {type: 'api_key', env: {OLLAMA_HOST: 'http://server.example.test'}},
      'ollama-cloud': {type: 'api_key', key: 'fixture-legacy-key'}, other}), {mode: 0o600});
    await migrateCloudCredential(agentDir);
    const migrated = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(migrated.ollama, {type: 'api_key', key: 'fixture-legacy-key', env: {OLLAMA_HOST: 'http://server.example.test'}});
    assert.equal(migrated['ollama-cloud'], undefined);
    assert.deepEqual(migrated.other, other);
    // Windows uses ACLs; Node's mode bits do not represent POSIX permissions.
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
    await migrateCloudCredential(agentDir);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), migrated);
    // An already-saved canonical key wins over the old prototype entry.
    await writeFile(path, JSON.stringify({...migrated, 'ollama-cloud': {type: 'api_key', key: 'fixture-old-key'}}));
    await migrateCloudCredential(agentDir);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), migrated);
  } finally { await rm(agentDir, {recursive: true, force: true}); }
});
