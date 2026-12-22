import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import http, { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { agentDir, startSession } from './fixtures/sessions.js';
import { messages } from '../src/i18n.js';
import { connectProxy, listen } from './fixtures/transport/servers.js';

test('the default location request uses the active proxy even with network following off', { timeout: 10000 }, async t => {
  const dir = await agentDir(t);
  const offline = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  t.after(() => { if (offline !== undefined) process.env.PI_OFFLINE = offline; });
  const requests = [];
  const observed = Promise.withResolvers();
  const proxy = createServer();
  proxy.on('connect', (req, socket) => {
    requests.push(req.url);
    socket.end('HTTP/1.1 503 Fixture\r\nConnection: close\r\n\r\n');
    observed.resolve();
  });
  const port = await listen(t, proxy);
  const config = { profiles: { local: `http://127.0.0.1:${port}` }, bindings: { deepseek: 'local' } };
  const path = join(dir, 'provider-proxy.json');
  await writeFile(path, JSON.stringify(config));
  const runtime = await ModelRuntime.create();
  const original = http.globalAgent;
  const parent = await startSession(t, dir, runtime, runtime.getProvider('deepseek').getModels()[0]);
  await observed.promise;
  assert.equal(http.globalAgent, original);
  await writeFile(path, JSON.stringify({ ...config, followProxyTimezone: false }));
  await parent.session.reload();
  await parent.close();
  assert.deepEqual(requests, ['ipwho.is:443']);
});

test('a sibling switch to direct while a test result is open prevents a mislabeled retry', async t => {
  const dir = await agentDir(t);
  let directHits = 0;
  const target = await listen(t, createServer((_req, res) => { directHits++; res.end(); }));
  const proxy = await connectProxy(t, target, { deny: true });
  const config = join(dir, 'provider-proxy.json');
  const profiles = { office: `http://127.0.0.1:${proxy.port}` };
  const bind = local => writeFile(config, JSON.stringify({ profiles, bindings: { local }, followProxyTimezone: false }));
  await bind('office');
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: {
    local: { baseUrl: `http://127.0.0.1:${target}/v1`, api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'sample' }] },
  } }));
  const runtime = await ModelRuntime.create();
  const parent = await startSession(t, dir, runtime);
  const child = await startSession(t, dir, runtime);
  const runner = parent.session.extensionRunner;
  const text = messages();
  const notices = [];
  let step = 0;
  const ui = {
    notify(message) { notices.push(message); },
    async select(title) {
      switch (step++) {
        case 0: return text.test;
        case 1:
          assert.match(title, /407/);
          assert.match(title, /office/);
          await bind('direct');
          await child.session.reload();
          return text.retry;
        case 2:
          assert.ok(title.includes(text.direct));
          return;
        default: assert.fail('Unexpected dialog');
      }
    },
  };
  await runner.getCommand('proxy').handler('', { ...runner.createContext(), hasUI: true, mode: 'rpc', ui });
  assert.equal(step, 3);
  assert.ok(notices.includes(text.stale));
  assert.equal(proxy.requests.length, 1);
  assert.equal(directHits, 0);
});

test('out-of-order subagent shutdown leaves the shared provider routed until the last session exits', { timeout: 30000 }, async t => {
  const dir = await agentDir(t);
  const hits = [];
  const target = createServer((req, res) => {
    hits.push(req.headers.host);
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"id":"ok","choices":[{"index":0,"delta":{"content":"routed"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const proxy = await connectProxy(t, await listen(t, target));
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: {
    local: { baseUrl: 'http://shared.invalid/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'sample' }] },
  } }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    followProxyTimezone: false, profiles: { proxy: `http://127.0.0.1:${proxy.port}` }, bindings: { local: 'proxy' },
  }));
  const runtime = await ModelRuntime.create();
  const original = runtime.getProvider('local');
  const parent = await startSession(t, dir, runtime);
  const registration = runtime.getProvider('local');
  assert.notEqual(registration, original);
  assert.equal(runtime.getRegisteredNativeProvider('local'), undefined);
  const first = await startSession(t, dir, runtime);
  const second = await startSession(t, dir, runtime);
  await first.close();
  async function checkRoute() {
    const reply = await runtime.streamSimple(parent.session.model, {
      messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
    }, { maxRetries: 0, signal: AbortSignal.timeout(4000) }).result();
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  }
  await checkRoute(); // A turn already in progress has no new before_agent_start event.
  await second.close();
  await checkRoute();
  assert.equal(runtime.getProvider('local'), registration);
  assert.deepEqual(hits, ['shared.invalid', 'shared.invalid']);
  assert.ok(proxy.requests.some(request => request.authority === 'shared.invalid:80'));
  await parent.close();
  assert.equal(runtime.getProvider('local'), original);
  assert.equal(runtime.getRegisteredNativeProvider('local'), undefined);
  assert.throws(() => registration.streamSimple({}, {}), /session is closed/);
});

test('SDK dispose without session_shutdown releases exactly one owner and restores the original provider and agents', async t => {
  const dir = await agentDir(t);
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    followModel: true, profiles: {}, bindings: { deepseek: 'direct' },
  }));
  const originalAgent = http.globalAgent;
  const runtime = await ModelRuntime.create();
  const originalAuth = runtime.getAuth;
  const originalPublish = runtime.models.setProvider;
  const config = { baseUrl: 'http://fixture.invalid/v1', apiKey: 'fixture' };
  runtime.registerProvider('deepseek', config);
  const model = runtime.getProvider('deepseek').getModels()[0];
  const parent = await startSession(t, dir, runtime, model);
  const registration = runtime.getProvider('deepseek');
  const publish = runtime.models.setProvider;
  assert.notEqual(publish, originalPublish);
  const guardedAuth = runtime.getAuth;
  assert.notEqual(guardedAuth, originalAuth);
  const child = await startSession(t, dir, runtime, model);
  child.dispose();
  child.dispose();
  assert.equal(runtime.models.setProvider, publish);
  assert.deepEqual(runtime.getRegisteredProviderConfig('deepseek'), config);
  assert.equal(runtime.getAuth, guardedAuth);
  assert.notEqual(http.globalAgent, originalAgent);
  parent.dispose();
  assert.equal(runtime.getAuth, originalAuth);
  assert.equal(runtime.models.setProvider, originalPublish);
  assert.notEqual(runtime.getProvider('deepseek'), registration);
  assert.equal(http.globalAgent, originalAgent);
  assert.equal(runtime.getRegisteredNativeProvider('deepseek'), undefined);
  assert.deepEqual(runtime.getRegisteredProviderConfig('deepseek'), config);
  assert.throws(() => registration.streamSimple({}, {}), /session is closed/);
});

