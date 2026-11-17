import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent';
import {getAgentDir} from '@earendil-works/pi-coding-agent';
import {Catalog, DEFAULT_HOST, PROVIDER, isCloud, serverURL} from './src/catalog.ts';
import {explainError, MissingModelError, OllamaConnectionError} from './src/errors.ts';
import {ollamaProvider} from './src/provider.ts';
import {migrateLaunchModels} from './src/launch-migration.ts';

export default async function ollama(pi: ExtensionAPI) {
  const catalog = new Catalog(serverURL(process.env.OLLAMA_HOST || DEFAULT_HOST));
  try { await catalog.refresh(undefined, AbortSignal.timeout(15000)); }
  catch (error) {
    catalog.discoveryError = error instanceof Error ? error : new Error(String(error));
    // A fresh profile has no model to select when discovery fails. Give a useful
    // setup diagnostic without modifying other providers or swallowing the failure.
    console.error(`[Ollama] ${explainError(catalog.discoveryError.message, catalog.host)}`);
  }
  const migratedLaunchModels = !catalog.discoveryError && await migrateLaunchModels(getAgentDir());
  // Pi may strip unsupported images before provider dispatch. Track only this
  // submission so old images do not block later text prompts or model switches.
  let hasSubmittedImages = false;
  pi.registerProvider(ollamaProvider(catalog, () => hasSubmittedImages));

  let preparing: Promise<void> | undefined;
  async function prepareSelected(ctx: ExtensionContext) {
    const selected = ctx.model;
    if (selected?.provider !== PROVIDER || preparing) return;
    let finish!: () => void;
    preparing = new Promise<void>(resolve => { finish = resolve; });
    try {
      const host = serverURL(selected.baseUrl);
      if (host !== catalog.host || !catalog.entry(selected.id)) {
        await catalog.refresh(host, AbortSignal.timeout(15000));
      }
      if (ctx.hasUI) ctx.ui.setStatus('ollama', 'Checking Ollama context…');
      await catalog.prepare(selected.id, AbortSignal.timeout(65000));
      // Recompose the discovered metadata through Pi so manual models.json
      // overrides retain precedence. No default, auth, or models file is written.
      await ctx.modelRegistry.refresh({providers: [PROVIDER], allowNetwork: false});
      const refreshed = ctx.modelRegistry.find(PROVIDER, selected.id);
      if (refreshed && refreshed.contextWindow !== selected.contextWindow) await pi.setModel(refreshed);
      catalog.guard(refreshed ?? selected);
    } catch (error) {
      // The request guard retains this expected failure. Let it produce Pi's
      // normal request error instead of also reporting an extension stack.
      if (error instanceof MissingModelError || error instanceof OllamaConnectionError) return error;
      throw error;
    } finally {
      preparing = undefined;
      finish();
      if (ctx.hasUI) ctx.ui.setStatus('ollama', undefined);
    }
  }
  pi.on('session_start', async (event, ctx) => {
    hasSubmittedImages = false;
    if (migratedLaunchModels) {
      // Pi may have selected a model from its pre-migration snapshot. Refresh
      // all its metadata, not only context, before preparing the first request.
      await ctx.modelRegistry.refresh({providers: [PROVIDER], allowNetwork: false});
      const selected = ctx.model;
      if (selected?.provider === PROVIDER) {
        const model = ctx.modelRegistry.find(PROVIDER, selected.id);
        if (model) await pi.setModel(model);
      }
    }
    const failure = await prepareSelected(ctx);
    if (failure && ctx.mode === 'tui') ctx.ui.notify(failure.message, 'error');
    if (ctx.mode === 'tui' && (event.reason === 'startup' || event.reason === 'reload')) {
      const notice = catalog.discoveryNotice();
      if (notice) ctx.ui.notify(notice, 'info');
    }
  });
  pi.on('model_select', async (_, ctx) => {
    const failure = await prepareSelected(ctx);
    if (failure && ctx.mode === 'tui') ctx.ui.notify(failure.message, 'error');
  });
  pi.on('before_agent_start', async (event, ctx) => {
    hasSubmittedImages = event.messageType === 'user' && !!event.images?.length;
    // A user can submit while model_select is still loading context. Wait here;
    // model_select itself must stay reentrant when preparation updates metadata.
    while (preparing) await preparing;
    await prepareSelected(ctx);
  });
  pi.on('agent_end', () => { hasSubmittedImages = false; });
  pi.on('message_end', event => {
    const message = event.message;
    if (message.role !== 'assistant' || message.provider !== PROVIDER || message.stopReason !== 'error') return;
    const original = message.errorMessage ?? 'Unknown Ollama request error';
    const entry = catalog.entry(message.model);
    const errorMessage = explainError(original, catalog.host, entry && !isCloud(entry) ? message.model : undefined);
    if (errorMessage !== original) return {message: {...message, errorMessage}};
  });
}
