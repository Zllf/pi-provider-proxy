import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { messages } from '../src/i18n.js';
import { agentDir, startSession } from './fixtures/sessions.js';
import { connectProxy, listen } from './fixtures/transport/servers.js';

const chat = { id: 'sample', api: 'openai-completions' };
const local = { baseUrl: 'http://old.invalid/v1', apiKey: 'old-key', models: [chat] };
const text = messages();

async function fixture(t, { provider = local, extensions = [], broken = false } = {}) {
  const dir = await agentDir(t);
  const hits = [];
  const origin = await listen(t, createServer((req, res) => {
    req.resume();
    hits.push([req.headers.host, req.headers.authorization]);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"id":"ok","choices":[{"index":0,"delta":{"content":"routed"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  }));
  const proxy = await connectProxy(t, origin);
  const settings = {
    profiles: { p: `http://127.0.0.1:${proxy.port}` }, bindings: { local: 'p' }, followProxyTimezone: false,
  };
  const configure = value => writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { local: value } }));
  const restore = () => writeFile(join(dir, 'provider-proxy.json'), JSON.stringify(settings));
  await configure(provider);
  if (broken) await writeFile(join(dir, 'provider-proxy.json'), '{');
  else await restore();
  const runtime = await ModelRuntime.create();
  const parent = await startSession(t, dir, runtime, undefined, extensions);
  t.after(() => runtime.dispose?.());
  return { dir, runtime, session: parent.session, configure, restore, hits, proxy };
}

async function menuNotices(session, ...steps) {
  const runner = session.extensionRunner;
  const notices = [];
  const ui = {
    notify(message) { notices.push(message); },
    select(_title, choices) {
      const step = steps.shift();
      if (step) return choices.find(label => label.startsWith(step));
    },
  };
  await runner.getCommand('proxy').handler('', { ...runner.createContext(), hasUI: true, mode: 'rpc', ui });
  return notices;
}

async function menu(session, ...steps) {
  const notices = await menuNotices(session, ...steps);
  assert.deepEqual(notices, [text.saved]);
}

test('a live session never sends refreshed credentials to its previous endpoint', { timeout: 10000 }, async t => {
  const { session, runtime, configure, hits } = await fixture(t);
  const previous = session.model;
  await session.prompt('before');
  await configure({ ...local, baseUrl: 'http://new.invalid/v1', apiKey: 'new-key' });
  await session.extensionRunner.createContext().modelRegistry.refresh({ allowNetwork: false });
  await session.reload();
  await session.prompt('after');
  assert.deepEqual(hits, [['old.invalid', 'Bearer old-key'], ['new.invalid', 'Bearer new-key']]);
  await assert.rejects(runtime.getAuth(previous, { apiKey: 'explicit' }), /model|模型/i);
  const removed = session.model;
  await configure({ ...local, baseUrl: removed.baseUrl, models: [{ ...chat, id: 'other' }] });
  await runtime.refresh({ allowNetwork: false });
  await session.reload();
  await assert.rejects(runtime.getAuth(removed), /model|模型/i);
});

for (const action of ['inherit', 'reload']) {
  test(`removing a binding also retires the old session endpoint: ${action}`, { timeout: 10000 }, async t => {
    const hits = [];
    const port = await listen(t, createServer((req, res) => {
      req.resume();
      hits.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"id":"ok","choices":[{"index":0,"delta":{"content":"new"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }));
    const { dir, session, runtime, configure, proxy } = await fixture(t);
    const previous = session.model;
    const sibling = await startSession(t, dir, runtime, previous);
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    await configure({ ...local, baseUrl, apiKey: 'new-key' });
    await runtime.refresh({ allowNetwork: false });
    if (action === 'inherit') await menu(session, text.bind, text.inherit);
    else {
      await sibling.close(); // reload recreates routing when there is no other owner
      await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({ profiles: {}, bindings: {} }));
      await session.reload();
    }
    assert.equal(session.model.baseUrl, baseUrl);
    await assert.rejects(runtime.getAuth(previous), /model|模型/i);
    await session.prompt('after');
    assert.deepEqual(hits, ['Bearer new-key']);
    assert.deepEqual(proxy.requests, []);
  });
}

test('a scoped refresh cannot mix new model headers with the old provider, even across reload', async t => {
  const { session, runtime, configure } = await fixture(t);
  const previous = session.model;
  await configure({ ...local, baseUrl: 'http://new.invalid/v1', apiKey: 'new-key',
    modelOverrides: { sample: { headers: { 'x-secret': 'new-only' } } } });
  await runtime.refresh({ providers: ['google'], allowNetwork: false });
  await assert.rejects(runtime.getAuth(previous), /model|模型|protocol|协议/i);
  await session.reload();
  await assert.rejects(runtime.getAuth(previous), /model|模型|protocol|协议/i);
  await runtime.refresh({ providers: ['local'], allowNetwork: false });
  const current = runtime.getModel('local', 'sample');
  const { auth } = await runtime.getAuth(current);
  assert.equal(auth.apiKey, 'new-key');
  assert.equal(auth.headers['x-secret'], 'new-only');
});

for (const expired of [true, false]) {
  test(`a stored Radius ${expired ? 'refresh' : 'access'} token is not a Codex credential`, async t => {
    const dir = await agentDir(t);
    const proxy = await connectProxy(t, 0, { deny: true });
    const id = 'openai-codex';
    await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { local } }));
    await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
      profiles: { p: `http://127.0.0.1:${proxy.port}` }, bindings: { [id]: 'p' }, followProxyTimezone: false,
    }));
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ [id]: {
      type: 'oauth', access: 'fixture', refresh: 'test-only', expires: expired ? 1 : Date.now() + 3600000,
      gateway: 'https://radius.invalid',
    } }));
    const runtime = await ModelRuntime.create({ allowModelNetwork: false });
    t.after(() => runtime.dispose?.());
    await startSession(t, dir, runtime);
    for (const input of [id, runtime.getModels(id)[0]]) {
      await assert.rejects(runtime.getAuth(input), /issuer|来源|签发/i);
    }
    assert.deepEqual(proxy.requests, []);
  });
}

