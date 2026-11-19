import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ExtensionAPI, ExtensionContext, ScopedModel} from '@earendil-works/pi-coding-agent';
import {launchDefaultSetup, requestedModel, wantsCloudMetadata} from '../src/launch.ts';

test('explicit model arguments retain their order and only direct Cloud requests need public Cloud metadata', () => {
  assert.equal(requestedModel(['--model', 'ollama/local:latest', '--model=ollama/cloud/fixture']), 'ollama/cloud/fixture');
  assert.equal(wantsCloudMetadata(['--model', 'ollama/cloud/fixture']), true);
  assert.equal(wantsCloudMetadata(['--provider', 'ollama', '--model=cloud/fixture']), true);
  assert.equal(wantsCloudMetadata(['--model', 'other/cloud/model']), false);
  assert.equal(wantsCloudMetadata(['--model', 'ollama/local:latest']), false);
  assert.equal(requestedModel(['-m', 'ollama/local:latest', '--', '--model', 'ignored']), 'ollama/local:latest');
});

test('first Launch saves one choice in Pi; defaults, explicit arguments and ordinary Pi stay unchanged', async t => {
  for (const scenario of ['first choice', 'ordinary', 'existing default', '--model', '-m', '--model=', 'resumed conversation',
    'native save', 'another process', 'unrelated edit', 'scoped models', 'scoped wildcard', 'scoped thinking', 'invalid settings']) {
    await t.test(scenario, async () => {
      const root = await mkdtemp(join(tmpdir(), 'pi-default-'));
      const beforeAgent = process.env.PI_CODING_AGENT_DIR;
      const beforeRequest = process.env.OLLAMA_LAUNCH_PI;
      process.env.PI_CODING_AGENT_DIR = root;
      process.env.OLLAMA_LAUNCH_PI = scenario === 'ordinary' ? '0' : '1';
      const original: Record<string, unknown> = {theme: 'light', packages: ['existing'], retry: {enabled: false},
        ...(scenario === 'existing default' ? {defaultProvider: 'other', defaultModel: 'keep'} : {}),
        ...(scenario === 'scoped models' ? {enabledModels: ['other/keep']} : {}),
        ...(scenario === 'scoped wildcard' ? {enabledModels: ['ollama/*']} : {}),
        ...(scenario === 'scoped thinking' ? {enabledModels: ['ollama/resolved:cloud:high']} : {})};
      let live = {...original};
      let sessionReady = false;
      const path = join(root, 'settings.json');
      await writeFile(path, JSON.stringify(original));
      const pi = {getSettings: () => { assert.ok(sessionReady, 'Pi actions are unavailable during extension loading'); return {...live}; }} as unknown as ExtensionAPI;
      const branch = [{type: 'model_change', id: 'startup', provider: 'ollama', modelId: 'resolved:cloud'}];
      const ctx = {mode: 'tui', model: {provider: 'ollama', id: 'resolved:cloud'}, modelRegistry: {getAvailable: () => [{}]}, ui: {notify: () => {}},
        sessionManager: {getBranch: () => scenario === 'resumed conversation' ? [{type: 'message'}] : branch}} as unknown as ExtensionContext;
      const scopedModels = scenario === 'scoped models' ? [{model: {provider: 'other', id: 'keep'}}] as ScopedModel[]
        : scenario.startsWith('scoped ') ? [{model: {provider: 'ollama', id: 'resolved:cloud'}}] as ScopedModel[] : [];
      const choice = {provider: 'ollama', id: 'resolved:cloud'};
      const args = scenario === '--model=' ? ['--model=ollama/resolved:cloud'] : scenario.startsWith('-') ? [scenario, 'ollama/resolved:cloud'] : [];
      try {
        const setup = launchDefaultSetup(pi, args);
        sessionReady = true;
        assert.equal(process.env.OLLAMA_LAUNCH_PI, undefined, 'The handoff must not reach child Pi processes');
        const arm = setup?.start(ctx);
        assert.equal(await setup?.select(choice), setup ? false : undefined, 'Startup model refreshes must not save a default');
        arm?.();
        if (scenario === 'first choice') {
          assert.equal(setup?.chosenInSession(ctx), false, 'Startup fallback is not a user choice');
          branch.push({...branch[0], id: 'user-choice'});
          assert.equal(setup?.chosenInSession(ctx), true, 'A same-model picker selection is recorded in the session');
        }
        let expected = {...original};
        if (scenario === 'native save' || scenario === 'another process') {
          expected = {...original, defaultProvider: 'other', defaultModel: 'new-user-choice'};
          await writeFile(path, JSON.stringify(expected));
          if (scenario === 'native save') live = {...expected};
        }
        if (scenario === 'unrelated edit') {
          expected = {...original, theme: 'dark', packages: ['existing', 'new-package']};
          await writeFile(path, JSON.stringify(expected));
        }
        if (scenario === 'invalid settings') {
          await writeFile(path, '{unfinished');
          await assert.rejects(setup!.select(choice), /Could not save Pi/);
          assert.equal(await readFile(path, 'utf8'), '{unfinished');
          return;
        }
        const saved = await setup?.select(choice, scopedModels);
        const shouldSave = ['first choice', 'unrelated edit', 'scoped models', 'scoped wildcard', 'scoped thinking'].includes(scenario);
        assert.equal(saved, setup ? shouldSave : undefined);
        if (shouldSave) expected = {...expected, defaultProvider: 'ollama', defaultModel: 'resolved:cloud'};
        if (scenario === 'scoped models') expected.enabledModels = ['other/keep', 'ollama/resolved:cloud'];
        assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), expected);
        assert.equal(await setup?.select({provider: 'other', id: 'later-temporary-choice'}), setup ? false : undefined);
        assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), expected, 'Later model switches must stay temporary');
      } finally {
        if (beforeAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = beforeAgent;
        if (beforeRequest === undefined) delete process.env.OLLAMA_LAUNCH_PI; else process.env.OLLAMA_LAUNCH_PI = beforeRequest;
        await rm(root, {recursive: true, force: true});
      }
    });
  }
});
