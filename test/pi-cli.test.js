import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { webcrypto } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as compat from '@earendil-works/pi-ai/compat';
import { connectProxy, socksProxy, listen } from './fixtures/transport/servers.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const run = promisify(execFile);
const access = `fake.${Buffer.from(JSON.stringify({'https://api.openai.com/auth': {chatgpt_account_id:'test-account'}})).toString('base64url')}.sig`;
let googleAiUltraSupported = true;
try {
  await import('@earendil-works/pi-ai/providers/google-ai-ultra');
} catch (error) {
  if (!['ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) throw error;
  googleAiUltraSupported = false;
}

test('Pi CLI loads local package and streams through each provider’s own proxy', {timeout: 45000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-proxy-cli-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ path: req.url, authorization: req.headers.authorization, apiKey: req.headers['x-goog-api-key'] });
    res.writeHead(200, {'content-type':'text/event-stream'});
    if (req.url.includes('/codex/responses')) {
      const response = { id:'resp_offline', status:'completed', output:[], usage:{input_tokens:0, output_tokens:0, total_tokens:0} };
      res.end(`data: ${JSON.stringify({type:'response.completed', response})}\n\n`);
    } else if (req.url.includes(':streamGenerateContent')) {
      const chunk = {
        candidates: [{
          content: { role: 'model', parts: [{ text: 'offline gemini reply' }] },
          finishReason: 'STOP',
          index: 0,
        }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\n`);
    } else {
      const chunk = { id:'offline', object:'chat.completion.chunk', choices:[{index:0, delta:{role:'assistant', content:'offline reply'},finish_reason:'stop'}] };
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    }
  });
  const port = await listen(t, server);
  const socks = await socksProxy(t, port, { auth: true });
  const http = await connectProxy(t, port);
  const models = { providers: {
    'openai-codex': {baseUrl:'http://codex.test.invalid/backend-api'},
    google: {baseUrl:'http://google.test.invalid/v1beta', apiKey:'fixture'},
    ollama: {baseUrl:'http://ollama.test.invalid/v1', api:'openai-completions', apiKey:'fixture', models:[{id:'offline'}]},
  }};
  await writeFile(join(dir, 'models.json'), JSON.stringify(models));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({followProxyTimezone:false,profiles: {s:`socks5h://fixture:local%40password@127.0.0.1:${socks.port}`, h:`http://127.0.0.1:${http.port}`}, bindings:{'openai-codex':'s', google:'h', ollama:'h'}}));
  await writeFile(join(dir, 'auth.json'), JSON.stringify({'openai-codex': {type:'oauth',access,refresh:'fixture',expires:Date.now()+3600000,accountId:'test-account'}}));
  const invoke = model => {
    const result = run(process.execPath, [cli, '--offline', '--no-extensions','-e',root,'--no-approve','--no-mcp','--no-tools','--no-session','--model',model,'-p','hello'], {
      cwd:dir, timeout:20000, env:{ PATH:process.env.PATH, HOME:dir, PI_CODING_AGENT_DIR:dir, LANG:'en_US.UTF-8' },
    });
    result.child.stdin.end();
    return result;
  };
  const [local, codex, google] = await Promise.all([
    invoke('ollama/offline'),
    invoke('openai-codex/gpt-5.4'),
    invoke('google/gemini-3.8-flash'),
  ]);
  assert.match(local.stdout, /offline reply/);
  assert.match(google.stdout, /offline gemini reply/);
  assert.doesNotMatch(codex.stderr, /failed to load extension/i);
  assert.doesNotMatch(google.stderr, /failed to load extension/i);
  assert.ok(http.requests.some(r => r.authority === 'ollama.test.invalid:80'));
  assert.ok(http.requests.some(r => r.authority === 'google.test.invalid:80'));
  assert.ok(socks.requests.some(r => r.host === 'codex.test.invalid' && r.username === 'fixture' && r.password === 'local@password'));
  assert.ok(hits.some(r => r.path.endsWith('/codex/responses') && r.authorization === `Bearer ${access}`));
  assert.ok(hits.some(r => r.path.includes('/v1beta/models/gemini-3.8-flash:streamGenerateContent') && r.apiKey === 'fixture'));

  // Force Pi itself to refresh a stored subscription, with a proxy that denies CONNECT.
  const refusingProxy = await connectProxy(t, port, { deny: true });
  await writeFile(join(dir, 'auth.json'), JSON.stringify({'openai-codex': {type:'oauth', access, refresh:'expired-fixture', expires:1, accountId:'test-account'}}));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({followProxyTimezone:false,profiles:{h:`http://127.0.0.1:${refusingProxy.port}`},bindings:{'openai-codex':'h'}}));
  await writeFile(join(dir, 'settings.json'), JSON.stringify({retry:{enabled:false}}));
  const count = hits.length;
  await assert.rejects(invoke('openai-codex/gpt-5.4'));
  assert.ok(refusingProxy.requests.some(r => r.authority === 'auth.openai.com:443'));
  assert.equal(hits.length, count);
});

test('Pi CLI routes Google AI Ultra subscription traffic through its proxy', {
  timeout: 20000, skip: !googleAiUltraSupported && 'requires Pi 1.11+',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-ultra-cli-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ path: req.url, authorization: req.headers.authorization });
    res.writeHead(200, {'content-type':'text/event-stream'});
    const events = [
      { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
      { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'offline ultra reply' } },
      { event_type: 'step.stop', index: 0 },
      { event_type: 'interaction.completed', interaction: {
        id: 'ultra-offline', status: 'completed', usage: { total_input_tokens: 1, total_output_tokens: 1, total_tokens: 2 },
      } },
    ];
    res.end(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`);
  });
  const port = await listen(t, server);
  const proxy = await connectProxy(t, port);
  await writeFile(join(dir, 'models.json'), JSON.stringify({
    providers: { 'google-ai-ultra': {baseUrl:'http://ultra.test.invalid/v1beta'} },
  }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    followProxyTimezone:false, profiles: {h:`http://127.0.0.1:${proxy.port}`}, bindings:{'google-ai-ultra':'h'},
  }));
  await writeFile(join(dir, 'auth.json'), JSON.stringify({
    'google-ai-ultra': {type:'oauth',access:'ultra-access',refresh:'fixture',expires:Date.now()+3600000},
  }));
  const result = run(process.execPath, [cli, '--offline', '--no-extensions','-e',root,'--no-approve','--no-mcp','--no-tools','--no-session',
    '--model','google-ai-ultra/gemini-helium','-p','hello'], {
    cwd:dir, timeout:15000, env:{ PATH:process.env.PATH, HOME:dir, PI_CODING_AGENT_DIR:dir, LANG:'en_US.UTF-8' },
  });
  result.child.stdin.end();
  const output = await result;
  assert.match(output.stdout, /offline ultra reply/);
  assert.doesNotMatch(output.stderr, /failed to load extension/i);
  assert.deepEqual(proxy.requests.map(request => request.authority), ['ultra.test.invalid:80']);
  assert.ok(hits.some(hit => hit.path.endsWith('/interactions:createPerUserQuota') && hit.authorization === 'Bearer ultra-access'));

  const { privateKey } = await webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'],
  );
  const dpopKey = await webcrypto.subtle.exportKey('jwk', privateKey);
  const refusingProxy = await connectProxy(t, port, { deny: true });
  await writeFile(join(dir, 'auth.json'), JSON.stringify({
    'google-ai-ultra': {type:'oauth',access:'expired-access',refresh:'ultra-refresh',expires:1,dpopKey},
  }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    followProxyTimezone:false, profiles: {h:`http://127.0.0.1:${refusingProxy.port}`}, bindings:{'google-ai-ultra':'h'},
  }));
  await writeFile(join(dir, 'settings.json'), JSON.stringify({retry:{enabled:false}}));
  const refresh = run(process.execPath, [cli, '--offline', '--no-extensions','-e',root,'--no-approve','--no-mcp','--no-tools','--no-session',
    '--model','google-ai-ultra/gemini-helium','-p','hello'], {
    cwd:dir, timeout:15000, env:{ PATH:process.env.PATH, HOME:dir, PI_CODING_AGENT_DIR:dir, LANG:'en_US.UTF-8' },
  });
  refresh.child.stdin.end();
  await assert.rejects(refresh);
  assert.ok(refusingProxy.requests.some(request => request.authority === 'oauth2.googleapis.com:443'));
});

