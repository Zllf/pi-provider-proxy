import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import * as compat from '@earendil-works/pi-ai/compat';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { messages } from '../src/i18n.js';
import { agentDir, startSession } from './fixtures/sessions.js';
import { connectProxy, listen, socksProxy } from './fixtures/transport/servers.js';

// Earlier Pi versions read every models.json entry as a chat model.
const typed = { timeout: 15000, skip: !compat.getClassifierApiProvider && 'requires Pi 1.11+' };
const chat = { id: 'sample' };
const classifier = { id: 'sample', type: 'classifier', api: 'pi-decision', contextWindow: 32768 };
const image = { id: 'sample', type: 'image', api: 'pi-image' };
const question = { state: {}, questions: { ok: { type: 'bool', instructions: 'OK?', criteria: { true: 'yes', false: 'no' } } } };
const prompt = { input: [{ type: 'text', text: 'fixture' }] };
const local = { baseUrl: 'http://chat.invalid/v1', api: 'openai-completions', apiKey: 'fixture', models: [chat] };
const options = () => ({ maxRetries: 0, signal: AbortSignal.timeout(3000) });

async function endpoint(t) {
  const hits = [];
  const port = await listen(t, createServer((req, res) => {
    req.resume();
    hits.push([req.method, req.url, req.headers['x-kind'], req.headers.authorization]);
    if (req.method === 'HEAD') return res.writeHead(204).end();
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end('data: {"id":"ok","choices":[{"index":0,"delta":{"content":"routed"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
    const replies = {
      '/v1/decision': { answers: { ok: { type: 'bool', probability: 1 } } },
      '/v1/systemone': { answers: { ok: { type: 'noul', noul: 1 } } },
      '/v1/image': { output: [{ type: 'image', data: 'AQ==', mimeType: 'image/png' }] },
      '/v1/images': { data: [{ b64_json: 'AQ==', media_type: 'image/png' }] },
    };
    res.writeHead(replies[req.url] ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(replies[req.url] ?? {}));
  }));
  return { hits, port, baseUrl: `http://127.0.0.1:${port}/v1` };
}

async function setup(t, providers, bindings, profiles = {}, extensions = []) {
  const dir = await agentDir(t);
  const configure = entries => writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { local, ...entries } }));
  const bind = bindings => writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({ profiles, bindings, followProxyTimezone: false }));
  await configure(providers);
  await bind(bindings);
  const runtime = await ModelRuntime.create();
  assert.equal(runtime.getError(), undefined);
  const parent = await startSession(t, dir, runtime, undefined, extensions);
  t.after(() => runtime.dispose?.());
  const runner = parent.session.extensionRunner;
  return { dir, runtime, parent, runner, registry: runner.createContext().modelRegistry, configure, bind };
}

async function classify(models, id, name = 'sample') {
  const model = models.getModelOfType('classifier', id, name);
  assert.ok(model, `missing classifier ${id}/${name}`);
  return models.classify(model, question, options());
}

async function generate(models, id) {
  const model = models.getModelOfType('image', id, 'sample');
  assert.ok(model, `missing image ${id}/sample`);
  return models.generateImages(model, prompt, options());
}

function succeeded(reply) {
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  return reply;
}