test('a custom OAuth implementation cannot borrow the identity of a built-in provider', async t => {
  const dir = await agentDir(t);
  const proxy = await connectProxy(t, 0, { deny: true });
  const id = 'openai';
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    profiles: { p: `http://127.0.0.1:${proxy.port}` }, bindings: { [id]: 'p' }, followProxyTimezone: false,
  }));
  const runtime = await ModelRuntime.create();
  const base = runtime.getProvider(id);
  const parent = await startSession(t, dir, runtime, base.getModels()[0]);
  runtime.registerNativeProvider({ ...runtime.getProvider(id), name: 'Renamed' });
  await parent.session.reload();
  assert.ok(await runtime.getAuth(parent.session.model, { apiKey: 'explicit' }));
  const oauth = { ...base.auth.oauth, refresh: async () => { throw new Error('foreign refresh'); } };
  runtime.registerNativeProvider({ ...base, auth: { ...base.auth, oauth } });
  await assert.rejects(runtime.getAuth(parent.session.model, { apiKey: 'explicit' }), /protocol|协议/i);
  assert.deepEqual(proxy.requests, []);
});

const mixed = { ...local, models: [chat, { id: 'other', api: 'openai-responses' }] };

test('a blocked provider is absent from the initial available snapshot', async t => {
  const { runtime } = await fixture(t, { provider: mixed });
  assert.equal(await runtime.checkAuth('local'), undefined);
  assert.equal(runtime.hasConfiguredAuth('local'), false);
  assert.equal(runtime.getAvailableSnapshot().some(m => m.provider === 'local'), false);
});

for (const scenario of ['another provider fails', 'a scoped refresh races']) {
  test(`inherit restores only the affected provider when ${scenario}`, { timeout: 10000 }, async t => {
    let api, active = false;
    const { runtime, session } = await fixture(t, { provider: mixed, extensions: [pi => { api = pi; }] });
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    runtime.registerNativeProvider({
      id: 'unrelated', name: 'Unrelated',
      getModels: () => [{ ...runtime.getModel('local', 'sample'), provider: 'unrelated' }],
      auth: { apiKey: {
        async check() {
          if (active && scenario === 'a scoped refresh races') {
            started.resolve();
            await finish.promise;
          }
          return { type: 'api_key', source: 'fixture' };
        },
        resolve: async () => ({ auth: { apiKey: 'fixture' } }),
      } },
      filterModels(models) {
        if (active && scenario === 'another provider fails') throw new Error('private fixture failure');
        return models;
      },
    });
    await runtime.refresh({ allowNetwork: false });
    assert.equal(runtime.hasConfiguredAuth('local'), false);
    active = true;
    const save = menu(session, text.bind, text.inherit);
    try {
      if (scenario === 'a scoped refresh races') {
        await Promise.race([started.promise, save]);
        await runtime.refresh({ providers: ['google'], allowNetwork: false });
      }
    } finally { finish.resolve(); }
    await save;
    assert.ok(await runtime.checkAuth('local'));
    assert.equal(runtime.hasConfiguredAuth('local'), true);
    assert.ok(runtime.getAvailableSnapshot().some(model => model.provider === 'local'));
    assert.equal(await api.setModel(runtime.getModel('local', 'sample')), true);
  });
}

