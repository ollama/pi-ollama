import type {Api, Model, TranscriptContext} from '@earendil-works/pi-ai';
import {calculateContextTokens, estimateTokens, generateSummaryWithUsage, type ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {isCloud, PROVIDER, type Catalog} from './catalog.ts';

export function smallLocalWindow(server: Catalog, model: Model<Api>): boolean {
  if (model.provider !== PROVIDER || model.contextWindow <= 0 || model.contextWindow > 32768 || model.id.endsWith(':cloud')) return false;
  const entry = server.entry(model.id);
  return !!entry && !isCloud(entry);
}

export function localOutputLimit(model: Model<Api>, context: TranscriptContext, callerLimit?: number): number {
  let input = 0;
  let newestTimestamp = -Infinity;
  for (const message of context.messages) {
    // A retained reply from before a new compaction summary describes the old prompt.
    const usage = message.role === 'assistant' && message.timestamp >= newestTimestamp &&
      message.stopReason !== 'error' && message.stopReason !== 'aborted' ? calculateContextTokens(message.usage) : 0;
    input = usage > 0 ? usage : input + estimateTokens(message);
    newestTimestamp = Math.max(newestTimestamp, message.timestamp);
  }
  const margin = Math.ceil(model.contextWindow / 16);
  return Math.max(1, Math.min(model.maxTokens, callerLimit ?? model.maxTokens, model.contextWindow - input - margin));
}

export function registerLocalCompaction(pi: ExtensionAPI, server: Catalog) {
  function budgets(model: Model<Api>) {
    if (!smallLocalWindow(server, model)) return;
    const settings = pi.getSettings().compaction;
    const override = settings?.modelOverrides?.[model.provider + '/' + model.id];
    if (settings?.enabled === false || override?.reserveTokens !== undefined) return;
    const reserve = Math.ceil(model.contextWindow / 5);
    return {
      threshold: model.contextWindow - reserve,
      keep: Math.min(override?.keepRecentTokens ?? settings?.keepRecentTokens ?? 1024, reserve),
    };
  }
  let pending: Promise<void> | undefined;
  pi.on('input', async (event, ctx) => {
    if (pending) await pending;
    const model = ctx.model;
    if (!model || !ctx.isIdle() || event.text.trimStart().startsWith('/')) return;
    const budget = budgets(model);
    if (!budget) return;
    const used = ctx.getContextUsage()?.tokens;
    if (!used || used < budget.keep) return;
    const incoming = estimateTokens({role: 'user', content: [{type: 'text', text: event.text}, ...(event.images ?? [])], timestamp: Date.now()});
    if (used + incoming < budget.threshold) return;
    pending = new Promise<void>(resolve => ctx.compact({onComplete: () => resolve(), onError: error => {
      if (ctx.hasUI && !error.message.startsWith('Nothing to compact') && error.message !== 'Already compacted') ctx.ui.notify(error.message, 'warning');
      resolve();
    }}));
    try { await pending; } finally { pending = undefined; }
  });
  pi.on('turn_end', async (event, ctx) => {
    const model = ctx.model;
    if (!model || event.outcome !== 'completed' || ctx.signal?.aborted) return;
    if (event.message.role !== 'assistant' || !['stop', 'toolUse'].includes(event.message.stopReason)) return;
    const budget = budgets(model);
    if (!budget) return;
    const used = ctx.getContextUsage()?.tokens;
    if (used == null || used < budget.threshold) return;
    // Keep the tool results with their assistant call when splitting a turn.
    const entries = event.context.contextEntries.filter(entry => entry.messages.length > 0);
    const roles = entries.map(entry => entry.messages[entry.messages.length - 1].role);
    const userIndex = roles.lastIndexOf('user');
    let cut = userIndex;
    if (cut < 0 || entries.slice(cut).flatMap(entry => entry.messages).reduce((sum, message) => sum + estimateTokens(message), 0) > budget.keep) {
      cut = roles.lastIndexOf('assistant');
    }
    if (cut < 1) return;
    const older = entries.slice(0, cut);
    const previous = older.find(entry => entry.sourceEntry.type === 'compaction')?.sourceEntry;
    const messages = older.flatMap(entry => entry.messages).filter(message =>
      message.role !== 'system' && message.role !== 'compactionSummary');
    if (!messages.length) return;
    if (ctx.hasUI) ctx.ui.setStatus('ollama-compaction', 'Compacting context…');
    try {
      const result = await generateSummaryWithUsage(messages, model, undefined, undefined, undefined, ctx.signal,
        undefined, previous?.type === 'compaction' ? previous.summary : undefined, pi.getThinkingLevel(),
        (selected, context, options) => ctx.modelRegistry.streamSimple(selected, context, options));
      ctx.signal?.throwIfAborted();
      let summary = result.text;
      if (event.toolResults.length && userIndex >= 0 && userIndex < cut) {
        const user = entries[userIndex].messages.find(message => message.role === 'user');
        if (user?.role === 'user' && estimateTokens(user) <= budget.keep) {
          const text = typeof user.content === 'string' ? user.content : user.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
          if (text) summary += '\n\nCurrent user request (verbatim):\n' + text;
        }
      }
      return {entries: [{type: 'compaction', summary, firstKeptEntryId: entries[cut].sourceEntry.id, usage: result.usage}]};
    } finally {
      if (ctx.hasUI) ctx.ui.setStatus('ollama-compaction', undefined);
    }
  });
}
