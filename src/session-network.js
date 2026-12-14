import { AsyncLocalStorage } from 'node:async_hooks';
import { Dispatcher, Dispatcher1Wrapper } from 'undici';
import { unwrapHandler } from './dispatcher-compat.js';
import { isLoopbackHost } from './local-target.js';
import { createRouteDispatcher } from './transport.js';

// Undici 7.30 reads .1 and sets both slots. Undici 8 reads .2 and sets
// .1 to a separate legacy adapter. Calling either setter would overwrite both.
const legacy = Symbol.for('undici.globalDispatcher.1');
const modern = Symbol.for('undici.globalDispatcher.2');

function rejectDispatch(handler, error) {
  if (typeof handler.onResponseError === 'function') handler.onResponseError(undefined, error);
  else if (typeof handler.onError === 'function') handler.onError(error);
  else throw error;
  return false;
}

// Pi creates the Codex socket after awaiting provider hooks. Only pin upgrades
// to that model origin; ordinary fetches must still follow the active session.
const modelSocket = new AsyncLocalStorage();
function dispatchTarget(state, options) {
  const origin = new URL(options.origin);
  const pin = options.upgrade === 'websocket' && modelSocket.getStore();
  if (pin?.dispatcher && pin.origin === origin.origin) return pin;
  return isLoopbackHost(origin.hostname) ? undefined : state.route;
}

function dispatchRoute(route, options, handler) {
  if (route.error) return rejectDispatch(handler, route.error);
  // Native fetch and npm Undici can use different handler ABIs.
  return route.dispatcher.dispatch(options, Dispatcher1Wrapper.wrapHandler(handler));
}

class SessionDispatcher extends Dispatcher {
  #original;
  #adapt;
  #state;

  constructor(original, adapt, state) {
    super();
    this.#original = original;
    this.#adapt = adapt;
    this.#state = state;
  }

  get webSocketOptions() { return this.#original.webSocketOptions; }
  get eventSourceOptions() { return this.#original.eventSourceOptions; }

  dispatch(options, handler) {
    const route = dispatchTarget(this.#state, options);
    if (route) return dispatchRoute(route, options, handler);
    return this.#original.dispatch(options, this.#adapt(handler));
  }
}

function restore(hooks) {
  for (const { target, key, descriptor, installed } of hooks) {
    if (Object.getOwnPropertyDescriptor(target, key)?.value !== installed) continue;
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete target[key];
  }
}

// Pi 1.7 replaces BOTH non-configurable data slots after session_start and on
// idle-timeout changes. Its .1 adapter calls .2.dispatch on the host agent.
// Take the prototype from the running host (Pi can have its own Undici copy).
// Shadow dispatch on that class only, and delegate every other instance.
function installPiDispatcher(state, host, adapter) {
  const target = host && Object.getPrototypeOf(host);
  const adapterType = adapter && Object.getPrototypeOf(adapter)?.constructor;
  // Pi 1.7's CLI bundle emits EnvHttpProxyAgent2 and _Dispatcher1Wrapper.
  if (!/^EnvHttpProxyAgent\d*$/.test(target?.constructor?.name) || !/^_?Dispatcher1Wrapper\d*$/.test(adapterType?.name)) return;
  // Only shadow the inherited method on a stock, extensible class prototype.
  // Respect instance/class overrides and fall back to the slot facades there.
  if (Object.hasOwn(host, 'dispatch') || Object.hasOwn(target, 'dispatch') || !Object.isExtensible(target)) return;
  const dispatch = target.dispatch;
  function installed(options, handler) {
    const route = this === globalThis[modern] && dispatchTarget(state, options);
    if (route) return dispatchRoute(route, options, handler);
    return dispatch.call(this, options, handler);
  }
  Object.defineProperty(target, 'dispatch', { configurable: true, writable: true, value: installed });
  return { target, key: 'dispatch', installed };
}

function install(state) {
  const previous = { [legacy]: globalThis[legacy], [modern]: globalThis[modern] };
  const piHook = installPiDispatcher(state, previous[modern], previous[legacy]);
  if (piHook) return [piHook];
  const hooks = [];
  try {
    for (const key of [legacy, modern]) {
      // Node 22's bundled Undici may have initialized only the legacy slot.
      // Adapt handlers when delegating across the slot boundary.
      const other = key === legacy ? modern : legacy;
      const originalKey = previous[key] ? key : other;
      const original = previous[originalKey];
      if (typeof original?.dispatch !== 'function') throw new Error('No default Undici dispatcher is available.');
      const adapt = originalKey === modern ? Dispatcher1Wrapper.wrapHandler : unwrapHandler;
      const installed = new SessionDispatcher(original, adapt, state);
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, descriptor ? { value: installed } : {
        value: installed, configurable: true, writable: true,
      });
      hooks.push({ target: globalThis, key, descriptor, installed });
    }
    return hooks;
  } catch (error) {
    restore(hooks);
    throw error;
  }
}

function resolve(route) {
  if (route instanceof Error) return { error: route };
  try {
    return { dispatcher: createRouteDispatcher(route) };
  } catch (error) {
    // Invalid configuration must replace the previous route even if its agent
    // could not be constructed. The transport validator redacts credentials.
    return { error };
  }
}

export function createSessionNetwork() {
  let state, hooks, current;
  const pins = new Set();
  const retiring = new Set();

  function restoreIfIdle() {
    if (current !== undefined || pins.size || !hooks) return;
    restore(hooks);
    state = undefined;
    hooks = undefined;
  }

  function pinWebSocket(route, baseUrl, dispatcher) {
    if (route !== current || !state?.route?.dispatcher || !baseUrl) return;
    const pin = { origin: new URL(baseUrl).origin, dispatcher };
    pins.add(pin);
    return {
      run: start => modelSocket.run(pin, start),
      release: () => releasePin(pin),
    };
  }

  function releasePin(pin) {
    if (!pins.delete(pin)) return;
    pin.dispatcher = undefined;
    restoreIfIdle();
  }

  function retire(dispatcher) {
    if (!dispatcher) return;
    const closed = dispatcher.close().catch(() => dispatcher.destroy());
    retiring.add(closed);
    closed.then(() => retiring.delete(closed), () => retiring.delete(closed));
  }

  function set(route) {
    if (current === route) return;
    if (!hooks) {
      state = {};
      hooks = install(state);
    }
    const previous = state.route;
    state.route = route === undefined ? undefined : resolve(route);
    current = route;
    restoreIfIdle();
    retire(previous?.dispatcher);
  }

  return {
    set, pinWebSocket,
    dispose() {
      // Unlike switching to inherit, final shutdown cannot wait for a delegate.
      for (const pin of pins) releasePin(pin);
      set(undefined);
      return Promise.allSettled(retiring);
    },
  };
}