test('the built-in TypeSafe classifier uses its binding without a chat model or typed declarations', async t => {
  const origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const typesafe = { baseUrl: 'http://judge.invalid/v1', apiKey: 'fixture' };
  const { registry } = await setup(t, { typesafe }, { typesafe: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  succeeded(await classify(registry, 'typesafe', 'jev-latest'));
  assert.equal(proxy.requests[0].authority, 'judge.invalid:80');
  assert.deepEqual(origin.hits.map(hit => hit[1]), ['/v1/systemone']);
});

test('chat refresh removes old authentication, and a later registration still uses the proxy', async t => {
  const trap = await endpoint(t), origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const provider = { ...local, headers: { 'x-kind': 'removed' }, models: [chat, { id: 'removed' }] };
  const { runtime, configure } = await setup(t, { local: provider }, { local: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  await configure({ local: { ...local, baseUrl: trap.baseUrl, apiKey: undefined } });
  await runtime.refresh({ allowNetwork: false });
  const model = runtime.getModel('local', 'sample');
  assert.equal(runtime.getModel('local', 'removed'), undefined);
  assert.equal(await runtime.getAuth(model), undefined);
  runtime.registerProvider('local', { apiKey: 'new-key' });
  const reply = await runtime.completeSimple(model, {
    messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
  }, options());
  assert.equal(succeeded(reply).content[0].text, 'routed');
  assert.deepEqual(trap.hits, []);
  assert.deepEqual(origin.hits, [['POST', '/v1/chat/completions', undefined, 'Bearer new-key']]);
});

test('a native provider copy cannot preserve a removed API key, headers or models across refresh', async t => {
  const origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const plugin = pi => pi.on('session_start', (_, ctx) => {
    pi.registerProvider({ ...ctx.modelRegistry.getProvider('local'), name: 'Renamed' });
  });
  const provider = { ...local, headers: { 'x-kind': 'old-header' }, models: [chat, { id: 'removed' }] };
  const { dir, runtime, configure } = await setup(t, { local: provider }, { local: 'p' }, { p: `http://127.0.0.1:${proxy.port}` }, [plugin]);
  // Pi's asynchronous post-registration refresh can see an incomplete write.
  const previous = runtime.getModel('local', 'sample');
  await writeFile(join(dir, 'models.json'), '');
  await runtime.refresh({ allowNetwork: false });
  await assert.rejects(runtime.getAuth(previous), /protocol|协议|model|模型/i);
  const changed = { ...local, baseUrl: 'http://new.invalid/v1', apiKey: undefined };
  await configure({ local: changed });
  await runtime.refresh({ allowNetwork: false });
  const model = runtime.getModel('local', 'sample');
  assert.equal(await runtime.getAuth(model), undefined);
  assert.equal(runtime.getModel('local', 'removed'), undefined);
  assert.equal(runtime.getProvider('local').name, 'Renamed');
  await configure({ local: { ...changed, apiKey: 'new-key' } });
  await runtime.refresh({ allowNetwork: false });
  succeeded(await runtime.completeSimple(runtime.getModel('local', 'sample'), {
    messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
  }, options()));
  assert.deepEqual(origin.hits, [['POST', '/v1/chat/completions', undefined, 'Bearer new-key']]);
  assert.equal(proxy.requests[0].authority, 'new.invalid:80');
});

test('a copied auth resolver with a custom stream cannot follow a new host', async t => {
  const plugin = pi => pi.on('session_start', (_, ctx) => {
    const base = ctx.modelRegistry.getProvider('local');
    pi.registerProvider({ ...base, auth: { ...base.auth }, streamSimple: (...args) => base.streamSimple(...args) });
  });
  const { runtime, configure } = await setup(t, { local }, { local: 'direct' }, {}, [plugin]);
  await runtime.refresh({ allowNetwork: false });
  assert.equal((await runtime.getAuth('local')).auth.apiKey, local.apiKey);
  await configure({ local: { ...local, baseUrl: 'http://new.invalid/v1', apiKey: undefined } });
  await runtime.refresh({ allowNetwork: false });
  const current = runtime.getModel('local', 'sample');
  await assert.rejects(runtime.getAuth(current), /protocol|协议|model|模型/i);
  await assert.rejects(runtime.getAuth('local'), /protocol|协议|model|模型/i);
});

for (const replace of [false, true]) {
  test(`Pi composition errors must block a built-in fallback${replace ? ' even after a valid upsert' : ''}`, typed, async t => {
    const proxy = await connectProxy(t, 0, { deny: true });
    const openai = { baseUrl: 'https://gateway.invalid/v1', apiKey: 'fixture' };
    const { runtime, configure, parent } = await setup(t, { openai }, { openai: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
    const { id } = runtime.getModels('openai')[0];
    const wrong = { ...image, api: 'openai-completions' };
    await configure({ openai: { ...openai, models: replace ? [wrong, image] : [wrong],
      modelOverrides: { [id]: { headers: { 'x-secret': 'gateway-only' } } } } });
    await runtime.refresh({ allowNetwork: false });
    assert.ok(runtime.getError());
    if (replace) await parent.session.reload();
    const fallback = runtime.getModel('openai', id);
    assert.notEqual(fallback.baseUrl, openai.baseUrl);
    await assert.rejects(runtime.getAuth(fallback, { apiKey: 'explicit' }), /protocol|协议/i);
    assert.deepEqual(proxy.requests, []);
    await configure({ openai });
    await runtime.refresh({ allowNetwork: false });
    await parent.session.reload();
    assert.ok(await runtime.getAuth(runtime.getModel('openai', id)));
  });
}

test('a provider Pi could not compose does not prevent healthy bindings or leave a direct path', async t => {
  const dir = await agentDir(t);
  const trap = await endpoint(t), origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const valid = { ...local, baseUrl: trap.baseUrl };
  const configure = broken => writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { broken, local: valid } }));
  await configure({ ...local, baseUrl: undefined });
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    profiles: { p: `http://127.0.0.1:${proxy.port}` }, bindings: { broken: 'p', local: 'p' }, followProxyTimezone: false,
  }));
  const runtime = await ModelRuntime.create();
  assert.match(runtime.getError(), /baseUrl/);
  const parent = await startSession(t, dir, runtime);
  const send = id => runtime.completeSimple(runtime.getModel(id, 'sample'), {
    messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
  }, options());
  succeeded(await send('local'));
  await configure(valid);
  await runtime.refresh({ allowNetwork: false });
  assert.equal((await send('broken')).stopReason, 'error');
  await parent.session.reload();
  succeeded(await send('broken'));
  assert.deepEqual(trap.hits, []);
  assert.equal(origin.hits.length, 2);
});

