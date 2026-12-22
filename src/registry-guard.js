const guardKey = Symbol('provider-proxy registry guard');
const registrations = new WeakMap();

function installMethod(prototype, name) {
  const original = prototype[name];
  if (typeof original !== 'function') return;
  const wrapped = function (...args) {
    registrations.get(this)?.(args[0], name);
    return original.apply(this, args);
  };
  Object.defineProperty(wrapped, guardKey, { value: original });
  prototype[name] = wrapped;
}

// ModelRuntime can send requests without going through the registry facade.
// Its request-time getAuth(model) precedes Pi's generic API fallback, even
// when the caller provides an explicit key. Keep the guard local to this
// runtime, and leave provider-only lookups (login, status) alone.
export function installRuntimeGuard(runtime, check) {
  const original = runtime.getAuth;
  if (typeof original !== 'function') return () => {};
  const own = Object.getOwnPropertyDescriptor(runtime, 'getAuth');
  async function guarded(model, ...args) {
    if (typeof model === 'string') return original.call(this, model, ...args);
    check?.(model);
    const auth = await original.call(this, model, ...args);
    // The catalog (and thus the configured headers) can change during auth.
    check?.(model);
    return auth;
  }
  runtime.getAuth = guarded;
  return () => {
    check = undefined;
    if (runtime.getAuth !== guarded) return;
    if (own) Object.defineProperty(runtime, 'getAuth', own);
    else delete runtime.getAuth;
  };
}

export function installRegistryGuard(registry, guard) {
  const prototype = Object.getPrototypeOf(registry);
  if (!prototype) return () => {};
  if (!prototype.stream?.[guardKey]) {
    for (const name of ['stream', 'streamSimple', 'complete']) installMethod(prototype, name);
  }
  registrations.set(registry, guard);
  return () => registrations.delete(registry);
}
