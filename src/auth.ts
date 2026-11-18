import {setTimeout as delay} from 'node:timers/promises';
import type {ProviderAuth, ProviderAuthInteraction} from '@earendil-works/pi-ai';
import {CLOUD_HOST, type Fetch, serverURL} from './catalog.ts';
import {OllamaConnectionError} from './errors.ts';

interface Account {signedIn: boolean; signinURL?: string}

/** Read account state; never include account responses or credentials in errors. */
export async function account(host: string, signal: AbortSignal, key?: string, request: Fetch = globalThis.fetch): Promise<Account> {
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
    throw key ? new Error('Cannot reach Ollama Cloud. Check your connection and try again.')
      : new OllamaConnectionError(host);
  }
  if (response.status === 401) {
    if (key) throw new Error('Ollama Cloud rejected the API key. Check the key and try again.');
    const data = await accountData(response) as {signin_url?: unknown};
    return {signedIn: false, signinURL: typeof data.signin_url === 'string' ? data.signin_url : undefined};
  }
  if (!response.ok) throw new Error(`Ollama account check failed (HTTP ${response.status}). Try again shortly.`);
  const data = await accountData(response) as {name?: unknown; Name?: unknown};
  // The local API normalizes account fields; direct Cloud returns Go field names.
  const name = data.name ?? data.Name;
  if (typeof name !== 'string' || !name) throw new Error('Ollama did not confirm the account. Try signing in again.');
  return {signedIn: true};
}

async function accountData(response: Response): Promise<unknown> {
  try {
    const data: unknown = await response.json();
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Keep response fragments out of errors. */ }
  throw new Error('Ollama returned an invalid account response. Try again shortly.');
}

export function trustedSigninURL(value?: string): string {
  try {
    const url = new URL(value ?? '');
    if (url.origin === CLOUD_HOST && url.pathname === '/connect' && !url.username && !url.password && !url.hash) return url.href;
  } catch { /* Report a fixed message, never the supplied URL. */ }
  throw new Error('Ollama did not provide a valid sign-in link. Run ollama signin on the Ollama server, then try again.');
}

export function serverAuth(host: () => string, request: Fetch = globalThis.fetch): ProviderAuth {
  return {apiKey: {
    name: 'Sign in through your Ollama server',
    async login(interaction: ProviderAuthInteraction) {
      const target = serverURL(host());
      let state = await account(target, interaction.signal, undefined, request);
      if (!state.signedIn) {
        const url = trustedSigninURL(state.signinURL);
        interaction.notify({type: 'auth_url', url, instructions: 'Sign in in your browser, then return to Pi. Press Escape to cancel.'});
        interaction.notify({type: 'progress', message: 'Waiting for Ollama sign-in…'});
        const deadline = Date.now() + 180000;
        while (!state.signedIn) {
          await delay(1500, undefined, {signal: interaction.signal});
          state = await account(target, interaction.signal, undefined, request);
          if (Date.now() >= deadline && !state.signedIn) throw new Error('Ollama sign-in timed out. Run /login ollama to try again.');
        }
      }
      interaction.notify({type: 'info', message: 'Ollama is connected. Choose a model with /model.'});
      // The server owns its sign-in. Pi stores only the selected server address.
      return {type: 'api_key', env: {OLLAMA_HOST: target}};
    },
    async resolve() { return {auth: {apiKey: 'ollama'}, source: 'Ollama server'}; },
  }};
}

export function checkedKey(value: string): string {
  const key = value.trim();
  if (!key || !/^[\x21-\x7e]+$/.test(key)) throw new Error('Paste the API key without spaces or line breaks.');
  return key;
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
      interaction.notify({type: 'info', message: 'Ollama Cloud is connected. Choose a model with /model.'});
      return {type: 'api_key', key};
    },
    async resolve({credential, ctx}) {
      const value = credential?.key ?? await ctx.env('OLLAMA_API_KEY');
      if (!value) return undefined;
      return {auth: {apiKey: checkedKey(value)}, source: credential?.key ? 'stored Ollama Cloud API key' : 'OLLAMA_API_KEY'};
    },
  }};
}
