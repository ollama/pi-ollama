import {createProvider, openAICompletionsApi} from '@earendil-works/pi-ai/compat';
import type {Api, Model, Provider, RefreshModelsContext} from '@earendil-works/pi-ai';
import {Catalog, CLOUD_HOST, serverURL} from './catalog.ts';
import {explainError, explainCloudError, OllamaConnectionError, UnsupportedImagesError} from './errors.ts';
import {cloudAuth, serverAuth, type KeyPrompt} from './auth.ts';

export function ollamaProvider(catalog: Catalog, hasSubmittedImages: () => boolean, promptKey?: KeyPrompt): Provider<'openai-completions'> {
  const api = openAICompletionsApi();
  function guard(model: Model<Api>) {
    if (catalog.directCloud && serverURL(model.baseUrl) !== CLOUD_HOST) {
      throw new Error('Ollama Cloud API keys can only be used with https://ollama.com/v1.');
    }
    catalog.guard(model);
    if (hasSubmittedImages() && !model.input.includes('image')) throw new UnsupportedImagesError(model.id);
  }
  const delegate = createProvider<'openai-completions'>({
    id: catalog.provider,
    name: catalog.directCloud ? 'Ollama Cloud (API key)' : 'Ollama server (local + Cloud)',
    baseUrl: `${catalog.host}/v1`,
    auth: catalog.directCloud ? cloudAuth(undefined, promptKey) : serverAuth(() => catalog.host),
    models: [],
    api: {
      stream(model, context, options) { guard(model); return api.stream(model, context, options); },
      streamSimple(model, context, options) { guard(model); return api.streamSimple(model, context, options); },
    },
  });
  return {
    ...delegate,
    getModels: () => catalog.models(),
    getAllModels: () => catalog.models(),
    async refreshModels(context: RefreshModelsContext) {
      if (!context.allowNetwork || context.signal.aborted) return;
      try {
        if (catalog.directCloud && context.baseUrl && serverURL(context.baseUrl) !== CLOUD_HOST) {
          throw new Error('Ollama Cloud API keys can only be used with https://ollama.com/v1.');
        }
        const next = catalog.fork(context.baseUrl ? serverURL(context.baseUrl) : catalog.host);
        await next.refresh(undefined, context.signal);
        await context.publish({update: () => { catalog.adopt(next); }});
      } catch (error) {
        if (context.signal.aborted) throw error;
        // An unused local server is optional for Cloud-only users. Explicit
        // server login and selected-model preparation still report the failure.
        if (!catalog.directCloud && error instanceof OllamaConnectionError && !catalog.models().length) {
          catalog.discoveryError = error;
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(catalog.directCloud ? explainCloudError(message) : explainError(message, catalog.host), {cause: error});
      }
    },
  };
}
