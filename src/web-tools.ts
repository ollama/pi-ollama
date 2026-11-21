import {defineTool, parseArgs, readStoredCredential, type ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {Type, type TSchema} from 'typebox';
import {Value} from 'typebox/value';
import {resolveCloudKey} from './auth.ts';
import {CLOUD_HOST, PROVIDER, type Fetch} from './catalog.ts';

const webTools = ['web_search', 'web_fetch'] as const;
const signIn = 'Run /login ollama or set OLLAMA_API_KEY.';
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

export function registerWebTools(pi: ExtensionAPI, request: Fetch = globalThis.fetch): void {
  async function call<T extends TSchema>(tool: typeof webTools[number], body: object, schema: T, signal?: AbortSignal) {
    // Model-specific configuration can contain a key for a different server.
    // Read only the Pi login credential for Ollama and the Ollama Cloud environment key.
    const stored = readStoredCredential(PROVIDER);
    const key = await resolveCloudKey(stored?.type === 'api_key' ? stored.key : undefined, () => process.env.OLLAMA_API_KEY);
    signal?.throwIfAborted();
    if (!key || key === 'ollama') throw new Error(`Ollama web tools need an API key. ${signIn}`);

    const deadline = AbortSignal.timeout(30_000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    function checkAbort() {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new Error('The Ollama web request timed out. Try again.');
    }
    const response = await request(`${CLOUD_HOST}/api/${tool}`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: `Bearer ${key}`},
      body: JSON.stringify(body),
      signal: requestSignal,
      redirect: 'error',
    }).catch(() => {
      checkAbort();
      throw new Error('Cannot reach Ollama web tools. Check your connection and try again.');
    });
    if (response.status === 401) throw new Error(`Ollama rejected the web tools API key. ${signIn}`);
    if (!response.ok) throw new Error(`Ollama web request failed (HTTP ${response.status}).`);
    const data: unknown = await response.json().catch(() => undefined);
    checkAbort();
    if (!Value.Check(schema, data)) throw new Error('Ollama returned an invalid web response.');
    return data;
  }

  const searchTool = defineTool({
    name: 'web_search',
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

  const fetchTool = defineTool({
    name: 'web_fetch',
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

  const bundledNames: string[] = [];
  pi.on('session_start', (_event, ctx) => {
    if (bundledNames.length) return;
    // Pi rejects duplicate tool names during extension loading. Once the
    // session starts, we can see which names other extensions already use.
    const registered = new Set(pi.getAllTools().map(tool => tool.name));
    for (const tool of [searchTool, fetchTool]) {
      const collides = registered.has(tool.name);
      const name = collides ? `ollama_${tool.name}` : tool.name;
      if (registered.has(name)) continue;
      pi.registerTool({
        ...tool, name,
        // While our tool is active, give the model just one tool for this
        // operation. Pi retains the old tool's active state for /web off.
        prepareLoadout: collides ? () => ({hiddenDeclarations: [tool.name]}) : undefined,
      });
      bundledNames.push(name);
    }

    // Pi applies defaultTools and additive --tools flags before these tools
    // exist. Reapply those selections for the bundled tools when needed.
    const args = parseArgs(process.argv.slice(2));
    const hasSavedLoadout = ctx.sessionManager?.getBranch().some(entry => entry.type === 'message' && entry.message.role === 'system');
    const configured = args.noTools || args.noBuiltinTools || hasSavedLoadout ? undefined : pi.getSettings().defaultTools;
    const defaults = Array.isArray(configured) ? configured : [];
    const selections = [...defaults, ...(args.tools ?? [])].reverse();
    const selected = bundledNames.filter(name => {
      const modifier = selections.find(entry => entry === `+${name}` || entry === `-${name}`);
      return modifier === undefined ? defaults.includes(name) : modifier === `+${name}`;
    });
    if (selected.length) pi.setActiveTools([...new Set([...pi.getActiveTools(), ...selected])]);
  });

  pi.registerCommand('web', {
    description: 'Turn bundled Ollama web search and fetch on or off for this session',
    async handler(args, ctx) {
      const mode = args.trim();
      if (mode !== 'on' && mode !== 'off') {
        ctx.ui.notify('Use /web on or /web off.', 'info');
        return;
      }
      const active = new Set(pi.getActiveTools());
      if (mode === 'on') {
        const available = new Set(pi.getAllTools().map(tool => tool.name));
        if (bundledNames.length !== webTools.length || !bundledNames.every(name => available.has(name))) {
          ctx.ui.notify('Pi’s tool settings exclude Ollama web tools.', 'warning');
          return;
        }
      }
      for (const name of bundledNames) {
        if (mode === 'on') active.add(name);
        else active.delete(name);
      }
      pi.setActiveTools([...active]);
      ctx.ui.notify(`Ollama web search and fetch are ${mode}.`, 'info');
    },
  });
}
