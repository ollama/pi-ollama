import {createProvider, openAICompletionsApi} from '@earendil-works/pi-ai/compat';
import type {Api, Model, Provider, RefreshModelsContext} from '@earendil-works/pi-ai';
import {Catalog, PROVIDER, serverURL} from './catalog.ts';
import {explainError, UnsupportedImagesError} from './errors.ts';

export function ollamaProvider(catalog: Catalog, hasSubmittedImages: () => boolean): Provider<'openai-completions'> {
  const api = openAICompletionsApi();
  function guard(model: Model<Api>) {
    catalog.guard(model);
    if (hasSubmittedImages() && !model.input.includes('image')) throw new UnsupportedImagesError(model.id);
  }
  const delegate = createProvider<'openai-completions'>({
    id: PROVIDER,
    name: 'Ollama (local and Cloud)',
    baseUrl: `${catalog.host}/v1`,
    auth: {apiKey: {
      name: 'Ollama server connection',
      // Local Ollama handles Cloud sign-in itself. No Pi Cloud credential is read or copied.
      async resolve() { return {auth: {apiKey: 'ollama'}, source: 'Ollama server'}; },
    }},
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
        const next = catalog.fork(context.baseUrl ? serverURL(context.baseUrl) : catalog.host);
        await next.refresh(undefined, context.signal);
        await context.publish({update: () => { catalog.adopt(next); }});
      } catch (error) {
        if (context.signal.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(explainError(message, catalog.host), {cause: error});
      }
    },
  };
}