test('an unwrapped provider cannot send a request even with an explicit SDK key', async t => {
  const dir = await agentDir(t);
  const trap = await endpoint(t);
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { local: { ...local, baseUrl: trap.baseUrl } } }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    profiles: {}, bindings: { local: 'direct' }, followProxyTimezone: false,
  }));
  const runtime = await ModelRuntime.create();
  const publish = runtime.models.setProvider.bind(runtime.models);
  const replacement = { ...runtime.getProvider('local'), name: 'Third party' };
  const parent = await startSession(t, dir, runtime);
  // Simulate an extension which cached the publisher before proxy setup.
  publish(replacement);
  const model = runtime.getModel('local', 'sample');
  const ctx = parent.session.extensionRunner.createContext();
  assert.throws(() => ctx.modelRegistry.streamSimple(model, { messages: [] }), /protocol|协议/i);
  const reply = await runtime.completeSimple(model, {
    messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
  }, { ...options(), apiKey: 'explicit' });
  assert.match(reply.errorMessage, /protocol|协议/i);
  assert.deepEqual(trap.hits, []);
  await parent.close();
  assert.equal(runtime.getProvider('local'), replacement);
});

test('same-ID chat, decision and image requests share the binding, not headers or API defaults', typed, async t => {
  const origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const provider = {
    ...local, models: [chat, classifier, image],
    modelOverrides: { sample: { headers: { 'x-kind': 'chat' } } },
    classifierModelOverrides: { sample: { headers: { 'x-kind': 'decision' } } },
    imageModelOverrides: { sample: { headers: { 'x-kind': 'image' } } },
  };
  const { registry, runtime, parent, dir } = await setup(t, { local: provider }, { local: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  const child = await startSession(t, dir, runtime);
  const reply = await registry.streamSimple(registry.find('local', 'sample'), {
    messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
  }, options()).result();
  assert.equal(succeeded(reply).content[0].text, 'routed');
  assert.equal(succeeded(await classify(registry, 'local')).answers.ok.probability, 1);
  child.dispose();
  assert.equal(succeeded(await generate(runtime, 'local')).output[0].data, 'AQ==');
  assert.deepEqual(origin.hits, [
    ['POST', '/v1/chat/completions', 'chat', 'Bearer fixture'],
    ['POST', '/v1/decision', 'decision', 'Bearer fixture'],
    ['POST', '/v1/image', 'image', 'Bearer fixture'],
  ]);
  assert.ok(proxy.requests.length && proxy.requests.every(req => req.authority === 'chat.invalid:80'));
  const registration = runtime.getProvider('local');
  await parent.close();
  assert.notEqual(runtime.getProvider('local'), registration);
  assert.equal(runtime.getRegisteredNativeProvider('local'), undefined);
  await runtime.dispose();
  assert.equal((await runtime.refresh({ allowNetwork: false })).aborted, true);
  assert.throws(() => registration.classify(classifier, question), /session is closed/);
});

test('non-chat-only providers route independently and /proxy can probe an image endpoint', typed, async t => {
  const a = await endpoint(t), b = await endpoint(t);
  const http = await connectProxy(t, a.port), socks = await socksProxy(t, b.port);
  const providers = {
    judge: { baseUrl: 'http://judge.invalid/v1', apiKey: 'fixture', models: [classifier] },
    art: { baseUrl: 'http://art.invalid/v1', apiKey: 'fixture', models: [image] },
  };
  const { runner, registry } = await setup(t, providers, { judge: 'a', art: 'b' }, {
    a: `http://127.0.0.1:${http.port}`, b: `socks5h://127.0.0.1:${socks.port}`,
  });
  succeeded(await classify(registry, 'judge'));
  succeeded(await generate(registry, 'art'));
  const text = messages();
  let step = 0;
  const ui = {
    notify() {},
    async select(title, choices) {
      switch (step++) {
        case 0: return text.chooseProvider;
        case 1: return choices.find(label => label.startsWith('art '));
        case 2: return text.test;
        case 3: assert.match(title, /204/); break;
      }
    },
  };
  await runner.getCommand('proxy').handler('', { ...runner.createContext(), hasUI: true, mode: 'rpc', ui });
  assert.deepEqual(a.hits.map(hit => hit[1]), ['/v1/decision']);
  assert.deepEqual(b.hits.map(hit => hit[1]), ['/v1/image', '/']);
  assert.equal(b.hits[1][3], undefined);
  assert.equal(http.requests[0].authority, 'judge.invalid:80');
  assert.deepEqual(socks.requests.map(req => req.host), ['art.invalid', 'art.invalid']);
});

test('built-in provider overlays route both Pi fallback APIs and native implementations', typed, async t => {
  const origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const config = { baseUrl: 'http://router.invalid/v1', apiKey: 'fixture' };
  const { runtime } = await setup(t, {
    openrouter: { ...config, models: [classifier, { ...image, api: 'openrouter-images' }] },
    typesafe: { ...config, models: [{ type: 'classifier', id: 'jev-latest', contextWindow: 32768 }] },
  }, { openrouter: 'p', typesafe: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  succeeded(await classify(runtime, 'openrouter'));
  succeeded(await generate(runtime, 'openrouter'));
  succeeded(await classify(runtime, 'typesafe', 'jev-latest'));
  assert.deepEqual(origin.hits.map(hit => hit[1]), ['/v1/decision', '/v1/images', '/v1/systemone']);
});

test('an unknown non-chat API cannot silently become a chat protocol or use the binding', typed, async t => {
  const trap = await endpoint(t);
  const provider = { ...local, baseUrl: trap.baseUrl, models: [chat, image, { ...classifier, api: 'unknown-classifier' }] };
  const { runtime } = await setup(t, { local: provider }, { local: 'direct' });
  const reply = await generate(runtime, 'local');
  assert.equal(reply.stopReason, 'error');
  assert.match(reply.errorMessage, /protocol|协议/i);
  assert.deepEqual(trap.hits, []);
});

test('refresh drops removed models, credentials and headers before contacting a new origin', typed, async t => {
  const origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const aux = {
    baseUrl: 'http://old.invalid/v1', apiKey: 'old-key', headers: { 'x-kind': 'old-header' },
    models: [image, { ...image, id: 'removed' }],
  };
  const extension = pi => pi.registerProvider('aux', { name: 'Provided by extension' });
  const { runtime, registry, configure } = await setup(t, { aux }, { aux: 'p' }, { p: `http://127.0.0.1:${proxy.port}` }, [extension]);
  const changed = { baseUrl: 'http://new.invalid/v1', models: [image] };
  await configure({ aux: changed });
  await registry.refresh({ allowNetwork: false });
  const reply = await generate(registry, 'aux');
  assert.deepEqual(origin.hits, []);
  assert.deepEqual(proxy.requests, []);
  assert.equal(reply.stopReason, 'error');
  assert.equal(runtime.getModelOfType('image', 'aux', 'removed'), undefined);
  assert.equal(runtime.getProvider('aux').name, 'Provided by extension');
  await configure({ aux: { ...changed, apiKey: 'new-key' } });
  await runtime.refresh({ allowNetwork: false });
  succeeded(await generate(runtime, 'aux'));
  assert.deepEqual(origin.hits, [['POST', '/v1/image', undefined, 'Bearer new-key']]);
  assert.equal(proxy.requests[0].authority, 'new.invalid:80');
});

test('cached image and classifier models cannot obtain credentials for a different endpoint', typed, async t => {
  const aux = { baseUrl: 'http://old.invalid/v1', apiKey: 'old-key', models: [image, classifier] };
  const { runtime, configure } = await setup(t, { aux }, { aux: 'direct' });
  const cached = [image, classifier].map(m => runtime.getModelOfType(m.type, 'aux', m.id));
  await configure({ aux: { ...aux, apiKey: 'new-key', baseUrl: 'http://new.invalid/v1' } });
  await runtime.refresh({ allowNetwork: false });
  for (const model of cached) await assert.rejects(runtime.getAuth(model), /model|模型/i);
});

test('Radius replacing a built-in ID cannot send refresh credentials to the built-in issuer', typed, async t => {
  const dir = await agentDir(t);
  const proxy = await connectProxy(t, 0, { deny: true });
  const id = 'openai-codex';
  const radius = { oauth: 'radius', baseUrl: 'https://radius.invalid/v1', models: [image] };
  const configure = provider => writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { local, [id]: provider } }));
  await configure({ baseUrl: 'http://codex.invalid/v1' });
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ [id]: {
    type: 'oauth', access: 'fixture', refresh: 'test-only', expires: 1, gateway: 'https://radius.invalid',
  } }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    profiles: { p: `http://127.0.0.1:${proxy.port}` }, bindings: { [id]: 'p' }, followProxyTimezone: false,
  }));
  const runtime = await ModelRuntime.create({ allowModelNetwork: false });
  const parent = await startSession(t, dir, runtime);
  await configure(radius);
  await runtime.refresh({ allowNetwork: false });
  for (const reload of [false, true]) {
    if (reload) await parent.session.reload();
    const model = runtime.getModelOfType('image', id, 'sample');
    assert.equal(model.baseUrl, radius.baseUrl);
    await assert.rejects(runtime.getAuth(model, options()), /protocol|协议/i);
    assert.deepEqual(proxy.requests, []);
  }
});

