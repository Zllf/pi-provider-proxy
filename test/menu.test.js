import assert from 'node:assert/strict';
import test from 'node:test';
import { getKeybindings } from '@earendil-works/pi-tui';
import { detectLanguage, localizeError, messages } from '../src/i18n.js';
import { registerMenu } from '../src/menu.js';

// Drive the public command and capture frames from the actual masked component.
async function run(answers, options = {}) {
  let config = options.config ?? { profiles: {}, bindings: {} };
  const saves = [], notices = [], dialogs = [], probes = [];
  const queue = [...answers];
  const ctx = { mode: options.mode ?? 'tui', hasUI: true, model: { provider: 'openai-codex' }, ui: {
    async select(title, labels) {
      dialogs.push([title, ...labels]);
      options.onDialog?.(title);
      const answer = queue.shift();
      if (answer === undefined) return undefined;
      const matches = labels.filter(label => answer instanceof RegExp ? answer.test(label) : label === answer);
      assert.equal(matches.length, 1, `Expected ${String(answer)} among ${labels}`);
      return matches[0];
    },
    input() { assert.fail('Plain input requested'); },
    custom(factory) {
      assert.equal(ctx.mode, 'tui');
      return new Promise(resolve => {
        const capture = () => dialogs.push(field.render(100));
        const field = factory({ requestRender: capture }, {}, getKeybindings(), resolve);
        capture();
        const value = queue.shift();
        if (value === undefined) return field.handleInput('\x1b');
        field.handleInput(`\x1b[200~${value}\x1b[201~`);
        field.handleInput('\r');
      });
    },
    async confirm(title, body) { dialogs.push([title, body]); return queue.shift() ?? false; },
    notify(message, kind) { notices.push([message, kind]); }, ...options.ui,
  } };
  const services = {
    providers: () => ['anthropic', 'openai-codex'], read: () => config,
    save(next) { saves.push(next); config = next; },
    async probe(id, context) {
      probes.push(id);
      assert.equal(context, ctx);
      return { origin: 'https://target.example', status: 200, elapsedMs: 10 };
    }, ...options.services,
  };
  let command;
  registerMenu({ registerCommand(id, spec) { assert.equal(id, 'proxy'); command = spec; } }, services, () => options.lang ?? 'en');
  await command.handler('', ctx);
  assert.deepEqual(queue, []);
  return { config, saves, notices, dialogs, probes, description: command.description };
}

const profiles = 'My proxies', add = 'Add proxy', enter = 'Paste proxy URL';
const edit = 'Edit proxy address', remove = 'Delete proxy', bind = 'Switch proxy';
const shared = { profiles: { office: '$MY_PROXY' }, bindings: { anthropic: 'office', 'openai-codex': 'office' } };
const office = /^office /;
const zoneToggle = (text, state) => `${text.followZone} — ${state} — ${text.zoneHint}`;

test('platform UI language has priority, first preferred language wins, command execution is bounded', () => {
  for (const [platform, raw, expect, command, args] of [
    ['darwin', '(\n    "zh-Hant-TW",\n    "en-US"\n)', 'zh', '/usr/bin/defaults', ['read', '-g', 'AppleLanguages']],
    ['darwin', '(\n fr,\n "zh-Hans-CN"\n)', 'en', '/usr/bin/defaults', ['read', '-g', 'AppleLanguages']],
    ['win32', 'zh-HK\r\n', 'zh', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-UICulture).Name']],
  ]) {
    let call;
    assert.equal(detectLanguage({ platform, env: { LANG: 'ja_JP' }, run(...params) { call = params; return raw; } }), expect);
    assert.equal(call[0], command);
    assert.deepEqual(call[1], args);
    assert.equal(call[2].shell, false);
    assert.ok(call[2].timeout > 0 && call[2].timeout <= 1000);
  }
});

