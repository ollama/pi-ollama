import type {ModelRuntime, ScopedModel, SettingsManager} from '@earendil-works/pi-coding-agent';
import {basename} from 'node:path';

export function checkSettings(settings: SettingsManager) {
  const errors = settings.drainErrors();
  if (errors.length) throw new Error(`Could not save Pi’s default model. ${errors.map(({path, error}) => `${path ?? 'settings.json'}: ${error.message}`).join('\n')}`);
  const current = settings.getGlobalSettings();
  if (!current || typeof current !== 'object' || Array.isArray(current)
    || current.enabledModels !== undefined && (!Array.isArray(current.enabledModels) || current.enabledModels.some(pattern => typeof pattern !== 'string'))) {
    throw new Error('Could not save Pi’s default model. Check settings.json: expected an object with an optional enabledModels array of strings.');
  }
}

export async function writeDefaultModel(settings: SettingsManager, choice: {provider: string; id: string}, scopedModels?: readonly ScopedModel[]) {
  const scope = settings.getGlobalSettings().enabledModels;
  const reference = `${choice.provider}/${choice.id}`;
  const outsideScope = !scope?.includes(reference) && (scopedModels === undefined
    || scopedModels.length > 0 && !scopedModels.some(item => item.model.provider === choice.provider && item.model.id === choice.id));
  settings.setDefaultModelAndProvider(choice.provider, choice.id);
  if (scope?.length && outsideScope) settings.setEnabledModels([...scope, reference]);
  await settings.flush();
  checkSettings(settings);
}

/** Save a personal Ollama default using the caller's installed Pi SDK objects.
 * model is an ID without the ollama/ provider prefix; the returned ID is what Pi saves.
 * Pass a ModelRuntime created with refreshOnCreate: false for offline custom-ID lookup.
 * Keep SDK imports type-only so a setup extension can import this file from any checkout.
 */
export async function saveDefaultModel(model: string, {settings, models}: {settings: SettingsManager; models: ModelRuntime}): Promise<string> {
  if (!model.trim()) throw new Error('An Ollama model ID is required.');
  checkSettings(settings);
  let id = model;
  if (!id.startsWith('cloud/') && !basename(id).includes(':')) {
    const error = models.getError();
    if (error) throw new Error(error);
    if (!models.getModel('ollama', id)) id += ':latest';
  }
  await writeDefaultModel(settings, {provider: 'ollama', id});
  return id;
}
