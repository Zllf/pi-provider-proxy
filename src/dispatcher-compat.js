import { errors } from 'undici';

const resume = Symbol('resume');

// Node's built-in fetch can still consume Undici's legacy handler ABI. Undici 8
// exports the opposite adapter as Dispatcher1Wrapper, but not this direction.
class LegacyController {
  #paused = false;
  #reason = null;
  #aborted = false;
  #abort;

  [resume] = null;
  rawHeaders = null;
  rawTrailers = null;

  constructor(abort) {
    this.#abort = abort;
  }

  pause() { this.#paused = true; }

  resume() {
    if (!this.#paused) return;
    this.#paused = false;
    this[resume]?.();
  }

  abort(reason) {
    if (this.#aborted) return;
    this.#aborted = true;
    this.#reason = reason;
    this.#abort(reason);
  }

  get aborted() { return this.#aborted; }
  get reason() { return this.#reason; }
  get paused() { return this.#paused; }
}

function headerValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(item => item.toString('latin1'));
  return value.toString('latin1');
}

function parseHeaders(headers) {
  const result = {};
  for (let i = 0; i < headers.length; i += 2) {
    const key = headers[i].toString('latin1').toLowerCase();
    const value = headerValue(headers[i + 1]);
    const previous = result[key];
    if (previous === undefined) {
      Object.defineProperty(result, key, {
        value, enumerable: true, configurable: true, writable: true,
      });
    } else if (Array.isArray(previous)) {
      previous.push(...(Array.isArray(value) ? value : [value]));
    } else {
      result[key] = [previous, ...(Array.isArray(value) ? value : [value])];
    }
  }
  return result;
}

class LegacyHandler {
  #handler;
  #controller;

  constructor(handler) {
    this.#handler = handler;
  }

  onConnect(abort, context) {
    this.#controller = new LegacyController(abort);
    this.#handler.onRequestStart?.(this.#controller, context);
  }

  onResponseStarted() {
    return this.#handler.onResponseStarted?.();
  }

  onUpgrade(statusCode, rawHeaders, socket) {
    this.#controller.rawHeaders = rawHeaders;
    this.#handler.onRequestUpgrade?.(this.#controller, statusCode, parseHeaders(rawHeaders), socket);
  }

  onHeaders(statusCode, rawHeaders, resumeResponse, statusMessage) {
    this.#controller[resume] = resumeResponse;
    this.#controller.rawHeaders = rawHeaders;
    this.#handler.onResponseStart?.(this.#controller, statusCode, parseHeaders(rawHeaders), statusMessage);
    return !this.#controller.paused;
  }

  onData(data) {
    this.#handler.onResponseData?.(this.#controller, data);
    return !this.#controller.paused;
  }

  onComplete(rawTrailers) {
    this.#controller.rawTrailers = rawTrailers;
    this.#handler.onResponseEnd?.(this.#controller, parseHeaders(rawTrailers));
  }

  onError(error) {
    if (!this.#handler.onResponseError) throw new errors.InvalidArgumentError('invalid onResponseError method');
    this.#handler.onResponseError(this.#controller, error);
  }
}

export function unwrapHandler(handler) {
  return typeof handler.onRequestStart === 'function' ? new LegacyHandler(handler) : handler;
}