test('locale precedence, Chinese variants, preference lookup failure and Intl fallback', () => {
  const detect = env => detectLanguage({ env, platform: 'linux', intlLocale: () => 'zh-MO' });
  assert.equal(detect({ LC_ALL: 'C.UTF-8', LC_MESSAGES: 'zh_HK' }), 'en');
  assert.equal(detect({ LC_ALL: ' ', LC_MESSAGES: 'de_DE', LANGUAGE: 'zh_CN' }), 'en');
  assert.equal(detect({ LANGUAGE: 'zh_Hant:en', LANG: 'es_ES' }), 'zh');
  assert.equal(detect({ LANGUAGE: 'es:zh', LANG: 'zh_TW' }), 'en');
  for (const lang of ['ZH', 'zh.UTF-8', 'zh-Hans', 'zh_CN.UTF-8', 'zh@Hans']) assert.equal(detect({ LANG: lang }), 'zh');
  assert.equal(detect({ LANG: 'zha' }), 'en');
  assert.equal(detect({}), 'zh');
  assert.equal(detectLanguage({ platform: 'darwin', env: { LANG: 'zh_CN' }, run() { throw Error(); } }), 'zh');
});

test('every service code has a specific translation and unknown exceptions never expose their contents', () => {
  const codes = 'CONFIG_INVALID CONFIG_IO CONFIG_CHANGED INVALID_NAME INVALID_URL UNKNOWN_PROVIDER UNKNOWN_PROFILE ENV_MISSING PROBE_FAILED PROBE_TIMEOUT NO_ENDPOINT'.split(' ');
  for (const lang of ['en', 'zh']) {
    const fallback = localizeError(new Error('hidden'), lang);
    for (const code of codes) {
      const message = localizeError({ code, message: 'hidden' }, lang);
      assert.notEqual(message, fallback);
      assert.equal(/\p{Script=Han}/u.test(message), lang === 'zh');
      assert.doesNotMatch(message, /hidden/);
    }
    assert.equal(localizeError({ code: '__proto__', message: 'hidden' }, lang), fallback);
  }
});

test('uses device language throughout, shows selected provider, Codex transport and current route', async () => {
  const result = await run(['选择服务商', /^anthropic /, '切换代理', /^直连/], { lang: 'zh' });
  assert.match(result.description, /服务商/);
  assert.match(result.dialogs[0][0], /openai-codex.*当前模型.*继承/s);
  assert.doesNotMatch(result.dialogs[0][0], /SSE/);
  assert.match((await run([], { lang: 'zh', config: shared })).dialogs[0][0], /传输方式.*SSE/);
  assert.match(result.dialogs.at(-1)[0], /anthropic.*直连/s);
  assert.deepEqual(result.config, { profiles: {}, bindings: { anthropic: 'direct' } });
  assert.doesNotMatch(JSON.stringify(result), /Language|Shared proxy|English/);
});

test('add by environment selection, bind, unbind and delete with confirmation', async () => {
  const { config, saves, dialogs } = await run([
    profiles, add, 'office', 'Choose environment variable', 'HTTPS_PROXY',
    bind, office, bind, /^Inherit /,
    profiles, office, remove, false, remove, true,
  ]);
  assert.equal(saves.length, 4);
  assert.deepEqual(saves[0], { profiles: { office: '$HTTPS_PROXY' }, bindings: {} });
  assert.equal(saves[1].bindings['openai-codex'], 'office');
  assert.deepEqual(saves[2].bindings, {});
  assert.deepEqual(config, { profiles: {}, bindings: {} });
  assert.match(JSON.stringify(dialogs), /\$HTTPS_PROXY/);
});

test('shared edit names affected providers, rejects deletion in use and leaves supplied object intact', async () => {
  const { config, saves, notices, dialogs } = await run([
    profiles, office, remove,
    edit, enter, 'http://127.0.0.1:7890', false,
    edit, enter, '$NEW_PROXY', true,
  ], { config: shared });
  assert.equal(saves.length, 1);
  assert.deepEqual(config, { ...shared, profiles: { office: '$NEW_PROXY' } });
  assert.equal(shared.profiles.office, '$MY_PROXY');
  assert.match(notices[0][0], /Unbind.*anthropic, openai-codex/);
  assert.match(JSON.stringify(dialogs), /changes the route for anthropic, openai-codex/);
});

