import { join } from 'node:path';
import * as piAi from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { ExtensionRunner, getAgentDir } from '@earendil-works/pi-coding-agent';
import { openConfig, problem, profileRoute } from './config.js';
import { createSessionTimezone, isOffline } from './session-timezone.js';
import { acceptsProtocol, supportedCatalog } from './provider-catalog.js';
import { registerMenu } from './menu.js';
import { hasTrustedOAuth, wrapProviderAuth } from './oauth.js';
import { createSessionNetwork } from './session-network.js';
import { createSessionHttp } from './session-http.js';
import { beforeModelListeners } from './model-events.js';
import { installRegistryGuard, installRuntimeGuard } from './registry-guard.js';
import { createModelRoutes, probeEndpoint } from './routing.js';
import { installProviderRouting } from './provider-registration.js';

function blockedProvider(base, error) {
  const deny = () => { throw error; };
  return {
    id: base.id, name: base.id,
    getModels: () => base.getModels(),
    getAllModels: () => base.getAllModels?.() ?? base.getModels(),
    auth: { apiKey: { name: 'API key', check: async () => undefined, resolve: deny, login: deny } },
    stream: deny, streamSimple: deny, classify: deny, generateImages: deny,
  };
}

function checkBuiltinCredential(credential) {
  // Pi persists the issuing gateway on Radius credentials. Removing the
  // Radius override does not remove those credentials from auth.json.
  if (Object.hasOwn(credential, 'gateway')) throw problem('OAUTH_ISSUER');
}

function routedProvider(base, routes, resolveRoute) {
  const { id } = base;
  return {
    ...base,
    auth: base.auth.oauth ? wrapProviderAuth(base.auth, id, () => resolveRoute(id), checkBuiltinCredential) : base.auth,
    stream: routes.wrap(id, base.stream),
    streamSimple: routes.wrap(id, base.streamSimple),
    ...(base.fetchDeferred && { fetchDeferred: routes.wrapStreamOperation(id, base.fetchDeferred) }),
    ...(base.cancelDeferred && { cancelDeferred: routes.wrapOperation(id, base.cancelDeferred) }),
    ...(base.classify && { classify: routes.wrapOperation(id, base.classify) }),
    ...(base.generateImages && { generateImages: routes.wrapOperation(id, base.generateImages) }),
  };
}

// Pi gives each runner its own ModelRegistry facade, but in-process subagents
// can share its backing ModelRuntime. Even separately loaded extension copies
// must agree on the owner of the provider wrappers and connection pools.
const runtimes = globalThis[Symbol.for('@zllf/pi-provider-proxy.runtimes.v1')] ??= new WeakMap();
const customChatModels = globalThis[Symbol.for('@zllf/pi-provider-proxy.cli-models.v1')] ??= new WeakMap();

function canInherit(runtime, model) {
  const active = runtimes.get(runtime);
  if (!active || active.resolveRoute(model.provider) !== undefined) return false;
  active.guardRequest(model);
  return true;
}

function readConfiguration(runtime) {
  const dir = getAgentDir();
  const builtins = builtinProviders();
  const googleAiUltra = runtime?.defaultBuiltins?.get('google-ai-ultra');
  if (googleAiUltra) builtins.push(googleAiUltra);
  const catalog = supportedCatalog(dir, builtins);
  let store, loadError;
  try { store = openConfig(join(dir, 'provider-proxy.json'), id => catalog.has(id)); }
  catch (error) { loadError = error; }
  return { catalog, store, loadError };
}

