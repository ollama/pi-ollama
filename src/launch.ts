import {getAgentDir, readStoredCredential, SettingsManager} from '@earendil-works/pi-coding-agent';
import type {ExtensionAPI, ScopedModel} from '@earendil-works/pi-coding-agent';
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

/** Save only Launch's explicit selection, using Pi's resolved model and settings writer. */
export function launchDefaultSaver(pi: ExtensionAPI) {
  const enabled = process.env.OLLAMA_LAUNCH_PI_SAVE_DEFAULT === '1';
  delete process.env.OLLAMA_LAUNCH_PI_SAVE_DEFAULT;
  if (!enabled) return;
  let initial: {defaultProvider?: string; defaultModel?: string} | undefined;
  let settings: SettingsManager | undefined;
  let previousProvider: string | undefined;
  let previousModel: string | undefined;
  let selected: {provider: string; id: string} | undefined;
  let captured = false;
  return {
    capture(model: {provider: string; id: string} | undefined) {
      if (captured) return;
      captured = true;
      if (model?.provider !== PROVIDER) return;
      selected = {provider: model.provider, id: model.id};
      initial = pi.getSettings();
      settings = SettingsManager.create(process.cwd(), getAgentDir(), {projectTrusted: false});
      previousProvider = settings.getDefaultProvider();
      previousModel = settings.getDefaultModel();
    },
    async save(scopedModels: readonly ScopedModel[] = []) {
      const choice = selected;
      if (!choice || !settings || !initial) return;
      // An explicit default saved in Pi, or by another Pi process, takes precedence.
      const current = pi.getSettings();
      if (current.defaultProvider !== initial.defaultProvider || current.defaultModel !== initial.defaultModel) return;
      await settings.reload();
      if (settings.drainErrors().length) throw new Error('Could not save Pi’s default model. Check settings.json for errors or permission problems.');
      if (settings.getDefaultProvider() !== previousProvider || settings.getDefaultModel() !== previousModel) return;
      const scope = settings.getEnabledModels();
      const reference = `${choice.provider}/${choice.id}`;
      settings.setDefaultModelAndProvider(choice.provider, choice.id);
      if (scope?.length && scopedModels.length && !scopedModels.some(item => item.model.provider === choice.provider && item.model.id === choice.id)) {
        settings.setEnabledModels([...scope, reference]);
      }
      await settings.flush();
      if (settings.drainErrors().length) throw new Error('Could not save Pi’s default model. Check settings.json for errors or permission problems.');
    },
  };
}