test('rejects malformed URLs, duplicate and reserved names', async () => {
  for (const flow of [
    ['office'], ['direct'], ['__proto__'], [''], ['n'.repeat(81)],
    ['new', enter, 'socks5h://user:hidden%ZZ@private.example:1080'], ['new', enter, 'https://p.example/?token=hidden'],
    ['new', enter, 'http://user:hidden@private.example:bad'], ['new', enter, '$NOT-A-VAR'],
    ['new', 'Choose environment variable', 'Enter another variable name', 'BAD NAME'],
  ]) {
    const { notices, saves, dialogs } = await run([profiles, add, ...flow], { config: shared });
    assert.equal(saves.length, 0);
    assert.equal(notices[0][1], 'error');
    assert.doesNotMatch(JSON.stringify([notices, dialogs]), /hidden|private\.example/);
  }
});

test('pastes authenticated URLs on add and edit, and lists only the host and port', async () => {
  const first = 'socks5://fixture-user:p%40ssword@localhost:1080';
  const next = 'http://fixture-user:rotated-secret@localhost:8080';
  const { saves, config, dialogs, notices } = await run([
    profiles, add, 'office', enter, first, bind, office, profiles, office, edit, enter, next, true,
  ]);
  assert.equal(saves[0].profiles.office, first);
  assert.equal(config.profiles.office, next);
  const visible = JSON.stringify([dialogs, notices]);
  assert.match(visible, /socks5:\/\/localhost:1080/);
  assert.doesNotMatch(visible, /fixture-user|p%40ssword|rotated-secret/);
});

test('accepts credential-free URL, typed env reference and custom variable selection', async () => {
  for (const [flow, value] of [
    [[enter, 'https://proxy.example:8443'], 'https://proxy.example:8443'],
    [[enter, 'socks5://proxy.example:1080'], 'socks5://proxy.example:1080'],
    [[enter, 'socks5h://proxy.example:1080'], 'socks5h://proxy.example:1080'],
    [[enter, '$CORP_PROXY'], '$CORP_PROXY'],
    [['Choose environment variable', 'Enter another variable name', 'CORP_PROXY'], '$CORP_PROXY'],
  ]) {
    const { config } = await run([profiles, add, 'office', ...flow]);
    assert.deepEqual(config.profiles, { office: value });
  }
});

test('Esc exits or returns to the parent menu without saving', async () => {
  for (const flow of [[], [bind], [profiles], [profiles, add], [profiles, add, 'new'], [profiles, add, 'new', enter], ['Select provider']]) {
    assert.deepEqual((await run(flow)).saves, []);
  }
});

test('Esc returns one level from add-and-use, rename, address and environment inputs', async () => {
  const create = /Add and use a new proxy/;
  const { saves, dialogs } = await run([bind, create, undefined, /^Direct /]);
  assert.ok(dialogs[3].includes('Direct (bypass proxy)'));
  assert.equal(saves[0].bindings['openai-codex'], 'direct');
  const options = { config: shared };
  const renamed = await run([profiles, office, 'Rename proxy', undefined, 'Rename proxy', 'new name'], options);
  assert.equal(renamed.config.bindings.anthropic, 'new name');
  const edited = await run([profiles, office, edit, 'Choose environment variable', 'Enter another variable name',
    undefined, undefined, enter, undefined, 'Choose environment variable', 'HTTPS_PROXY', true], options);
  assert.equal(edited.config.profiles.office, '$HTTPS_PROXY');
  const created = await run([profiles, add, 'one', undefined, undefined, add, 'two', enter, '$NEW']);
  assert.deepEqual(created.config.profiles, { two: '$NEW' });
});

