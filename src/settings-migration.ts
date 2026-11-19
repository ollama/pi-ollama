import {SettingsManager} from '@earendil-works/pi-coding-agent';
import {CLOUD_PREFIX, CLOUD_PROVIDER, PROVIDER, cloudModelId} from './catalog.ts';

const legacyPrefix = `${CLOUD_PROVIDER}/`;
const canonicalPrefix = `${PROVIDER}/${CLOUD_PREFIX}`;
const scopeReference = (pattern: string) => pattern.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, '');

/** Keep native Pi preferences when retiring the prototype's Cloud provider. */
export async function migrateCloudSettings(agentDir: string): Promise<boolean> {
  const settings = SettingsManager.create(process.cwd(), agentDir, {projectTrusted: false});
  if (settings.drainErrors().length) return false;
  const current = settings.getGlobalSettings();
  let changed = false;
  if (current.defaultProvider === CLOUD_PROVIDER && current.defaultModel) {
    settings.setDefaultModelAndProvider(PROVIDER, cloudModelId(current.defaultModel));
    changed = true;
  }
  if (current.enabledModels?.some(pattern => pattern.startsWith(legacyPrefix))) {
    // An explicit canonical scope also wins when its Thinking suffix differs.
    const canonical = new Set(current.enabledModels.filter(pattern => !pattern.startsWith(legacyPrefix)).map(scopeReference));
    const scope = current.enabledModels.flatMap(pattern => {
      if (!pattern.startsWith(legacyPrefix)) return [pattern];
      const replacement = canonicalPrefix + pattern.slice(legacyPrefix.length);
      const reference = scopeReference(replacement);
      if (canonical.has(reference)) return [];
      canonical.add(reference);
      return [replacement];
    });
    settings.setEnabledModels(scope);
    changed = true;
  }
  for (const [reference, level] of Object.entries(current.modelThinkingLevels ?? {})) {
    if (!reference.startsWith(legacyPrefix)) continue;
    const id = cloudModelId(reference.slice(legacyPrefix.length));
    if (!Object.hasOwn(current.modelThinkingLevels!, `${PROVIDER}/${id}`)) {
      settings.setModelThinkingLevel(PROVIDER, id, level);
    }
    settings.removeModelThinkingLevel(CLOUD_PROVIDER, reference.slice(legacyPrefix.length));
    changed = true;
  }
  if (changed) {
    await settings.flush();
    if (settings.drainErrors().length) throw new Error('Could not migrate Ollama Cloud preferences. Check settings.json for permission problems, then restart Pi.');
  }
  return changed;
}