function routingFor(registry, reason) {
  const runtime = registry.runtime ?? registry;
  const existing = runtimes.get(runtime);
  if (existing) {
    if (reason === 'reload') existing.reload();
    return existing;
  }

  const checked = () => {
    if (routing.loadError) throw routing.loadError;
    return routing.store;
  };
  const blocked = new Set();
  let bindings = new Set();
  const sessionNetwork = createSessionNetwork();
  function resolveRoute(id) {
    const store = checked();
    if (blocked.has(id)) throw problem('STALE_BINDING');
    return store.route(id);
  }
  const modelRoutes = createModelRoutes(resolveRoute, sessionNetwork, runtime, canInherit);
  const routedProviders = new WeakMap();
  const sessionHttp = createSessionHttp();
  const timezone = createSessionTimezone();
  const sessions = new Map();

  function block(id) {
    blocked.add(id);
    providers.denied.add(id);
    modelRoutes.retire(id);
  }

  function decorate(base) {
    // A damaged settings file cannot tell us which IDs were bound. In
    // particular, the menu catalog excludes providers with stale protocols.
    if (routing.loadError) {
      providers.denied.add(base.id);
      return blockedProvider(base, routing.loadError);
    }
    if (!bindings.has(base.id)) return base;
    // A background refresh may have caught models.json mid-write. Deny
    // this publication without poisoning a subsequent complete one.
    if (runtime.config?.getError()) {
      providers.denied.add(base.id);
      return blockedProvider(base, problem('STALE_CONFIG'));
    }
    if (!blocked.has(base.id)) {
      try {
        // On a composition error Pi publishes the original built-in, but
        // still resolves model headers from the rejected configuration.
        if (runtime.compositionErrors?.has(base.id) || providers.staleResolvers(base.id) || !hasTrustedOAuth(runtime, base)) {
          throw problem('STALE_BINDING');
        }
        // setProvider cancels ongoing catalog discovery. Route changes are
        // resolved per request, so an unchanged source needs no new wrapper.
        if (!routedProviders.has(base)) routedProviders.set(base, routedProvider(base, modelRoutes, resolveRoute));
        return routedProviders.get(base);
      } catch {
        // An extension's delegate can fail to initialize. Keep the other
        // bindings active and never surface a third-party error with secrets.
        block(base.id);
      }
    }
    return blockedProvider(base, problem('STALE_BINDING'));
  }

  function guardRequest(model) {
    if (!model) return;
    if (routing.loadError) throw routing.loadError;
    const id = model.provider;
    // Inherit removes routing and protocol restrictions, not the obligation
    // to keep previously selected models from receiving another host's keys.
    if (!providers.managed.has(id)) return;
    if (bindings.has(id) && (blocked.has(id) || !providers.owns(id) || !acceptsProtocol(routing.catalog.get(id), model))) {
      throw problem('STALE_BINDING');
    }
    if (!providers.matchesConfig(id)) throw problem('STALE_CONFIG');
    // Pi resolves credentials against the current provider but sends to the
    // caller's model. A session or SDK may still hold the pre-refresh model.
    const current = runtime.getModelOfType(model.type ?? 'chat', id, model.id);
    const matches = candidate => candidate.api === model.api && candidate.baseUrl === model.baseUrl;
    if (current && matches(current)) return;
    if (!current && customChatModels.get(model) === runtime && runtime.getModels(id).some(matches)) return;
    throw problem('STALE_MODEL');
  }

  function checkLiveBindings() {
    let changed = false;
    for (const id of bindings) {
      if (blocked.has(id)) continue;
      const entry = routing.catalog.get(id);
      if (!entry || !runtime.getProvider(id) || runtime.getModels(id).some(model => !acceptsProtocol(entry, model))) {
        block(id);
        changed = true;
      } else if (!providers.owns(id)) {
        changed = true;
      }
    }
    return changed;
  }

  function applyBindings() {
    bindings = new Set(Object.keys(routing.store?.read().bindings ?? {}));
    for (const id of bindings) providers.managed.add(id);
    for (const id of blocked) if (!bindings.has(id)) blocked.delete(id);
    checkLiveBindings();
    providers.refresh();
    modelRoutes.refresh();
  }

  async function refreshAvailability(ctx) {
    // A global pass can be invalidated by a different provider refreshing,
    // or rejected by its filterModels. Use Pi's own per-provider snapshot
    // update, without reloading models.json or cancelling model discovery.
    const ids = [...providers.denied];
    if (!ids.length) return true;
    const signal = runtime.lifetime?.signal ?? new AbortController().signal;
    const results = await Promise.allSettled(ids.map(async id => {
      // A superseded pass resolves normally without publishing anything.
      // Retry once if the live auth check disagrees with Pi's selector.
      for (let attempt = 0; attempt < 2; attempt++) {
        await runtime.refreshProviderAvailability(id, signal);
        const configured = Boolean(await runtime.checkAuth(id, { signal }));
        if (configured !== runtime.hasConfiguredAuth(id)) continue;
        if (!routing.loadError && !blocked.has(id) && !runtime.config?.getError()) providers.denied.delete(id);
        return;
      }
      throw problem('AVAILABILITY_FAILED');
    }));
    if (results.every(result => result.status === 'fulfilled')) return true;
    if (!signal.aborted) ctx.ui.notify(problem('AVAILABILITY_FAILED').message, 'warning');
    return false;
  }

  function pruneLocations() {
    const config = routing.store?.read();
    const routes = new Set();
    for (const name of Object.keys(config?.profiles ?? {})) {
      try { routes.add(profileRoute(config, name)); }
      catch { /* Unresolved environment references have no cached location. */ }
    }
    timezone.prune(routes);
  }

  function applySessionRoute() {
    const { provider, priority } = [...sessions.values()].at(-1);
    const config = routing.store?.read();
    const followZone = config?.followProxyTimezone !== false && !isOffline();
    let route;
    if (provider && config && (config.followModel || followZone)) {
      try { route = resolveRoute(provider); }
      catch (error) { route = error; }
    }
    sessionNetwork.set(config?.followModel ? route : undefined);
    sessionHttp.set(config?.followModel ? route : undefined);
    timezone.set(followZone ? route : undefined, priority);
  }

  const routing = {
    ...readConfiguration(runtime), checked, resolveRoute, guardRequest, blocked, applySessionRoute, timezone, refreshAvailability,
    replacementFor(model) {
      if (!model || !providers.managed.has(model.provider) || blocked.has(model.provider)) return;
      const current = runtime.getModel(model.provider, model.id);
      if (current && current.api === model.api && current.baseUrl !== model.baseUrl) {
        guardRequest(current);
        return current;
      }
    },
    reload() {
      // Other runners still hold this object. Replace its snapshot, not their leases.
      Object.assign(routing, readConfiguration(runtime));
      blocked.clear();
      applyBindings();
      pruneLocations();
    },
    ensureBindings() {
      if (checkLiveBindings()) providers.refresh();
    },
    save(next, ctx) {
      const store = checked();
      const previous = store.read();
      for (const id of Object.keys(next.bindings)) {
        if (blocked.has(id)) {
          if (next.bindings[id] !== previous.bindings[id]) throw problem('STALE_BINDING');
        } else if (!routing.catalog.has(id) || !runtime.getProvider(id)) {
          throw problem('UNKNOWN_PROVIDER');
        }
      }
      store.save(next);
      try {
        applyBindings();
      } catch (error) {
        try { store.save(previous); } catch { /* Preserve the original failure. */ }
        applyBindings();
        throw error;
      }
      pruneLocations();
      applySessionRoute();
      return refreshAvailability(ctx);
    },
    select(session, model, reason) {
      const id = model?.provider;
      // Pi's --model can derive an unlisted chat ID from a catalog model.
      // Only accept the initial selection, never an arbitrary stale SDK object.
      if (reason === 'startup' && model && model.name === model.id && !runtime.getModel(id, model.id)) {
        customChatModels.set(model, runtime);
      }
      // Process defaults follow the most recently selected live session.
      sessions.delete(session);
      sessions.set(session, { provider: id, priority: timezone.nextPriority() });
    },
    release(session) {
      const selected = [...sessions.keys()].at(-1);
      if (!sessions.delete(session) || selected !== session) return;
      if (sessions.size) return applySessionRoute();
      runtimes.delete(runtime);
      releaseRuntimeGuard();
      providers.dispose();
      timezone.dispose();
      modelRoutes.dispose();
      sessionNetwork.dispose();
      sessionHttp.dispose();
    },
  };
  const providers = installProviderRouting(runtime, decorate);
  const releaseRuntimeGuard = installRuntimeGuard(runtime, guardRequest);
  applyBindings();
  runtimes.set(runtime, routing);
  return routing;
}