test('blocked profile users are named before attempting to read a replacement name', async () => {
  for (const lang of ['zh', 'en']) {
    const text = messages(lang);
    const { notices, dialogs, saves } = await run([text.profiles, office, text.rename], {
      lang, config: shared, services: { isBlocked: id => id === 'anthropic' },
    });
    assert.deepEqual(notices, [[text.unbindBeforeRename('anthropic'), 'warning']]);
    assert.ok(dialogs[3][0].startsWith(text.details));
    assert.deepEqual(saves, []);
  }
});

test('retry after a concurrent edit unwinds even nested dialogs and never probes the new binding', async () => {
  for (const nested of [false, true]) {
    const current = structuredClone(shared);
    const steps = nested ? [profiles, office, /^Test connection /] : ['Test connection'];
    const { probes, notices, dialogs } = await run([...steps, 'Test again'], {
      config: current,
      services: { read: () => current },
      onDialog(title) {
        if (title.startsWith('Connection test')) current.bindings['openai-codex'] = 'direct';
      },
    });
    assert.deepEqual(probes, ['openai-codex']);
    assert.deepEqual(notices.at(-1), [messages('en').stale, 'warning']);
    assert.match(dialogs.at(-1)[0], /Proxy manager.*Direct/s);
  }
});

test('a configuration change during the probe prevents a stale result page', async () => {
  const config = structuredClone(shared);
  const { notices, dialogs } = await run(['Test connection'], { config, services: {
    async probe() {
      config.profiles.office = '$NEW';
      return { origin: 'https://target.example', status: 200, elapsedMs: 3 };
    },
  } });
  assert.deepEqual(notices.at(-1), [messages('en').stale, 'warning']);
  assert.ok(dialogs.every(([title]) => !title.includes('Connection test')));
});

test('rejects a proxy URL pasted into the masked name field before it can appear in a label', async () => {
  const text = messages('zh');
  const { notices, saves, dialogs } = await run([text.profiles, text.add, 'https://fake-user:fake-password@fixture.invalid:8080'], { lang: 'zh' });
  assert.deepEqual(notices, [[text.invalidName, 'error']]);
  assert.deepEqual(saves, []);
  assert.ok(dialogs.some(lines => lines.includes(text.name)));
  assert.doesNotMatch(JSON.stringify([notices, dialogs]), /fake-user|fake-password|fixture\.invalid/);
});

test('unsupported secure input ends the command with localized guidance', async () => {
  for (const [lang, mode, ui] of [
    ['en', 'rpc', {}], ['zh', 'tui', { custom: undefined }], ['en', 'tui', { custom: async () => undefined }],
    ['zh', 'tui', { custom: async () => { throw Error('fixture-private'); } }],
  ]) {
    const text = messages(lang);
    for (const steps of [[text.profiles, text.add], [text.profiles, /office/, text.edit, text.enter]]) {
      const { saves, notices, dialogs } = await run(steps, { config: shared, lang, mode, ui });
      assert.equal(dialogs.length, steps.length);
      assert.deepEqual(saves, []);
      assert.ok(text.secureInputUnavailable);
      assert.deepEqual(notices, [[text.secureInputUnavailable, 'error']]);
    }
  }
});

test('RPC can edit a profile by selecting a known variable and bind it', async () => {
  const { config } = await run([profiles, office, edit, 'Choose environment variable', 'HTTPS_PROXY', bind, office],
    { mode: 'rpc', config: { profiles: { office: '$OLD_PROXY' }, bindings: {} } });
  assert.deepEqual(config, { profiles: { office: '$HTTPS_PROXY' }, bindings: { 'openai-codex': 'office' } });
});

