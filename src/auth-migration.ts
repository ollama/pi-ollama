import {join} from 'node:path';
import {ModelRuntime, readStoredCredential} from '@earendil-works/pi-coding-agent';
import {createProvider, openAICompletionsApi} from '@earendil-works/pi-ai/compat';
import {CLOUD_PROVIDER, PROVIDER} from './catalog.ts';

/** Move the prototype's Cloud key using Pi's credential locking and storage. */
export async function migrateCloudCredential(agentDir: string): Promise<void> {
  const authPath = join(agentDir, 'auth.json');
  const legacy = readStoredCredential(CLOUD_PROVIDER, authPath);
  if (legacy?.type !== 'api_key' || !legacy.key) return;
  const current = readStoredCredential(PROVIDER, authPath);
  if (current && current.type !== 'api_key') return;
  const runtime = await ModelRuntime.create({authPath, modelsPath: null, refreshOnCreate: false});
  if (!current?.key) {
    runtime.registerNativeProvider(createProvider({id: PROVIDER, name: 'Ollama', models: [],
      api: openAICompletionsApi(), auth: {apiKey: {
        name: 'Ollama Cloud API key',
        async login() { return {...current, type: 'api_key', key: legacy.key}; },
        async resolve() { return undefined; },
      }}}));
    await runtime.login(PROVIDER, 'api_key', {prompt: async () => { throw new Error('Migration does not prompt'); }, notify() {}});
  }
  await runtime.logout(CLOUD_PROVIDER);
}
