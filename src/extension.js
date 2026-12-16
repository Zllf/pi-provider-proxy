import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import * as piAi from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { ExtensionRunner, getAgentDir } from '@earendil-works/pi-coding-agent';
import { openConfig, problem, profileRoute } from './config.js';
import { createSessionTimezone, isOffline } from './session-timezone.js';
import { parseModelsJson } from './models-config.js';
import { registerMenu } from './menu.js';
import { wrapProviderAuth } from './oauth.js';
import { createSessionNetwork } from './session-network.js';
import { createSessionHttp } from './session-http.js';
import { beforeModelListeners } from './model-events.js';
import { installRegistryGuard } from './registry-guard.js';
import { createModelRoutes, probeEndpoint } from './routing.js';
import { restoreProviderRegistration, restoreProviderRegistrations } from './provider-registration.js';

const nativeIds = new Set(['openai-codex', 'anthropic', 'openai', 'google', 'deepseek', 'openrouter']);
const compatibleApis = new Set([
  'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai',
]);

// Pi composes models.json over native providers. An API override can bypass a
// native stream wrapper, so expose only IDs whose entire chat catalog uses a
// supported protocol. Reload Pi after changing the protocol of an endpoint.
function supportedCatalog(agentDir, builtins) {
  const entries = new Map(builtins.filter(p => nativeIds.has(p.id)).map(p => [p.id, { native: p }]));
  let modelsFile;
  try { modelsFile = parseModelsJson(readFileSync(join(agentDir, 'models.json'), 'utf8')); }
  catch { return entries; } // Pi itself reports models.json errors.
  const builtinIds = new Set(builtins.map(p => p.id));
  for (const [id, definition] of Object.entries(modelsFile?.providers ?? {})) {
    if (!definition || typeof definition !== 'object') continue;
    const native = entries.get(id)?.native;
    const nativeApis = new Set(native?.getModels().map(model => model.api));
    const models = Array.isArray(definition.models) ? definition.models : [];
    const apis = new Set(models.map(model => model?.api ?? definition.api));
    if (native) {
      if ([...apis].some(api => api && !nativeApis.has(api))) entries.delete(id);
    } else if (!builtinIds.has(id) && apis.size === 1 && !definition.oauth) {
      const [api] = apis;
      if (compatibleApis.has(api)) entries.set(id, { api });
    }
  }
  return entries;
}

// Every Pi operation resolves provider auth before choosing a model-specific
// protocol. Blocking here also covers APIs added by a models.json overlay.
function blockedProvider(id, native, error) {
  const deny = () => { throw error; };
  return {
    id, name: native?.name ?? id,
    getModels: () => native?.getModels() ?? [],
    getAllModels: () => native?.getAllModels?.() ?? native?.getModels() ?? [],
    auth: {
      apiKey: { name: 'API key', check: async () => undefined, resolve: deny, login: deny },
      ...(native?.auth.oauth && { oauth: { ...native.auth.oauth, login: deny, refresh: deny, toAuth: deny } }),
    },
    stream: deny, streamSimple: deny,
  };
}

// Pi gives each runner its own ModelRegistry facade, but in-process subagents
// can share its backing ModelRuntime. Even separately loaded copies of this
// extension must agree on the owner of the native provider registrations.
const runtimes = globalThis[Symbol.for('@zllf/pi-provider-proxy.runtimes.v1')] ??= new WeakMap();

function readConfiguration(builtins) {
  const dir = getAgentDir();
  const catalog = supportedCatalog(dir, builtins);
  let store, loadError;
  try { store = openConfig(join(dir, 'provider-proxy.json'), id => catalog.has(id)); }
  catch (error) { loadError = error; }
  return { catalog, store, loadError };
}

