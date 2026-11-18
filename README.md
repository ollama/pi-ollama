# Ollama for Pi

Use local and Cloud Ollama models in Pi. Still an early prototype.

## Get started

With Pi 1.5.2 installed:

```sh
git clone https://github.com/ollama/pi-ollama.git
cd pi-ollama
pi install "$PWD"
pi
```

That's a one-time install. Afterward, just run `pi`.

### Through your Ollama server

Keep Ollama running and open `/model` in Pi to choose an installed model.
For Cloud through that server, sign in from Pi:

```text
/login ollama
```

It reuses your existing Ollama sign-in, or opens your browser if you need to
sign in. Then choose a model with `/model`.

### Cloud with an API key

You can use Cloud without installing or running Ollama:

```text
/login ollama-cloud
```

Create a key at [ollama.com/settings/keys](https://ollama.com/settings/keys),
paste it into the hidden field, then choose an Ollama Cloud model with `/model`.
Pi remembers the key. For scripts, this connection also reads `OLLAMA_API_KEY`.

The model picker labels models as local or Cloud, and Vision or Text only.
No manual `models.json` needed.
