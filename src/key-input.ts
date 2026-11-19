import {Input} from '@earendil-works/pi-tui';
import type {ExtensionContext} from '@earendil-works/pi-coding-agent';

// Keep Pi's zero-width cursor markers; masking them creates phantom key characters.
export function maskInputLine(line: string): string {
  return line.split(/(\x1b\[(?:0|7|27)m|\x1b_pi:(?:c|\/?fc)\x07)/g)
    .map((part, index) => index % 2 ? part : part.replace(/\S/gu, '*')).join('');
}

/** Pi 1.5.2 does not mask its native secret prompt. Keep the key out of rendering. */
export async function promptCloudKey(ctx: ExtensionContext, signal: AbortSignal): Promise<string> {
  let cleanup = () => {};
  try {
    const value = await ctx.ui.custom<string | undefined>((tui, _theme, _keys, done) => {
      const input = new Input({prompt: ''});
      let finished = false;
      const finish = (key?: string) => {
        if (finished) return;
        finished = true;
        cleanup();
        done(key);
      };
      const abort = () => finish();
      cleanup = () => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, {once: true});
      if (signal.aborted) queueMicrotask(abort);
      input.onSubmit = value => finish(value);
      input.onEscape = () => finish();
      return {
        get focused() { return input.focused; },
        set focused(value: boolean) { input.focused = value; },
        render(width: number) {
          return ['Ollama Cloud API key', '', 'Create a key: https://ollama.com/settings/keys', '', 'Paste your key below. It stays hidden.', '',
            ...input.render(width).map(maskInputLine), '', 'Enter to connect · Escape to cancel'];
        },
        handleInput(data: string) { input.handleInput(data); tui.requestRender(); },
        invalidate() { input.invalidate(); },
      };
    });
    if (value === undefined) throw new Error('Login cancelled');
    return value;
  } finally { cleanup(); }
}
