import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionTimezone, lookupLocation } from '../src/session-timezone.js';
import { validateConfig } from '../src/config.js';

const la = { zone: 'America/Los_Angeles', country: 'US', region: 'California' };
const tokyo = { zone: 'Asia/Tokyo' };
const proxy = 'socks5h://fixture:secret@127.0.0.1:9000';

test.beforeEach(t => {
  const prior = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  t.after(() => {
    if (prior === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prior;
  });
});

function originalTimezone(t, initial) {
  const old = process.env.TZ;
  const set = zone => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; };
  set(initial);
  t.after(() => set(old));
}

test('timezone follows by default, independent of network following', () => {
  const config = { profiles: {}, bindings: {} };
  assert.deepEqual(validateConfig({ ...config, followProxyTimezone: true }), config);
  const off = { ...config, followModel: true, followProxyTimezone: false };
  assert.deepEqual(validateConfig(off), off);
  for (const value of [null, 0, 'true']) {
    assert.throws(() => validateConfig({ ...config, followProxyTimezone: value }), { code: 'CONFIG_INVALID' });
  }
});

test('location query uses only the supplied transport and retains no IP, URL or credentials', async () => {
  let closed = 0;
  const signal = new AbortController().signal;
  const transport = data => route => ({
    async fetch(url, options) {
      assert.equal(route, proxy);
      assert.equal(url, 'https://ipwho.is/');
      assert.deepEqual(options, { redirect: 'error', signal });
      return Response.json(data);
    },
    async close() { closed++; },
  });
  const data = { success: true, ip: '203.0.113.1', timezone: { id: la.zone }, country_code: 'US', region: la.region };
  assert.deepEqual(await lookupLocation(proxy, signal, transport(data)), la);
  for (const bad of [{ success: false }, { timezone: { id: 'Asia/Fake' } }, { timezone: { id: '+10:00' } }, { extra: 'X'.repeat(20000) }]) {
    await assert.rejects(lookupLocation(proxy, signal, transport({ ...data, ...bad })));
  }
  const invalid = await lookupLocation(proxy, signal, transport({ ...data, region: 'bad\x1b[31m' }));
  assert.equal(invalid.region, undefined);
  await assert.rejects(lookupLocation('direct', signal, transport(data)));
  assert.equal(closed, 6);
});

test('cache, manual refresh, summer time, direct and inherited routes, and disposal', async t => {
  originalTimezone(t, undefined);
  let calls = 0;
  const session = createSessionTimezone(async () => { calls++; return la; });
  t.after(() => session.dispose());
  session.set(proxy);
  await session.refresh(proxy);
  assert.equal(process.env.TZ, la.zone);
  assert.equal(new Date('2026-12-16T04:50Z').getTimezoneOffset(), 480);
  assert.equal(new Date('2026-07-16T04:50Z').getTimezoneOffset(), 420);
  for (const route of ['direct', undefined, new Error('bad')]) {
    session.set(route);
    assert.equal(process.env.TZ, undefined);
    session.set(proxy);
    assert.equal(process.env.TZ, la.zone);
  }
  assert.equal(calls, 1);
  await session.refresh(proxy, true);
  assert.equal(calls, 2);
  session.dispose();
  assert.equal(process.env.TZ, undefined);
});

test('stale results cannot overwrite a new route, a disabled clock or another runtime', async t => {
  originalTimezone(t, 'Europe/London');
  const delayed = Promise.withResolvers();
  let signal;
  const first = createSessionTimezone(async (route, abort) => {
    if (route === proxy) { signal = abort; return delayed.promise; }
    return tokyo;
  });
  const second = createSessionTimezone(async () => la);
  t.after(() => { first.dispose(); second.dispose(); });
  first.set(proxy);
  const pending = first.refresh(proxy);
  first.set('http://other');
  assert.equal(signal.aborted, true);
  await first.refresh('http://other');
  delayed.resolve(la);
  await pending;
  assert.equal(process.env.TZ, tokyo.zone);
  second.set(proxy);
  await second.refresh(proxy);
  await first.refresh('http://other', true);
  assert.equal(process.env.TZ, la.zone);
  second.dispose();
  assert.equal(process.env.TZ, tokyo.zone);
  first.set(undefined);
  await first.refresh('http://other', true);
  assert.equal(process.env.TZ, 'Europe/London');
});

test('six-hour rollover keeps the current zone during refresh, then follows the new exit', async t => {
  originalTimezone(t, 'Europe/London');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const changed = Promise.withResolvers();
  let calls = 0;
  const session = createSessionTimezone(async () => ++calls === 1 ? la : changed.promise, Date.now);
  t.after(() => session.dispose());
  session.set(proxy);
  await session.refresh(proxy);
  t.mock.timers.tick(6 * 60 * 60 * 1000 - 1);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.equal(calls, 2);
  assert.equal(process.env.TZ, la.zone);
  changed.resolve(tokyo);
  await session.refresh(proxy);
  assert.equal(process.env.TZ, tokyo.zone);
  session.set('direct');
  t.mock.timers.tick(7 * 60 * 60 * 1000);
  assert.equal(calls, 2);
});

