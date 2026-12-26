import {createProvider, openAICompletionsApi} from '@earendil-works/pi-ai/compat';
import {lazyStream} from '@earendil-works/pi-ai';
import type {Api, Model, ModelAuth, Provider, ProviderEnv, RefreshModelsContext, StreamOptions} from '@earendil-works/pi-ai';
import {Catalog, CLOUD_HOST, CLOUD_PREFIX, PROVIDER, catalogModels, isDirectCloudModel, serverURL} from './catalog.ts';
import {explainError, explainCloudError, OllamaConnectionError, UnsupportedImagesError} from './errors.ts';
import {cloudAuth, type KeyPrompt} from './auth.ts';
import {hasCloudKey} from './launch.ts';
import {localOutputLimit, smallLocalWindow} from './local-context.ts';

export function ollamaProvider(server: Catalog, cloud: Catalog, hasSubmittedImages: () => boolean, promptKey?: KeyPrompt, loginEnv?: ProviderEnv, resolveServerAuth?: (model: Model<Api>, options?: StreamOptions) => Promise<ModelAuth | undefined>): Provider<'openai-completions'> {
  const api = openAICompletionsApi();
  const auth = cloudAuth(undefined, promptKey).apiKey!;
  function guard(model: Model<Api>, key?: string) {
    const direct = server.runSession ? isDirectCloudModel(model) : model.id.startsWith(CLOUD_PREFIX);
    const source = direct ? cloud : server;
    if (direct) {
      if (serverURL(model.baseUrl) !== CLOUD_HOST) throw new Error('Ollama Cloud API keys can only be used with https://ollama.com/v1.');
      if (!key || key === 'ollama') throw new Error('Sign in to Ollama Cloud with /login ollama, or set OLLAMA_API_KEY.');
    }
    if (server.runSession && !direct && model.id.endsWith(':cloud') && serverURL(model.baseUrl) !== server.host) {
      throw new Error('Cloud models must use the configured Ollama server or https://ollama.com/v1.');
    }
    source.guard(model);
    // A models.json override can still pair a local model with the Cloud endpoint.
    if (!direct && server.host !== CLOUD_HOST && serverURL(model.baseUrl) === CLOUD_HOST) {
      throw new Error(`"${model.id}" is a local model, but its address is ${CLOUD_HOST}. Remove the Ollama baseUrl override in models.json, or use /model to choose a Cloud model.`);
    }
    if (hasSubmittedImages() && !model.input.includes('image')) throw new UnsupportedImagesError(model.id);
  }
  async function requestOptions(model: Model<Api>, options?: StreamOptions, localMaxTokens?: number) {
    const direct = server.runSession ? isDirectCloudModel(model) : model.id.startsWith(CLOUD_PREFIX);
    const serverAuth = direct ? undefined : await resolveServerAuth?.(model, options);
    let headers = options?.headers;
    if (!direct) {
      headers = {...headers};
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'authorization') delete headers[name];
      }
      Object.assign(headers, serverAuth?.headers);
    }
    const nativeId = (direct ? cloud : server).entry(model.id)?.tag.name ?? model.id;
    return {...options, headers, apiKey: direct ? options?.apiKey : serverAuth?.apiKey ?? 'ollama',
      onPayload: nativeId !== model.id || localMaxTokens !== undefined ? async (payload: unknown, selected: Model<Api>) => {
        const native: Record<string, unknown> = {...payload as object, model: nativeId};
        if (localMaxTokens !== undefined) {
          const field = 'max_completion_tokens' in native ? 'max_completion_tokens' : 'max_tokens';
          native[field] = localMaxTokens;
        }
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
        const limit = server.runSession && smallLocalWindow(server, model) ? localOutputLimit(model, context, options?.maxTokens) : undefined;
        return lazyStream(model, async () => api.streamSimple(model, context, await requestOptions(model, options, limit)), undefined, options?.signal);
      },
    },
  });
  return {
    ...delegate,
    getModels: () => catalogModels(server, cloud, hasCloudKey()),
    getAllModels: () => catalogModels(server, cloud, hasCloudKey()),
    filterModels(models, credential) {
      const key = credential?.type === 'api_key' ? credential.key : undefined;
      const configured = !!(key && key !== 'ollama' || hasCloudKey());
      // Keep cached model metadata for existing sessions, but don't offer an unreachable server in the picker.
      const unavailableEndpoint = server.discoveryError instanceof OllamaConnectionError ? `${server.host}/v1` : undefined;
      if (!server.runSession) return models.filter(model => model.id.startsWith(CLOUD_PREFIX) ? configured : model.baseUrl !== unavailableEndpoint);
      return models.filter(model => (!model.id.startsWith(CLOUD_PREFIX) || model.id.endsWith(':local'))
        && (isDirectCloudModel(model) ? configured : model.baseUrl !== unavailableEndpoint));
    },
    async refreshModels(context: RefreshModelsContext) {
      if (server.offline || !context.allowNetwork || context.signal.aborted) return;
      const key = context.credential?.type === 'api_key' ? context.credential.key : undefined;
      const configured = !server.cloudDiscoveryDisabled && !!(key && key !== 'ollama' || hasCloudKey());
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
