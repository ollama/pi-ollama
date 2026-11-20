# Ollama for Pi

Use Ollama Cloud directly from Pi, with local models if you want them.
Still an early prototype.

## Get started

With Pi 1.5.2 installed:

```sh
git clone https://github.com/ollama/pi-ollama.git
cd pi-ollama
pi install "$PWD"
pi
```

That's a one-time install. Afterward, just run `pi`.

Use `/model` to choose an Ollama model. Press Ctrl+S in the picker to save it as
Pi's default. `pi --continue` resumes the conversation with its saved model.

In the updated Launch flow, `ollama launch pi` keeps your saved default. If
there isn't one, choose a model with `/model`; that first choice is saved as
the default. An explicit `ollama launch pi --model <model>` is just for that run.

If you previously used `ollama launch pi`, the plugin migrates its old config
automatically and keeps a backup. Your manual models and Pi defaults stay in place.

In Pi:

```text
/login ollama
/model
```

Create a key at [ollama.com/settings/keys](https://ollama.com/settings/keys),
paste it into the hidden field, then choose a Cloud model. Pi remembers the key.
You don't need to install or run Ollama for Cloud.

For scripts, the plugin also reads `OLLAMA_API_KEY`. Cloud models use IDs such
as `ollama/cloud/glm-5.3-flash`.

```sh
pi --model ollama/cloud/glm-5.3-flash -p "Explain this project"
```

### Local models

If Ollama is running, its installed models also appear in `/model`. Local models
don't need an API key. Installed model names stay the same, such as
`ollama/gemma4:12b`. Cloud models through that server reuse its existing Ollama
sign-in; run `ollama signin` on the server if needed.
Once signed in, all available Cloud chat models appear too, without pulling them first.
Local and Cloud models share the Ollama provider in `/model`.

The model picker labels models as local or Cloud, and Vision or Text only.
No manual `models.json` needed.
