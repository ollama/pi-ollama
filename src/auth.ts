import type {ProviderAuth, ProviderAuthInteraction} from '@earendil-works/pi-ai';
import {CLOUD_HOST, type Fetch} from './catalog.ts';

/** Read account state; never include account responses or credentials in errors. */
export async function signedIn(host: string, signal: AbortSignal, key: string, request: Fetch = globalThis.fetch): Promise<boolean> {
  let response: Response;
  try {
    response = await request(`${host}/api/me`, {
      method: 'POST',
      headers: key ? {Authorization: `Bearer ${key}`} : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      redirect: 'error',
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(key ? 'Cannot reach Ollama Cloud. Check your connection and try again.' : 'Cannot reach the Ollama server. Check OLLAMA_HOST and try again.');
  }
  if (response.status === 401) return false;
  if (!response.ok) throw new Error(`Ollama account check failed (HTTP ${response.status}). Try again shortly.`);
  const data = await accountData(response) as {name?: unknown; Name?: unknown; email?: unknown; Email?: unknown};
  if ([data.name, data.Name, data.email, data.Email].some(value => typeof value === 'string' && value.trim())) return true;
  throw new Error('Ollama did not confirm the account. Try signing in again.');
}

export async function account(host: string, signal: AbortSignal, key: string, request: Fetch = globalThis.fetch): Promise<void> {
  if (!await signedIn(host, signal, key, request)) throw new Error('Ollama Cloud rejected the API key. Check the key and try again.');
}

async function accountData(response: Response): Promise<unknown> {
  try {
    const data: unknown = await response.json();
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Keep response fragments out of errors. */ }
  throw new Error('Ollama returned an invalid account response. Try again shortly.');
}

export function checkedKey(value: string): string {
  const key = value.trim();
  if (!key || !/^[\x21-\x7e]+$/.test(key)) throw new Error('Paste the API key without spaces or line breaks.');
  return key;
}

export async function resolveCloudKey(storedKey: string | undefined, environmentKey: () => string | undefined | Promise<string | undefined>): Promise<string | undefined> {
  const value = storedKey ?? await environmentKey();
  return value ? checkedKey(value) : undefined;
}

export type KeyPrompt = (interaction: ProviderAuthInteraction) => Promise<string>;

export function cloudAuth(request: Fetch = globalThis.fetch, promptKey?: KeyPrompt): ProviderAuth {
  return {apiKey: {
    name: 'Ollama Cloud API key',
    async login(interaction) {
      interaction.notify({type: 'info', message: 'Use an Ollama API key. No local Ollama server is needed.', links: [{url: `${CLOUD_HOST}/settings/keys`, label: 'Create an API key'}]});
      const key = checkedKey(await (promptKey ? promptKey(interaction)
        : interaction.prompt({type: 'secret', message: 'Ollama API key'})));
      await account(CLOUD_HOST, interaction.signal, key, request);
      interaction.notify({type: 'info', message: 'Connected to Ollama Cloud. Use /model to choose a model.'});
      return {type: 'api_key', key};
    },
    async resolve({credential, ctx}) {
      const key = await resolveCloudKey(credential?.key, () => ctx.env('OLLAMA_API_KEY'));
      if (!key) return undefined;
      return {auth: {apiKey: key}, source: credential?.key ? 'stored Ollama Cloud API key' : 'OLLAMA_API_KEY'};
    },
  }};
}
