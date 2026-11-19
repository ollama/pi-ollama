import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionAPI, ScopedModel} from '@earendil-works/pi-coding-agent';
import {launchDefaultSaver, requestedModel, wantsCloudMetadata} from '../src/launch.ts';

test('explicit model arguments retain their order and only direct Cloud requests need public Cloud metadata', () => {
  assert.equal(requestedModel(['--model', 'ollama/local:latest', '--model=ollama/cloud/fixture']), 'ollama/cloud/fixture');
  assert.equal(wantsCloudMetadata(['--model', 'ollama/cloud/fixture']), true);
  assert.equal(wantsCloudMetadata(['--provider', 'ollama', '--model=cloud/fixture']), true);
  assert.equal(wantsCloudMetadata(['--model', 'other/cloud/model']), false);
  assert.equal(wantsCloudMetadata(['--model', 'ollama/local:latest']), false);
});

test('explicit Launch selections use Pi defaults while later choices and unrelated settings survive', async t => {
  for (const scenario of ['explicit', 'ordinary', 'other provider', 'later Pi default', 'another process', 'unrelated edit', 'scoped models', 'scoped wildcard', 'scoped thinking', 'invalid settings']) {
    await t.test(scenario, async () => {
      const root = await mkdtemp(join(tmpdir(), 'pi-default-'));
      const beforeAgent = process.env.PI_CODING_AGENT_DIR;
      const beforeRequest = process.env.OLLAMA_LAUNCH_PI_SAVE_DEFAULT;
      process.env.PI_CODING_AGENT_DIR = root;
      process.env.OLLAMA_LAUNCH_PI_SAVE_DEFAULT = scenario === 'ordinary' ? '0' : '1';
      const original = {defaultProvider: 'other', defaultModel: 'keep', theme: 'light', packages: ['existing'], retry: {enabled: false},
        ...(scenario === 'scoped models' ? {enabledModels: ['other/keep']} : {}),
        ...(scenario === 'scoped wildcard' ? {enabledModels: ['ollama/*']} : {}),
        ...(scenario === 'scoped thinking' ? {enabledModels: ['ollama/resolved:cloud:high']} : {})};
      let live = {...original};
      let sessionReady = false;
      const path = join(root, 'settings.json');
      await writeFile(path, JSON.stringify(original));
      const pi = {getSettings: () => { assert.ok(sessionReady, 'Pi action methods are unavailable during extension loading'); return {...live}; }} as unknown as ExtensionAPI;
      const scopedModels = scenario === 'scoped models' ? [{model: {provider: 'other', id: 'keep'}}] as ScopedModel[]
        : scenario.startsWith('scoped ') ? [{model: {provider: 'ollama', id: 'resolved:cloud'}}] as ScopedModel[] : [];
      try {
        const saver = launchDefaultSaver(pi);
        sessionReady = true;
        assert.equal(process.env.OLLAMA_LAUNCH_PI_SAVE_DEFAULT, undefined, 'The handoff must not reach child Pi processes');
        saver?.capture({provider: scenario === 'other provider' ? 'other' : 'ollama', id: 'resolved:cloud'});
        saver?.capture({provider: 'ollama', id: 'later-temporary-choice'});
        let expected: Record<string, unknown> = {...original};
        if (scenario === 'later Pi default' || scenario === 'another process') {
          expected = {...original, defaultModel: 'new-user-choice'};
          await writeFile(path, JSON.stringify(expected));
          if (scenario === 'later Pi default') live = {...original, defaultModel: 'new-user-choice'};
        }
        if (scenario === 'unrelated edit') {
          expected = {...original, theme: 'dark', packages: ['existing', 'new-package']};
          await writeFile(path, JSON.stringify(expected));
        }
        if (scenario === 'invalid settings') {
          await writeFile(path, '{unfinished');
          await assert.rejects(saver!.save(scopedModels), /Could not save Pi/);
          assert.equal(await readFile(path, 'utf8'), '{unfinished');
          return;
        }
        await saver?.save(scopedModels);
        if (['explicit', 'unrelated edit', 'scoped models', 'scoped wildcard', 'scoped thinking'].includes(scenario)) {
          expected = {...expected, defaultProvider: 'ollama', defaultModel: 'resolved:cloud'};
        }
        if (scenario === 'scoped models') expected.enabledModels = ['other/keep', 'ollama/resolved:cloud'];
        if (scenario === 'other provider') {
          // A conflicting Pi override must not make a different provider the Launch default.
          expected = {...original};
        }
        assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), expected);
      } finally {
        if (beforeAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = beforeAgent;
        if (beforeRequest === undefined) delete process.env.OLLAMA_LAUNCH_PI_SAVE_DEFAULT; else process.env.OLLAMA_LAUNCH_PI_SAVE_DEFAULT = beforeRequest;
        await rm(root, {recursive: true, force: true});
      }
    });
  }
});
