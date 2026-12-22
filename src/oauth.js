import { Worker } from 'node:worker_threads';
import { transferableAbortController } from 'node:util';

// A separate reply port lets the browser callback dismiss just its own manual-code prompt.
async function answerPrompt(interaction, { prompt, reply }, operationSignal) {
  const dismissed = new AbortController();
  reply.once('close', () => dismissed.abort());
  const signal = AbortSignal.any([dismissed.signal, operationSignal]);
  try {
    const value = await interaction.prompt({ ...prompt, signal });
    if (!signal.aborted) reply.postMessage({ value });
  } catch {
    if (!signal.aborted) reply.postMessage({ cancelled: true });
  } finally {
    reply.close();
  }
}

async function runScoped(operation, providerId, route, input, signal, interaction) {
  signal?.throwIfAborted();
  const scope = transferableAbortController();
  const worker = new Worker(new URL('./oauth-worker.js', import.meta.url), {
    workerData: { operation, providerId, route, input, signal: scope.signal, hostEntry: process.argv[1] },
    transferList: [scope.signal],
    execArgv: [],
  });

  let onAbort;
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => {
        scope.abort();
        reject(signal.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`${providerId} OAuth worker exited before completion (${code})`)));
      worker.on('message', message => {
        if (scope.signal.aborted) return;
        switch (message.type) {
          case 'prompt':
            answerPrompt(interaction, message, scope.signal).catch(reject);
            break;
          case 'notify':
            try { interaction.notify(message.event); } catch (error) { reject(error); }
            break;
          case 'result': resolve(message.credential); break;
          case 'error': reject(new Error(message.message)); break;
        }
      });
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    scope.abort();
    // Also releases a loopback listener or stalled socket when cancellation wins the race.
    await worker.terminate();
  }
}

function loginOptions(providerId, options) {
  const result = { agentName: options?.agentName };
  // OpenAI's ChatGPT OAuth requires an installation ID callback. Functions cannot
  // cross the worker boundary, so resolve the stable value before starting it.
  if (providerId === 'openai' && options?.getDeviceId) result.deviceId = options.getDeviceId();
  return result;
}

// The worker selects an issuer by built-in ID. Pi may compose toAuth or
// another extension may copy our wrapper. Neither may change the issuer.
const origins = globalThis[Symbol.for('@zllf/pi-provider-proxy.oauth-origins.v1')] ??= new WeakMap();
const original = method => origins.get(method) ?? method;

export function hasTrustedOAuth(runtime, provider) {
  const oauth = provider.auth.oauth;
  if (!oauth) return true;
  const stock = runtime.defaultBuiltins?.get(provider.id)?.auth.oauth;
  return stock && original(oauth.login) === stock.login && original(oauth.refresh) === stock.refresh;
}

/** Wrap a native ProviderAuth while keeping its OAuth network in a private worker. */
export function wrapProviderAuth(auth, providerId, getRoute, checkCredential) {
  const oauth = auth.oauth;
  const wrapped = {
    ...auth,
    oauth: {
      ...oauth,
      login(interaction, options) {
        const route = getRoute();
        if (route === undefined) return oauth.login(interaction, options);
        return runScoped('login', providerId, route, { loginOptions: loginOptions(providerId, options) }, interaction.signal, interaction);
      },
      refresh(credential, signal) {
        checkCredential?.(credential);
        const route = getRoute();
        if (route === undefined) return oauth.refresh(credential, signal);
        return runScoped('refresh', providerId, route, credential, signal);
      },
    },
  };
  // An unexpired access token bypasses refresh entirely.
  if (checkCredential) wrapped.oauth.toAuth = credential => {
    checkCredential(credential);
    return oauth.toAuth(credential);
  };
  origins.set(wrapped.oauth.login, original(oauth.login));
  origins.set(wrapped.oauth.refresh, original(oauth.refresh));
  return wrapped;
}

export function wrapCodexAuth(auth, getRoute) {
  return wrapProviderAuth(auth, 'openai-codex', getRoute);
}