test('reload with a live sibling refreshes bindings without interrupting a request on the old route', { timeout: 15000 }, async t => {
  const dir = await agentDir(t);
  async function endpoint(name) {
    const target = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = { id: name, choices: [{ index: 0, delta: { content: name }, finish_reason: 'stop' }] };
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
    return `http://127.0.0.1:${(await connectProxy(t, await listen(t, target))).port}`;
  }
  const profiles = { first: await endpoint('first'), second: await endpoint('second') };
  const config = join(dir, 'provider-proxy.json');
  const configure = bindings => writeFile(config, JSON.stringify({ profiles, bindings, followProxyTimezone: false }));
  await configure({});
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: {
    local: { baseUrl: 'http://reload.invalid/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'sample' }] },
  } }));
  const runtime = await ModelRuntime.create();
  const original = runtime.getProvider('local');
  const parent = await startSession(t, dir, runtime);
  const child = await startSession(t, dir, runtime);
  const send = onPayload => runtime.streamSimple(child.session.model, {
    messages: [{ role: 'user', content: 'fixture', timestamp: Date.now() }],
  }, { onPayload, maxRetries: 0, signal: AbortSignal.timeout(5000) }).result();
  await configure({ local: 'first' });
  await parent.session.reload();
  assert.notEqual(runtime.getProvider('local'), original);
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const pending = send(async () => { ready.resolve(); await resume.promise; });
  try {
    await ready.promise;
    await configure({ local: 'second' });
    await parent.session.reload();
    assert.equal((await send()).content[0].text, 'second');
  } finally { resume.resolve(); }
  assert.equal((await pending).content[0].text, 'first');

  await writeFile(config, '{');
  await parent.session.reload();
  assert.equal((await send()).stopReason, 'error');
  await configure({ local: 'second' });
  await parent.session.reload();
  assert.equal((await send()).content[0].text, 'second');
  await configure({});
  await parent.session.reload();
  assert.equal(runtime.getProvider('local'), original);
  await child.close();
  assert.equal(runtime.getProvider('local'), original);
});

test('one extension failing during route setup does not leave a healthy provider unprotected', async t => {
  const dir = await agentDir(t);
  const hits = [];
  const port = await listen(t, createServer((req, res) => { hits.push(req.url); res.end(); }));
  const proxy = await connectProxy(t, port, { deny: true });
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: {
    local: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'fixture', api: 'openai-completions', models: [{ id: 'sample' }] },
  } }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    followProxyTimezone: false, profiles: { p: `http://127.0.0.1:${proxy.port}` }, bindings: { deepseek: 'p', local: 'p' },
  }));
  const runtime = await ModelRuntime.create();
  const broken = {
    ...runtime.getProvider('deepseek'),
    get streamSimple() { throw new Error('fixture delegate unavailable'); },
  };
  runtime.registerNativeProvider(broken);
  const parent = await startSession(t, dir, runtime);
  const brokenModel = runtime.getModels('deepseek')[0];
  await assert.rejects(runtime.getAuth(brokenModel, { apiKey: 'explicit' }), /protocol|协议/i);
  const reply = await runtime.completeSimple(parent.session.model, {
    messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
  }, { maxRetries: 0, signal: AbortSignal.timeout(3000) });
  assert.equal(reply.stopReason, 'error');
  assert.deepEqual(hits, []);
  assert.equal(proxy.requests[0].authority, `127.0.0.1:${port}`);
  await parent.close();
  assert.equal(runtime.getRegisteredNativeProvider('deepseek'), broken);
});

