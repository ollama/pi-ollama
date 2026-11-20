import {getAgentDir, SettingsManager} from '@earendil-works/pi-coding-agent';
import type {ExtensionContext, SessionShutdownEvent} from '@earendil-works/pi-coding-agent';
import {checkSettings, writeDefaultModel} from './default-model.ts';
import {requestedModel} from './launch.ts';

/** Remember interactive choices; command-line and headless runs stay temporary. */
export function rememberLastModel(args: readonly string[] = process.argv) {
  const explicit = requestedModel(args) !== undefined || args.includes('--provider');
  let ready = false, chosen = false, used = false;
  let initialChange: string | undefined;
  const lastChange = (ctx: ExtensionContext) => ctx.sessionManager.getBranch().slice().reverse().find(entry => entry.type === 'model_change')?.id;
  async function save(ctx: ExtensionContext) {
    if (ctx.mode !== 'tui' || !ctx.model || ctx.model.provider === 'unknown') return;
    try {
      const settings = SettingsManager.create(ctx.cwd, getAgentDir(), {projectTrusted: false});
      checkSettings(settings);
      if (settings.getDefaultProvider() === ctx.model.provider && settings.getDefaultModel() === ctx.model.id) return;
      await writeDefaultModel(settings, ctx.model, ctx.scopedModels);
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), 'warning');
    }
  }
  return {
    start(ctx: ExtensionContext) { ready = ctx.mode === 'tui'; if (ready) initialChange = lastChange(ctx); },
    internal(ctx: ExtensionContext) { if (ctx.mode === 'tui' && !chosen) initialChange = lastChange(ctx); },
    async select(ctx: ExtensionContext, internal: boolean) {
      if (!ready || internal || ctx.mode !== 'tui' || !ctx.model || ctx.model.provider === 'unknown') return;
      chosen = true;
      await save(ctx);
    },
    use(ctx: ExtensionContext) { if (ctx.mode === 'tui') used = true; },
    async shutdown(event: SessionShutdownEvent, ctx: ExtensionContext) {
      if (!ready || event.reason !== 'quit' || ctx.mode !== 'tui') return;
      const picked = lastChange(ctx) !== initialChange;
      if (chosen || picked || used && !explicit) await save(ctx);
    },
  };
}
