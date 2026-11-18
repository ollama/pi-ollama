import assert from 'node:assert/strict';
import test from 'node:test';
import {requestedModel, wantsCloudMetadata} from '../src/launch.ts';

test('explicit model arguments retain their order and only direct Cloud requests need public Cloud metadata', () => {
  assert.equal(requestedModel(['--model', 'ollama/local:latest', '--model=ollama/cloud/fixture']), 'ollama/cloud/fixture');
  assert.equal(wantsCloudMetadata(['--model', 'ollama/cloud/fixture']), true);
  assert.equal(wantsCloudMetadata(['--provider', 'ollama', '--model=cloud/fixture']), true);
  assert.equal(wantsCloudMetadata(['--model', 'other/cloud/model']), false);
  assert.equal(wantsCloudMetadata(['--model', 'ollama/local:latest']), false);
});
