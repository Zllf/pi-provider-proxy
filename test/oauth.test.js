import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { webcrypto } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { oauthDiagnostics } from '../src/oauth-diagnostics.js';
import { wrapCodexAuth } from '../src/oauth.js';

let googleAiUltraProvider;
try {
  ({ googleAiUltraProvider } = await import('@earendil-works/pi-ai/providers/google-ai-ultra'));
} catch (error) {
  if (!['ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) throw error;
}
const googleAiUltraSupported = typeof googleAiUltraProvider === 'function';

const accountId = 'offline-test-account';
const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64');
const access = `header.${payload}.sig`;
const refresh = 'fake-rotated-refresh';
const token = { access_token: access, refresh_token: refresh, expires_in: 3600 };

// Load the real wrapper, worker, and Pi peer. Only the worker's transport module is
// replaced. All worker network traffic terminates at this test's loopback endpoint.
async function fixture(t, handler, { managed = false, providerId = 'openai-codex', localClientIdentity = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-scoped-oauth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    requests.push({ path: req.url, body, route: req.headers['x-test-route'], headers: req.headers });
    const data = handler(req.url, res);
    if (data) res.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Managed installs keep the peer in the host tree (here, the node:test entry point).
  if (!managed) {
    const peerDir = join(dir, 'node_modules', '@earendil-works');
    await mkdir(peerDir, { recursive: true });
    const provider = import.meta.resolve('@earendil-works/pi-ai/providers/openai-codex');
    await symlink(new URL('../../', provider), join(peerDir, 'pi-ai'), 'dir');
    if (localClientIdentity) {
      const fake = join(peerDir, 'pi-coding-agent');
      await mkdir(join(fake, 'dist', 'core'), { recursive: true });
      await writeFile(join(fake, 'package.json'), JSON.stringify({
        type: 'module', main: './dist/index.js', exports: { '.': './dist/index.js' },
      }));
      await writeFile(join(fake, 'dist', 'index.js'), '');
      await writeFile(join(fake, 'dist', 'core', 'client-identity.js'),
        "export const PI_GOOGLE_AI_ULTRA_CLIENT = { clientId: 'local-wrong-client', clientSecret: 'local-secret' };\n");
    } else {
      const codingAgent = import.meta.resolve('@earendil-works/pi-coding-agent');
      await symlink(new URL('../', codingAgent), join(peerDir, 'pi-coding-agent'), 'dir');
    }
  }
  await Promise.all(['oauth.js', 'oauth-worker.js', 'oauth-diagnostics.js', 'i18n.js'].map(name => copyFile(new URL(`../src/${name}`, import.meta.url), join(dir, name))));
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  await writeFile(join(dir, 'transport.js'), `
    const originalFetch = globalThis.fetch;
    export function createTransport(route) {
      return {
        fetch(url, options) {
          const target = new URL(url);
          const expectedOrigin = ${JSON.stringify(providerId === 'google-ai-ultra' ? 'https://oauth2.googleapis.com' : 'https://auth.openai.com')};
          if (target.origin !== expectedOrigin) throw new Error('Unexpected OAuth origin');
          return originalFetch(${JSON.stringify(origin)} + target.pathname, {
            ...options, headers: { ...options.headers, 'x-test-route': route },
          });
        },
        close() {},
      };
    }
  `);
  const { wrapProviderAuth } = await import(pathToFileURL(join(dir, 'oauth.js')).href);
  const provider = providerId === 'openai-codex'
    ? openaiCodexProvider()
    : providerId === 'google-ai-ultra'
      ? googleAiUltraProvider({ clientId: 'test-client', clientSecret: 'test-secret' })
      : builtinProviders().find(candidate => candidate.id === providerId);
  return { oauth: route => wrapProviderAuth(provider.auth, providerId, () => route).oauth, requests };
}

function checkCredential(credential, start) {
  assert.deepEqual(Object.keys(credential).sort(), ['access', 'accountId', 'expires', 'refresh', 'type']);
  assert.deepEqual({ ...credential, expires: 0 }, { type: 'oauth', access, refresh, accountId, expires: 0 });
  assert.ok(credential.expires >= start + 3600000 && credential.expires <= Date.now() + 3600000);
}

test('inherit delegates original arguments, promise, and credential resolution', () => {
  const calls = [];
  const result = Promise.resolve({});
  const method = function (...args) { calls.push([this, ...args]); return result; };
  const auth = { oauth: { login: method, refresh: method, toAuth: method, isSubscription: true } };
  const wrapped = wrapCodexAuth(auth, () => undefined);
  const signal = new AbortController().signal;
  const interaction = { signal };
  const options = { getDeviceId() {} };
  const credential = { type: 'oauth', refresh: 'fake' };
  assert.equal(wrapped.oauth.login(interaction, options), result);
  assert.equal(wrapped.oauth.refresh(credential, signal), result);
  assert.equal(wrapped.oauth.toAuth, auth.oauth.toAuth);
  assert.equal(wrapped.oauth.isSubscription, true);
  assert.deepEqual(calls, [[auth.oauth, interaction, options], [auth.oauth, credential, signal]]);
});

test('native browser login exchanges a pasted redirect over the selected route', { timeout: 15000 }, async t => {
  const { oauth, requests } = await fixture(t, () => token);
  const start = Date.now();
  let authUrl;
  const mainFetch = globalThis.fetch;
  const credential = await oauth('direct').login({
    signal: t.signal,
    notify(event) {
      assert.equal(event.type, 'auth_url');
      authUrl = new URL(event.url);
    },
    async prompt(prompt) {
      if (prompt.type === 'select') return 'browser';
      assert.equal(prompt.type, 'manual_code');
      assert.equal(authUrl.searchParams.get('originator'), 'pi-test');
      return `http://localhost:1455/auth/callback?code=browser-code&state=${authUrl.searchParams.get('state')}`;
    },
  }, { agentName: 'pi-test', getDeviceId() { assert.fail('Codex does not use device ID'); } });
  checkCredential(credential, start);
  assert.equal(mainFetch, globalThis.fetch);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/oauth/token');
  assert.equal(requests[0].route, 'direct');
  const form = new URLSearchParams(requests[0].body);
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code'), 'browser-code');
  assert.ok(form.get('code_verifier'));
});

test('managed install uses the host peer for native device login and refresh', { timeout: 15000 }, async t => {
  const { oauth, requests } = await fixture(t, path => {
    if (path.endsWith('/usercode')) return { device_auth_id: 'device-id', user_code: 'TEST-CODE', interval: 1 };
    if (path.endsWith('/deviceauth/token')) return { authorization_code: 'device-code', code_verifier: 'device-verifier' };
    return token;
  }, { managed: true });
  const route = 'http://proxy.invalid:8765';
  const scoped = oauth(route);
  const events = [];
  const start = Date.now();
  const credential = await scoped.login({
    signal: t.signal,
    prompt: async () => 'device_code',
    notify: event => events.push(event),
  });
  checkCredential(credential, start);
  assert.deepEqual(events.map(e => [e.type, e.userCode]), [['device_code', 'TEST-CODE']]);
  checkCredential(await scoped.refresh({ ...credential, refresh: 'fake-old-refresh' }, t.signal), start);
  assert.deepEqual(requests.map(r => r.path), ['/api/accounts/deviceauth/usercode', '/api/accounts/deviceauth/token', '/oauth/token', '/oauth/token']);
  assert.ok(requests.every(r => r.route === route));
  assert.equal(new URLSearchParams(requests[2].body).get('code_verifier'), 'device-verifier');
  assert.equal(new URLSearchParams(requests[3].body).get('refresh_token'), 'fake-old-refresh');
});

test('native OpenAI OAuth refresh uses the selected route', { timeout: 15000 }, async t => {
  const { oauth, requests } = await fixture(t, path => {
    if (path.endsWith('/api/accounts/oauth/token')) {
      return {
        access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600,
        scope: 'openid chatgpt.tokens.use.direct',
      };
    }
    return undefined;
  }, { providerId: 'openai' });
  const credential = await oauth('direct').refresh({
    type: 'oauth', access: 'old-access', refresh: 'old-refresh', clientId: 'client-id',
  }, t.signal);
  assert.equal(credential.access, 'new-access');
  assert.equal(credential.refresh, 'new-refresh');
  assert.equal(credential.clientId, 'client-id');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/accounts/oauth/token');
  assert.equal(requests[0].route, 'direct');
  assert.equal(new URLSearchParams(requests[0].body).get('refresh_token'), 'old-refresh');
});

test('Google AI Ultra OAuth refresh uses the selected route', {
  timeout: 15000, skip: !googleAiUltraSupported && 'requires Pi 1.11+',
}, async t => {
  const { oauth, requests } = await fixture(t, path => {
    if (path === '/token') return { access_token: 'google-new-access', expires_in: 3600 };
    return undefined;
  }, { providerId: 'google-ai-ultra', localClientIdentity: true });
  const { privateKey } = await webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'],
  );
  const dpopKey = await webcrypto.subtle.exportKey('jwk', privateKey);
  const credential = await oauth('google-route').refresh({
    type: 'oauth', access: 'google-old-access', refresh: 'google-refresh', dpopKey,
  }, t.signal);
  assert.equal(credential.access, 'google-new-access');
  assert.equal(credential.refresh, 'google-refresh');
  assert.deepEqual(credential.dpopKey, dpopKey);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/token');
  assert.equal(requests[0].route, 'google-route');
  const hostEntry = import.meta.resolve('@earendil-works/pi-coding-agent');
  const { PI_GOOGLE_AI_ULTRA_CLIENT } = await import(new URL('./core/client-identity.js', hostEntry));
  const form = new URLSearchParams(requests[0].body);
  assert.equal(form.get('client_id'), PI_GOOGLE_AI_ULTRA_CLIENT.clientId);
  assert.notEqual(form.get('client_id'), 'local-wrong-client');
  assert.ok(requests[0].headers.dpop);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(new URLSearchParams(requests[0].body).get('refresh_token'), 'google-refresh');
});

test('Google AI Ultra OAuth login uses the selected route', {
  timeout: 15000, skip: !googleAiUltraSupported && 'requires Pi 1.11+',
}, async t => {
  let authUrl;
  const { oauth, requests } = await fixture(t, path => {
    if (path !== '/token') return undefined;
    const idToken = `header.${Buffer.from(JSON.stringify({
      iss: 'https://accounts.google.com', aud: authUrl.searchParams.get('client_id'),
      exp: Math.floor(Date.now() / 1000) + 3600, nonce: authUrl.searchParams.get('nonce'),
    })).toString('base64url')}.sig`;
    return {
      access_token: 'google-login-access', refresh_token: 'google-login-refresh', expires_in: 3600,
      scope: 'openid email profile https://www.googleapis.com/auth/generative-language.peruserquota', id_token: idToken,
    };
  }, { providerId: 'google-ai-ultra' });
  const credential = await oauth('google-login-route').login({
    signal: t.signal,
    notify(event) { if (event.type === 'auth_url') authUrl = new URL(event.url); },
    prompt: async prompt => {
      assert.equal(prompt.type, 'manual_code');
      const redirect = new URL(authUrl.searchParams.get('redirect_uri'));
      return `${redirect}?code=test-code&state=${authUrl.searchParams.get('state')}`;
    },
  });
  assert.equal(credential.access, 'google-login-access');
  assert.equal(credential.refresh, 'google-login-refresh');
  assert.ok(credential.dpopKey?.d);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/token');
  assert.equal(requests[0].route, 'google-login-route');
  assert.equal(new URLSearchParams(requests[0].body).get('grant_type'), 'authorization_code');
  assert.equal(new URLSearchParams(requests[0].body).get('code'), 'test-code');
});

test('Google AI Ultra OAuth diagnostics keep reauthentication guidance', async () => {
  const diagnostics = oauthDiagnostics('refresh', 'en', 'google-ai-ultra');
  const observe = diagnostics.observe(async () => new Response(null, { status: 400 }));
  await observe('https://oauth2.googleapis.com/token');
  const message = diagnostics.error(new Error('Your Google AI Ultra plan sign-in is no longer valid. Please sign in again.'));
  assert.match(message, /Google AI Ultra OAuth refresh failed/);
  assert.match(message, /HTTP 400/);
  assert.match(message, /please sign in again/);
});

test('aborting an active refresh closes the stalled request', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers();
  const { oauth } = await fixture(t, (_path, response) => { started.resolve(response); });
  const controller = new AbortController();
  const result = oauth('direct').refresh({ type: 'oauth', refresh: 'fake' }, controller.signal);
  const failure = assert.rejects(result, { name: 'AbortError' });
  const response = await started.promise;
  const closed = once(response, 'close');
  controller.abort();
  await Promise.all([failure, closed]);
});

test('aborting browser login dismisses the manual-code prompt', { timeout: 15000 }, async t => {
  const { oauth, requests } = await fixture(t, () => token);
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const result = oauth('direct').login({
    signal: controller.signal,
    notify() {},
    async prompt(prompt) {
      if (prompt.type === 'select') return 'browser';
      started.resolve(prompt.signal);
      await once(prompt.signal, 'abort');
      throw new Error('dismissed');
    },
  });
  const failure = assert.rejects(result, { name: 'AbortError' });
  const promptSignal = await started.promise;
  controller.abort();
  await failure;
  assert.equal(promptSignal.aborted, true);
  assert.equal(requests.length, 0);
});

test('production transport sends a scoped refresh through the configured CONNECT proxy', { timeout: 15000 }, async t => {
  const targets = [];
  const proxy = createServer();
  proxy.on('connect', (req, socket) => {
    targets.push(req.url);
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const route = `http://127.0.0.1:${proxy.address().port}`;
  const auth = wrapCodexAuth(openaiCodexProvider().auth, () => route);
  await assert.rejects(auth.oauth.refresh({ type: 'oauth', refresh: 'fake' }, t.signal), /HTTP CONNECT 403/);
  assert.deepEqual(targets, ['auth.openai.com:443']);
});

test('token endpoint errors retain HTTP status and omit the response body', { timeout: 15000 }, async t => {
  const { oauth } = await fixture(t, (_url, res) => { res.statusCode = 400; return { error: 'invalid_grant', details: 'private-test-value' }; });
  await assert.rejects(oauth('direct').refresh({ refresh: 'fake' }, t.signal), e => /HTTP 400, invalid_grant/.test(e.message) && !e.message.includes('private-test-value'));
});

test('device code unavailable and malformed success responses retain the failing stage', async t => {
  for (const status of [404, 200]) {
    const { oauth } = await fixture(t, (_url, res) => { res.statusCode = status; return { unexpected: 'private-test-value' }; });
    await assert.rejects(oauth('direct').login({ signal: t.signal, prompt: async () => 'device_code', notify() {} }), e =>
      /requesting device code|申请设备码/.test(e.message) && e.message.includes(`HTTP ${status}`) && !e.message.includes('private-test-value'));
  }
});
