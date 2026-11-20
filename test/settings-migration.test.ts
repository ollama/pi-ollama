import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import {SettingsManager} from '@earendil-works/pi-coding-agent';
import ollama from '../index.ts';

test('Cloud settings migrate on plugin load without replacing canonical choices or other settings', async t => {
  const unrelated = {theme: 'light', packages: ['keep-package'], retry: {enabled: false},
    customSetting: {keep: ['unchanged']}};
  const cases = [
    {
      name: 'retired provider references',
      original: {defaultProvider: 'ollama-cloud', defaultModel: 'z-chosen',
        enabledModels: ['ollama-cloud/z-chosen:high', 'ollama-cloud/*:low', 'other/keep'],
        modelThinkingLevels: {'ollama-cloud/z-chosen': 'high', 'other/keep': 'off'}},
      expected: {defaultProvider: 'ollama', defaultModel: 'cloud/z-chosen',
        enabledModels: ['ollama/cloud/z-chosen:high', 'ollama/cloud/*:low', 'other/keep'],
        modelThinkingLevels: {'ollama/cloud/z-chosen': 'high', 'other/keep': 'off'}},
    },
    {
      name: 'newer canonical choices',
      original: {defaultProvider: 'ollama', defaultModel: 'cloud/newer',
        enabledModels: ['ollama-cloud/z-chosen:high', 'other/keep', 'ollama/cloud/z-chosen:low'],
        modelThinkingLevels: {'ollama-cloud/z-chosen': 'high', 'ollama/cloud/z-chosen': 'low', 'other/keep': 'off'}},
      expected: {defaultProvider: 'ollama', defaultModel: 'cloud/newer',
        enabledModels: ['other/keep', 'ollama/cloud/z-chosen:low'],
        modelThinkingLevels: {'ollama/cloud/z-chosen': 'low', 'other/keep': 'off'}},
    },
    {
      name: 'another provider stays unchanged',
      original: {defaultProvider: 'other', defaultModel: 'keep', enabledModels: ['other/*'],
        modelThinkingLevels: {'other/keep': 'low'}},
      expected: {defaultProvider: 'other', defaultModel: 'keep', enabledModels: ['other/*'],
        modelThinkingLevels: {'other/keep': 'low'}},
    },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const agentDir = await mkdtemp(join(tmpdir(), 'pi-settings-migration-'));
    const previous = {...process.env};
    const originalFetch = globalThis.fetch;
    const path = join(agentDir, 'settings.json');
    const original = JSON.stringify({...unrelated, ...scenario.original});
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.OLLAMA_HOST = 'http://server.example.test';
    delete process.env.OLLAMA_API_KEY;
    delete process.env.OLLAMA_LAUNCH_PI;
    // This must also work after an earlier run already migrated the credential.
    const auth = JSON.stringify({ollama: {type: 'api_key', key: 'fixture-canonical-key'}});
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/tags') return Response.json({models: []});
      if (url.pathname === '/api/ps') return Response.json({models: []});
      throw new Error('Unexpected fixture endpoint');
    };
    const pi = {registerProvider() {}, registerTool() {}, registerCommand() {}, on() {}} as unknown as ExtensionAPI;
    try {
      await writeFile(path, original);
      await writeFile(join(agentDir, 'auth.json'), auth, {mode: 0o600});
      await ollama(pi);
      const migrated = await readFile(path, 'utf8');
      assert.deepEqual(JSON.parse(migrated), {...unrelated, ...scenario.expected});
      const settings = SettingsManager.create(process.cwd(), agentDir, {projectTrusted: false});
      assert.equal(settings.getDefaultProvider(), scenario.expected.defaultProvider);
      assert.equal(settings.getDefaultModel(), scenario.expected.defaultModel);
      assert.deepEqual(settings.getEnabledModels(), scenario.expected.enabledModels);
      assert.deepEqual(settings.getAllModelThinkingLevels(), scenario.expected.modelThinkingLevels);
      if (scenario.name === 'another provider stays unchanged') assert.equal(migrated, original);
      await ollama(pi);
      assert.equal(await readFile(path, 'utf8'), migrated, 'Repeated loads must leave settings unchanged');
      assert.equal(await readFile(join(agentDir, 'auth.json'), 'utf8'), auth);
    } finally {
      globalThis.fetch = originalFetch;
      for (const name of ['PI_CODING_AGENT_DIR', 'OLLAMA_HOST', 'OLLAMA_API_KEY', 'OLLAMA_LAUNCH_PI']) {
        if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
      }
      await rm(agentDir, {recursive: true, force: true});
    }
  });
});
