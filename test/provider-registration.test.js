import assert from 'node:assert/strict';
import test from 'node:test';
import { installProviderRouting } from '../src/provider-registration.js';

function fixture() {
  const values = new Map();
  const models = { setProvider(provider) { values.set(provider.id, provider); } };
  const runtime = { models, getProvider: id => values.get(id), getProviders: () => [...values.values()] };
  const active = new Set(['local']);
  const router = installProviderRouting(runtime, provider => active.has(provider.id)
    ? { ...provider, depth: (provider.depth ?? 0) + 1 } : provider);
  return { runtime, models, values, active, router };
}

test('binding changes never stack wrappers and restore only the latest composed provider', () => {
  const { runtime, models, active, router } = fixture();
  const unrelated = { id: 'other' };
  const updated = { id: 'local', name: 'updated' };
  models.setProvider(unrelated);
  models.setProvider({ id: 'local' });
  models.setProvider(updated);
  router.refresh();
  assert.equal(router.owns('local'), true);
  assert.equal(runtime.getProvider('local').depth, 1);
  assert.equal(runtime.getProvider('other'), unrelated);
  active.clear();
  router.refresh();
  assert.equal(router.owns('local'), false);
  assert.equal(runtime.getProvider('local'), updated);
  active.add('local');
  router.refresh();
  router.dispose();
  assert.equal(runtime.getProvider('local'), updated);
});

test('cleanup leaves later providers and publication hooks alone, even when the hook chains to ours', () => {
  const { models, values, router } = fixture();
  models.setProvider({ id: 'local' });
  const replacement = { id: 'local', name: 'new' };
  values.set('local', replacement);
  assert.equal(router.owns('local'), false);
  const publish = models.setProvider.bind(models);
  const later = provider => publish(provider);
  models.setProvider = later;
  router.dispose();
  assert.equal(values.get('local'), replacement);
  assert.equal(models.setProvider, later);
  const next = { id: 'local' };
  models.setProvider(next);
  assert.equal(values.get('local'), next);
});
