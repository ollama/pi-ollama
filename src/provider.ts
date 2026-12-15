import {createProvider, openAICompletionsApi} from '@earendil-works/pi-ai/compat';
import {lazyStream} from '@earendil-works/pi-ai';
import type {Api, Model, ModelAuth, Provider, ProviderEnv, RefreshModelsContext, StreamOptions} from '@earendil-works/pi-ai';
import {Catalog, CLOUD_HOST, CLOUD_PREFIX, PROVIDER, serverURL} from './catalog.ts';
import {explainError, explainCloudError, OllamaConnectionError, UnsupportedImagesError} from './errors.ts';
import {cloudAuth, type KeyPrompt} from './auth.ts';

export function ollamaProvider(server: Catalog, cloud: Catalog, hasSubmittedImages: () => boolean, promptKey?: KeyPrompt, loginEnv?: ProviderEnv, resolveServerAuth?: (model: Model<Api>, options?: StreamOptions) => Promise<ModelAuth | undefined>): Provider<'openai-completions'> {
  const api = openAICompletionsApi();
  const auth = cloudAuth(undefined, promptKey).apiKey!;
  function guard(model: Model<Api>, key?: string) {
    const direct = model.id.startsWith(CLOUD_PREFIX);
    const source = direct ? cloud : server;
    if (direct) {
      if (serverURL(model.baseUrl) !== CLOUD_HOST) throw new Error('Ollama Cloud API keys can only be used with https://ollama.com/v1.');
      if (!key || key === 'ollama') throw new Error('Sign in to Ollama Cloud with /login ollama, or set OLLAMA_API_KEY.');
    }
    source.guard(model);
    if (hasSubmittedImages() && !model.input.includes('image')) throw new UnsupportedImagesError(model.id);
  }
  async function requestOptions(model: Model<Api>, options?: StreamOptions) {
    const direct = model.id.startsWith(CLOUD_PREFIX);
    const serverAuth = direct ? undefined : await resolveServerAuth?.(model, options);
    let headers = options?.headers;
    if (!direct) {
      headers = {...headers};
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'authorization') delete headers[name];
      }
      Object.assign(headers, serverAuth?.headers);
    }
    return {...options, headers, apiKey: direct ? options?.apiKey : serverAuth?.apiKey ?? 'ollama',
      onPayload: direct ? async (payload: unknown, selected: Model<Api>) => {
        const native = {...payload as object, model: model.id.slice(CLOUD_PREFIX.length)};
        return await options?.onPayload?.(native, selected) ?? native;
      } : options?.onPayload};
  }
  const delegate = createProvider<'openai-completions'>({
    id: PROVIDER,
    name: 'Ollama',
    auth: {apiKey: {
      ...auth,
      async login(interaction) {
        const credential = await auth.login!(interaction);
        return loginEnv ? {...credential, env: loginEnv} : credential;
      },
      async check(input) {
        const cloudKey = await auth.resolve(input);
        return cloudKey || server.models().length ? {type: 'api_key', source: cloudKey?.source ?? 'Ollama server'} : undefined;
      },
      async resolve(input) {
        return await auth.resolve(input) ?? {auth: {apiKey: 'ollama'}, source: 'Ollama server'};
      },
    }},
    models: [],
    api: {
      stream(model, context, options) {
        guard(model, options?.apiKey);
        return lazyStream(model, async () => api.stream(model, context, await requestOptions(model, options)), undefined, options?.signal);
      },
      streamSimple(model, context, options) {
        guard(model, options?.apiKey);
        return lazyStream(model, async () => api.streamSimple(model, context, await requestOptions(model, options)), undefined, options?.signal);
      },
    },
  });
  return {
    ...delegate,
    getModels: () => [...cloud.models(), ...server.models()],
    getAllModels: () => [...cloud.models(), ...server.models()],
    filterModels(models, credential) {
      const key = credential?.type === 'api_key' ? credential.key : undefined;
      const configured = !!((key && key !== 'ollama') || process.env.OLLAMA_API_KEY);
      // Keep cached model metadata for existing sessions, but don't offer an unreachable server in the picker.
      const unavailableEndpoint = server.discoveryError instanceof OllamaConnectionError ? `${server.host}/v1` : undefined;
      return models.filter(model => model.id.startsWith(CLOUD_PREFIX) ? configured : model.baseUrl !== unavailableEndpoint);
    },
    async refreshModels(context: RefreshModelsContext) {
      if (server.offline || !context.allowNetwork || context.signal.aborted) return;
      const key = context.credential?.type === 'api_key' ? context.credential.key : undefined;
      const configured = !server.cloudDiscoveryDisabled && !!((key && key !== 'ollama') || process.env.OLLAMA_API_KEY);
      const serverSignedIn = !server.cloudDiscoveryDisabled && await server.signedIn(context.signal, configured ? 1500 : 5000);
      await context.publish({update: () => { server.useCloudCatalog(serverSignedIn ? cloud : undefined); }});
      const results = await Promise.allSettled([server, ...(configured || serverSignedIn ? [cloud] : [])].map(async source => {
        const next = source.fork();
        try {
          await next.refresh(undefined, context.signal);
          await context.publish({update: () => { source.adopt(next); }});
        } catch (error) {
          if (context.signal.aborted) throw error;
          if (!source.directCloud && error instanceof OllamaConnectionError) {
            await context.publish({update: () => { source.discoveryError = error; }});
            return;
          }
          source.discoveryError = error instanceof Error ? error : new Error(String(error));
          const message = source.discoveryError.message;
          throw new Error(source.directCloud ? explainCloudError(message) : explainError(message, source.host), {cause: error});
        }
      }));
      const failed = results.find(result => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    },
  };
}