test('release a blocked binding and refresh the provider list', async () => {
  const text = messages('en');
  let current = { profiles: { office: '$PROXY' }, bindings: { retired: 'office' } };
  const { dialogs, probes } = await run([text.chooseProvider, /^retired /, bind, text.inherit, text.chooseProvider], { services: {
    providers: () => ['anthropic', 'openai-codex', ...Object.keys(current.bindings)],
    isBlocked: id => id === 'retired', read: () => current, save: next => { current = next; },
  } });
  assert.ok(text.blockedRoute);
  assert.ok(dialogs[1].includes(`retired — ${text.blockedRoute}`));
  assert.deepEqual(dialogs[2].slice(1), [bind, text.chooseProvider, profiles, add, `${text.followNetwork} — ${text.off}`, zoneToggle(text, text.on)]);
  assert.ok(dialogs[2][0].includes(text.blockedRoute));
  assert.deepEqual(dialogs[3].slice(1), [text.inherit]);
  assert.match(dialogs[4][0], /openai-codex/);
  assert.ok(dialogs[4].includes(text.test));
  assert.ok(dialogs[5].every(label => !label.includes('retired')));
  assert.deepEqual(current.bindings, {});
  assert.deepEqual(probes, []);
});

test('test route calls selected provider and distinguishes connectivity, HTTP errors and authentication', async () => {
  assert.deepEqual((await run(['Select provider', /^anthropic /, 'Test connection'])).probes, ['anthropic']);
  for (const [status, outcome] of [[204, /Route reachable/], [404, /HTTP error/], [401, /requires authentication/], [403, /denied access/], [407, /proxy requires authentication/]]) {
    const { dialogs } = await run(['Test connection'], { services: {
      probe: async () => ({ origin: 'https://user:secret@target.example:8443/path?a=secret', status, elapsedMs: 12.7 }),
    } });
    const result = dialogs[1][0];
    assert.match(result, /https:\/\/target\.example:8443/);
    assert.match(result, new RegExp(`^Connection test\\nResult: ${status} · [^\\n]+\\nLatency: 13 ms`));
    assert.match(result, outcome);
    assert.doesNotMatch(result, /secret|path/);
  }
});

test('failed probe and save are localized; route stays unchanged', async () => {
  const { notices, dialogs, config } = await run(['测试连接', '返回', '切换代理', /^直连/], { lang: 'zh', services: {
    async probe() { throw Object.assign(Error('secret'), { code: 'PROBE_TIMEOUT' }); },
    save() { throw Object.assign(Error('secret'), { code: 'CONFIG_IO' }); },
  } });
  assert.match(dialogs[1][0], /超时/);
  assert.match(notices[1][0], /配置文件/);
  assert.deepEqual(config.bindings, {});
  assert.doesNotMatch(JSON.stringify(notices), /secret|已保存/);
});

test('a concurrent config change during a dialog requires a fresh selection', async () => {
  let reads = 0;
  const { saves, notices } = await run([bind, /^Direct /], { services: {
    read: () => ++reads === 1 ? { profiles: {}, bindings: {} } : shared,
  } });
  assert.deepEqual(saves, []);
  assert.match(notices[0][0], /changed/);
});

test('the process network can follow and release the selected model from the bilingual menu', async () => {
  for (const lang of ['zh', 'en']) {
    const text = messages(lang);
    const { saves } = await run([`${text.followNetwork} — ${text.off}`, `${text.followNetwork} — ${text.on}`], { lang, config: shared });
    assert.deepEqual(saves.map(config => config.followModel), [true, false]);
    assert.deepEqual(saves[1].bindings, shared.bindings);
  }
});

test('add and use saves a profile and binding together, or neither after cancellation', async () => {
  const create = /Add and use a new proxy/;
  const { saves } = await run([bind, create, 'home', enter, '$PROXY']);
  assert.deepEqual(saves, [{ profiles: { home: '$PROXY' }, bindings: { 'openai-codex': 'home' } }]);
  assert.deepEqual((await run([bind, create, 'home', enter])).saves, []);
});

test('rename changes all shared bindings atomically and leaves unrelated settings intact', async () => {
  const config = { ...shared, followModel: true, followProxyTimezone: false };
  const { saves } = await run([profiles, office, 'Rename proxy', 'new office'], { config });
  assert.deepEqual(saves, [{ ...config, profiles: { 'new office': '$MY_PROXY' },
    bindings: { anthropic: 'new office', 'openai-codex': 'new office' } }]);
  assert.deepEqual((await run([profiles, office, 'Rename proxy', 'direct'], { config })).saves, []);
  assert.equal(config.bindings.anthropic, 'office');
});