function routingFor(registry, pi, reason) {
  const runtime = registry.runtime ?? registry;
  const existing = runtimes.get(runtime);
  if (existing) {
    if (reason === 'reload') existing.reload(pi, registry);
    return existing;
  }

  const builtins = builtinProviders();
  const checked = () => {
    if (routing.loadError) throw routing.loadError;
    return routing.store;
  };
  const registrations = new Map();
  const registrationOrigins = new Map();
  const blocked = new Set();
  const sessionNetwork = createSessionNetwork();
  function resolveRoute(id) {
    const store = checked();
    if (blocked.has(id)) throw problem('STALE_BINDING');
    return store.route(id);
  }
  const modelRoutes = createModelRoutes(resolveRoute, sessionNetwork);
  const sessionHttp = createSessionHttp();
  const timezone = createSessionTimezone();
  const sessions = new Map();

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

  function restoreRegistration(api, modelRegistry, id) {
    if (modelRegistry.getRegisteredNativeProvider(id) === registrations.get(id)) {
      restoreProviderRegistration(api, { id, ...registrationOrigins.get(id) });
    }
    registrations.delete(id);
    registrationOrigins.delete(id);
    blocked.delete(id);
  }

  const routing = {
    ...readConfiguration(builtins), builtins, checked, resolveRoute, registrations, registrationOrigins,
    modelRoutes, blocked, applySessionRoute, restoreRegistration, timezone, pruneLocations,
    reload(api, modelRegistry) {
      // Other runners still hold this object. Replace its snapshot, not their
      // leases, and rebuild registrations over the new effective providers.
      const next = readConfiguration(builtins);
      for (const id of registrations.keys()) restoreRegistration(api, modelRegistry, id);
      Object.assign(routing, next);
      pruneLocations();
      modelRoutes.refresh();
    },
    select(session, id) {
      // Process defaults follow the most recently selected live session.
      sessions.delete(session);
      sessions.set(session, { provider: id, priority: timezone.nextPriority() });
    },
    release(session, pi, modelRegistry) {
      const selected = [...sessions.keys()].at(-1);
      if (!sessions.delete(session) || selected !== session) return;
      if (sessions.size) return applySessionRoute();
      runtimes.delete(runtime);
      timezone.dispose();
      modelRoutes.dispose();
      sessionNetwork.dispose();
      sessionHttp.dispose();
      // Pi retains this runtime across /reload. Leave later third-party registrations alone.
      for (const id of registrations.keys()) restoreRegistration(pi, modelRegistry, id);
    },
  };
  runtimes.set(runtime, routing);
  return routing;
}

