import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';

test("bundled Pi gives an 8K local turn room to answer and checkpoints the turn", { timeout: 20000 }, async t => {
  const model = "small:latest";
  const tag = { name: model, digest: "a", context_length: 8192, capabilities: ["completion"] };
  const requests: {summary: boolean; cap: number; messages: string}[] = [];
  const inferenceModels: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/v1/chat/completions") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      inferenceModels.push(payload.model);
      const messages = JSON.stringify(payload.messages);
      const summary = messages.includes("You are a context summarization assistant.");
      requests.push({summary, cap: payload.max_tokens, messages});
      res.setHeader("Content-Type", "text/event-stream");
      const content = summary ? "Release gate is maple." : "Acknowledged.";
      for (const choice of [{index: 0, delta: {role: "assistant", content}, finish_reason: null},
        {index: 0, delta: {}, finish_reason: "stop"}]) {
        res.write("data: " + JSON.stringify({model, choices: [choice]}) + "\n\n");
      }
      const input = requests.length === 1 ? 6600 : 600;
      res.end("data: " + JSON.stringify({model, choices: [], usage: {prompt_tokens: input, completion_tokens: 8}}) + "\n\ndata: [DONE]\n\n");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/tags" || req.url === "/api/ps") res.end(JSON.stringify({models: [tag]}));
    else if (req.url === "/api/show") res.end(JSON.stringify({capabilities: ["completion"], model_info: {"test.context_length": 8192}}));
    else res.end("{}");
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const dir = await mkdtemp(join(tmpdir(), "ollama-8k-test-"));
  let stopPi: (() => Promise<void>) | undefined;
  t.after(async () => {
    await stopPi?.();
    await rm(dir, {recursive: true, force: true});
  });
  await writeFile(join(dir, "settings.json"), JSON.stringify({compaction: {reserveTokens: 512, keepRecentTokens: 1024}, defaultTools: []}));
  const root = resolve(import.meta.dirname, '../..');
  const cli = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
  const proc = spawn(process.execPath, [cli,
    "--mode", "rpc", "--no-session", "--no-extensions", "--no-context-files", "--no-mcp", "--no-skills",
    "--extension", join(root, "index.ts"), "--provider", "ollama", "--model", "small:local",
  ], { cwd: dir, env: {...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", OLLAMA_RUN_CLI: "true", OLLAMA_TASK_MODEL: "small:local", OLLAMA_TASK_SOURCE_LABELS: "true",
    OLLAMA_TASK_NO_CLOUD: "1", OLLAMA_API_KEY: "", OLLAMA_HOST: `http://127.0.0.1:${address.port}`} });
  const closed = new Promise<void>(resolve => proc.once("close", () => resolve()));
  stopPi = async () => {
    proc.kill();
    await closed;
  };
  const events = createInterface({input: proc.stdout})[Symbol.asyncIterator]();
  for (const message of ["The release gate is maple. " + "record ".repeat(2250), "Which gate was it?"]) {
    proc.stdin.write(JSON.stringify({type: "prompt", message}) + "\n");
    for (;;) {
      const line = await events.next();
      assert.ok(!line.done, "Pi exited before the turn settled");
      const event = JSON.parse(line.value);
      assert.notEqual(event.type, "extension_error", event.error);
      if (event.type === "agent_settled") break;
    }
  }
  assert.deepEqual(requests.map(r => r.summary), [false, true, false]);
  assert.deepEqual(inferenceModels, [model, model, model]);
  assert.ok(requests[0].cap > 1024, "8K request should have room for an answer");
  assert.ok(requests[1].cap > 256, "the stock summarizer also needs room");
  assert.match(requests[2].messages, /Release gate is maple\./);
  assert.ok(!requests[2].messages.includes("record record"), "the archived prompt should have left the model context");
});
