# Ollama for Pi

Use local and Cloud Ollama models in Pi. Still an early prototype.

## Prerequisites

You'll need Pi 1.5.2 and Ollama running with a model installed.

## Get started

```sh
git clone https://github.com/hoyyeva/pi-ollama.git
cd pi-ollama
pi install "$PWD"
ollama ls
pi
```

In Pi, open `/model` and choose an Ollama model. The picker labels models as
local or Cloud, and Vision or Text only. No manual `models.json` needed.

For Cloud models, sign in on the Ollama server if needed:

```sh
ollama signin
```

Then choose a Cloud model in Pi with `/model`. The plugin uses your Ollama sign-in.
