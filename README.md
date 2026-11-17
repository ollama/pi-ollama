# Ollama for Pi

Use local Ollama models and Ollama Cloud models in Pi with a provider plugin.
Models, Vision support, Thinking controls, and context limits come from your
configured Ollama server.

Early prototype. This is not an official Ollama integration yet. The package
has not been published to npm.

## Prerequisites

- Pi 1.5.2, the tested client version.
- A running Ollama server with models installed.
- For Cloud models, an Ollama account signed in on that server.

## Get started

```sh
git clone https://github.com/hoyyeva/pi-ollama.git
cd pi-ollama
pi install "$PWD"
ollama ls
pi
```

In Pi, open `/model` and choose an Ollama model. The picker labels models as
local or Cloud, and Vision or Text only. Opening `/model` refreshes the list.
No manual provider `models.json` is required.

For Cloud models, sign in on the Ollama server if needed:

```sh
ollama signin
```

Return to Pi and choose an available Cloud model with `/model`. The plugin
reuses the server's sign-in. Use `OLLAMA_HOST` if your server is on another host.

## Test with Pi

Follow [the manual test steps](TESTING.md) for images, tools, Thinking, context,
model switching, conversation continuation, and errors. Start Pi directly with
`pi` for these tests.

To select a model from the command line, use an ID shown by `ollama ls`:

```sh
pi --model ollama/qwen3.6:27b
```

The example model must already be installed on the selected Ollama server.
The plugin does not download models.

## Settings and limits

- Existing manual model overrides and saved Pi defaults are preserved.
- Legacy model entries marked `_launch: true` are backed up to
  `models.json.pre-ollama-plugin.bak` before removal. Other entries remain.
- Local context uses Ollama's active allocation, which can be smaller than the
  model's advertised maximum. The default reply allowance is 4096 tokens.
- Thinking choices follow the model's supported controls. Boolean controls use
  Pi's off/medium choices; models with named levels expose those levels.
- A new image on a Text only model gives guidance to choose a Vision model.
  HEIC conversion is not included. Use valid PNG or JPEG images.
- Large-attachment reply truncation and some image-file errors remain known Pi
  limitations. Direct Cloud API-key access is not implemented by this plugin.

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

## Acknowledgment

Inspired by Fabio Rehm's community [pi-ollama-cloud](https://github.com/fgrehm/pi-ollama-cloud),
which demonstrated the persistent Pi-package approach. This implementation was
written independently.
