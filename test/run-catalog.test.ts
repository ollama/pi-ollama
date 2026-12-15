import assert from 'node:assert/strict';
import test from 'node:test';
import {Catalog, catalogModels} from '../src/catalog.ts';

test("the picker lists models without fetching details until selection", async () => {
  const shown: string[] = [];
  let allocationChecks = 0;
  let context = 8192;
  const catalog = new Catalog("http://localhost:11434", async (input, init) => {
    const url = String(input);
    switch (new URL(url).pathname) {
      case "/api/tags":
        return Response.json({ models: [
          { name: "first", capabilities: ["completion", "thinking"], details: { context_length: 131072 } },
          { name: "legacy", details: { context_length: 0 } },
          { name: "embed", capabilities: ["embedding"] },
          { name: "clef", capabilities: ["decision", "vision"] },
        ] });
      case "/api/ps":
        allocationChecks++;
        return Response.json({ models: [{ name: "first", context_length: context }, { name: "legacy", context_length: 4096 }] });
      case "/api/experimental/model-recommendations":
        return Response.json({});
      case "/api/show":
        shown.push(JSON.parse(String(init?.body)).model);
        return Response.json({ capabilities: ["completion", "thinking", "vision"], thinking: { values: ["high"] },
          model_info: { "test.context_length": 131072 } });
      default:
        throw new Error("Unexpected request to " + url);
    }
  }, false, false, 'run');
  await catalog.refresh();
  assert.deepEqual(catalog.models().map((m: { id: string }) => m.id), ["first", "legacy"]);
  assert.deepEqual(shown, []);
  assert.equal(allocationChecks, 0);
  await catalog.prepare("first");
  assert.equal(catalog.models()[0].contextWindow, 8192);
  assert.equal(allocationChecks, 1);
  context = 4096;
  await catalog.refresh();
  await catalog.prepare("first");
  assert.equal(allocationChecks, 1);
  assert.equal(catalog.models()[0].contextWindow, 8192);
  await catalog.prepare("legacy");
  assert.equal(allocationChecks, 2);
  assert.deepEqual(catalog.models()[1].input, ["text", "image"]);
  await catalog.prepare("first");
  assert.equal(allocationChecks, 3);
  assert.equal(catalog.models()[0].contextWindow, 4096);
  assert.deepEqual(shown, ["first", "legacy", "first"]);
});

test("a cold local selection reads its allocation after loading, then reuses it", async () => {
  const calls: string[] = [];
  let loaded = false;
  const catalog = new Catalog("http://localhost:11434", async input => {
    const url = String(input);
    const path = new URL(url).pathname;
    calls.push(path);
    switch (path) {
      case "/api/tags": return Response.json({ models: [{ name: "cold", digest: "a" }] });
      case "/api/experimental/model-recommendations": return Response.json({});
      case "/api/show": return Response.json({ capabilities: ["completion"] });
      case "/api/ps": return Response.json({ models: loaded ? [{ name: "cold", digest: "a", context_length: 8192 }] : [] });
      case "/api/generate": loaded = true; return Response.json({ done: true });
      default: throw new Error("Unexpected request to " + url);
    }
  }, false, false, 'run');
  await catalog.refresh();
  calls.length = 0;
  await catalog.prepare("cold");
  assert.deepEqual(calls, ["/api/show", "/api/ps", "/api/generate", "/api/ps"]);
  calls.length = 0;
  await catalog.prepare("cold");
  catalog.guard(catalog.models()[0]);
  assert.deepEqual(calls, []);
  assert.equal(catalog.models()[0].contextWindow, 8192);
});

test("source-labelled picker entries resolve to the native tag on the chosen server", async t => {
  const previous = process.env.OLLAMA_TASK_SOURCE_LABELS;
  process.env.OLLAMA_TASK_SOURCE_LABELS = "true";
  t.after(() => {
    if (previous === undefined) delete process.env.OLLAMA_TASK_SOURCE_LABELS;
    else process.env.OLLAMA_TASK_SOURCE_LABELS = previous;
  });
  const host = "http://localhost:11434";
  const cloudHost = "https://ollama.com";
  const shown: string[] = [];
  let allocationChecks = 0;
  const request = async (url: string, init?: RequestInit) => {
    const { pathname, origin } = new URL(url);
    if (pathname === "/api/ps") allocationChecks++;
    if (pathname === "/api/tags") {
      const names = origin === cloudHost ? ["gemma:31b"] : ["gemma:31b", "gemma:31b-cloud"];
      return Response.json({ models: names.map(name => ({ name, capabilities: ["completion"], details: { context_length: 8192 } })) });
    }
    if (pathname === "/api/show") {
      shown.push(origin + " " + JSON.parse(String(init?.body)).model);
      return Response.json({ capabilities: ["completion"], model_info: { "test.context_length": 8192 } });
    }
    return Response.json({});
  };
  const server = new Catalog(host, request as typeof fetch, false, false, 'run');
  const cloud = new Catalog(cloudHost, request as typeof fetch, true, false, 'run');
  await Promise.all([server.refresh(), cloud.refresh()]);
  server.useCloudCatalog(cloud);
  const proxied = catalogModels(server, cloud, true);
  assert.deepEqual(proxied.map((m: { id: string }) => m.id).sort(), ["gemma:31b:cloud", "gemma:31b:local"]);
  assert.equal(server.entry("gemma:31b:local")?.tag.name, "gemma:31b");
  assert.equal(proxied.find((m: { id: string }) => m.id.endsWith(":cloud"))!.baseUrl, host + "/v1");
  await server.prepare("gemma:31b:cloud");
  server.useCloudCatalog(undefined);
  const direct = catalogModels(server, cloud, true);
  assert.equal(direct.find((m: { id: string }) => m.id.endsWith(":cloud"))!.baseUrl, cloudHost + "/v1");
  await cloud.prepare("gemma:31b:cloud");
  assert.deepEqual(shown, [host + " gemma:31b-cloud", cloudHost + " gemma:31b"]);
  assert.equal(allocationChecks, 0);
});
