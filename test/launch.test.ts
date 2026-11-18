import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent';
import type {Provider} from '@earendil-works/pi-ai';
import {lastOllamaModel, rememberOllamaModel, requestedModel, selectForLaunch, wantsCloudMetadata} from '../src/launch.ts';

test('explicit model arguments retain their order and only direct Cloud requests need public Cloud metadata', () => {
  assert.equal(requestedModel(['--model', 'ollama/local:latest', '--model=ollama/cloud/fixture']), 'ollama/cloud/fixture');
  assert.equal(wantsCloudMetadata(['--model', 'ollama/cloud/fixture']), true);
  assert.equal(wantsCloudMetadata(['--provider', 'ollama', '--model=cloud/fixture']), true);
  assert.equal(wantsCloudMetadata(['--model', 'other/cloud/model']), false);
  assert.equal(wantsCloudMetadata(['--model', 'ollama/local:latest']), false);
});

test('Ollama remembers its own model without replacing other saved data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-ollama-choice-'));
  try {
    assert.equal(await lastOllamaModel(root), undefined);
    await writeFile(join(root, 'ollama-state.json'), JSON.stringify({futureSetting: {keep: true}, lastModel: 'old'}));
    await rememberOllamaModel('local:latest', root);
    assert.equal(await lastOllamaModel(root), 'local:latest');
    assert.deepEqual(JSON.parse(await readFile(join(root, 'ollama-state.json'), 'utf8')), {futureSetting: {keep: true}, lastModel: 'local:latest'});
    await writeFile(join(root, 'ollama-state.json'), '{unfinished');
    await assert.rejects(rememberOllamaModel('other', root), /saved Ollama model/);
    assert.equal(await readFile(join(root, 'ollama-state.json'), 'utf8'), '{unfinished');
  } finally { await rm(root, {recursive: true, force: true}); }
});

test('Launch selects inside Pi and restores its saved choice while plain Pi and resumed conversations keep their models', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-ollama-startup-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const model = {id: 'local:latest', provider: 'ollama', name: 'local · Text only'};
  const settings = {defaultProvider: 'other', defaultModel: 'keep-this'};
  let enabled = false;
  let resumed = false;
  let selections = 0;
  let pickers = 0;
  const pi = {
    getFlag: () => enabled,
    getSettings: () => ({...settings}),
    async setModel(selected: unknown) { assert.equal(selected, model); selections++; return true; },
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: 'tui', hasUI: true,
    sessionManager: {getBranch: () => resumed ? [{type: 'message'}] : []},
    modelRegistry: {getAll: () => [model], find: (_provider: string, id: string) => id === model.id ? model : undefined},
    ui: {async select(_title: string, choices: string[]) { pickers++; return choices.find(label => label.startsWith(model.id)); }, notify() {}},
  } as unknown as ExtensionContext;
  try {
    await selectForLaunch(pi, ctx, {} as Provider);
    assert.equal(selections, 0);
    enabled = true;
    await selectForLaunch(pi, ctx, {} as Provider);
    assert.equal(pickers, 1);
    assert.equal(selections, 1);
    await selectForLaunch(pi, ctx, {} as Provider);
    assert.equal(pickers, 1, 'Returning launches reuse their Ollama choice');
    assert.equal(selections, 2);
    resumed = true;
    await selectForLaunch(pi, ctx, {} as Provider);
    assert.equal(selections, 2, 'A resumed conversation keeps its selected model');
    assert.deepEqual(settings, {defaultProvider: 'other', defaultModel: 'keep-this'});
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, {recursive: true, force: true});
  }
});
