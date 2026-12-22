import { isDeepStrictEqual } from 'node:util';

// Pi retains the runtime on /reload, even when its last runner shuts down.
// Keep provenance with that runtime, not with a particular extension instance.
const histories = globalThis[Symbol.for('@zllf/pi-provider-proxy.publications.v1')] ??= new WeakMap();

function historyFor(runtime) {
  if (!histories.has(runtime)) {
    histories.set(runtime, {
      definitions: new WeakMap(), copies: new WeakMap(), managed: new Set(), denied: new Set(),
    });
  }
  return histories.get(runtime);
}

// A native registration made by spreading the current provider must not make
// models.json (including API key resolvers) the base of the next composition.
// Apply metadata-only edits to the layer below it, preserving actual native
// implementations. Leave independent native providers untouched.
function installCopyGuard(runtime, copies) {
  const original = runtime.registerNativeProvider;
  if (typeof original !== 'function') return () => {};
  const own = Object.getOwnPropertyDescriptor(runtime, 'registerNativeProvider');
  function register(provider) {
    const stream = Object.getOwnPropertyDescriptor(provider, 'stream')?.value;
    const source = copies?.get(stream);
    if (source && source.id === provider.id && source.auth === provider.auth &&
        Object.keys(provider).every(key => key === 'name' || Object.getOwnPropertyDescriptor(provider, key)?.value === source[key])) {
      const native = runtime.getRegisteredNativeProvider(provider.id);
      if (!native) return runtime.registerProvider(provider.id, { name: provider.name });
      return original.call(this, { ...native, name: provider.name });
    }
    return original.call(this, provider);
  }
  runtime.registerNativeProvider = register;
  return () => {
    copies = undefined;
    if (runtime.registerNativeProvider !== register) return;
    if (own) Object.defineProperty(runtime, 'registerNativeProvider', own);
    else delete runtime.registerNativeProvider;
  };
}

// Pi publishes the final provider to its Models collection after composing the
// native provider, models.json and other extensions. Registering that result as
// a new native provider would feed old models and credentials into the next
// composition. Decorate the published result instead, including replacements.
export function installProviderRouting(runtime, decorate) {
  const models = runtime.models;
  const original = models?.setProvider;
  const own = models && Object.getOwnPropertyDescriptor(models, 'setProvider');
  const sources = new WeakMap();
  const { definitions, copies, managed, denied } = historyFor(runtime);
  const releaseCopyGuard = installCopyGuard(runtime, copies);
  const definition = id => runtime.config?.getProvider(id);

  // Pi's composed resolvers close over configuration. A native registration
  // may copy just those functions, even if it replaces the auth object.
  function staleResolvers(id) {
    const native = runtime.getRegisteredNativeProvider?.(id);
    if (!native) return false;
    const resolvers = [native.auth?.apiKey?.resolve, native.auth?.oauth?.toAuth];
    return resolvers.some(fn => definitions.has(fn) && !isDeepStrictEqual(definitions.get(fn), definition(id)));
  }

  function route(provider, published = false) {
    const source = sources.get(provider) ?? provider;
    // A scoped refresh reloads the entire ModelConfig but re-composes only
    // selected IDs. Rewrapping an existing provider is NOT a new publication.
    if ((published && source === provider) || !definitions.has(source)) {
      definitions.set(source, definition(source.id));
    }
    const routed = decorate?.(source) ?? source;
    if (routed !== source) {
      sources.set(routed, source);
      if (typeof routed.stream === 'function') copies.set(routed.stream, routed);
      const config = definitions.get(source);
      if (config) {
        for (const fn of [routed.auth?.apiKey?.resolve, routed.auth?.oauth?.toAuth]) {
          if (fn && !definitions.has(fn)) definitions.set(fn, config);
        }
      }
    }
    return routed;
  }

  function publish(provider) {
    return original.call(this, route(provider, true));
  }

  // ModelRuntime's collection is an implementation detail. If a future Pi
  // hides it, owns() stays false and the request guard rejects bound requests.
  if (typeof original === 'function') models.setProvider = publish;

  function refresh() {
    if (typeof original !== 'function') return;
    for (const provider of runtime.getProviders()) {
      const routed = route(provider);
      if (routed !== provider) original.call(models, routed);
    }
  }

  return {
    managed, staleResolvers, denied,
    owns: id => sources.has(runtime.getProvider(id)),
    matchesConfig(id) {
      const provider = runtime.getProvider(id);
      const source = sources.get(provider) ?? provider;
      if (!source || !definitions.has(source) || runtime.config?.getError() || runtime.compositionErrors?.has(id)) return false;
      return isDeepStrictEqual(definitions.get(source), definition(id)) && !staleResolvers(id);
    },
    refresh,
    dispose() {
      releaseCopyGuard();
      decorate = undefined;
      if (models?.setProvider === publish) {
        if (own) Object.defineProperty(models, 'setProvider', own);
        else delete models.setProvider;
      }
      // Only unwrap our own current providers. Never restore a stale snapshot
      // over a newer extension registration or a provider Pi has removed.
      refresh();
    },
  };
}
