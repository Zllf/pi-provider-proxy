import { createTransport } from './transport.js';

const cacheMs = 6 * 60 * 60 * 1000;
const firstRetryMs = 60_000;
const maxRetryMs = 60 * firstRetryMs;
const endpoint = 'https://ipwho.is/';

// Convert an HTTP deadline to a duration once. Cache and timers use the same
// monotonic clock, including when the system wall clock is adjusted.
function rateLimitDelay(header) {
  const value = header?.trim();
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isSafeInteger(delay) ? Math.max(1000, delay) : 24 * 3600_000;
}

class LocationDenied extends Error {
  constructor(response) {
    super('Location lookup rejected');
    this.reason = response.status === 429 ? 'limited' : 'denied';
    this.delay = response.status === 429 ? rateLimitDelay(response.headers.get('retry-after')) : Infinity;
  }
}

function parseLocation(data) {
  const timeZone = data?.timezone?.id;
  if (data?.success !== true || typeof timeZone !== 'string' || timeZone.length > 80 ||
      !/^(?:UTC|GMT|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(timeZone)) throw new Error('Invalid time zone');
  // ICU validates the actual zone. Never pass an arbitrary remote string to TZ.
  const zone = new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;
  const country = typeof data.country_code === 'string' && /^[A-Z]{2}$/.test(data.country_code) ? data.country_code : undefined;
  const region = typeof data.region === 'string' && /^[\p{L}\p{M}\d .’'()-]{1,80}$/u.test(data.region) ? data.region : undefined;
  return { zone, country, region };
}

export async function lookupLocation(route, signal, transportFor = createTransport) {
  if (!route || route === 'direct') throw new Error('Proxy required');
  const transport = transportFor(route);
  try {
    const response = await transport.fetch(endpoint, { signal, redirect: 'error' });
    if (response.status === 403 || response.status === 429) throw new LocationDenied(response);
    if (!response.ok) throw new Error('Location unavailable');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 16_384) throw new Error('Location response too large');
      chunks.push(chunk);
    }
    return parseLocation(JSON.parse(Buffer.concat(chunks).toString()));
  } finally { await transport.close(); }
}

// Pi turns --offline into PI_OFFLINE=1 before loading extensions.
export function isOffline() {
  return /^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? '');
}

// Each runtime publishes its most recently selected live session. Keep the
// session's original rank when a sibling exits or configuration changes.
const clock = globalThis[Symbol.for('@zllf/pi-provider-proxy.clock.v2')] ??= { owners: new Set(), sequence: 0 };
function updateClock() {
  let latest;
  for (const owner of clock.owners) {
    if (!latest || owner.priority > latest.priority) latest = owner;
  }
  const zone = latest?.zone;
  if (clock.applied && process.env.TZ !== clock.applied) clock.applied = undefined;
  if (zone === clock.applied) return;
  if (zone) {
    if (!clock.applied) clock.original = process.env.TZ;
    process.env.TZ = zone;
  } else if (clock.original === undefined) delete process.env.TZ;
  else process.env.TZ = clock.original;
  clock.applied = zone;
}

export function createSessionTimezone(lookup = lookupLocation, now = () => performance.now()) {
  const owner = { priority: 0, zone: undefined };
  const cache = new Map();
  let active, timer, disposed = false;

  function schedule(entry) {
    clearTimeout(timer);
    if (!Number.isFinite(entry?.expires)) return;
    const remaining = Math.max(0, Math.ceil(entry.expires - now()));
    timer = setTimeout(() => {
      if (entry.expires > now()) schedule(entry);
      else void refresh(active);
    }, Math.min(remaining, 2_147_483_647));
    timer.unref();
  }

  function apply() {
    const entry = cache.get(active);
    owner.zone = entry?.state.zone;
    updateClock();
    schedule(entry);
  }

  function drop(route) {
    cache.get(route)?.controller?.abort();
    cache.delete(route);
  }

  function refresh(route, force = false, continuous = active === route) {
    if (disposed || !route || route === 'direct' || (!force && isOffline())) return Promise.resolve({ status: 'idle' });
    const existing = cache.get(route);
    if (existing?.pending) return existing.pending;
    if (existing?.expires > now() && (!force || existing.state.reason === 'limited')) {
      return Promise.resolve(existing.state);
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]);
    // A refresh of this same exit can keep its last known zone until it
    // succeeds or fails. Never borrow a previous proxy's zone while loading.
    const entry = { state: continuous && existing?.state.zone ? existing.state : { status: 'loading' }, controller };
    cache.set(route, entry);
    if (active === route) apply();
    entry.pending = (async () => {
      try {
        const location = await lookup(route, signal);
        signal.throwIfAborted();
        entry.state = { status: 'ready', ...location };
        entry.expires = now() + cacheMs;
      } catch (error) {
        entry.state = { status: 'failed' };
        if (error instanceof LocationDenied) {
          entry.state.reason = error.reason;
          entry.expires = now() + error.delay;
        } else {
          entry.backoff = existing?.backoff ? Math.min(maxRetryMs, existing.backoff * 2) : firstRetryMs;
          entry.expires = now() + entry.backoff;
        }
      }
      entry.pending = undefined;
      if (!disposed && route === active && cache.get(route) === entry) apply();
      return entry.state;
    })();
    return entry.pending;
  }

  return {
    nextPriority() { return ++clock.sequence; },
    set(route, priority = ++clock.sequence) {
      if (disposed) return;
      const next = !isOffline() && typeof route === 'string' && route !== 'direct' ? route : undefined;
      const continuous = active === next;
      if (!continuous && cache.get(active)?.pending) drop(active);
      active = next;
      owner.priority = priority;
      clock.owners.add(owner);
      if (active) void refresh(active, false, continuous);
      apply();
    },
    read(route) {
      const entry = cache.get(route);
      return entry && (entry.pending || entry.expires > now()) ? entry.state : { status: 'idle' };
    },
    refresh,
    prune(routes) {
      for (const route of cache.keys()) if (!routes.has(route)) drop(route);
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      for (const route of cache.keys()) drop(route);
      clock.owners.delete(owner);
      updateClock();
    },
  };
}
