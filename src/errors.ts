const serverConnectionHint = 'Start Ollama and check OLLAMA_HOST or the configured server address, then try again.';
const cloudConnectionHint = 'Open /model. Choose a model that starts with cloud/ to connect directly to Ollama Cloud.';

export function missingLocalModelMessage(id: string): string {
  const argument = /^[a-z0-9_./:-]+$/i.test(id) ? id : `'${id.replaceAll("'", "'\\''")}'`;
  return `Model "${id}" isn’t installed on this Ollama server.\n\nChoose an installed model with /model, or download it:\n  ollama pull ${argument}\n\nAfter downloading, run /reload in Pi.`;
}

export class MissingModelError extends Error {
  constructor(id: string, host: string, local: boolean) {
    super(local ? missingLocalModelMessage(id)
      : `Ollama model "${id}" is unavailable on ${host}. Use /model to choose an available model.`);
  }
}

export class OllamaConnectionError extends Error {
  constructor(host: string, options?: ErrorOptions) {
    super(`Cannot connect to Ollama at ${host}.\n${serverConnectionHint}`, options);
  }
}

export class UnsupportedImagesError extends Error {
  constructor(id: string) {
    super(`Model "${id}" cannot read images. Use /model to choose a Vision model, or remove the image and try again.`);
  }
}

export function explainError(message: string, host: string, localModel?: string, options?: {suggestCloudModel?: boolean}): string {
  if (options?.suggestCloudModel && message.startsWith('Cannot connect to Ollama at ')) {
    return message.replace(serverConnectionHint, cloudConnectionHint);
  }
  if (/^(Model ".*" (?:isn’t installed on this Ollama server|cannot read images)\.|Ollama rejected authentication\.|Ollama denied access\.|Ollama reached a usage or rate limit |Ollama is temporarily unavailable |The Ollama model is unavailable on |Cannot connect to Ollama at )/.test(message)) return message;
  if (/\b401\b|unauthorized/i.test(message)) {
    return `Ollama rejected authentication. For Cloud through this server, run ollama signin on the Ollama server, or use /login ollama in Pi for direct Cloud access.\nDetails: ${message}`;
  }
  if (/\b403\b|forbidden/i.test(message)) {
    return `Ollama denied access. Check the account's access to this model and the selected Ollama server.\nDetails: ${message}`;
  }
  if (/\b404\b|model .+not found/i.test(message)) {
    if (localModel && !/\b410\b/.test(message)) return missingLocalModelMessage(localModel);
    return `The Ollama model is unavailable on ${host}. Use /model to refresh and choose an available model; verify installed models with ollama list.\nDetails: ${message}`;
  }
  if (/\b429\b/.test(message)) {
    return `Ollama reached a usage or rate limit (HTTP 429). Check your account's usage and limits before retrying.\nDetails: ${message}`;
  }
  if (/\b503\b/.test(message)) {
    return `Ollama is temporarily unavailable (HTTP 503). Try again shortly. If this continues, check the Ollama server or proxy.\nDetails: ${message}`;
  }
  if (/ECONNREFUSED|connection error|fetch failed|cannot reach|connect ETIMEDOUT/i.test(message)) {
    const hint = options?.suggestCloudModel ? cloudConnectionHint : serverConnectionHint;
    return `Cannot connect to Ollama at ${host}.\n${hint}\nDetails: ${message}`;
  }
  // Leave other diagnostics, including overflow signals, to Pi's native recovery.
  return message;
}

export function explainCloudError(message: string): string {
  if (/^Ollama Cloud rejected the API key\./.test(message)) return message;
  if (/\b401\b|unauthorized/i.test(message)) {
    return `Ollama Cloud rejected the API key. Run /login ollama in Pi, or update OLLAMA_API_KEY.\nDetails: ${message}`;
  }
  if (/\b404\b|model .+not found/i.test(message)) {
    return `The Ollama Cloud model is unavailable. Use /model to choose an available Cloud model.\nDetails: ${message}`;
  }
  if (/ECONNREFUSED|connection error|fetch failed|connect ETIMEDOUT/i.test(message)) {
    return `Cannot reach Ollama Cloud. Check your connection and try again.\nDetails: ${message}`;
  }
  return explainError(message, 'https://ollama.com');
}