test('a session_start registration and a later SDK replacement keep the original binding', typed, async t => {
  const trap = await endpoint(t), origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const aux = { baseUrl: trap.baseUrl, apiKey: 'fixture', models: [image, classifier] };
  let first;
  const extension = pi => pi.on('session_start', async (_, ctx) => {
    pi.registerProvider('aux', { name: 'Renamed' });
    first = await generate(ctx.modelRegistry, 'aux');
  });
  const { runtime, parent } = await setup(t, { aux }, { aux: 'p' }, { p: `http://127.0.0.1:${proxy.port}` }, [extension]);
  succeeded(first);
  runtime.registerProvider('aux', { apiKey: 'replacement' });
  succeeded(await classify(runtime, 'aux'));
  assert.deepEqual(trap.hits, []);
  assert.deepEqual(origin.hits, [
    ['POST', '/v1/image', undefined, 'Bearer fixture'],
    ['POST', '/v1/decision', undefined, 'Bearer replacement'],
  ]);
  await parent.close();
  assert.deepEqual(runtime.getRegisteredProviderConfig('aux'), { name: 'Renamed', apiKey: 'replacement' });
});

test('broken proxy settings cannot release a provider removed from the supported catalog', typed, async t => {
  const trap = await endpoint(t);
  const aux = { baseUrl: trap.baseUrl, apiKey: 'fixture', models: [image] };
  const { runtime, parent, configure, bind, dir } = await setup(t, { aux }, { aux: 'direct' });
  await configure({ aux: { ...aux, models: [image, { ...classifier, api: 'unsupported' }] } });
  await bind({ aux: 'missing-profile' });
  await parent.session.reload();
  assert.equal((await generate(runtime, 'aux')).stopReason, 'error');
  await runtime.refresh({ allowNetwork: false });
  await writeFile(join(dir, 'provider-proxy.json'), '{');
  await parent.session.reload();
  assert.equal((await generate(runtime, 'aux')).stopReason, 'error');
  assert.deepEqual(trap.hits, []);
});

