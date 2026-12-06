import { errors } from 'undici';

const originalConnectError = Symbol('original connection error');
const forwardedCallbacks = ['onBodySent', 'onRequestSent', 'onResponseStarted', 'onResponseStart', 'onResponseData'];

export function terminalConnectError(error) {
  // Undici reconnects for these codes instead of failing the pending request.
  if (error?.code !== 'UND_ERR_SOCKET' && error?.code !== 'UND_ERR_INFO') return error;
  return Object.assign(new Error(error.message), { [originalConnectError]: error });
}

export function createConnectionDemand() {
  const origins = new Map();

  function state(origin) {
    let value = origins.get(origin);
    if (!value || value.controller.signal.aborted) {
      value = { count: 0, controller: new AbortController() };
      origins.set(origin, value);
    }
    return value;
  }

  function attach(dispatcher) {
    const dispatch = dispatcher.dispatch.bind(dispatcher);
    dispatcher.dispatch = (options, handler) => {
      if (typeof handler.onRequestStart !== 'function' || typeof handler.onResponseError !== 'function') {
        return dispatch(options, handler);
      }
      const origin = new URL(options.origin).origin;
      const entry = state(origin);
      entry.count++;
      let pending = true;
      let cancelled;
      let requestController;
      function release() {
        if (!pending) return;
        pending = false;
        entry.count--;
        if (entry.count === 0) entry.controller.abort();
        if (origins.get(origin) === entry && entry.count === 0) origins.delete(origin);
      }
      function cancel(reason) {
        // Undici 8 also aborts the controller for internal connector failures.
        // Those must reach the response error handler without cancelling retries.
        if (typeof reason?.code === 'string' && reason.code.startsWith('UND_ERR_')) return;
        release();
        cancelled ??= reason ?? new errors.RequestAbortedError();
        requestController?.abort(cancelled);
      }
      const wrapped = {
        onRequestStart(controller) {
          requestController = controller;
          // Fail this unwritten request without closing a socket another request can use.
          if (cancelled) throw cancelled;
        },
        onResponseError(controller, error) {
          release();
          return handler.onResponseError(controller, cancelled ?? error?.[originalConnectError] ?? error);
        },
      };
      for (const name of forwardedCallbacks) {
        if (typeof handler[name] === 'function') wrapped[name] = handler[name].bind(handler);
      }
      for (const name of ['onResponseEnd', 'onRequestUpgrade']) {
        if (typeof handler[name] === 'function') {
          wrapped[name] = (...args) => {
            release();
            return handler[name](...args);
          };
        }
      }
      const earlyController = {
        abort: cancel,
        pause: () => requestController?.pause(),
        resume: () => requestController?.resume(),
        get aborted() { return requestController?.aborted ?? cancelled !== undefined; },
        get reason() { return requestController?.reason ?? cancelled; },
        get paused() { return requestController?.paused ?? false; },
        get rawHeaders() { return requestController?.rawHeaders ?? null; },
        get rawTrailers() { return requestController?.rawTrailers ?? null; },
      };
      try {
        // Register fetch cancellation before socket setup; the real controller
        // does not exist until Undici has acquired a connection.
        handler.onRequestStart(earlyController);
      } catch (error) {
        release();
        handler.onResponseError(null, error);
        return false;
      }
      if (cancelled) {
        handler.onResponseError(null, cancelled);
        return false;
      }
      try { return dispatch(options, wrapped); }
      catch (error) { release(); throw error; }
    };
    return dispatcher;
  }

  return {
    attach,
    waiting: origin => origins.get(origin)?.count > 0,
    signal: origin => state(origin).controller.signal,
  };
}