test('a child re-registering a stale provider cannot remove the guard; shutdown restores the latest registration', async t => {
  const dir = await agentDir(t);
  let requests = 0;
  const port = await listen(t, createServer((req, res) => {
    requests++;
    req.resume();
    res.writeHead(400).end();
  }));
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { local: {
    baseUrl, apiKey: 'fixture', models: [{ id: 'previous', api: 'openai-responses' }, { id: 'added', api: 'openai-completions' }],
  } } }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({ profiles: {}, bindings: { local: 'direct' } }));
  const runtime = await ModelRuntime.create();
  const model = runtime.getModel('local', 'added');
  const start = name => startSession(t, dir, runtime, model, [pi => pi.registerProvider('local', { name, baseUrl, apiKey: 'fixture' })]);
  async function checkBlocked() {
    const reply = await runtime.streamSimple(model, {
      messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
    }, { maxRetries: 0, signal: AbortSignal.timeout(3000) }).result();
    assert.equal(requests, 0);
    assert.match(reply.errorMessage, /protocol|协议/i);
  }
  const parent = await start('parent');
  await checkBlocked();
  const child = await start('child');
  await checkBlocked();
  await child.close();
  await checkBlocked();
  await parent.close();
  assert.equal(runtime.getRegisteredProviderConfig('local').name, 'child');
});

test('Codex WebSocket handshake and SSE fallback stay on the original route across an async model switch', { timeout: 15000 }, async t => {
  const dir = await agentDir(t);
  const hits = [];
  async function endpoint(name) {
    const server = createServer((req, res) => {
      hits.push(`${name}:sse`);
      req.resume();
      const completed = { type: 'response.completed', response: { id: 'fixture', status: 'completed', output: [] } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify(completed)}\n\ndata: [DONE]\n\n`);
    });
    server.on('upgrade', (_req, socket) => {
      hits.push(`${name}:ws`);
      socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
    const proxy = await connectProxy(t, await listen(t, server));
    return `http://127.0.0.1:${proxy.port}`;
  }
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    followModel: true, followProxyTimezone: false, profiles: { a: await endpoint('a'), b: await endpoint('b') },
    bindings: { 'openai-codex': 'a', deepseek: 'b' },
  }));
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: {
    'openai-codex': { baseUrl: 'http://codex.invalid/backend-api', models: [{ id: 'fixture', api: 'openai-codex-responses' }] },
  } }));
  const claim = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64url');
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ 'openai-codex': {
    type: 'oauth', access: `fixture.${claim}.sig`, refresh: 'fixture', accountId: 'fixture', expires: Date.now() + 3600000,
  } }));
  const runtime = await ModelRuntime.create();
  const model = runtime.getModel('openai-codex', 'fixture');
  await startSession(t, dir, runtime, model);
  const reply = await runtime.streamSimple(model, {
    messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
  }, {
    transport: 'auto', maxRetries: 0, signal: AbortSignal.timeout(6500), websocketConnectTimeoutMs: 2000,
    async onPayload() { await startSession(t, dir, runtime, runtime.getProvider('deepseek').getModels()[0]); },
  }).result();
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert.deepEqual(hits, ['a:ws', 'a:sse']);
});

test('shared runtime restores ambient routing and keeps the original provider alive across shutdown order', { timeout: 30000 }, async t => {
  const dir = await agentDir(t);
  const proxy = await connectProxy(t, await listen(t, createServer((_req, res) => res.end('parent'))));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    followModel: true, followProxyTimezone: false, profiles: { parent: `http://127.0.0.1:${proxy.port}` },
    bindings: { 'openai-codex': 'parent', deepseek: 'direct' },
  }));
  const runtime = await ModelRuntime.create();
  const original = {
    ...runtime.getProvider('openai-codex'),
    streamSimple: (_model, _context, options) => ({ result: async () => options.transport }),
  };
  runtime.registerNativeProvider(original);
  const codex = original.getModels()[0];
  const parent = await startSession(t, dir, runtime, codex);
  const registration = runtime.getProvider('openai-codex');
  assert.notEqual(registration, original);
  assert.equal(runtime.getRegisteredNativeProvider('openai-codex'), original);
  const transport = () => registration.streamSimple(codex, {}, { transport: 'auto' }).result();
  assert.equal(await transport(), 'auto');
  const child = await startSession(t, dir, runtime, runtime.getProvider('deepseek').getModels()[0]);
  // Codex WebSockets would now follow the child's direct route instead of the bound proxy.
  assert.equal(await transport(), 'sse');
  await child.close();
  assert.equal(await transport(), 'auto');
  const response = await fetch('http://follow.invalid/probe', { signal: AbortSignal.timeout(4000) });
  assert.equal(await response.text(), 'parent');
  assert.equal(proxy.requests[0].authority, 'follow.invalid:80');

  const survivor = await startSession(t, dir, runtime, codex);
  await parent.close();
  assert.equal(await transport(), 'auto');
  await survivor.close();
  assert.equal(runtime.getProvider('openai-codex'), original);
  assert.equal(runtime.getRegisteredNativeProvider('openai-codex'), original);
  assert.throws(transport, /session is closed/);
});
