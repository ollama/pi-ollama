# Local integration smoke test

Run the opt-in smoke test from a source checkout. Use Node.js 22 and an already-running Ollama server with an installed local chat model.

```sh
git clone https://github.com/ollama/pi-ollama.git
cd pi-ollama
npm ci --ignore-scripts --no-audit --no-fund
```

In Windows PowerShell, use `npm.cmd` for the `npm` commands.

## Run the smoke test

The test lists installed local models from the supplied Ollama server. Enter the number of the model to test.

```sh
npm run --silent test:e2e -- --host http://127.0.0.1:11434
```

For a scripted run, pass the full tag of an installed local chat model to skip the picker.

```sh
npm run --silent test:e2e -- --host http://127.0.0.1:11434 --model phi3:latest
```

The test runs pinned Pi with the checkout's plugin and a temporary profile and project. A loopback relay scopes discovery to the selected local model and forwards its chat stream to the supplied Ollama server. The test checks the completed Pi turn, the model reported in the stream, and the digest loaded by Ollama.

A second Pi process must fail with a nonzero exit against an unused loopback port without switching endpoints. The command exits zero when both checks pass. It writes a summary to stderr and a JSON report to stdout, with no prompt or response transcript.

## Check an Ollama change

With `ollama/ollama` and `pi-ollama` checked out side by side, start the newly built Ollama binary from the `ollama/ollama` checkout. Use an unused loopback port so the test targets your build. This example uses port `11435`.

```sh
OLLAMA_HOST=127.0.0.1:11435 ./ollama serve
```

In a second terminal in the same Ollama checkout, run the smoke test against that port. Set `--model` to a local model with tool support to include the file-read check.

```sh
npm --prefix ../pi-ollama run --silent test:e2e -- \
  --host http://127.0.0.1:11435 --model qwen3.5:4b --file-read
```

## Check a Pi release

The default uses the checkout's pinned Pi version. To check a new Pi release, keep the Ollama server, plugin source, and model fixed and pass the exact Pi version.

```sh
npm run --silent test:e2e -- \
  --host http://127.0.0.1:11434 --model qwen3.5:4b --file-read --pi-version 1.8.0
```

The command uses npm to install the requested Pi release and its matching packages in a temporary copy of the plugin. The JSON report records the Pi version that ran.

## File-read scenario

Add `--file-read` to run a third check with an installed model that supports tools. Replace `qwen3.5:4b` with your model tag or leave off `--model` to use the picker.

### Run and save the report

From the checkout on macOS or Linux, save the JSON to a new directory under `artifacts/`.

```sh
mkdir -p artifacts &&
  report_dir=$(mktemp -d artifacts/file-read-smoke.XXXXXX) &&
  report="$report_dir/report.json" &&
  printf 'JSON report: %s\n' "$report" &&
  npm run --silent test:e2e -- --host http://127.0.0.1:11434 --model qwen3.5:4b --file-read > "$report"
```

On Windows, use this example from the checkout in PowerShell 7.4 or later.

```powershell
$reportDir = Join-Path artifacts "file-read-smoke.$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $reportDir -Force -ErrorAction Stop | Out-Null
$report = Join-Path $reportDir report.json
Write-Host "JSON report: $report"
npm.cmd run --silent test:e2e -- --host http://127.0.0.1:11434 --model qwen3.5:4b --file-read > $report
```

### Verify the saved report

Run this jq command in the same shell. A pass prints `true` and exits zero.

```sh
jq -e --arg verdict Pass '
  .fileRead.pi.read as $read
  | .fileRead.outcome == $verdict
    and $read.started == true
    and $read.succeeded == true
    and $read.markerInToolResult == true
    and $read.assistantFinishedAfterRead == true
    and ($read.toolCallId | length > 0)
    and any(.fileRead.route.chats[-1].readResults[]?; . == $read.toolCallId)
' "$report"
```

The check confirms that Pi read the scratch file, received the unique marker in the tool result, and sent that result to Ollama under the same tool call ID before finishing its reply.

## Model and tool coverage

The coverage run uses the model list in `test/e2e/coverage-models.json`. The first two models are `llama3.1:latest` and `qwen3.5:4b`. Each runs chat, the unused-port check, file read, and file edit. The edit check verifies the exact change to a scratch file and the matching tool result sent to Ollama.

Pull the models on the machine running the Ollama server. For a shared Google Cloud runner, use a Compute Engine VM with persistent storage for `OLLAMA_MODELS` and pull the models through that server once.

```sh
ollama pull llama3.1:latest
ollama pull qwen3.5:4b
```

Run coverage from the checkout with the selected Ollama build serving on a loopback port.

```sh
npm run --silent test:e2e:coverage -- \
  --host http://127.0.0.1:11434 --report-dir artifacts/pi-coverage
```

Pass `--config <file>` to use another model and tool list. A missing model appears as `Blocked` while the remaining models are checked. `report.md` is the summary table. `report.json` records model digests, Pi and Ollama versions, and per-tool evidence. The command exits zero when every selected check passes.

The manual **Pi model and tool coverage** GitHub workflow uses a Linux self-hosted runner labeled `ollama-smoke`. Start the chosen Ollama build and install the models on that runner, then choose its loopback endpoint in **Run workflow**. The run summary shows the table and the `pi-coverage` artifact contains both report files.
