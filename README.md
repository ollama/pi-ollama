# Ollama for Pi

Use local and cloud Ollama models in [Pi](https://pi.dev/).

## Install

Requires Pi 1.5.2+.

```sh
pi install https://github.com/ollama/pi-ollama
```

Switch models with `/model` to set the default for new Pi sessions.

If you already have `@ollama/pi-web-search`, disable it in `pi config` before opening Pi.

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

Use `/web on` to enable web search and fetch with your Ollama Cloud key, including with local models.
