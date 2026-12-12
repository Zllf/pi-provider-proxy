import assert from 'node:assert/strict';
import test from 'node:test';
import { restoreProviderRegistrations } from '../src/provider-registration.js';

test('failed provider activation restores original providers in reverse order', () => {
  const original = { id: 'original-provider' };
  const calls = [];
  const pi = {
    registerProvider(provider, config) { calls.push(['restore', provider, config]); },
    unregisterProvider(id) { calls.push(['unregister', id]); },
  };
  restoreProviderRegistrations(pi, [
    { id: 'first', previousProvider: original },
    { id: 'second', previousProvider: undefined },
  ]);
  assert.deepEqual(calls, [['unregister', 'second'], ['restore', original, undefined]]);
});

test('failed provider activation restores an ordinary extension config', () => {
  const config = { baseUrl: 'http://fixture.invalid', api: 'openai-responses' };
  const calls = [];
  const pi = {
    registerProvider(provider, restored) { calls.push(['register', provider, restored]); },
    unregisterProvider(id) { calls.push(['unregister', id]); },
  };
  restoreProviderRegistrations(pi, [{ id: 'custom', previousConfig: config }]);
  assert.deepEqual(calls, [['register', 'custom', config]]);
});
