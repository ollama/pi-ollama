import {getAgentDir, readStoredCredential, SettingsManager} from '@earendil-works/pi-coding-agent';
import type {ExtensionAPI, ExtensionContext, ScopedModel} from '@earendil-works/pi-coding-agent';
import {CLOUD_PREFIX, PROVIDER} from './catalog.ts';

export function requestedModel(args: readonly string[]): string | undefined {
  let selected: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') break;
    if (args[i] === '--model' || args[i] === '-m') selected = args[++i];
    else if (args[i].startsWith('--model=')) selected = args[i].slice('--model='.length);
  }
  return selected;
}

export function wantsCloudMetadata(args: readonly string[]): boolean {
  const model = requestedModel(args);
  return !!model && (model.startsWith('ollama/cloud/') || model.startsWith(CLOUD_PREFIX));
}

export function hasCloudKey(): boolean {
  const credential = readStoredCredential(PROVIDER);
  return !!(process.env.OLLAMA_API_KEY || credential?.type === 'api_key' && credential.key && credential.key !== 'ollama');
}

export function launchFailure(message: string): never {
  process.stderr.write(`Ollama: ${message}\n`);
  process.exit(1);
}

/** First Launch chooses its default in Pi; explicit model arguments stay temporary. */
export function launchDefaultSetup(pi: ExtensionAPI, args: readonly string[] = process.argv) {
  const enabled = process.env.OLLAMA_LAUNCH_PI === '1';
  delete process.env.OLLAMA_LAUNCH_PI;
  if (!enabled) return;
  let started = false;
  let pending = false;
  let initialModelChange: string | undefined;
  return {
    get waiting() { return pending; },
    chosenInSession(ctx: ExtensionContext) {
      const last = ctx.sessionManager.getBranch().slice().reverse().find(entry => entry.type === 'model_change');
      return pending && last?.type === 'model_change' && last.id !== initialModelChange
        && last.provider === ctx.model?.provider && last.modelId === ctx.model.id;
    },
    start(ctx: ExtensionContext) {
      if (started) return;
      started = true;
      const current = pi.getSettings();
      if (requestedModel(args) !== undefined || current.defaultProvider && current.defaultModel
        || ctx.sessionManager.getBranch().some(entry => entry.type === 'message')) return;
      if (ctx.mode !== 'tui') {
        launchFailure('No default model is saved. Open Pi and choose one with /model, or pass --model for this run.');
      }
      // Arm only after startup migrations, so their internal model refreshes
      // cannot become the user's first choice.
      return () => {
        initialModelChange = ctx.sessionManager.getBranch().slice().reverse().find(entry => entry.type === 'model_change')?.id;
        pending = true;
        if (ctx.modelRegistry.getAvailable().length) ctx.ui.notify('Use /model to choose your default model.', 'info');
      };
    },
    async select(choice: {provider: string; id: string} | undefined, scopedModels: readonly ScopedModel[] = []) {
      if (!pending || !choice || choice.provider === 'unknown') return false;
      // Native Ctrl+S, or a default saved by another Pi process, takes precedence.
      const current = pi.getSettings();
      if (current.defaultProvider && current.defaultModel) { pending = false; return false; }
      const settings = SettingsManager.create(process.cwd(), getAgentDir(), {projectTrusted: false});
      if (settings.drainErrors().length) throw new Error('Could not save Pi’s default model. Check settings.json for errors or permission problems.');
      if (settings.getDefaultProvider() && settings.getDefaultModel()) { pending = false; return false; }
      const scope = settings.getEnabledModels();
      const reference = `${choice.provider}/${choice.id}`;
      settings.setDefaultModelAndProvider(choice.provider, choice.id);
      if (scope?.length && scopedModels.length && !scopedModels.some(item => item.model.provider === choice.provider && item.model.id === choice.id)) {
        settings.setEnabledModels([...scope, reference]);
      }
      await settings.flush();
      if (settings.drainErrors().length) throw new Error('Could not save Pi’s default model. Check settings.json for errors or permission problems.');
      pending = false;
      return true;
    },
  };
}
