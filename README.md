# Ollama for Pi

Use local and Cloud Ollama models in [Pi](https://pi.dev/).
Still an early prototype.

## Install

Requires Pi 1.5.2 or newer.

```sh
pi install https://github.com/ollama/pi-ollama
```

Install once. Afterward, open Pi with `pi`.

## Local models

With [Ollama](https://ollama.com/download) installed and running, pull a model,
for example:

```sh
ollama pull gemma4:12b
pi
```

In Pi, run `/model` and choose an Ollama model marked **local**. No API key is needed.

## Cloud models

Open Pi with `pi`, then run:

```text
/login ollama
```

Paste an [Ollama API key](https://ollama.com/settings/keys) when prompted.
Run `/model` and choose a Cloud model whose ID starts with `cloud/`. Pi remembers the key.
No Ollama installation or running server is needed.

To use Cloud through a running Ollama server, run `ollama signin` in your
terminal, then open Pi. Its Cloud models appear in `/model` without pulling them.

Use `/model` to switch models. Press Ctrl+S in the picker to save a default.