test('passive session restoration never promotes an older runtime above the last selected session', async t => {
  originalTimezone(t, 'UTC');
  const first = createSessionTimezone(async () => tokyo);
  const other = createSessionTimezone(async () => la);
  t.after(() => { first.dispose(); other.dispose(); });
  const parent = first.nextPriority();
  first.set(proxy, parent);
  await first.refresh(proxy);
  other.set('direct', other.nextPriority());
  assert.equal(process.env.TZ, 'UTC');
  first.set(proxy, parent); // Passive settings update.
  assert.equal(process.env.TZ, 'UTC');
  first.set(proxy, first.nextPriority()); // A child in the first runtime becomes active.
  assert.equal(process.env.TZ, tokyo.zone);
  first.set(proxy, parent); // The child closes, the other runtime is now newest.
  assert.equal(process.env.TZ, 'UTC');
  other.dispose();
  assert.equal(process.env.TZ, tokyo.zone);
});

test('offline mode skips automatic lookups and timers but permits explicit location refresh', async t => {
  originalTimezone(t, 'UTC');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let calls = 0;
  const session = createSessionTimezone(async () => { calls++; return la; }, Date.now);
  t.after(() => session.dispose());
  for (const value of ['1', 'YeS', 'true']) {
    process.env.PI_OFFLINE = value;
    session.set(proxy);
    await session.refresh(proxy);
    assert.equal(calls, 0);
  }
  assert.equal((await session.refresh(proxy, true)).zone, la.zone);
  assert.equal(process.env.TZ, 'UTC');
  t.mock.timers.tick(24 * 3600_000);
  assert.equal(calls, 1);
});

test('selecting an expired proxy waits for a fresh result without applying the expired zone', async t => {
  originalTimezone(t, 'UTC');
  let time = 0, calls = 0;
  const changed = Promise.withResolvers();
  const session = createSessionTimezone(async () => ++calls === 1 ? la : changed.promise, () => time);
  t.after(() => session.dispose());
  session.set(proxy);
  await session.refresh(proxy);
  session.set('direct');
  time += 24 * 3600_000;
  assert.equal(session.read(proxy).status, 'idle');
  session.set(proxy);
  assert.equal(session.read(proxy).status, 'loading');
  assert.equal(process.env.TZ, 'UTC');
  changed.resolve(tokyo);
  await session.refresh(proxy);
  assert.equal(process.env.TZ, tokyo.zone);
});

test('a timer firing one millisecond early is rearmed for the remaining time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let time = 0, calls = 0;
  const session = createSessionTimezone(async () => { calls++; return la; }, () => time);
  t.after(() => session.dispose());
  session.set(proxy);
  await session.refresh(proxy);
  time = 6 * 3600_000 - 1;
  t.mock.timers.tick(time + 1);
  assert.equal(calls, 1);
  time++;
  t.mock.timers.tick(1);
  assert.equal(calls, 2);
  await session.refresh(proxy);
});

function failingLocation(t, status, header) {
  let calls = 0;
  const lookup = (route, signal) => lookupLocation(route, signal, () => ({
    async fetch() {
      calls++;
      return new Response(null, { status, headers: header ? { 'Retry-After': header } : {} });
    },
    async close() {},
  }));
  const session = createSessionTimezone(lookup, Date.now);
  t.after(() => session.dispose());
  session.set(proxy);
  return { session, count: () => calls };
}

test('HTTP 429 blocks scheduled, manual and re-selection attempts until Retry-After', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const [header, delay] of [['86400', 86400_000], [new Date(90000000).toUTCString(), 3600_000], [undefined, 86400_000]]) {
    const { session, count } = failingLocation(t, 429, header);
    assert.deepEqual(await session.refresh(proxy), { status: 'failed', reason: 'limited' });
    session.set('direct');
    session.set(proxy);
    await session.refresh(proxy, true);
    t.mock.timers.tick(delay - 1);
    assert.equal(count(), 1);
    t.mock.timers.tick(1);
    assert.equal(count(), 2);
    await session.refresh(proxy);
    session.dispose();
  }
});

test('HTTP 403 stops automatic retries but an explicit refresh is allowed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { session, count } = failingLocation(t, 403);
  assert.deepEqual(await session.refresh(proxy), { status: 'failed', reason: 'denied' });
  t.mock.timers.tick(7 * 86400_000);
  session.set(proxy);
  assert.equal(count(), 1);
  await session.refresh(proxy, true);
  assert.equal(count(), 2);
});

test('transient failures back off from one minute to one hour and reset after recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let attempts = 0, fail = true;
  const session = createSessionTimezone(async () => {
    attempts++;
    if (fail) throw new Error('timeout');
    return tokyo;
  }, Date.now);
  t.after(() => session.dispose());
  session.set(proxy);
  await session.refresh(proxy);
  for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
    const previous = attempts;
    t.mock.timers.tick(60_000 * minutes - 1);
    assert.equal(attempts, previous);
    t.mock.timers.tick(1);
    assert.equal(attempts, previous + 1);
    await session.refresh(proxy);
  }
  fail = false;
  await session.refresh(proxy, true);
  fail = true;
  await session.refresh(proxy, true);
  const previous = attempts;
  t.mock.timers.tick(60_000);
  assert.equal(attempts, previous + 1);
  await session.refresh(proxy);
});

test('failed refresh restores initial timezone and a retry can recover', async t => {
  originalTimezone(t, 'Asia/Shanghai');
  let fail = false;
  const session = createSessionTimezone(async () => { if (fail) throw Error(proxy); return la; });
  t.after(() => session.dispose());
  session.set(proxy);
  await session.refresh(proxy);
  fail = true;
  assert.deepEqual(await session.refresh(proxy, true), { status: 'failed' });
  assert.equal(process.env.TZ, 'Asia/Shanghai');
  fail = false;
  await session.refresh(proxy, true);
  assert.equal(process.env.TZ, la.zone);
  session.dispose();
  assert.equal(process.env.TZ, 'Asia/Shanghai');
});
