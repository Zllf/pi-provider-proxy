import { AsyncLocalStorage } from 'node:async_hooks';
import { createTransport, SOCKS_HANDSHAKE_TIMEOUT_MS } from './transport.js';
import { problem } from './config.js';
import { codexFetch } from './codex-sse.js';

// An extension can retain the previous provider and delegate to it even after
// /reload. Only the outer call owns a lease. A captured delegate can reuse it
// solely inside that call with the same runtime, provider and injected fetch.
const delegation = globalThis[Symbol.for('@zllf/pi-provider-proxy.delegation.v1')] ??= new AsyncLocalStorage();

// The stream lease covers retries and all response events. Once a binding is
// retired, only streams that already hold its transport may keep using it.
export function createModelRoutes(resolveRoute, sessionNetwork, runtime = {}, canInherit) {
  const pools = new Map();
  let disposed = false;

  function shouldDelegate(id, model, options) {
    const outer = delegation.getStore();
    if (outer?.runtime === runtime && outer.id === id && outer.fetch === options?.fetch) return true;
    if (!disposed) return false;
    // A later runner may have removed the binding. Only its live owner can
    // authorize passing the caller's original options through a closed wrapper.
    if (model?.provider === id && canInherit?.(runtime, model)) return true;
    throw new Error('Model proxy session is closed.');
  }

  function closeIfIdle(entry) {
    if (entry.retired && entry.users === 0) void entry.transport.close().catch(() => {});
  }

  function retire(id) {
    const entry = pools.get(id);
    if (!entry) return;
    pools.delete(id);
    entry.retired = true;
    closeIfIdle(entry);
  }

  function currentRoute(id) {
    let route;
    try { route = resolveRoute(id); }
    catch (error) { retire(id); throw error; }
    const entry = pools.get(id);
    if (entry && entry.route !== route) retire(id);
    return route;
  }

  function acquire(id, route) {
    let entry = pools.get(id);
    if (!entry) {
      entry = { route, transport: createTransport(route, { modelPool: true }), users: 0, retired: false };
      pools.set(id, entry);
    }
    entry.users++;
    return { runtime, id, entry, fetch: entry.transport.fetch };
  }

  function release(lease) {
    const { entry } = lease;
    // Detached work inherits the async context but not an expired lease.
    lease.runtime = lease.fetch = lease.entry = undefined;
    entry.users--;
    closeIfIdle(entry);
  }

  function wrapStream(id, delegate, useCodexTransport) {
    return (model, transcript, options) => {
      if (shouldDelegate(id, model, options)) return delegate(model, transcript, options);
      const route = currentRoute(id);
      if (route === undefined) return delegate(model, transcript, options);
      const lease = acquire(id, route);
      let socket;
      function finish() {
        socket?.release();
        release(lease);
      }
      try {
        const codex = useCodexTransport && model.api === 'openai-codex-responses';
        if (codex && options?.transport !== 'sse') {
          socket = sessionNetwork?.pinWebSocket(route, model.baseUrl, lease.entry.transport.dispatcher);
        }
        if (codex) lease.fetch = codexFetch(lease.fetch, options?.signal);
        const start = () => delegation.run(lease, delegate, model, transcript, {
          ...options, fetch: lease.fetch,
          ...(codex && !socket ? { transport: 'sse' } : {}),
        });
        const stream = socket ? socket.run(start) : start();
        stream.result().then(finish, finish);
        return stream;
      } catch (error) { finish(); throw error; }
    };
  }

  function wrap(id, delegate) {
    return wrapStream(id, delegate, true);
  }

  function wrapOperation(id, delegate) {
    return (model, context, options) => {
      if (shouldDelegate(id, model, options)) return delegate(model, context, options);
      const route = currentRoute(id);
      if (route === undefined) return delegate(model, context, options);
      const lease = acquire(id, route);
      try {
        const result = delegation.run(lease, delegate, model, context, { ...options, fetch: lease.fetch });
        return Promise.resolve(result).finally(() => release(lease));
      } catch (error) { release(lease); throw error; }
    };
  }

  function wrapStreamOperation(id, delegate) {
    return wrapStream(id, delegate, false);
  }

  return {
    wrap, wrapOperation, wrapStreamOperation, retire,
    refresh() {
      for (const id of pools.keys()) {
        try { currentRoute(id); } catch { /* Next request reports the configuration error. */ }
      }
    },
    dispose() {
      disposed = true;
      for (const entry of pools.values()) {
        entry.retired = true;
        void entry.transport.close().catch(() => {});
      }
      pools.clear();
    },
  };
}

export async function probeEndpoint(endpoint, route) {
  let origin;
  try {
    const url = new URL(endpoint);
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error();
    origin = url.origin;
  } catch { throw problem('NO_ENDPOINT'); }
  const transport = route === undefined ? undefined : createTransport(route);
  const signal = AbortSignal.timeout(route?.startsWith('socks5') ? SOCKS_HANDSHAKE_TIMEOUT_MS + 5000 : 6000);
  const start = performance.now();
  try {
    const response = await (transport?.fetch ?? globalThis.fetch)(origin, {
      method: 'HEAD', redirect: 'manual', signal,
    });
    await response.body?.cancel();
    return { origin, status: response.status, elapsedMs: Math.round(performance.now() - start) };
  } catch (error) {
    if (signal.aborted) throw problem('PROBE_TIMEOUT');
    for (let cause = error; cause; cause = cause.cause) {
      if (cause.code === 'UND_ERR_ABORTED' && /^Proxy response \(407\)/.test(cause.message)) {
        return { origin, status: 407, elapsedMs: Math.round(performance.now() - start) };
      }
    }
    throw problem('PROBE_FAILED');
  } finally { await transport?.close(); }
}
