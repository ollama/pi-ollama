import type {ExtensionAPI, ExtensionContext, SessionStartEvent} from '@earendil-works/pi-coding-agent';
import {buildSessionContext, getAgentDir, ModelRuntime, parseArgs, readStoredCredential, resolveCliModel} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore, InMemoryModelsStore} from '@earendil-works/pi-ai';
import {join} from 'node:path';
import {Catalog, CLOUD_HOST, CLOUD_PREFIX, CLOUD_PROVIDER, DEFAULT_HOST, PROVIDER, cloudModelId, isCloud, serverURL} from './src/catalog.ts';
import {explainError, explainCloudError, MissingModelError, OllamaConnectionError} from './src/errors.ts';
import {ollamaProvider} from './src/provider.ts';
import {migrateLaunchModels} from './src/launch-migration.ts';
import {promptCloudKey} from './src/key-input.ts';
import {migrateCloudCredential} from './src/auth-migration.ts';
import {migrateCloudSettings} from './src/settings-migration.ts';
import {hasCloudKey, launchDefaultSetup, launchFailure, wantsCloudMetadata} from './src/launch.ts';
import {registerWebTools} from './src/web-tools.ts';

export default async function ollama(pi: ExtensionAPI) {
  const migratedLaunchModels = await migrateLaunchModels(getAgentDir());
  await migrateCloudCredential(getAgentDir());
  const migratedCloudSettings = await migrateCloudSettings(getAgentDir());
  const storedServer = readStoredCredential(PROVIDER);
  const storedHost = storedServer?.type === 'api_key' ? storedServer.env?.OLLAMA_HOST : undefined;
  // Pi normalizes both --offline and truthy PI_OFFLINE values before loading extensions.
  const offline = process.env.PI_OFFLINE === '1';
  // Match Ollama's boolean environment handling for nonempty values.
  const noCloud = process.env.OLLAMA_NO_CLOUD?.trim().replace(/^["']+|["']+$/g, '') ?? '';
  const cloudDiscoveryDisabled = offline || (noCloud !== '' && !['0', 'f', 'F', 'false', 'False', 'FALSE'].includes(noCloud));
  const cloudConfigured = !cloudDiscoveryDisabled && hasCloudKey();
  const serverHost = serverURL(process.env.OLLAMA_HOST || (typeof storedHost === 'string' ? storedHost : DEFAULT_HOST));
  const catalog = new Catalog(serverHost, globalThis.fetch, false, offline, cloudDiscoveryDisabled);
  const cloud = new Catalog(CLOUD_HOST, globalThis.fetch, true, offline, cloudDiscoveryDisabled);
  async function discover(source: Catalog, timeout: number) {
    try { await source.refresh(undefined, AbortSignal.timeout(timeout)); }
    catch (error) { source.discoveryError = error instanceof Error ? error : new Error(String(error)); }
  }
  await Promise.all([discover(catalog, cloudConfigured ? 1500 : 15000), (async () => {
    if (cloudDiscoveryDisabled) return;
    const serverSignedIn = await catalog.signedIn(undefined, cloudConfigured ? 1500 : 5000);
    if (cloudConfigured || serverSignedIn || wantsCloudMetadata(process.argv)) await discover(cloud, 15000);
    catalog.useCloudCatalog(serverSignedIn ? cloud : undefined);
  })()]);
  // Pi may strip unsupported images before provider dispatch. Track only this
  // submission so old images do not block later text prompts or model switches.
  let hasSubmittedImages = false;
  let uiContext: ExtensionContext | undefined;
  let sessionReady = false;
  // Let Pi resolve manual server keys without access to stored Cloud credentials.
  const serverAuth = await ModelRuntime.create({modelsPath: join(getAgentDir(), 'models.json'),
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), refreshOnCreate: false});
  const provider = ollamaProvider(catalog, cloud, () => hasSubmittedImages, async interaction => {
    if (uiContext?.mode === 'tui' && uiContext.hasUI) return promptCloudKey(uiContext, interaction.signal);
    return interaction.prompt({type: 'secret', message: 'Ollama API key'});
  }, storedServer?.type === 'api_key' ? storedServer.env : undefined, async (model, options) => {
    const signal = options?.signal;
    await serverAuth.refresh({providers: [PROVIDER], allowNetwork: false, signal});
    return (await serverAuth.getAuth(model, {signal, env: options?.env}))?.auth;
  });
  serverAuth.registerNativeProvider({...provider, auth: {}});
  if (catalog.discoveryError instanceof OllamaConnectionError) {
    const args = parseArgs(process.argv.slice(2));
    const model = args.model?.trim() ?? '';
    const qualified = model.toLowerCase().startsWith(`${PROVIDER}/`);
    const explicitProvider = args.provider?.toLowerCase();
    const id = qualified ? model.slice(PROVIDER.length + 1) : model;
    if (id && !id.startsWith(CLOUD_PREFIX) && (explicitProvider ?? (qualified ? PROVIDER : undefined)) === PROVIDER
      && !args.help && args.listModels === undefined) {
      // Pi rejects an unresolved --model before session_start. Give its
      // resolver a chance to find a model configured for a different host.
      await serverAuth.refresh({providers: [PROVIDER], allowNetwork: false});
      const resolved = resolveCliModel({cliProvider: args.provider, cliModel: model, cliThinking: args.thinking,
        inlineApiKey: Boolean(args.apiKey), modelRuntime: serverAuth});
      if (!resolved.model || resolved.warning || serverURL(resolved.model.baseUrl) === serverHost) {
        launchFailure(`Cannot connect to Ollama at ${serverHost}.\nStart Ollama or point OLLAMA_HOST at a running Ollama server, then retry.`);
      }
    }
  }
  pi.registerProvider(provider);
  registerWebTools(pi, serverHost);
  const defaultSetup = launchDefaultSetup(pi);
  if (defaultSetup) pi.on('input', async (_, ctx) => {
    await saveDefaultFromSession(ctx);
    if (!defaultSetup.waiting || offline && ctx.model?.provider === PROVIDER
      && catalog.entry(ctx.model.id)) return;
    ctx.ui.notify('Use /model to choose your default model first.', 'info');
    return {action: 'handled'};
  });
  if (defaultSetup) pi.on('session_shutdown', (_, ctx) => saveDefaultFromSession(ctx));

  let preparing: Promise<void> | undefined;
  async function prepareSelected(ctx: ExtensionContext, selected = ctx.model) {
    const source = selected?.provider === PROVIDER ? selected.id.startsWith(CLOUD_PREFIX) ? cloud : catalog : undefined;
    if (!source || !selected || preparing) return;
    let finish!: () => void;
    preparing = new Promise<void>(resolve => { finish = resolve; });
    try {
      const host = serverURL(selected.baseUrl);
      // The provider's request guard reports an invalid Cloud endpoint normally,
      // before a real API key could be sent to a different host.
      if (source.directCloud && host !== CLOUD_HOST) return;
      if (!source.canDiscover(host)) return;
      if (host !== source.host || !source.entry(selected.id)) {
        await source.refresh(host, AbortSignal.timeout(15000));
      }
      if (ctx.hasUI) ctx.ui.setStatus('ollama', 'Checking Ollama context…');
      await source.prepare(selected.id, AbortSignal.timeout(65000), () => {
        if (ctx.hasUI) ctx.ui.setStatus('ollama', `Loading ${selected.id} in Ollama…`);
      });
      // Recompose the discovered metadata through Pi so manual models.json
      // overrides retain precedence. No default, auth, or models file is written.
      await ctx.modelRegistry.refresh({providers: [source.provider], allowNetwork: false});
      const refreshed = ctx.modelRegistry.find(source.provider, selected.id);
      if (refreshed && refreshed.contextWindow !== selected.contextWindow && ctx.model?.provider === selected.provider && ctx.model.id === selected.id) {
        await pi.setModel(refreshed);
      }
      source.guard(refreshed ?? selected);
    } catch (error) {
      // The request guard retains this expected failure. Let it produce Pi's
      // normal request error instead of also reporting an extension stack.
      if (!offline && error instanceof OllamaConnectionError && ctx.mode === 'tui' && !source.directCloud && hasCloudKey()) {
        return new Error(explainError(error.message, source.host, undefined, {suggestCloudModel: true}), {cause: error});
      }
      if (error instanceof MissingModelError || error instanceof OllamaConnectionError) return error;
      throw error;
    } finally {
      preparing = undefined;
      finish();
      if (ctx.hasUI) ctx.ui.setStatus('ollama', undefined);
    }
  }
  async function saveDefaultFromSession(ctx: ExtensionContext, preparedModel?: ExtensionContext['model']) {
    // Pi records a picker choice in the transcript even when choosing the
    // current model, which does not emit model_select.
    if (!defaultSetup) return;
    while (defaultSetup.waiting) {
      while (preparing) await preparing;
      const choice = defaultSetup.firstChoice(ctx);
      if (!choice) return;
      if (preparedModel?.provider !== choice.provider || preparedModel.id !== choice.id) {
        const model = ctx.model?.provider === choice.provider && ctx.model.id === choice.id
          ? ctx.model : ctx.modelRegistry.find(choice.provider, choice.id);
        if (!model || await prepareSelected(ctx, model)) {
          defaultSetup.rejectChoice(ctx, choice);
          continue;
        }
      }
      try {
        if (await defaultSetup.select(choice, ctx.scopedModels) && ctx.mode === 'tui') ctx.ui.notify('Default model saved.', 'info');
      } catch (error) {
        if (ctx.mode === 'tui') ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
      }
      return;
    }
  }
  async function startSession(event: SessionStartEvent, ctx: ExtensionContext) {
    uiContext = ctx;
    hasSubmittedImages = false;
    if (migratedCloudSettings && (event.reason === 'startup' || event.reason === 'reload')) {
      // Pi loads settings before extensions, including the resolved model scope.
      const notice = 'Updated saved Ollama Cloud preferences. Restart Pi to load the migrated default, model scope, and Thinking preferences.';
      if (ctx.mode === 'tui') ctx.ui.notify(notice, 'warning');
      else process.stderr.write(`Ollama: ${notice}\n`);
    }
    const branch = ctx.sessionManager?.getBranch().slice().reverse() ?? [];
    const session = buildSessionContext(branch, branch[0]?.id ?? null);
    const freshStartup = event.reason === 'startup' && session.messages.length === 0;
    let saved = session.model;
    if (freshStartup) {
      const {defaultProvider, defaultModel} = pi.getSettings();
      const migration = migratedLaunchModels.defaultModel;
      // Pi may still hold settings loaded before the extension migrated the alias.
      const id = defaultProvider === PROVIDER && migration && defaultModel === migration.previous
        ? migration.current : defaultModel;
      saved = defaultProvider && id ? {provider: defaultProvider, modelId: id} : null;
    }
    const selection = freshStartup ? undefined : branch.find(entry => entry.type === 'model_change');
    const virtualSelection = selection && ctx.modelRegistry.find(selection.provider, selection.modelId)?.api === 'virtual';
    const modelOverride = process.argv.some(arg => ['--model', '--provider', '-m'].includes(arg) || /^--(?:model|provider)=/.test(arg));
    const savedId = saved?.provider === CLOUD_PROVIDER ? cloudModelId(saved.modelId)
      : saved?.provider === PROVIDER ? saved.modelId : undefined;
    const scope = freshStartup ? ctx.scopedModels : [];
    const scopedChoice = scope.find(({model}) => model.provider === PROVIDER && model.id === savedId);
    const legacySessionAlias = !freshStartup && saved?.provider === PROVIDER
      && migratedLaunchModels.managedAliases.has(saved.modelId);
    if (savedId && (!scope.length || scopedChoice) && !virtualSelection && !modelOverride
      && (ctx.model?.provider !== PROVIDER || ctx.model.id !== savedId || legacySessionAlias)) {
      // Pi can select from an unfinished startup auth snapshot. Recheck
      // Ollama before restoring the saved conversation model or default.
      await ctx.modelRegistry.refresh({providers: [PROVIDER], allowNetwork: false});
      const replacement = ctx.modelRegistry.find(PROVIDER, savedId)
        ?? (legacySessionAlias ? ctx.modelRegistry.find(PROVIDER, `${savedId}:latest`) : undefined);
      const savedThinking = freshStartup ? scopedChoice?.thinkingLevel
        : branch.find(entry => entry.type === 'thinking_level_change')?.thinkingLevel;
      const thinking = parseArgs([...(savedThinking ? ['--thinking', savedThinking] : []), ...process.argv.slice(2)]).thinking;
      if (replacement && await pi.setModel(replacement) && thinking) pi.setThinkingLevel(thinking);
    }
    if (migratedLaunchModels.catalogChanged) {
      // Pi may have selected a model from its pre-migration snapshot. Refresh
      // all its metadata, not only context, before preparing the first request.
      await ctx.modelRegistry.refresh({providers: [PROVIDER], allowNetwork: false});
      const selected = ctx.model;
      if (selected?.provider === PROVIDER) {
        const model = ctx.modelRegistry.find(PROVIDER, selected.id);
        if (model) await pi.setModel(model);
      }
    }
    // Pi can fall back to another provider even when Ollama discovered local models.
    // Select a model in this session before arming the first-choice save handler.
    if (offline && defaultSetup && freshStartup && ctx.mode === 'tui' && !modelOverride
      && (ctx.model?.provider !== PROVIDER || ctx.model.id.startsWith(CLOUD_PREFIX))) {
      const localModels = new Set(catalog.models().map(model => model.id));
      if (localModels.size) {
        await ctx.modelRegistry.refresh({providers: [PROVIDER], allowNetwork: false});
        const candidate = ctx.modelRegistry.getAvailable().find(model => model.provider === PROVIDER
          && localModels.has(model.id) && (!scope.length || scope.some(({model: scoped}) =>
            scoped.provider === PROVIDER && scoped.id === model.id)));
        if (candidate) await pi.setModel(candidate);
      }
    }
    if (ctx.mode !== 'tui' && ctx.model?.provider === PROVIDER && ctx.model.id.startsWith(CLOUD_PREFIX) && !hasCloudKey()) {
      launchFailure('Ollama Cloud needs an API key. Run /login ollama in Pi, or set OLLAMA_API_KEY.');
    }
    const finishDefaultSetup = event.reason === 'startup' ? defaultSetup?.start(ctx) : undefined;
    const failure = finishDefaultSetup ? undefined : await prepareSelected(ctx);
    finishDefaultSetup?.();
    if (failure && ctx.mode !== 'tui') launchFailure(failure.message);
    if (failure && ctx.mode === 'tui') ctx.ui.notify(failure.message, 'error');
    if (ctx.mode === 'tui' && (event.reason === 'startup' || event.reason === 'reload')) {
      const source = ctx.model?.id.startsWith(CLOUD_PREFIX) ? cloud : catalog;
      const notice = source.discoveryNotice();
      if (notice) ctx.ui.notify(notice, 'info');
      if (!offline && (!ctx.model || ctx.model.provider === 'unknown') && catalog.discoveryError && !cloudConfigured) {
        ctx.ui.notify('Use /login ollama to connect to Ollama Cloud.', 'info');
      }
    }
  }
  pi.on('session_start', async (event, ctx) => {
    sessionReady = false;
    try { await startSession(event, ctx); }
    finally { sessionReady = true; }
  });
  pi.on('model_select', async (event, ctx) => {
    // Startup restoration and context refreshes can also call pi.setModel().
    // Pi persists Ctrl+S itself. Only first-launch setup may save an Enter choice.
    const firstSelection = defaultSetup?.waiting && sessionReady && !preparing && ctx.mode === 'tui'
      && (event.source === 'set' || event.source === 'cycle');
    const selected = ctx.model;
    const failure = await prepareSelected(ctx);
    if (failure && ctx.mode === 'tui') ctx.ui.notify(failure.message, 'error');
    if (firstSelection) {
      if (failure) defaultSetup.rejectChoice(ctx, selected);
      await saveDefaultFromSession(ctx, failure ? undefined : selected);
    }
  });
  pi.on('before_agent_start', async (event, ctx) => {
    hasSubmittedImages = event.messageType === 'user' && !!event.images?.length;
    // A user can submit while model_select is still loading context. Wait here;
    // model_select itself must stay reentrant when preparation updates metadata.
    while (preparing) await preparing;
    await prepareSelected(ctx);
  });
  pi.on('agent_end', (event, ctx) => {
    hasSubmittedImages = false;
    const last = [...event.messages].reverse().find(message => message.role === 'assistant');
    if (!ctx.hasUI && last?.role === 'assistant' && last.provider === PROVIDER && last.stopReason === 'error') process.exitCode = 1;
  });
  pi.on('message_end', (event, ctx) => {
    const message = event.message;
    if (message.role !== 'assistant' || ![PROVIDER, CLOUD_PROVIDER].includes(message.provider) || message.stopReason !== 'error') return;
    const original = message.errorMessage ?? 'Unknown Ollama request error';
    if (/^400: (?:\{\s*"message"\s*:\s*")?\S+ does not support tools(?:"[,}]|$)/.test(original)) {
      const errorMessage = `Model "${message.model}" does not support tool calling.\nUse /model to choose a model that supports tools, or relaunch Pi with --no-tools to chat.`;
      return {message: {...message, errorMessage}};
    }
    const source = message.model.startsWith(CLOUD_PREFIX) || message.provider === CLOUD_PROVIDER ? cloud : catalog;
    const entry = source.entry(message.model);
    const errorMessage = source.directCloud ? explainCloudError(original)
      : explainError(original, source.host, entry && !isCloud(entry) ? message.model : undefined,
        {suggestCloudModel: !offline && ctx.mode === 'tui' && hasCloudKey()});
    if (errorMessage !== original) return {message: {...message, errorMessage}};
  });
}
