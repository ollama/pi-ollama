import {readStoredCredential} from '@earendil-works/pi-coding-agent';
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