export default function providerProxy(pi, HostRunner = ExtensionRunner, onCleanup = piAi.registerSessionResourceCleanup) {
  const session = Symbol();
  let routing;
  let releaseRegistryGuard;
  let releaseCleanup;

  function selectProvider(model, ctx, reason) {
    if (!routing) {
      routing = routingFor(ctx.modelRegistry, reason);
      releaseRegistryGuard = installRegistryGuard(ctx.modelRegistry, routing.guardRequest);
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (sessionId) {
        releaseCleanup = onCleanup?.(disposedId => {
          if (disposedId === sessionId) shutdown();
        });
      }
    }
    routing.select(session, model, reason);
    routing.ensureBindings();
    routing.applySessionRoute();
  }
  const prepared = new WeakSet();
  function prepareModel(event, ctx) {
    if (prepared.has(event)) return;
    selectProvider(event.type === 'model_select' ? event.model : ctx.model, ctx, event.reason);
    prepared.add(event);
  }
  pi.on('model_select', prepareModel);
  pi.on('before_agent_start', (_event, ctx) => selectProvider(ctx.model, ctx));
  function shutdown() {
    releaseCleanup?.();
    releaseCleanup = undefined;
    releaseEarlyListener();
    releaseRegistryGuard?.();
    releaseRegistryGuard = undefined;
    routing?.release(session);
    routing = undefined;
  }
  pi.on('session_shutdown', shutdown);
  async function syncModel(ctx) {
    const current = routing.replacementFor(ctx.model);
    if (current) await pi.setModel(current);
  }
  pi.on('session_start', async (event, ctx) => {
    prepareModel(event, ctx);
    await routing.refreshAvailability(ctx);
    if (event.reason === 'reload' && !routing.loadError) await syncModel(ctx);
    const { loadError, blocked } = routing;
    if (loadError) ctx.ui.notify(loadError.message, 'error');
    else if (blocked.size) ctx.ui.notify(`${[...blocked].join(', ')} — ${problem('STALE_BINDING').message}`, 'warning');
  });
  const commandHandler = registerMenu(pi, {
    read: () => routing.checked().read(),
    async save(next, ctx) {
      const id = ctx.model?.provider;
      const releasing = id && Object.hasOwn(routing.checked().read().bindings, id) && !Object.hasOwn(next.bindings, id);
      const updated = await routing.save(next, ctx);
      if (releasing && updated) await syncModel(ctx);
      return updated;
    },
    providers: ctx => {
      if (!routing) selectProvider(ctx.model, ctx);
      else routing.ensureBindings();
      return [...new Set([...routing.catalog.keys(), ...routing.blocked])];
    },
    offline: isOffline,
    isBlocked: id => routing.blocked.has(id),
    location(name) {
      return routing.timezone.read(profileRoute(routing.checked().read(), name));
    },
    loadLocation(name, force = false) {
      const config = routing.checked().read();
      if (!force && (config.followProxyTimezone === false || isOffline())) return;
      return routing.timezone.refresh(profileRoute(config, name), force);
    },
    probe: (id, ctx, profile) => {
      const { blocked, checked } = routing;
      if (blocked.has(id)) throw problem('STALE_BINDING');
      const { modelRegistry } = ctx;
      const model = ctx.model?.provider === id ? ctx.model :
        modelRegistry.getModelsOfType('chat', id)[0] ??
        modelRegistry.getModelsOfType('classifier', id)[0] ??
        modelRegistry.getModelsOfType('image', id)[0];
      const route = profile ? profileRoute(checked().read(), profile) : checked().route(id);
      return probeEndpoint(model?.baseUrl, route);
    },
  });
  // Install before any session_start listener can issue its first request.
  const releaseEarlyListener = beforeModelListeners(HostRunner.prototype, commandHandler, prepareModel);
}