test('Pi CLI routes every typed models.json API before other session_start listeners', {
  timeout: 20000, skip: !compat.getClassifierApiProvider && 'requires Pi 1.11+',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-typed-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let direct = 0;
  const trap = () => listen(t, createServer((_req, res) => { direct++; res.writeHead(403).end(); }));
  const port = await trap();
  const proxy = await connectProxy(t, port, { deny: true });
  const classifiers = ['typesafe-system-one', 'cloudflare-workers-ai-system-one', 'openai-decisions', 'llama-cpp-classify', 'pi-decision'];
  const images = ['openrouter-images', 'openrouter-chat-images', 'pi-image'];
  const models = [
    ...classifiers.map(api => ({ type: 'classifier', api, id: api, contextWindow: 32768 })),
    ...images.map(api => ({ type: 'image', api, id: api })),
  ];
  // Some APIs issue multiple HTTP requests. Track origins, not the number of attempts.
  for (const model of models) model.baseUrl = `http://127.0.0.1:${await trap()}/v1`;
  await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { local: {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'chat' }, ...models],
  } } }));
  await writeFile(join(dir, 'provider-proxy.json'), JSON.stringify({
    followProxyTimezone: false, profiles: { deny: `http://127.0.0.1:${proxy.port}` }, bindings: { local: 'deny' },
  }));
  const first = join(dir, 'first.mjs');
  const report = join(dir, 'report.json');
  await writeFile(first, `import { writeFileSync } from 'node:fs';
    export default pi => pi.on('session_start', async (_, { modelRegistry: registry }) => {
      const results = {};
      for (const { type, id } of ${JSON.stringify(models)}) {
        const model = registry.findOfType(type, 'local', id);
        const options = { maxRetries: 0, signal: AbortSignal.timeout(1500) };
        const reply = type === 'classifier'
          ? await registry.classify(model, { state: {}, questions: { ok: { type: 'bool', instructions: 'OK?', criteria: { true: 'yes', false: 'no' } } } }, options)
          : await registry.generateImages(model, { input: [{ type: 'text', text: 'fixture' }] }, options);
        results[id] = reply.stopReason;
      }
      writeFileSync(${JSON.stringify(report)}, JSON.stringify(results));
    });`);
  const child = run(process.execPath, [cli, '--offline', '--no-extensions', '-e', first, '-e', root,
    '--no-approve', '--no-tools', '--no-session', '--no-mcp', '--model', 'local/chat', '--mode', 'rpc'], {
    cwd: dir, timeout: 15000, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir },
  });
  child.child.stdin.end('{"type":"get_commands"}\n');
  await child;
  assert.deepEqual(JSON.parse(await readFile(report, 'utf8')), Object.fromEntries(models.map(m => [m.id, 'error'])));
  assert.equal(direct, 0);
  assert.deepEqual(new Set(proxy.requests.map(r => r.authority)), new Set(models.map(m => new URL(m.baseUrl).host)));
});
