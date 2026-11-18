# Test Ollama with Pi

Use ordinary Pi with this plugin installed. Start Pi directly with `pi` for
all checks below. Use a scratch project for file edits and terminal commands.

## 1. Install and choose models

```sh
git clone https://github.com/ollama/pi-ollama.git
cd pi-ollama
pi install "$PWD"
pi
```

Run `/login ollama`. Expected: one Ollama provider and a hidden API-key field,
without requiring an Ollama server. Create a key at https://ollama.com/settings/keys
and paste it into the field. Open `/model`, choose a model whose ID starts with
`cloud/`, and send:

```text
Reply READY.
```

Repeat with the Ollama server unavailable. No Ollama installation or local
sign-in is required for Cloud. Local and Cloud models share one Ollama provider.
Pi may report that the provider has no default model after first sign-in;
choose one with `/model` to continue.

Exit Pi and run `pi --continue` from the same directory, without setting
`OLLAMA_API_KEY`. Expected: the stored key works and the conversation continues.
Check that the key was never visible in the terminal. Existing defaults should
stay unchanged. Never include keys or account details in a test report.

With Ollama running, repeat `Reply READY.` with an installed local model.
It should work without a Cloud key, and also when a Cloud key is saved.
Cloud keys must not be forwarded to the Ollama server.

For an existing Launch setup, keep `models.json`, update the plugin, and run
`/reload`. Select a direct Cloud model and send a prompt. Expected: it uses
`https://ollama.com/v1` even if the old server is unavailable. Switch back to a
manual server model and verify its address, limits, and overrides. Pi defaults,
other providers, and credentials should stay intact. The old config is backed
up as `models.json.pre-ollama-cloud.bak`; the earlier plugin backup is retained.

## 2. Images

Choose a model labeled Vision. Supply a fresh PNG or JPEG whose contents you
can check. For a command-line attachment:

```sh
pi --model ollama/qwen3.6:27b @/absolute/path/test.png "Describe the shapes and colors in this image."
```

Replace the example model ID and image path with ones available on your machine.
Repeat with a direct Cloud Vision model, for example:

```sh
pi --model ollama/cloud/glm-5.3-flash @/absolute/path/test.png "Describe the shapes and colors in this image."
```

Expected: the answer matches the actual image. Use a different image on each
route. With a Text only model, a newly supplied image should produce guidance
to choose a Vision model or remove the image. The next plain-text prompt should work.

HEIC, empty-image, and corrupt-image handling have known gaps in the tested Pi
release. Record the exact result for those cases; automatic HEIC conversion is
not included.

## 3. Tool calling and file edits

Create a scratch project in your terminal:

```sh
pi_test_dir="$(mktemp -d /tmp/pi-ollama-test.XXXXXX)"
cd "$pi_test_dir"
printf '%s\n' 'TOOL-CHECK-42' > marker.txt
printf '%s\n' 'export const add = (a, b) => a - b;' > calculator.mjs
cat > calculator.test.mjs <<'EOF'
import assert from 'node:assert/strict';
import test from 'node:test';
import {add} from './calculator.mjs';
test('adds two numbers', () => assert.equal(add(2, 3), 5));
EOF
pi
```

Choose a tool-capable local model with `/model`, then send:

```text
Read marker.txt and calculator.mjs. Fix add so it adds its arguments. Run node --test calculator.test.mjs. Report the exact marker and test result.
```

Expected: Pi calls the read, edit, and terminal tools, receives matching results,
and continues to a final answer. Inspect the actual file change and independently
run `node --test calculator.test.mjs` from the scratch directory.

For Cloud, reset the function to subtraction, change the marker file to a new
value, choose a Cloud model with `/model`, and repeat the prompt. Check the new
marker, file edit, and test output.

## 4. Thinking and context

In Pi, run `/thinking` and select a choice supported by the active model. Send:

```text
Find the smallest positive integer divisible by every integer from 1 through 12. Explain your method briefly.
```

Repeat with another supported Thinking choice using the same prompt. Expected:
Pi accepts the choice and completes the request. Reply length alone does not
prove relative internal effort. Repeat on local and Cloud models that support
Thinking.

For local context, check the loaded model in another terminal:

```sh
ollama ps
```

Expected: Pi's selected-model context matches the active allocation, allowing
for rounded display values. The advertised model maximum can be larger.

To exercise automatic compaction, first tell Pi to remember the code PINE-42,
then add several text attachments until Pi compacts. Ask for the code afterward
and request a longer answer. Record compaction behavior and any truncation.
A single huge attachment can still leave too little reply allowance in Pi.
Full Cloud context capacity is not established by these checks.

## 5. Switch models and continue the conversation

In Pi, send:

```text
Remember the code PINE-42 for this conversation. Reply READY.
```

Use `/model` to switch local → Cloud → local. After each switch, ask:

```text
What code did I ask you to remember?
```

Run `/reload` and ask again. Then exit Pi and resume from the same directory:

```sh
pi --continue
```

Expected: the code is PINE-42, and the selected model and supported Thinking
choice survive the restart. Do not pass startup model or Thinking overrides
for the continuation check.

## 6. Added and removed models

Keep Pi open with the conversation above. Choose an unused alias name. In
another terminal, copy an already-installed local model:

```sh
ollama cp gemma4:12b pi-refresh-test:latest
```

Open `/model`, select the new alias, and ask for the code. Expected: it appears
without restarting Pi, uses the loaded context, and recalls PINE-42.

Remove only the test alias:

```sh
ollama rm pi-refresh-test:latest
```

Send another prompt while that alias remains selected. Expected: missing-model
guidance, including `/model` and a local download hint, without an extension stack.
Reopen `/model`; the alias should be gone. Choose the installed base model and
ask for the code again. Expected: PINE-42.

## 7. Authentication and connection errors

On your own Ollama test server, sign out:

```sh
ollama signout
```

Send a Cloud prompt through that server in Pi. Expected: an authentication error
suggesting `ollama signin` on the server, or `/login ollama` for direct Cloud.
Run `ollama signin` on that test server and finish in your browser.
Resend the prompt in the same conversation. Expected: a normal response.

For direct Cloud, enter an invalid API key with `/login ollama` in a
scratch Pi profile. Expected: the key stays hidden, Pi says to check it and try
again, and the failed key is not saved. Repeat with a valid key, choose a Cloud
model with `/model`, and send a prompt. Do not revoke or replace a shared key
just to test an error.

For connection recovery, stop your own Ollama test server and send a prompt.
Expected: connection guidance naming the server address. Restart that server and
resend the prompt in the same conversation.

Access-denied, usage-limit, and temporary Cloud-server errors need actual server
conditions to test naturally. A sign-out tests authentication; a made-up model
name tests missing-model handling. Record the actual status and message when a
Cloud failure occurs. Do not treat an unobserved error case as a pass.

## Report a finding

Include operating system, Pi/Ollama versions, model, local or Cloud route,
steps, expected result, and actual output. Record whether retrying or switching
models recovers the same conversation. Remove credentials and private prompts
from any report.
