import {join} from 'node:path';
import {ModelRuntime, readStoredCredential} from '@earendil-works/pi-coding-agent';
import {createProvider, openAICompletionsApi} from '@earendil-works/pi-ai/compat';
import type {ApiKeyCredential} from '@earendil-works/pi-ai';
import {CLOUD_PROVIDER, PROVIDER} from './catalog.ts';

async function credentialRuntime(authPath: string, credential?: ApiKeyCredential) {
  const runtime = await ModelRuntime.create({authPath, modelsPath: null, refreshOnCreate: false});
  if (credential) {
    runtime.registerNativeProvider(createProvider({id: PROVIDER, name: 'Ollama', models: [],
      api: openAICompletionsApi(), auth: {apiKey: {
        name: 'Ollama Cloud API key',
        async login() { return credential; },
        async resolve() { return undefined; },
      }}}));
    await runtime.login(PROVIDER, 'api_key', {prompt: async () => { throw new Error('Migration does not prompt'); }, notify() {}});
  }
  return runtime;
}

/** Retain the old server address without making it the endpoint for Cloud. */
export async function rememberServerHost(agentDir: string, host: string): Promise<boolean> {
  const authPath = join(agentDir, 'auth.json');
  const current = readStoredCredential(PROVIDER, authPath);
  if (current && current.type !== 'api_key') return false;
  if (current?.env?.OLLAMA_HOST !== undefined) return true;
  await credentialRuntime(authPath, {...current, type: 'api_key', env: {...current?.env, OLLAMA_HOST: host}});
  return true;
}

/** Move the prototype's Cloud key using Pi's credential locking and storage. */
export async function migrateCloudCredential(agentDir: string): Promise<void> {
  const authPath = join(agentDir, 'auth.json');
  const legacy = readStoredCredential(CLOUD_PROVIDER, authPath);
  if (legacy?.type !== 'api_key' || !legacy.key) return;
  const current = readStoredCredential(PROVIDER, authPath);
  if (current && current.type !== 'api_key') return;
  const runtime = await credentialRuntime(authPath, current?.key ? undefined : {...current, type: 'api_key', key: legacy.key});
  await runtime.logout(CLOUD_PROVIDER);
}