export default function providerProxy(pi, HostRunner = ExtensionRunner, onCleanup = piAi.registerSessionResourceCleanup) {
  const session = Symbol();
  let routing;
  let registry;
  let releaseRegistryGuard;
  let releaseCleanup;
  function guardRegistryRequest(model) {
    const { registrations, blocked, catalog, loadError } = routing;
    if (!model || !registrations.has(model.provider)) return;
    if (blocked.has(model.provider)) {
      const error = loadError ?? problem('STALE_BINDING');
      block(model.provider, error);
      throw error;
    }
    const entry = catalog.get(model.provider);
    if (!entry) return;
    const accepted = entry.native
      ? new Set(entry.native.getModels().map(candidate => candidate.api))
      : new Set([entry.api]);
    if (accepted.has(model.api)) return;
    const error = problem('STALE_BINDING');
    block(model.provider, error);
    throw error;
  }

  function selectProvider(id, ctx, reason) {
    if (!routing) {
      registry = ctx.modelRegistry;
      routing = routingFor(registry, pi, reason);
      releaseRegistryGuard = installRegistryGuard(registry, guardRegistryRequest);
      // SDK dispose invalidates pi and ctx before running resource cleanups.
      // Only the captured registry is safe to use for restoring providers then.
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (sessionId) {
        releaseCleanup = onCleanup?.(disposedId => {
          if (disposedId === sessionId) shutdown(registry);
        });
      }
    }
    routing.select(session, id);
    ensureRegistrations();
    checkLiveBindings();
    routing.applySessionRoute();
  }
  function registeredProviderState(id) {
    return {
      previousProvider: registry.getRegisteredNativeProvider(id),
      previousConfig: registry.getRegisteredProviderConfig?.(id),
    };
  }
  function block(id, error) {
    const { blocked, registrationOrigins, builtins, registrations, modelRoutes } = routing;
    // A sibling's extension factory can replace our guard before session_start.
    // Preserve that newer registration, not our own wrapper, for final cleanup.
    const previous = registeredProviderState(id);
    const ours = registrations.has(id) && previous.previousProvider === registrations.get(id);
    if (ours && blocked.has(id)) return;
    if (!ours) registrationOrigins.set(id, previous);
    const provider = blockedProvider(id, builtins.find(p => p.id === id), error);
    pi.registerProvider(provider);
    registrations.set(id, provider);
    modelRoutes.retire(id);
    blocked.add(id);
  }
  function activate(id) {
    const { registrations, registrationOrigins, catalog, builtins, resolveRoute, modelRoutes } = routing;
    const existing = registry.getRegisteredNativeProvider(id);
    if (registrations.has(id) && registrations.get(id) === existing) return;
    registrationOrigins.set(id, registeredProviderState(id));
    const { api } = catalog.get(id);
    const base = registry.getProvider(id) ?? builtins.find(p => p.id === id);
    if (!base) throw problem('UNKNOWN_PROVIDER');
    const route = () => resolveRoute(id);
    const provider = {
      ...base,
      ...(api ? { api } : {}),
      auth: base.auth.oauth ? wrapProviderAuth(base.auth, id, route) : base.auth,
      stream: modelRoutes.wrap(id, base.stream),
      streamSimple: modelRoutes.wrap(id, base.streamSimple),
      ...(base.fetchDeferred && { fetchDeferred: modelRoutes.wrapStreamOperation(id, base.fetchDeferred) }),
      ...(base.cancelDeferred && { cancelDeferred: modelRoutes.wrapOperation(id, base.cancelDeferred) }),
      ...(base.generateImages && { generateImages: modelRoutes.wrapOperation(id, base.generateImages) }),
      ...(base.classify && { classify: modelRoutes.wrapOperation(id, base.classify) }),
    };
    pi.registerProvider(provider);
    registrations.set(id, provider);
  }
  function ensureRegistrations() {
    const { loadError, catalog, store, blocked } = routing;
    for (const id of loadError ? catalog.keys() : Object.keys(store.read().bindings)) {
      if (loadError || blocked.has(id) || !catalog.has(id)) block(id, loadError ?? problem('STALE_BINDING'));
      else activate(id);
    }
  }
  // Registrations are made after other extensions have initialized their providers.
  // Compose over the effective provider so existing auth, models and stream behavior remain intact.
  function checkLiveBindings() {
    const { registrations, store, catalog, blocked } = routing;
    if (!registrations.size || !store) return;
    const bindings = store.read().bindings;
    const models = registry.getAll();
    for (const id of registrations.keys()) {
      if (!Object.hasOwn(bindings, id) || blocked.has(id)) continue;
      const { native, api } = catalog.get(id);
      const accepted = new Set(native ? native.getModels().map(model => model.api) : [api]);
      if (models.some(model => model.provider === id && !accepted.has(model.api))) {
        block(id, problem('STALE_BINDING'));
        catalog.delete(id);
      }
    }
  }
  const prepared = new WeakSet();
  let releaseEarlyListener;
  function prepareModel(event, ctx) {
    if (prepared.has(event)) return;
    selectProvider((event.type === 'model_select' ? event.model : ctx.model)?.provider, ctx, event.reason);
    prepared.add(event);
  }
  function configureEarlyListener() {
    // Provider registration and request guards must precede every session_start
    // listener, regardless of whether ambient networking follows the model.
    releaseEarlyListener ??= beforeModelListeners(HostRunner.prototype, commandHandler, prepareModel);
  }
  pi.on('model_select', prepareModel);
  pi.on('before_agent_start', (_event, ctx) => selectProvider(ctx.model?.provider, ctx));
  function shutdown(api) {
    releaseCleanup?.();
    releaseCleanup = undefined;
    releaseEarlyListener?.();
    releaseEarlyListener = undefined;
    releaseRegistryGuard?.();
    releaseRegistryGuard = undefined;
    const active = routing;
    routing = undefined;
    active?.release(session, api, registry);
    registry = undefined;
  }
  pi.on('session_shutdown', () => shutdown(pi));
  pi.on('session_start', (event, ctx) => {
    prepareModel(event, ctx);
    const { loadError, blocked } = routing;
    if (loadError) ctx.ui.notify(loadError.message, 'error');
    else if (blocked.size) ctx.ui.notify(`${[...blocked].join(', ')} — ${problem('STALE_BINDING').message}`, 'warning');
  });
  const commandHandler = registerMenu(pi, {
    read: () => routing.checked().read(),
    save: next => {
      const { checked, blocked, catalog, registrations, registrationOrigins, modelRoutes } = routing;
      const previous = checked().read();
      for (const id of Object.keys(next.bindings)) {
        if (blocked.has(id)) {
          if (next.bindings[id] !== previous.bindings[id]) throw problem('STALE_BINDING');
        } else if (!catalog.has(id)) {
          throw problem('UNKNOWN_PROVIDER');
        }
      }
      const activated = [];
      try {
        checked().save(next);
        for (const id of Object.keys(next.bindings)) {
          if (registrations.has(id)) continue;
          activate(id);
          activated.push({ id, ...registrationOrigins.get(id) });
        }
      } catch (error) {
        restoreProviderRegistrations(pi, activated);
        for (const { id } of activated) {
          registrations.delete(id);
          registrationOrigins.delete(id);
        }
        try { checked().save(previous); } catch { /* Preserve the original failure. */ }
        throw error;
      }
      modelRoutes.refresh();
      for (const id of blocked) {
        if (Object.hasOwn(next.bindings, id)) continue;
        routing.restoreRegistration(pi, registry, id);
      }
      configureEarlyListener();
      routing.pruneLocations();
      routing.applySessionRoute();
    },
    providers: ctx => {
      if (!routing) selectProvider(ctx.model?.provider, ctx);
      else {
        ensureRegistrations();
        checkLiveBindings();
      }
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
      const model = ctx.model?.provider === id ? ctx.model : ctx.modelRegistry.getAll().find(m => m.provider === id);
      const route = profile ? profileRoute(checked().read(), profile) : checked().route(id);
      return probeEndpoint(model?.baseUrl, route);
    },
  });
  configureEarlyListener();
}