test('a provider not yet loaded by Pi cannot interrupt other bindings on reload', typed, async t => {
  const trap = await endpoint(t), origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const aux = { baseUrl: trap.baseUrl, apiKey: 'fixture', models: [image] };
  const { runtime, parent, configure, bind } = await setup(t, { healthy: aux }, {}, { p: `http://127.0.0.1:${proxy.port}` });
  await configure({ pending: aux, healthy: aux });
  await bind({ pending: 'p', healthy: 'p' });
  await parent.session.reload();
  succeeded(await generate(runtime, 'healthy'));
  await runtime.refresh({ allowNetwork: false });
  const pending = await generate(runtime, 'pending');
  assert.deepEqual(trap.hits, []);
  assert.equal(pending.stopReason, 'error');
  await parent.session.reload();
  succeeded(await generate(runtime, 'pending'));
  assert.deepEqual(origin.hits.map(hit => hit[1]), ['/v1/image', '/v1/image']);
});

test('later definitions inherit an earlier API only for the same type and ID', typed, async t => {
  const origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const aux = {
    baseUrl: 'http://media.invalid/v1', apiKey: 'fixture', models: [
      image, classifier, { ...image, api: undefined, name: 'Art' }, { ...classifier, api: undefined, name: 'Judge' },
    ],
  };
  const { runtime } = await setup(t, { aux }, { aux: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  succeeded(await generate(runtime, 'aux'));
  succeeded(await classify(runtime, 'aux'));
  assert.deepEqual(origin.hits.map(hit => hit[1]), ['/v1/image', '/v1/decision']);
});

test('only the final same-type model API determines support after replacement', typed, async t => {
  const origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const aux = { ...local, models: [{ ...image, api: 'retired-api' }, image, classifier] };
  const { runtime } = await setup(t, { aux }, { aux: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  succeeded(await generate(runtime, 'aux'));
  succeeded(await classify(runtime, 'aux'));
  assert.equal(origin.hits.length, 2);
});

test('a chat entry can inherit the preceding chat API without a provider default', async t => {
  const origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const provider = { ...local, api: undefined, models: [{ id: 'first', api: local.api }, chat] };
  const { runtime } = await setup(t, { local: provider }, { local: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  const model = runtime.getModel('local', chat.id);
  assert.equal(model.api, local.api);
  succeeded(await runtime.completeSimple(model, {
    messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
  }, options()));
  assert.equal(origin.hits.length, 1);
});

test('a /model refresh adding a new type cannot send it outside an existing proxy', typed, async t => {
  const trap = await endpoint(t), origin = await endpoint(t);
  const proxy = await connectProxy(t, origin.port);
  const provider = { ...local, baseUrl: trap.baseUrl };
  const { runtime, registry, configure } = await setup(t, { local: provider }, { local: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  await configure({ local: { ...provider, models: [chat, classifier, image] } });
  await registry.refresh({ allowNetwork: false });
  succeeded(await classify(runtime, 'local'));
  succeeded(await generate(registry, 'local'));
  assert.deepEqual(trap.hits, []);
  assert.deepEqual(origin.hits.map(hit => hit[1]), ['/v1/decision', '/v1/image']);
});

test('a runtime refresh cannot route a new chat protocol around an image-only binding', typed, async t => {
  const trap = await endpoint(t);
  const proxy = await connectProxy(t, trap.port, { deny: true });
  const aux = { baseUrl: trap.baseUrl, apiKey: 'fixture', models: [image] };
  const { runtime, configure } = await setup(t, { aux }, { aux: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  await configure({ aux: { ...aux, api: 'openai-completions', models: [image, chat] } });
  await runtime.refresh({ allowNetwork: false });
  const reply = await runtime.completeSimple(runtime.getModel('aux', 'sample'), {
    messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
  }, { ...options(), apiKey: 'explicit' });
  assert.deepEqual(trap.hits, []);
  assert.equal(reply.stopReason, 'error');
  assert.match(reply.errorMessage, /protocol|协议/i);
  assert.deepEqual(proxy.requests, []);
});

test('a new, unsupported API cannot bypass a binding via Pi’s fallback after refresh', typed, async t => {
  const trap = await endpoint(t);
  const proxy = await connectProxy(t, trap.port, { deny: true });
  const provider = { ...local, baseUrl: trap.baseUrl };
  const { runtime, registry, configure } = await setup(t, { local: provider }, { local: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  const api = 'fixture-unsupported-image';
  let fallbackCalls = 0;
  compat.registerImagesApiProvider({ api, generateImages() { fallbackCalls++; throw new Error('unexpected fallback'); } });
  await configure({ local: { ...provider, models: [chat, { ...image, api }] } });
  await runtime.refresh({ allowNetwork: false });
  const reply = await generate(registry, 'local');
  assert.equal(reply.stopReason, 'error');
  assert.match(reply.errorMessage, /protocol|协议/i);
  assert.equal(fallbackCalls, 0);
  assert.deepEqual(proxy.requests, []);
  assert.deepEqual(trap.hits, []);
});

test('reload moves new operations to Direct, then /proxy restores inherited fetch on unbind', typed, async t => {
  const direct = await endpoint(t), proxied = await endpoint(t);
  const proxy = await connectProxy(t, proxied.port);
  const aux = { baseUrl: direct.baseUrl, apiKey: 'fixture', models: [classifier, image] };
  const { runtime, parent, bind } = await setup(t, { aux }, { aux: 'p' }, { p: `http://127.0.0.1:${proxy.port}` });
  const model = runtime.getModelOfType('image', 'aux', 'sample');
  let inherited = 0;
  const send = () => runtime.generateImages(model, prompt, {
    ...options(), fetch: async () => { inherited++; return Response.json({ output: [] }); },
  });
  succeeded(await send());
  await bind({ aux: 'direct' });
  await parent.session.reload();
  succeeded(await send());
  assert.equal(inherited, 0);
  assert.equal(direct.hits.length, 1);
  assert.equal(proxied.hits.length, 1);
  const runner = parent.session.extensionRunner;
  const text = messages();
  let step = 0;
  const ui = {
    notify() {},
    async select(_title, choices) {
      switch (step++) {
        case 0: return text.chooseProvider;
        case 1: return choices.find(label => label.startsWith('aux '));
        case 2: return text.bind;
        case 3: return text.inherit;
      }
    },
  };
  await runner.getCommand('proxy').handler('', { ...runner.createContext(), hasUI: true, mode: 'rpc', ui });
  succeeded(await send());
  assert.equal(inherited, 1);
  assert.equal(runtime.getRegisteredNativeProvider('aux'), undefined);
});

test('unavailable proxy, stale chat protocol and invalid settings block both operations without direct fallback', typed, async t => {
  const trap = await endpoint(t);
  const denied = await connectProxy(t, trap.port, { deny: true });
  const provider = { ...local, baseUrl: trap.baseUrl, models: [chat, classifier, image] };
  const { runtime, parent, configure, dir } = await setup(t, { local: provider }, { local: 'p' }, { p: `http://127.0.0.1:${denied.port}` });
  async function blocked() {
    assert.equal((await classify(runtime, 'local')).stopReason, 'error');
    assert.equal((await generate(runtime, 'local')).stopReason, 'error');
    assert.deepEqual(trap.hits, []);
  }
  await blocked();
  assert.equal(denied.requests.length, 2);
  await configure({ local: { ...provider, models: [...provider.models, { id: 'other', api: 'openai-responses' }] } });
  await parent.session.reload();
  await blocked();
  await configure({ local: provider });
  await writeFile(join(dir, 'provider-proxy.json'), '{');
  await parent.session.reload();
  await blocked();
  assert.equal(denied.requests.length, 2);
});
