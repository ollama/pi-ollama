# Ollama for Pi

Use local and cloud Ollama models in [Pi](https://pi.dev/).

## Install

Requires Pi 1.5.2+.

```sh
pi install https://github.com/ollama/pi-ollama
```

Switch models with `/model` to set the default for new Pi sessions.

## Local

Start [Ollama](https://ollama.com/download), then:

```sh
ollama pull gemma4:12b
pi
```

In Pi: `/model` → choose a **local** model.

## Cloud

No Ollama server needed. Run `pi`, then:

```text
/login ollama
```

Paste an [API key](https://ollama.com/settings/keys), then `/model` → choose `cloud/…`.

Cloud models also appear from a running Ollama server after `ollama signin`.

Use `/web on` and `/web off` to turn the bundled web search and fetch tools on and off. They use your Ollama Cloud API key if configured, or your signed-in Ollama server. In an interactive session, `/web on` offers to open sign-in in your browser if your server is signed out. Return to the chat and confirm to enable web search and fetch.

### Bundled Ollama CLI

Standalone Pi and `ollama run` both load `index.ts`. Ollama supplies the selected model, server URL, and an isolated Pi configuration. The provider lists chat models, prepares the selected model on demand, and reports its capabilities to Ollama's tool policy.