test('profile test and retry override the route for the probe only, refresh is explicit when disabled', async () => {
  const probes = [], lookups = [];
  const result = await run([profiles, office, 'Test connection — openai-codex', 'Test again', 'Back', /^Refresh location .*ipwho\.is/], {
    config: { profiles: shared.profiles, bindings: { 'openai-codex': 'direct' }, followProxyTimezone: false },
    services: {
      async probe(id, ctx, profile) {
        probes.push([id, profile]);
        return { origin: 'https://target.example', status: 200, elapsedMs: 2 };
      },
      async loadLocation(name, force) { lookups.push([name, force]); },
      location: () => lookups.length ? { status: 'ready', country: 'JP', zone: 'Asia/Tokyo' } : { status: 'idle' },
    },
  });
  assert.deepEqual(result.saves, []);
  assert.deepEqual(probes, [['openai-codex', 'office'], ['openai-codex', 'office']]);
  assert.deepEqual(lookups, [['office', true]]);
  assert.match(JSON.stringify(result.dialogs), /Asia\/Tokyo \(UTC\+9\)/);
});

test('timezone switch defaults on and works independently of network following', async () => {
  for (const lang of ['zh', 'en']) {
    const text = messages(lang);
    const { saves, dialogs } = await run([zoneToggle(text, text.on), zoneToggle(text, text.off)], {
      lang, config: { ...shared, followModel: true }, services: { location: () => ({ status: 'failed' }) },
    });
    assert.ok(dialogs[0][0].includes(text.fallback));
    assert.deepEqual(saves.map(config => config.followProxyTimezone), [false, true]);
    assert.ok(saves.every(config => config.followModel === true));
  }
});

test('Pi and cached proxy time zones stay distinct when automatic lookup is off', async () => {
  const current = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zone = current === 'Asia/Tokyo' ? 'Europe/London' : 'Asia/Tokyo';
  for (const lang of ['en', 'zh']) {
    const text = messages(lang);
    const { dialogs } = await run([], { config: { ...shared, followProxyTimezone: false }, lang, mode: 'rpc',
      services: { location: () => ({ status: 'ready', zone }) } });
    const heading = dialogs[0][0];
    assert.ok(heading.includes(`${text.piZone}: ${current}`));
    assert.ok(heading.includes(`${text.proxyZone}: ${zone}`));
    assert.ok(heading.includes(text.piTime) && heading.includes(text.proxyTime));
  }
});

test('offline preview skips automatic lookups, discloses and allows an explicit refresh', async () => {
  const loads = [];
  const { dialogs } = await run(['Select provider', /^anthropic /, profiles, office, /^Refresh location .*ipwho\.is/], {
    config: shared, mode: 'rpc', services: {
      offline: () => true,
      loadLocation: (name, force) => loads.push([name, force]),
    },
  });
  assert.match(dialogs[0][0], /Offline/);
  assert.match(dialogs[0].at(-1), /Offline.*ipwho\.is/);
  assert.deepEqual(loads, [['office', true]]);
});

test('location denial and rate limiting get separate feedback', async () => {
  for (const [reason, code] of [['denied', '403'], ['limited', '429']]) {
    const { dialogs } = await run([], { config: shared, services: {
      location: () => ({ status: 'failed', reason }),
    } });
    assert.ok(dialogs[0][0].includes(code));
  }
});

test('no providers still allows profile management; headless command does no IO', async () => {
  const { dialogs } = await run([], { services: { providers: () => [] } });
  assert.match(dialogs[0][0], /None available/);
  const text = messages('en');
  assert.deepEqual(dialogs[0].slice(1), [profiles, add, `${text.followNetwork} — ${text.off}`, zoneToggle(text, text.on)]);
  let handler;
  registerMenu({ registerCommand(_id, spec) { handler = spec.handler; } }, {}, () => 'zh');
  await handler('', { hasUI: false });
});
