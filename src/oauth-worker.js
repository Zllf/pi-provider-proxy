import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { MessageChannel, parentPort, workerData } from 'node:worker_threads';
import { createTransport } from './transport.js';
import { deviceLanguage } from './i18n.js';
import { oauthDiagnostics } from './oauth-diagnostics.js';

const diagnostics = oauthDiagnostics(workerData.operation, deviceLanguage(), workerData.providerId);

const providerSpecifier = '@earendil-works/pi-ai/providers/all';
const codingAgentSpecifier = '@earendil-works/pi-coding-agent';
const missingPeer = 'Scoped provider OAuth requires physical Pi peer packages accessible from the extension or the Pi CLI';
const unsupportedGoogleAiUltra = 'Google AI Ultra OAuth requires a compatible Pi host installation';

function resolveFromHost(specifier, hostEntry) {
  const parentURL = pathToFileURL(realpathSync(hostEntry)).href;
  const hook = registerHooks({ resolve: (id, context, next) => next(id, { ...context, parentURL }) });
  try {
    return import.meta.resolve(specifier);
  } finally {
    hook.deregister();
  }
}

function resolvePeer(specifier, hostEntry, hostFirst = false) {
  if (hostFirst) {
    try { return resolveFromHost(specifier, hostEntry); }
    catch { throw new Error(missingPeer); }
  }
  try {
    return import.meta.resolve(specifier);
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  }
  try { return resolveFromHost(specifier, hostEntry); }
  catch { throw new Error(missingPeer); }
}

async function loadProvider(providerId, hostEntry) {
  const hostFirst = providerId === 'google-ai-ultra';
  const { builtinProviders, googleAiUltraProvider } = await import(resolvePeer(providerSpecifier, hostEntry, hostFirst));
  if (providerId !== 'google-ai-ultra') return builtinProviders().find(candidate => candidate.id === providerId);
  if (typeof googleAiUltraProvider !== 'function') throw new Error(unsupportedGoogleAiUltra);

  // google-ai-ultra is intentionally excluded from pi-ai's builtinProviders():
  // Pi constructs it with its own approved OAuth client in pi-coding-agent.
  let codingAgentEntry;
  try { codingAgentEntry = resolvePeer(codingAgentSpecifier, hostEntry, true); }
  catch { throw new Error(unsupportedGoogleAiUltra); }
  try {
    const { PI_GOOGLE_AI_ULTRA_CLIENT } = await import(new URL('./core/client-identity.js', codingAgentEntry));
    return googleAiUltraProvider(PI_GOOGLE_AI_ULTRA_CLIENT);
  } catch {
    throw new Error(unsupportedGoogleAiUltra);
  }
}

async function prompt({ signal: promptSignal, ...prompt }) {
  const { port1, port2 } = new MessageChannel();
  try {
    const signal = promptSignal ? AbortSignal.any([promptSignal, workerData.signal]) : workerData.signal;
    signal.throwIfAborted();
    parentPort.postMessage({ type: 'prompt', prompt, reply: port2 }, [port2]);
    const [answer] = await once(port1, 'message', { signal });
    if (answer.cancelled) throw new Error('Login cancelled');
    if (prompt.type === 'select' && answer.value === 'browser') diagnostics.setStage('browser');
    return answer.value;
  } finally {
    // If Pi's callback listener wins, closing the port aborts the pending UI prompt.
    port1.close();
  }
}

async function run() {
  const { operation, providerId, route, input, signal } = workerData;
  const provider = await loadProvider(providerId, workerData.hostEntry);
  const oauth = provider?.auth.oauth;
  if (!oauth) throw new Error(`Provider ${providerId} does not expose OAuth.`);
  const transport = createTransport(route, { retrySocksHandshake: true });
  try {
    // The worker is private to the operation, including its global object.
    globalThis.fetch = diagnostics.observe(transport.fetch);
    diagnostics.setStage(operation === 'refresh' ? 'refresh' : 'method');
    if (operation === 'refresh') return await oauth.refresh(input, signal);
    const notify = event => parentPort.postMessage({ type: 'notify', event });
    const loginInput = input?.loginOptions ?? {};
    const options = {
      agentName: loginInput.agentName,
      ...(loginInput.deviceId ? { getDeviceId: () => loginInput.deviceId } : {}),
    };
    return await oauth.login({ prompt, notify, signal }, options);
  } finally {
    await transport.close();
  }
}

try {
  parentPort.postMessage({ type: 'result', credential: await run() });
} catch (error) {
  const message = error?.message === missingPeer || error?.message === unsupportedGoogleAiUltra
    ? error.message : diagnostics.error(error);
  parentPort.postMessage({ type: 'error', message });
}
