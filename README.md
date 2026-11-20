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

## Web search and fetch

Run `/web on` in Pi to enable web search and fetch for this session. Run `/web off` to disable both.

The tools use your `/login ollama` key or, if you haven't signed in, `OLLAMA_API_KEY`. Searches and page fetches go to [Ollama's online service](https://docs.ollama.com/capabilities/web-search) even when your model runs locally. The tools start off by default.

For a noninteractive run, add `--tools +web_search,+web_fetch`. If you previously installed `@ollama/pi-web-search`, remove that package before using the bundled tools.
