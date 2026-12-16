import type { Api, Model } from '@earendil-works/pi-ai';
import {explainError, MissingModelError, OllamaConnectionError} from './errors.ts';

export const PROVIDER = 'ollama';
export const CLOUD_PROVIDER = 'ollama-cloud';
export const CLOUD_HOST = 'https://ollama.com';
export const CLOUD_PREFIX = 'cloud/';
export function cloudModelId(id: string): string { return CLOUD_PREFIX + id; }
export function runCloudId(id: string): string {
  const native = id.replace(/^cloud\//, '').replace(/:cloud$/i, '').replace(/(:[^/:]+)-cloud$/i, '$1');
  return native.replace(/:latest$/, '') + ':cloud';
}

export function runModelId(id: string): string {
  if (id.endsWith(':local')) return id.replace(/:latest:local$/, ':local');
  if (id.startsWith(CLOUD_PREFIX) || /:cloud$|:[^/:]+-cloud$/i.test(id)) return runCloudId(id);
  if (process.env.OLLAMA_TASK_SOURCE_LABELS === 'true' && !id.includes('*')) {
    return id.replace(/:local$/i, '').replace(/:latest$/, '') + ':local';
  }
  return id;
}

export function isDirectCloudModel(model: {id: string; baseUrl: string}): boolean {
  return model.id.startsWith(CLOUD_PREFIX) && !model.id.endsWith(':local') || model.id.endsWith(':cloud') && serverURL(model.baseUrl) === CLOUD_HOST;
}
export const DEFAULT_HOST = 'http://127.0.0.1:11434';
export const DEFAULT_OUTPUT_TOKENS = 65536;
const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

interface ModelDetails {context_length?: number; format?: string; runner?: string}
export interface Tag {
  name: string;
  digest?: string;
  remote_host?: string;
  remote_model?: string;
  capabilities?: string[];
  details?: ModelDetails;
}
export interface Show {
  capabilities?: string[];
  thinking?: {values?: (string | boolean)[]; default?: string | boolean};
  model_info?: Record<string, unknown>;
  parameters?: string;
  details?: ModelDetails;
  remote_model?: string;
  remote_host?: string;
}
export interface Allocation {name: string; digest?: string; context_length?: number}
interface Recommendation {model: string; max_output_tokens?: number}
export interface Entry {tag: Tag; show: Show}
export type Fetch = typeof globalThis.fetch;
interface SkippedModel {id: string; reason: string}
interface AllocationSnapshot {models: Allocation[]; revision: number}
interface ConfiguredContext {host: string; name: string; digest?: string; length: number}

export function serverURL(value = DEFAULT_HOST, bareHostPort?: string): string {
  const input = value.trim();
  const hasScheme = input.includes('://');
  const url = new URL(hasScheme ? input : `http://${input}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('OLLAMA_HOST must be an HTTP(S) server address without credentials, query, or fragment.');
  }
  const authority = input.split(/[\/\\]/, 1)[0];
  if (bareHostPort && !hasScheme && !authority.replace(/^\[[^\]]+\]/, '').includes(':')) url.port = bareHostPort;
  url.pathname = url.pathname.replace(/\/v1\/?$/, '').replace(/\/$/, '');
  return url.href.replace(/\/$/, '');
}

export function thinkingMap(show: Show): Model<Api>['thinkingLevelMap'] {
  const values = show.thinking?.values ?? [];
  const map = Object.fromEntries(LEVELS.map(level => [level, null])) as NonNullable<Model<Api>['thinkingLevelMap']>;
  if (values.includes(false)) map.off = 'none';
  if (values.includes(true)) map.medium = 'medium';
  for (const level of LEVELS) if (values.includes(level)) map[level] = level;
  return map;
}

export function advertisedContext(show: Show): number | undefined {
  const info = show.model_info ?? {};
  const architecture = info['general.architecture'];
  const declared = typeof architecture === 'string' ? info[`${architecture}.context_length`] : undefined;
  if (Number.isSafeInteger(declared) && Number(declared) > 0) return Number(declared);
  const candidates = Object.entries(info).filter(([key, value]) => key.endsWith('.context_length') && Number.isSafeInteger(value) && Number(value) > 0);
  return candidates.length === 1 ? Number(candidates[0][1]) : undefined;
}

export function isCloud(entry: Entry): boolean {
  return !!(entry.tag.remote_host || entry.tag.remote_model || entry.show.remote_host || entry.show.remote_model);
}

function modelfileContext(show: Show): number | undefined {
  // Ollama honors an explicit num_ctx for llama-server, capped by the trained
  // context. Its automatic memory fallback applies only to automatic sizes.
  if (show.details?.runner !== 'llamacpp' || show.details.format !== 'gguf'
    || !show.capabilities?.includes('completion') || typeof show.parameters !== 'string') return;
  const lines = show.parameters.split(/\r?\n/).filter(line => /^num_ctx(?:\s|$)/.test(line));
  const value = lines.length === 1 ? /^num_ctx\s+([1-9]\d*)\s*$/.exec(lines[0])?.[1] : undefined;
  const configured = Number(value);
  const maximum = advertisedContext(show);
  if (Number.isSafeInteger(configured) && maximum) return Math.min(configured, maximum);
}

function listedMetadata(tag: Tag, directCloud: boolean): Show | undefined {
  const capabilities = tag.capabilities;
  if (!capabilities?.length) return;
  if (!capabilities.includes('completion')) return {capabilities};
  // The list has no named Thinking controls. Installed Cloud aliases also need
  // /show to verify their pinned remote version is still available.
  if (capabilities.includes('thinking') || !directCloud
    && (tag.remote_host || tag.remote_model || /[:-]cloud$/i.test(tag.name))) return;
  const context = tag.details?.context_length;
  if (!Number.isSafeInteger(context) || Number(context) <= 0) return;
  return {capabilities, model_info: {'model.context_length': context}};
}

export function modelFrom(entry: Entry, host: string, allocation?: Allocation, provider = PROVIDER, maxOutputTokens?: number): Model<'openai-completions'> | undefined {
  const capabilities = entry.show.capabilities ?? [];
  if (!capabilities.includes('completion')) return undefined;
  const maximum = advertisedContext(entry.show);
  const allocated = allocation && (!entry.tag.digest || !allocation.digest || entry.tag.digest === allocation.digest)
    ? allocation.context_length : undefined;
  const contextWindow = allocated !== undefined && Number.isSafeInteger(allocated) && allocated > 0
    ? Math.min(maximum ?? allocated, allocated) : maximum;
  if (!contextWindow) return undefined;
  const outputLimit = Number.isSafeInteger(maxOutputTokens) && Number(maxOutputTokens) > 0 ? Number(maxOutputTokens) : DEFAULT_OUTPUT_TOKENS;
  const map = thinkingMap(entry.show);
  const vision = capabilities.includes('vision');
  return {
    id: entry.tag.name,
    name: `${isCloud(entry) ? 'Cloud' : 'local'} · ${vision ? 'Vision' : 'Text only'}`,
    provider,
    api: 'openai-completions',
    baseUrl: `${host}/v1`,
    input: vision ? ['text', 'image'] : ['text'],
    reasoning: Object.values(map ?? {}).some(value => typeof value === 'string' && value !== 'none'),
    thinkingLevelMap: map,
    contextWindow,
    maxTokens: Math.min(DEFAULT_OUTPUT_TOKENS, outputLimit),
    compat: {maxTokensField: 'max_tokens', supportsStore: false},
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
  };
}

export class OllamaHTTPError extends Error {
  constructor(readonly status: number, readonly path: string, message: string, readonly retiredVersion?: string) {
    super(message);
  }
}

export class Catalog {
  host: string;
  private selected?: Entry;
  private entries: Entry[] = [];
  private allocations: Allocation[] = [];
  private outputLimits = new Map<string, number>();
  private allocationRevision = 0;
  private allocationClock = {value: 0};
  private configuredContext?: ConfiguredContext;
  private shows = new Map<string, Show>();
  private unavailable: SkippedModel[] = [];
  private preparationErrors = new Map<string, Error>();
  private cloudCatalog?: Catalog;
  discoveryError?: Error;

  constructor(host: string, private readonly request: Fetch = globalThis.fetch,
    readonly directCloud = false, readonly offline = false, readonly session: 'standalone' | 'run' = 'standalone',
    readonly cloudDiscoveryDisabled = offline) {
    this.host = serverURL(host);
  }

  get runSession(): boolean { return this.session === 'run'; }

  get provider(): string { return PROVIDER; }

  canDiscover(host = this.host): boolean {
    if (this.directCloud) return !this.cloudDiscoveryDisabled;
    if (!this.offline) return true;
    const {hostname} = new URL(host);
    return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d+){3}$/.test(hostname);
  }

  fork(host = this.host): Catalog {
    const next = new Catalog(host, this.request, this.directCloud, this.offline, this.session, this.cloudDiscoveryDisabled);
    if (next.host === this.host) {
      next.entries = this.entries;
      next.selected = this.selected;
      next.allocations = this.allocations;
      next.outputLimits = this.outputLimits;
      next.allocationRevision = this.allocationRevision;
      next.allocationClock = this.allocationClock;
      next.shows = new Map(this.shows);
      next.unavailable = this.unavailable;
    }
    return next;
  }

  adopt(next: Catalog): void {
    const sameHost = this.host === next.host;
    if (!sameHost) {
      this.preparationErrors.clear();
      this.cloudCatalog = undefined;
      this.configuredContext = undefined;
      this.selected = undefined;
    }
    this.host = next.host;
    this.entries = next.entries;
    this.outputLimits = next.outputLimits;
    if (!sameHost || next.allocationRevision >= this.allocationRevision) {
      this.allocations = next.allocations;
      this.allocationRevision = next.allocationRevision;
    }
    this.allocationClock = next.allocationClock;
    this.shows = next.shows;
    this.unavailable = next.unavailable;
    this.discoveryError = next.discoveryError;
  }

  async json<T>(path: string, data?: unknown, signal?: AbortSignal, timeout = 5000): Promise<T> {
    const signals = [AbortSignal.timeout(timeout), ...(signal ? [signal] : [])];
    let response: Response;
    try {
      response = await this.request(`${this.host}${path}`, {
        ...(data === undefined ? {} : {method: 'POST', body: JSON.stringify(data), headers: {'Content-Type': 'application/json'}}),
        ...(this.offline ? {redirect: 'error'} : {}),
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new OllamaConnectionError(this.host, {cause: error});
    }
    if (!response.ok) {
      let retiredVersion: string | undefined;
      if (path === '/api/show' && response.status === 410) {
        // The response names the Cloud version behind the installed tag.
        const body: {error?: unknown} | null = await response.json().catch(() => null);
        if (typeof body?.error === 'string') {
          retiredVersion = /^([a-z0-9_][a-z0-9_./-]*(?::[a-z0-9_.-]+)?) was retired\b/i.exec(body.error)?.[1];
        }
      }
      throw new OllamaHTTPError(response.status, path, `Ollama returned HTTP ${response.status} for ${path}.`, retiredVersion);
    }
    return await response.json() as T;
  }

  async signedIn(signal?: AbortSignal, timeout = 5000): Promise<boolean> {
    try {
      const account = await this.json<{name?: unknown; Name?: unknown}>('/api/me', {}, signal, timeout);
      const name = account.name ?? account.Name;
      return typeof name === 'string' && name.length > 0;
    } catch (error) {
      if (signal?.aborted) throw error;
      return false;
    }
  }

  useCloudCatalog(cloud?: Catalog): void {
    this.cloudCatalog = cloud;
  }

  clearSelection(): void { this.selected = undefined; }

  get signedInServer(): boolean { return this.cloudCatalog !== undefined; }

  private runId(tag: Tag): string {
    if (this.directCloud || tag.remote_host || tag.remote_model || /[:-]cloud$/i.test(tag.name)) return runCloudId(tag.name);
    return runModelId(tag.name.startsWith(CLOUD_PREFIX) ? tag.name + ':local' : tag.name);
  }

  private modelEntries(): Entry[] {
    let entries = this.entries;
    if (this.cloudCatalog) {
      const installed = new Set(entries.map(({tag}) => this.runSession ? this.runId(tag) : tag.name));
      // The daemon forwards explicit :cloud requests without a local manifest.
      const remote = this.cloudCatalog.entries.map(({tag, show}) => ({
        tag: {...tag, name: this.runSession ? runCloudId(tag.name) : tag.name + ':cloud', remote_host: CLOUD_HOST, remote_model: tag.name}, show,
      })).filter(({tag}) => !installed.has(tag.name));
      entries = [...entries, ...remote].sort((a, b) => a.tag.name.localeCompare(b.tag.name));
    }
    const selected = this.selected;
    return selected ? entries.map(e => e.tag.name === selected.tag.name && e.tag.digest === selected.tag.digest ? selected : e) : entries;
  }

  models(): Model<'openai-completions'>[] {
    return this.modelEntries().flatMap(entry => {
      const allocation = this.findAllocation(entry);
      const context = this.runSession && (allocation?.context_length || entry.tag.details?.context_length);
      const info = context && !advertisedContext(entry.show)
        ? {...entry, show: {...entry.show, model_info: {'model.context_length': context}}} : entry;
      const model = modelFrom(info, this.host, allocation, this.provider, this.outputLimits.get(entry.tag.name));
      if (!model) return [];
      const configured = this.contextFromModelfile(entry);
      if (configured) model.contextWindow = Math.min(model.contextWindow, configured);
      if (this.runSession) return [{...model, id: this.runId(entry.tag)}];
      return [{...model, id: this.directCloud ? cloudModelId(model.id) : model.id,
        name: !this.directCloud && isCloud(entry) ? model.name.replace('Cloud', 'Cloud via server') : model.name}];
    });
  }

  discoveryNotice(): string | undefined {
    const models = this.models();
    const listed = new Set(models.map(model => this.directCloud ? model.id.slice(CLOUD_PREFIX.length) : model.id));
    const skipped = [...this.unavailable, ...this.modelEntries()
      .filter(entry => !listed.has(entry.tag.name))
      .filter(entry => !entry.show.capabilities?.length || entry.show.capabilities.includes('completion'))
      .map(entry => ({id: entry.tag.name, reason: advertisedContext(entry.show)
        ? 'no chat capability reported' : 'missing model metadata'}))]
      .sort((a, b) => a.id.localeCompare(b.id));
    if (!skipped.length) return undefined;
    return `Ollama: ${models.length} model${models.length === 1 ? '' : 's'} available. Couldn’t list ${skipped.length} ${skipped.length === 1 ? 'entry' : 'entries'}:\n`
      + skipped.map(model => `• ${model.id} — ${model.reason}`).join('\n');
  }

  entry(id: string): Entry | undefined {
    if (this.runSession) {
      const entries = this.modelEntries();
      return entries.find(e => e.tag.name === id) ?? entries.find(e => this.runId(e.tag) === runModelId(id));
    }
    const native = this.directCloud && id.startsWith(CLOUD_PREFIX) ? id.slice(CLOUD_PREFIX.length) : id;
    return this.modelEntries().find(item => item.tag.name === native);
  }

  private findAllocation(entry: Entry): Allocation | undefined {
    const named = this.allocations.find(item => item.name === entry.tag.name);
    if (named) return named;
    // Ollama can keep reporting the original name after `ollama cp`. Reuse
    // only one allocation with an identical manifest digest; never guess
    // between runners with different context allocations.
    if (!entry.tag.digest) return undefined;
    const matching = this.allocations.filter(item => item.digest === entry.tag.digest);
    return matching.length === 1 ? matching[0] : undefined;
  }

  allocation(id: string): number | undefined {
    const entry = this.entry(id);
    const allocated = entry && this.findAllocation(entry);
    if (!entry || !allocated || (entry.tag.digest && allocated.digest && entry.tag.digest !== allocated.digest)) return undefined;
    return Number.isSafeInteger(allocated.context_length) && Number(allocated.context_length) > 0 ? allocated.context_length : undefined;
  }

  private contextFromModelfile(entry: Entry): number | undefined {
    const configured = this.configuredContext;
    if (configured?.host === this.host && configured.name === entry.tag.name && configured.digest === entry.tag.digest
      && !isCloud(entry) && !this.findAllocation(entry)) return configured.length;
  }

  private async readConfiguredContext(entry: Entry, signal?: AbortSignal): Promise<ConfiguredContext | undefined> {
    const {name, digest, details} = entry.tag;
    if (!digest || details?.runner !== 'llamacpp' || details.format !== 'gguf' || this.findAllocation(entry)) return;
    const host = this.host;
    try {
      // The list gives the trained maximum. Read the selected model's current
      // parameters before relying on a bound while the model is unloaded.
      const show = await this.json<Show>('/api/show', {model: name}, signal, 1500);
      if (isCloud({tag: entry.tag, show})) return;
      const length = modelfileContext(show);
      if (length && host === this.host && this.entry(name)?.tag.digest === digest) return {host, name, digest, length};
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }

  private async readAllocations(signal?: AbortSignal): Promise<AllocationSnapshot> {
    // Forks share this clock so a slow discovery pass cannot replace a newer
    // selected-model check with an older /api/ps snapshot.
    const revision = ++this.allocationClock.value;
    const {models = []} = await this.json<{models?: Allocation[]}>('/api/ps', undefined, signal);
    return {models, revision};
  }

  private applyAllocations(snapshot: AllocationSnapshot): void {
    if (snapshot.revision < this.allocationRevision) return;
    this.allocations = snapshot.models;
    this.allocationRevision = snapshot.revision;
  }

  private async readOutputLimits(signal?: AbortSignal): Promise<Map<string, number>> {
    try {
      const {recommendations = []} = await this.json<{recommendations?: Recommendation[]}>('/api/experimental/model-recommendations', undefined, signal);
      return new Map(recommendations.flatMap(item => typeof item?.model === 'string'
        && Number.isSafeInteger(item.max_output_tokens) && Number(item.max_output_tokens) > 0
        ? [[item.model, Number(item.max_output_tokens)] as const] : []));
    } catch (error) {
      if (signal?.aborted) throw error;
      // Older servers and unlisted models have no published output ceiling.
      return new Map();
    }
  }

  async refresh(host = this.host, signal?: AbortSignal): Promise<void> {
    const target = serverURL(host);
    if (!this.canDiscover(target)) return;
    if (target !== this.host) {
      this.host = target; this.entries = []; this.allocations = []; this.shows.clear(); this.unavailable = [];
      this.outputLimits = new Map();
      this.cloudCatalog = undefined;
      this.allocationRevision = 0; this.allocationClock = {value: 0};
      this.preparationErrors.clear();
      this.configuredContext = undefined;
      this.selected = undefined;
    }
    if (this.runSession) {
      const [tags, outputLimits] = await Promise.all([
        this.json<{models?: Tag[]}>('/api/tags', undefined, signal),
        this.directCloud || this.cloudDiscoveryDisabled ? new Map<string, number>() : this.readOutputLimits(signal),
      ]);
      signal?.throwIfAborted();
      this.entries = (tags.models ?? []).filter(tag => !this.cloudDiscoveryDisabled
        || !(tag.remote_host || tag.remote_model || /[:-]cloud$/i.test(tag.name))).map(tag => ({
        tag: this.directCloud ? {...tag, remote_host: this.host} : tag,
        show: {capabilities: tag.capabilities?.length ? tag.capabilities : ['completion'],
          model_info: {'model.context_length': tag.details?.context_length || 1}},
      })).sort((a, b) => a.tag.name.localeCompare(b.tag.name));
      this.outputLimits = outputLimits;
      this.discoveryError = undefined;
      return;
    }
    const [tags, allocationSnapshot, outputLimits] = await Promise.all([
      this.json<{models?: Tag[]}>('/api/tags', undefined, signal),
      this.directCloud ? undefined : this.readAllocations(signal),
      // The server can fetch updated recommendations from Cloud.
      this.directCloud || this.cloudDiscoveryDisabled ? new Map<string, number>() : this.readOutputLimits(signal),
    ]);
    // The server may forward /show for Cloud tags to ollama.com.
    const pending = (tags.models ?? []).filter(tag => !this.cloudDiscoveryDisabled
      || !(tag.remote_host || tag.remote_model || /[:-]cloud$/i.test(tag.name)));
    const entries: Entry[] = [];
    const unavailable: SkippedModel[] = [];
    // Bound outstanding metadata requests without serializing the Cloud catalog
    // into many small batches. Cache fallback details by host/model/digest.
    await Promise.all(Array.from({length: Math.min(8, pending.length)}, async () => {
      while (pending.length) {
        const tag = pending.shift()!;
        const key = `${tag.name}:${tag.digest ?? ''}`;
        let show = listedMetadata(tag, this.directCloud) ?? this.shows.get(key);
        if (!show) {
          try { show = await this.json<Show>('/api/show', {model: tag.name}, signal); }
          catch (error) {
            if (signal?.aborted) throw error;
            // A stored Cloud tag may be forbidden by the server's Cloud policy.
            const cloudTag = tag.remote_host || tag.remote_model || /[:-]cloud$/i.test(tag.name);
            if (error instanceof OllamaHTTPError && ([404, 410].includes(error.status)
              || error.status === 403 && !this.directCloud && cloudTag)) {
              const cloud = this.directCloud || cloudTag;
              const reason = cloud && error.retiredVersion ? `Cloud version ${error.retiredVersion} was retired.`
                : `model details unavailable (${error.status})`;
              unavailable.push({id: tag.name, reason});
              continue;
            }
            throw error;
          }
          this.shows.set(key, show);
        }
        entries.push({tag: this.directCloud ? {...tag, remote_host: this.host} : tag, show});
      }
    }));
    if (signal?.aborted) throw signal.reason;
    this.entries = entries.sort((a, b) => a.tag.name.localeCompare(b.tag.name));
    this.outputLimits = outputLimits;
    if (allocationSnapshot) this.applyAllocations(allocationSnapshot);
    this.unavailable = unavailable;
    this.discoveryError = undefined;
  }

  async prepare(id: string, signal?: AbortSignal, onLoad?: () => void): Promise<void> {
    try {
      await this.prepareModel(id, signal, onLoad);
      this.preparationErrors.delete(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failure = error instanceof MissingModelError || error instanceof OllamaConnectionError ? error
        : new Error(explainError(message, this.host), {cause: error});
      this.preparationErrors.set(id, failure);
      throw failure;
    }
  }

  private async prepareModel(id: string, signal?: AbortSignal, onLoad?: () => void): Promise<void> {
    let entry = this.entry(id);
    if (!entry) {
      // Known Cloud aliases and installed entries with unavailable metadata
      // need model selection guidance, rather than a local download hint.
      const local = !this.directCloud && !/(?:[:\-]cloud)$/i.test(id) && !this.unavailable.some(model => model.id === id);
      throw new MissingModelError(id, this.host, local);
    }
    if (this.runSession) {
      if (entry === this.selected) return;
      this.selected = undefined;
      this.configuredContext = undefined;
      const {tag} = entry;
      const host = this.host;
      const show = await this.json<Show>('/api/show', {model: tag.name}, signal);
      const current = this.entry(id);
      if (this.host !== host || !current || current.tag.digest !== tag.digest) {
        throw new Error(`Ollama model "${id}" changed during selection. Select it again.`);
      }
      if (!show.capabilities?.includes('completion')) throw new Error(`${id} is not a chat model.`);
      entry = {tag, show};
      if (isCloud(entry) || /[:-]cloud$/i.test(tag.name)) {
        if (!advertisedContext(show) && !tag.details?.context_length) throw new Error(`Ollama did not report the context length for "${id}".`);
        this.selected = entry;
        return;
      }
    }
    if (isCloud(entry)) return;
    this.configuredContext = undefined;
    this.applyAllocations(await this.readAllocations(signal));
    if (!this.allocation(id)) {
      const length = this.runSession && modelfileContext(entry.show);
      this.configuredContext = length ? {host: this.host, name: entry.tag.name, digest: entry.tag.digest, length}
        : this.runSession ? undefined : await this.readConfiguredContext(entry, signal);
      if (this.contextFromModelfile(entry) || this.allocation(id)) {
        if (this.runSession) this.selected = entry;
        return;
      }
      // Empty prompt loads only the selected installed model. Never pull models or generate text.
      onLoad?.();
      try {
        await this.json('/api/generate', {model: entry.tag.name, prompt: '', stream: false}, signal, 60000);
      } catch (error) {
        if (error instanceof OllamaHTTPError && error.status === 404) throw new MissingModelError(id, this.host, true);
        throw error;
      }
      this.applyAllocations(await this.readAllocations(signal));
    }
    if (!this.allocation(id)) throw new Error(`Ollama did not report an active context for "${id}". Check ollama ps before retrying.`);
    if (this.runSession) this.selected = entry;
  }

  guard(model: Model<Api>): void {
    const preparationError = this.preparationErrors.get(model.id);
    if (preparationError) throw preparationError;
    const entry = this.entry(model.id);
    if (!entry) throw new Error(`Ollama model "${model.id}" is unavailable. Use /model to choose an available model.`);
    if (this.runSession && entry !== this.selected) throw new Error(`Select "${model.id}" to load its Ollama model details.`);
    if (isCloud(entry) || this.runSession && /[:-]cloud$/i.test(entry.tag.name)) return;
    const actual = this.allocation(model.id);
    const context = actual ?? this.contextFromModelfile(entry);
    if (!context) throw new Error(`The active context for "${model.id}" is unknown. Check Ollama is running, then select the model again.`);
    if (model.contextWindow > context) {
      const limit = actual ? `Ollama allocated ${context}` : `the Ollama Modelfile sets a context limit of ${context}`;
      throw new Error(`Pi is configured for ${model.contextWindow} context tokens, but ${limit}. Set the model's contextWindow to ${context}, or increase Ollama's allocation and select it again.`);
    }
  }
}

export function catalogModels(server: Catalog, cloud: Catalog, hasKey: boolean): Model<'openai-completions'>[] {
  if (!server.runSession) return [...cloud.models(), ...server.models()];
  const merged = new Map<string, Model<'openai-completions'>>();
  const serverFirst = !hasKey || server.signedInServer && !(server.discoveryError instanceof OllamaConnectionError);
  for (const source of serverFirst ? [server, cloud] : [cloud, server]) {
    for (const model of source.models()) {
      if (!merged.has(model.id)) merged.set(model.id, model);
    }
  }
  return [...merged.values()];
}
