import {readStoredCredential, type ExtensionAPI, type ExtensionCommandContext} from '@earendil-works/pi-coding-agent';
import {Type, type TSchema} from 'typebox';
import {Value} from 'typebox/value';
import {resolveCloudKey, signedIn} from './auth.ts';
import {CLOUD_HOST, PROVIDER, type Fetch} from './catalog.ts';

// Legacy releases use web_* or ollama_web_*. Pi checks IDs even for inactive tools.
const searchTool = 'ollama_cloud_web_search';
const fetchTool = 'ollama_cloud_web_fetch';
const webTools = [searchTool, fetchTool] as const;
const keyHelp = 'Use /login ollama or set OLLAMA_API_KEY for direct access.';
const serverHelp = `Start Ollama or check OLLAMA_HOST. ${keyHelp}`;
const searchResponse = Type.Object({results: Type.Array(Type.Object({
  title: Type.String(),
  url: Type.String(),
  content: Type.String(),
}))});
const fetchResponse = Type.Object({
  title: Type.String(),
  content: Type.String(),
  links: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])),
});

export function registerWebTools(pi: ExtensionAPI, serverHost: string, request: Fetch = globalThis.fetch): void {
  let enabling: AbortController | undefined;
  const rejectedKey = process.env.OLLAMA_RUN_CLI === 'true'
    ? 'Ollama rejected the web search API key. Update OLLAMA_API_KEY and start a new chat.'
    : `Ollama rejected the web tools API key. ${keyHelp}`;

  function setWebTools(on: boolean) {
    const active = pi.getActiveTools().filter(name => name !== searchTool && name !== fetchTool);
    pi.setActiveTools(on ? [...active, ...webTools] : active);
    pi.events.emit('ollama:web-tools', on ? [...webTools] : []);
  }

  async function webKey() {
    const stored = readStoredCredential(PROVIDER);
    const savedKey = stored?.type === 'api_key' ? stored.key?.trim() : undefined;
    const resolved = await resolveCloudKey(savedKey && savedKey !== 'ollama' ? savedKey : undefined,
      () => process.env.OLLAMA_API_KEY?.trim());
    return resolved === 'ollama' ? undefined : resolved;
  }

  async function signIn(ctx: ExtensionCommandContext, signal: AbortSignal) {
    const key = await webKey();
    if (await signedIn(key ? CLOUD_HOST : serverHost, signal, key ?? '', request)) return true;
    signal.throwIfAborted();
    setWebTools(false);
    if (key) throw new Error(rejectedKey);
    if (ctx.mode !== 'tui') throw new Error('Run ollama signin, then try /web on again.');
    if (!await ctx.ui.confirm('Sign in to use web search?', 'Open Ollama in your browser.', {signal})) return false;
    signal.throwIfAborted();
    const result = await pi.exec(process.env.OLLAMA_RUN_EXECUTABLE || 'ollama', ['signin'], {signal, timeout: 10000});
    if (result.code !== 0) throw new Error('Run ollama signin in your terminal, then try /web on again.');
    const link = result.stdout.trim().split(/\s+/).find(word => word.startsWith('https://ollama.com/'));
    if (!await ctx.ui.confirm('Finished signing in?', link ?? 'Finish signing in to Ollama in your browser, then continue.', {signal})) return false;
    if (!await signedIn(serverHost, signal, '', request)) throw new Error('Finish signing in, then try /web on again.');
    return true;
  }

  async function call<T extends TSchema>(endpoint: 'web_search' | 'web_fetch', body: object, schema: T, signal?: AbortSignal) {
    const key = await webKey();
    const base = key ? `${CLOUD_HOST}/api` : `${serverHost}/api/experimental`;
    signal?.throwIfAborted();

    const deadline = AbortSignal.timeout(30_000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    function checkAbort() {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new Error(key ? 'The Ollama web request timed out. Try again.'
        : `The Ollama server web request timed out. ${serverHelp}`);
    }
    const response = await request(`${base}/${endpoint}`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', ...(key ? {Authorization: `Bearer ${key}`} : {})},
      body: JSON.stringify(body),
      signal: requestSignal,
      redirect: 'error',
    }).catch(() => {
      checkAbort();
      throw new Error(key ? 'Cannot reach Ollama web tools. Check your connection and try again.'
        : `Cannot reach the Ollama server. ${serverHelp}`);
    });
    if (response.status === 401) {
      setWebTools(false);
      if (key) throw new Error(rejectedKey);
      throw new Error(process.env.OLLAMA_RUN_CLI === 'true' ? 'Sign in with /web on to use web search.'
        : `Run ollama signin on the Ollama server to use its web tools. ${keyHelp}`);
    }
    if (!response.ok) throw new Error(`Ollama web request failed (HTTP ${response.status}).`);
    const data: unknown = await response.json().catch(() => undefined);
    checkAbort();
    if (!Value.Check(schema, data)) throw new Error('Ollama returned an invalid web response.');
    return data;
  }

  pi.registerTool({
    name: searchTool,
    label: 'Web Search',
    description: 'Search the public web through Ollama and return titles, URLs, and snippets.',
    parameters: Type.Object({
      query: Type.String({description: 'The search query', minLength: 1}),
      max_results: Type.Optional(Type.Integer({description: 'Maximum results (default 5)', minimum: 1, maximum: 10})),
    }),
    defaultActive: false,
    async execute(_id, {query, max_results = 5}, signal) {
      const {results} = await call('web_search', {query, max_results}, searchResponse, signal);
      const text = results.map(({title, url, content}, i) => `${i + 1}. ${title}\n   URL: ${url}\n   ${content}`).join('\n\n');
      return {content: [{type: 'text', text: text || 'No results found.'}], details: {results}};
    },
  });

  pi.registerTool({
    name: fetchTool,
    label: 'Web Fetch',
    description: 'Fetch the text and links from a public web page through Ollama.',
    parameters: Type.Object({url: Type.String({description: 'The public page URL', minLength: 1})}),
    defaultActive: false,
    async execute(_id, {url}, signal) {
      const {title, content, links = []} = await call('web_fetch', {url}, fetchResponse, signal);
      const found = links ?? [];
      const text = [`Title: ${title}`, '', 'Content:', content, '', `Links found: ${found.length}`,
        ...found.slice(0, 10).map(link => `  - ${link}`)].join('\n');
      return {content: [{type: 'text', text}], details: {title, content, links: found}};
    },
  });

  pi.registerCommand('web', {
    description: 'Turn Ollama web search and fetch on or off for this session',
    async handler(args, ctx) {
      const mode = args.trim();
      if (mode !== 'on' && mode !== 'off') {
        ctx.ui.notify('Use /web on or /web off.', 'info');
        return;
      }
      enabling?.abort();
      if (mode === 'off') {
        setWebTools(false);
        ctx.ui.notify('Web search is off.', 'info');
        return;
      }
      const available = new Set(pi.getAllTools().map(tool => tool.name));
      if (!webTools.every(name => available.has(name)) || process.env.OLLAMA_RUN_CLI === 'true' && !pi.getActiveTools().includes('read')) {
        ctx.ui.notify('Web search is unavailable with the current tool settings.', 'warning');
        return;
      }
      const attempt = new AbortController();
      enabling = attempt;
      const signal = ctx.signal ? AbortSignal.any([attempt.signal, ctx.signal]) : attempt.signal;
      try {
        if (await signIn(ctx, signal) && !signal.aborted) {
          setWebTools(true);
          ctx.ui.notify('Web search is on.', 'info');
        }
      } catch (error) {
        if (!signal.aborted) {
          setWebTools(false);
          ctx.ui.notify(error instanceof Error ? error.message : 'Could not enable web search.', 'warning');
        }
      } finally {
        if (enabling === attempt) enabling = undefined;
      }
    },
  });
}