test('a failed availability update warns instead of reporting success or exposing the provider error', async t => {
  const { session, runtime } = await fixture(t, { provider: mixed });
  const available = runtime.models.getAvailable.bind(runtime.models);
  runtime.models.getAvailable = async (id, options) => {
    if (id === 'local') throw new Error('secret from filterModels');
    return available(id, options);
  };
  const notices = await menuNotices(session, text.bind, text.inherit);
  assert.deepEqual(notices, [text.availabilityFailed]);
  assert.ok(await runtime.checkAuth('local'));
  runtime.models.getAvailable = available;
  await session.reload();
  assert.ok(runtime.hasConfiguredAuth('local'));
});

test('a superseded availability pass cannot silently leave a provider blocked', async t => {
  const { session, runtime } = await fixture(t, { provider: mixed });
  const refresh = runtime.refreshProviderAvailability.bind(runtime);
  let supersede = true;
  runtime.refreshProviderAvailability = async (id, signal) => {
    if (!supersede) return refresh(id, signal);
    supersede = false;
    // A full availability pass invalidates this scoped pass, then fails
    // before it can publish a new snapshot.
    const pending = refresh(id, signal);
    const available = runtime.models.getAvailable.bind(runtime.models);
    runtime.models.getAvailable = async () => { throw new Error('unrelated filter'); };
    try { await assert.rejects(runtime.getAvailable()); }
    finally { runtime.models.getAvailable = available; }
    return pending;
  };
  await menu(session, text.bind, text.inherit);
  assert.ok(runtime.hasConfiguredAuth('local'));
});

for (const action of ['fix settings', 'restore protocol', 'inherit']) {
  test(`blocked provider availability is restored without another catalog refresh: ${action}`, async t => {
    let api;
    const { session, runtime, configure, restore } = await fixture(t, {
      provider: action === 'fix settings' ? local : mixed,
      broken: action === 'fix settings', extensions: [pi => { api = pi; }],
    });
    await runtime.refresh({ allowNetwork: false });
    assert.equal(runtime.hasConfiguredAuth('local'), false);
    if (action === 'inherit') await menu(session, text.bind, text.inherit);
    else {
      await restore();
      await configure(local);
      await runtime.refresh({ allowNetwork: false });
      await session.reload();
    }
    assert.ok(await runtime.checkAuth('local'));
    assert.equal(runtime.hasConfiguredAuth('local'), true);
    assert.ok(session.extensionRunner.createContext().modelRegistry.getAvailable().some(m => m.provider === 'local'));
    assert.equal(await api.setModel(runtime.getModel('local', 'sample')), true);
  });
}

test('changing network preferences does not supersede in-flight provider discovery', { timeout: 10000 }, async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  let active = false;
  const plugin = pi => pi.registerProvider('local', {
    async refreshModels({ signal }) {
      if (!active) return;
      started.resolve(signal);
      await finish.promise;
      return [{ ...chat, id: 'discovered', baseUrl: local.baseUrl }];
    },
  });
  const { session, runtime } = await fixture(t, { extensions: [plugin] });
  await runtime.refresh({ allowNetwork: false });
  active = true;
  const refresh = runtime.refresh({ allowNetwork: false, providers: ['local'] });
  const signal = await started.promise;
  try { await menu(session, text.followNetwork); }
  finally { finish.resolve(); }
  const result = await refresh;
  assert.equal(signal.aborted, false);
  assert.equal(result.errors.size, 0);
  assert.ok(runtime.getModel('local', 'discovered'));
});

for (const registration of ['native copy', 'delegating stream']) {
  test(`a ${registration} of a routed provider survives reload`, { timeout: 10000 }, async t => {
    const plugin = pi => pi.on('session_start', (_event, ctx) => {
      const base = ctx.modelRegistry.getProvider('local');
      if (registration === 'native copy') pi.registerProvider({ ...base, name: 'Renamed' });
      else pi.registerProvider('local', { api: chat.api, streamSimple: (m, c, o) => base.streamSimple(m, c, o) });
    });
    const { session, runtime, hits } = await fixture(t, { extensions: [plugin] });
    for (let i = 0; i < 2; i++) {
      if (i) await session.reload();
      const reply = await runtime.completeSimple(runtime.getModel('local', 'sample'), {
        messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
      }, { maxRetries: 0, signal: AbortSignal.timeout(3000) });
      assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    }
    assert.deepEqual(hits, [['old.invalid', 'Bearer old-key'], ['old.invalid', 'Bearer old-key']]);
    await menu(session, text.bind, text.inherit);
    let inherited = false;
    const reply = await runtime.completeSimple(session.model, {
      messages: [{ role: 'user', content: 'inherited', timestamp: Date.now() }],
    }, {
      maxRetries: 0, signal: AbortSignal.timeout(3000),
      fetch: async () => {
        inherited = true;
        return new Response('data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.equal(inherited, true);
    assert.equal(hits.length, 2);
  });
}
