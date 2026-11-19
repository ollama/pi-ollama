import assert from 'node:assert/strict';
import test from 'node:test';
import {Input} from '@earendil-works/pi-tui';
import {maskInputLine} from '../src/key-input.ts';

function field() {
  const input = new Input({prompt: ''});
  input.focused = true;
  return input;
}

function render(input: Input, width = 80) {
  return input.render(width).map(maskInputLine).join('\n');
}

test('empty API-key input preserves real Pi cursor markers without phantom key characters', () => {
  const input = field();
  const masked = render(input);
  assert.equal(input.getValue(), '');
  assert.doesNotMatch(masked, /\*/);
  for (const marker of ['\x1b_pi:c\x07', '\x1b_pi:fc\x07', '\x1b_pi:/fc\x07']) {
    assert.ok(masked.includes(marker), 'Pi must retain its zero-width cursor controls');
  }
});

test('pasted keys remain hidden and Backspace can clear every character', () => {
  const input = field();
  const key = 'fixture-secret-key';
  input.handleInput('\x1b[200~' + key + '\x1b[201~');
  assert.equal(input.getValue(), key);
  assert.equal((render(input).match(/\*/g) ?? []).length, key.length);
  assert.doesNotMatch(render(input), /fixture|secret|key/);
  for (let remaining = key.length - 1; remaining >= 0; remaining--) {
    input.handleInput('\x7f');
    assert.equal(input.getValue().length, remaining);
    assert.equal((render(input).match(/\*/g) ?? []).length, remaining);
  }
  assert.doesNotMatch(render(input), /\*/);
  input.handleInput('\x1b[200~replacement-key\x1b[201~');
  assert.equal(input.getValue(), 'replacement-key');
});

test('clear-line and cursor editing work for horizontally scrolled pasted keys', () => {
  const input = field();
  const key = 'fixture-secret-'.repeat(12);
  input.handleInput('\x1b[200~' + key.slice(0, 30));
  input.handleInput(key.slice(30) + '\x1b[201~');
  assert.equal(input.getValue(), key);
  assert.doesNotMatch(render(input, 20), /fixture|secret/);
  input.handleInput('\x1b[D');
  input.handleInput('\x7f');
  assert.equal(input.getValue(), key.slice(0, -2) + key.slice(-1));
  input.handleInput('\x05');
  input.handleInput('\x15');
  assert.equal(input.getValue(), '');
  assert.doesNotMatch(render(input, 20), /\*/);
});
