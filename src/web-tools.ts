import {readStoredCredential, type ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {Type, type TSchema} from 'typebox';
import {Value} from 'typebox/value';
import {resolveCloudKey} from './auth.ts';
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
  async function call<T extends TSchema>(endpoint: 'web_search' | 'web_fetch', body: object, schema: T, signal?: AbortSignal) {
    // Model-specific configuration can contain a key for a different server.
    // Read only the Pi login credential for Ollama and the Ollama Cloud environment key.
    const stored = readStoredCredential(PROVIDER);
    const savedKey = stored?.type === 'api_key' ? stored.key?.trim() : undefined;
    const resolved = await resolveCloudKey(savedKey && savedKey !== 'ollama' ? savedKey : undefined,
      () => process.env.OLLAMA_API_KEY?.trim());
    const key = resolved === 'ollama' ? undefined : resolved;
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
    if (response.status === 401) throw new Error(key ? `Ollama rejected the web tools API key. ${keyHelp}`
      : `Run ollama signin on the Ollama server to use its web tools. ${keyHelp}`);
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
      const active = new Set(pi.getActiveTools());
      if (mode === 'on') {
        const available = new Set(pi.getAllTools().map(tool => tool.name));
        if (!webTools.every(name => available.has(name))) {
          ctx.ui.notify('Pi’s tool settings exclude Ollama web tools.', 'warning');
          return;
        }
      }
      for (const name of webTools) {
        if (mode === 'on') active.add(name);
        else active.delete(name);
      }
      pi.setActiveTools([...active]);
      ctx.ui.notify(`Ollama web search and fetch are ${mode}.`, 'info');
    },
  });
}
