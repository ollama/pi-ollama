# Ollama for Pi

Local and Cloud Ollama models in [Pi](https://pi.dev/). Early prototype.

## Install

Requires Pi 1.5.2+.

```sh
pi install https://github.com/ollama/pi-ollama
```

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
