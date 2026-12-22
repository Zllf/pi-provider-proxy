import { isDeepStrictEqual } from 'node:util';
import { validProfileName } from './config.js';
import { choose } from './menu-view.js';
import { readSecret, SecureInputUnavailable } from './secret-input.js';
import { validateProxyUrl } from './transport.js';
import { deviceLanguage, localizeError, messages } from './i18n.js';

const envRef = /^\$[A-Za-z_][A-Za-z0-9_]*$/;
const commonEnv = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'];
const inherit = Symbol('inherit'), add = Symbol('add');

function safeAuthority(value, allowedProtocols) {
  try {
    const url = new URL(value);
    if (url.hostname && allowedProtocols.includes(url.protocol)) return `${url.protocol}//${url.host}`;
  } catch { /* Never echo malformed URLs or credentials into the terminal. */ }
}

function address(config, name) {
  const value = config.profiles[name];
  return envRef.test(value) ? value : safeAuthority(value, ['http:', 'https:', 'socks5:', 'socks5h:']);
}

function binding(config, provider) {
  return Object.hasOwn(config.bindings, provider) ? config.bindings[provider] : inherit;
}

function routeLabel(text, route) {
  if (route === inherit) return text.inherit;
  return route === 'direct' ? text.direct : route;
}

function usersOf(config, name) {
  return Object.keys(config.bindings).filter(id => config.bindings[id] === name).sort();
}

// Live services resolve a profile against the current settings, even in a nested dialog.
class ReloadMenu extends Error {}

function requireCurrent({ services, config, ctx, text, language }) {
  try {
    if (isDeepStrictEqual(config, structuredClone(services.read()))) return;
  } catch (error) {
    ctx.ui.notify(localizeError(error, language, 'readFailed'), 'error');
    throw new ReloadMenu();
  }
  ctx.ui.notify(text.stale, 'warning');
  throw new ReloadMenu();
}

function loadLocation(menu, name, force = false) {
  if (!menu.services.loadLocation || (!force && (menu.config.followProxyTimezone === false || menu.services.offline?.()))) return;
  requireCurrent(menu);
  if (force) menu.ctx.ui.notify(menu.text.loading, 'info');
  return requestLocation(menu, name, force);
}

async function requestLocation(menu, name, force) {
  try { await menu.services.loadLocation(name, force); }
  catch (error) {
    if (force) menu.ctx.ui.notify(localizeError(error, menu.language), 'error');
  }
}

function piClock(text) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return [[text.piZone, timeZone], [text.piTime, new Date().toLocaleString('sv-SE', { timeZone })]];
}

function locationRows(menu, name, following = false) {
  const { text, language, services, config } = menu;
  const offline = services.offline?.();
  let state;
  try { state = services.location?.(name); }
  catch (error) { return [[text.location, localizeError(error, language), 'warning']]; }
  if (state?.status === 'failed') {
    let message = following && !offline ? text.fallback : text.failedLocation;
    if (state.reason === 'limited') message = text.limitedLocation;
    if (state.reason === 'denied') message = text.deniedLocation;
    return [[text.location, message, 'warning']];
  }
  if (state?.status === 'loading') return [[text.location, text.loading, 'muted']];
  if (!state?.zone) {
    const idle = config.followProxyTimezone === false ? text.zoneOff : text.idle;
    return [[text.location, offline ? text.offline : idle, 'muted']];
  }
  const { zone, country, region } = state;
  const place = [country && new Intl.DisplayNames(language, { type: 'region' }).of(country), region].filter(Boolean).join(' · ');
  const now = new Date();
  const offset = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'shortOffset' })
    .formatToParts(now).find(part => part.type === 'timeZoneName')?.value.replace('GMT', 'UTC');
  return [
    ...(place ? [[text.location, place]] : []),
    [text.proxyZone, `${zone} (${offset})`], [text.proxyTime, now.toLocaleString('sv-SE', { timeZone: zone })],
  ];
}

function overview(menu) {
  const { ctx, text, config, provider, blocked } = menu;
  const active = ctx.model?.provider;
  const rows = [[text.provider, active && active === provider ? `${provider} · ${text.active}` : provider ?? text.none]];
  if (!provider) return [...rows, ...piClock(text)];
  if (active && active !== provider) rows.push([text.active, active, 'muted']);
  if (blocked) return [...rows, [text.route, text.blockedRoute, 'warning'], ...piClock(text)];
  const route = binding(config, provider);
  const proxy = route !== inherit && route !== 'direct';
  if (proxy) {
    const location = locationRows(menu, route, active === provider && config.followProxyTimezone !== false);
    rows.push([text.profile, route], [text.address, address(config, route)]);
    if (location[0]?.[0] === text.location) rows.push(location.shift());
    rows.push(...piClock(text), ...location);
  } else rows.push([text.route, routeLabel(text, route)], ...piClock(text));
  if (provider === 'openai-codex' && route !== inherit) rows.push([text.transport, config.followModel ? text.codexAuto : text.codexSse]);
  return rows;
}

function mainMenu(menu, focus) {
  const { text, config, provider, ids, blocked, select } = menu;
  const entries = [];
  if (provider) {
    entries.push({ id: 'bind', label: text.bind, group: text.providerGroup,
      description: blocked ? text.inherit : text.switchHint });
    if (ids.length > 1) entries.push({ id: 'provider', label: text.chooseProvider, description: text.providerHint, group: text.providerGroup });
    if (!blocked) entries.push({ id: 'test', label: text.test, description: text.testHint, group: text.providerGroup });
  }
  entries.push({ id: 'profiles', label: text.profiles, description: text.count(Object.keys(config.profiles).length), group: text.proxyGroup },
    { id: 'add', label: text.add, description: text.addHint, group: text.proxyGroup });
  const zoneHint = menu.services.offline?.() ? `${text.offline} ${text.zoneHint}` : text.zoneHint;
  for (const [id, label, enabled, hint] of [
    ['followModel', text.followNetwork, config.followModel],
    ['followProxyTimezone', text.followZone, config.followProxyTimezone !== false, zoneHint],
  ]) {
    const state = enabled ? text.on : text.off;
    entries.push({ id, label, description: state, group: text.settings, descriptionTone: enabled ? 'success' : 'muted',
      toggle: true, hint, disclose: id === 'followProxyTimezone' });
  }
  return select(text.title, entries, { details: () => overview(menu), home: true, focus, live: true });
}

function pickProvider(menu) {
  const { ctx, config, provider, services, select, text, ids } = menu;
  return select(text.chooseProvider, ids.map(id => ({
    id, label: id === ctx.model?.provider ? `${id} · ${text.active}` : id,
    description: services.isBlocked?.(id) ? text.blockedRoute : routeLabel(text, binding(config, id)),
  })), { current: provider });
}

async function pickRoute(menu) {
  const { text, config, provider, blocked, select } = menu;
  const entries = [{ id: inherit, label: text.inherit }];
  if (!blocked) {
    entries.push({ id: 'direct', label: text.direct });
    for (const id of Object.keys(config.profiles).sort()) {
      entries.push({ id, label: id, address: address(config, id), group: text.profiles });
    }
    entries.push({ id: add, label: `＋ ${text.addUse}` });
  }
  let focus;
  while (true) {
    focus = await select(text.bind, entries, { focus, current: binding(config, provider), details: [[text.provider, provider]] });
    if (focus === undefined) return;
    if (focus === add) {
      const next = await addProfile(menu, provider);
      if (next) return next;
      continue;
    }
    const bindings = { ...config.bindings, [provider]: focus };
    if (focus === inherit) delete bindings[provider];
    return { ...config, bindings };
  }
}

async function pickVariable({ ctx, text, select }) {
  const entries = [...commonEnv, text.custom].map(id => ({ id, label: id }));
  let focus;
  while (true) {
    focus = await select(text.variable, entries, { focus });
    if (focus === undefined) return;
    if (focus !== text.custom) return '$' + focus;
    while (true) {
      const name = await readSecret(ctx, text.enterVariable);
      if (name === undefined) break;
      const ref = '$' + name.trim().replace(/^\$/, '');
      if (envRef.test(ref)) return ref;
      ctx.ui.notify(text.invalidVar, 'error');
    }
  }
}

async function enterAddress({ ctx, text }) {
  while (true) {
    const value = (await readSecret(ctx, text.proxyPrompt))?.trim();
    if (value === undefined || envRef.test(value)) return value;
    try {
      validateProxyUrl(value);
      return value;
    } catch { ctx.ui.notify(text.invalidUrl, 'error'); }
  }
}

async function enterProxy(menu) {
  const { text, select } = menu;
  const entries = [{ id: 'enter', label: text.enter }, { id: 'env', label: text.env }];
  let focus;
  while (true) {
    focus = await select(text.source, entries, { focus });
    if (focus === undefined) return;
    const value = await (focus === 'env' ? pickVariable(menu) : enterAddress(menu));
    if (value !== undefined) return value;
  }
}

async function profileName({ ctx, text, config }, previous) {
  while (true) {
    const name = (await readSecret(ctx, previous ? text.newName : text.name))?.trim();
    if (name === undefined || name === previous) return;
    if (!validProfileName(name)) ctx.ui.notify(text.invalidName, 'error');
    else if (Object.hasOwn(config.profiles, name)) ctx.ui.notify(text.duplicate, 'error');
    else return name;
  }
}

async function addProfile(menu, provider) {
  const { config } = menu;
  while (true) {
    const name = await profileName(menu);
    if (name === undefined) return;
    const value = await enterProxy(menu);
    if (value === undefined) continue;
    const next = { ...config, profiles: { ...config.profiles, [name]: value } };
    if (provider) next.bindings = { ...config.bindings, [provider]: name };
    return next;
  }
}

async function changeProfile(menu, profile, action, users) {
  const { config, ctx, text } = menu;
  const profiles = { ...config.profiles };
  if (action === 'rename') {
    requireCurrent(menu);
    const blocked = users.filter(id => menu.services.isBlocked?.(id));
    if (blocked.length) {
      ctx.ui.notify(text.unbindBeforeRename(blocked.join(', ')), 'warning');
      return;
    }
    const name = await profileName(menu, profile);
    if (!name) return;
    profiles[name] = profiles[profile];
    delete profiles[profile];
    const bindings = { ...config.bindings };
    for (const id of users) bindings[id] = name;
    return { ...config, profiles, bindings };
  }
  if (action === 'remove') {
    if (users.length) {
      ctx.ui.notify(text.inUse(users.join(', ')), 'warning');
      return;
    }
    if (!await ctx.ui.confirm(text.remove, text.confirmRemove(profile))) return;
    delete profiles[profile];
  } else {
    const value = await enterProxy(menu);
    if (value === undefined || value === profiles[profile]) return;
    if (users.length && !await ctx.ui.confirm(text.edit, text.affected(users.join(', ')))) return;
    profiles[profile] = value;
  }
  return { ...config, profiles };
}

async function profileDetails(menu, profile) {
  const { config, text, select, provider, blocked } = menu;
  void loadLocation(menu, profile);
  const users = usersOf(config, profile);
  const entries = [];
  if (provider && !blocked) entries.push({ id: 'test', label: text.test, description: provider });
  entries.push({ id: 'refresh', label: text.refresh, hint: text.lookupHint, disclose: true }, { id: 'rename', label: text.rename },
    { id: 'edit', label: text.edit }, { id: 'remove', label: text.remove, tone: 'error' });
  const details = () => [[text.profile, profile], [text.address, address(config, profile)],
    ...piClock(text), ...locationRows(menu, profile), [text.usage, users.join(', ') || text.unused]];
  let focus;
  while (true) {
    focus = await select(text.details, entries, { details, focus, live: true });
    if (!focus) return;
    if (focus === 'test') await testRoute(menu, profile);
    else if (focus === 'refresh') {
      await loadLocation(menu, profile, true);
      requireCurrent(menu);
    } else {
      const next = await changeProfile(menu, profile, focus, users);
      if (next) return next;
    }
  }
}

async function manageProfiles(menu) {
  const { config, text, select } = menu;
  const entries = [{ id: add, label: text.add }];
  for (const id of Object.keys(config.profiles).sort()) {
    const count = usersOf(config, id).length;
    entries.push({ id, label: id, address: address(config, id), description: count ? text.users(count) : text.unused });
  }
  let focus;
  while (true) {
    focus = await select(text.profiles, entries, { focus });
    if (focus === undefined) return;
    const next = await (focus === add ? addProfile(menu) : profileDetails(menu, focus));
    if (next) return next;
  }
}

async function testRoute(menu, profile) {
  const { ctx, text, services, provider, language, select, config } = menu;
  const route = profile ?? binding(config, provider);
  while (true) {
    requireCurrent(menu);
    const rows = [];
    ctx.ui.notify(`${text.probing} — ${provider}`, 'info');
    try {
      const { origin, status, elapsedMs } = await services.probe(provider, ctx, profile);
      const endpoint = safeAuthority(origin, ['http:', 'https:']);
      if (!endpoint || !Number.isInteger(status) || !Number.isFinite(elapsedMs)) throw new Error();
      let outcome = 'reachable';
      if (status === 407) outcome = 'proxyAuth';
      else if (status === 401 || status === 403) outcome = 'auth';
      else if (status >= 400) outcome = 'httpError';
      rows.push([text.status, `${status} · ${text.verdict[outcome]}`, status >= 400 ? 'warning' : 'success'],
        [text.latency, `${Math.round(elapsedMs)} ms`], [text.explanation, text[outcome]], [text.endpoint, endpoint]);
    } catch (error) {
      rows.push([text.status, localizeError(error, language, 'probeFailed'), 'error']);
    }
    requireCurrent(menu);
    const proxy = route !== inherit && route !== 'direct';
    rows.push([text.provider, provider], [text.route, routeLabel(text, route)]);
    const details = () => [...rows, ...piClock(text), ...(proxy ? locationRows(menu, route) : [])];
    const action = await select(text.results, [{ id: 'retry', label: text.retry }, { id: 'back', label: text.back }],
      { details, live: true, result: true });
    if (action !== 'retry') return;
  }
}

async function saveChange(menu, next) {
  const { services, ctx, config, text } = menu;
  if (!next || isDeepStrictEqual(next, config)) return;
  requireCurrent(menu);
  try {
    if (await services.save(next, ctx) === false) return; // Saved, but the model list could not be updated.
  } catch (error) {
    ctx.ui.notify(localizeError(error, menu.language, 'saveFailed'), 'error');
    return;
  }
  ctx.ui.notify(text.saved, 'info');
}

async function perform(menu, action) {
  const { config } = menu;
  switch (action) {
    case 'bind': return pickRoute(menu);
    case 'test': return testRoute(menu);
    case 'profiles': return manageProfiles(menu);
    case 'add': return addProfile(menu);
    case 'followModel': return { ...config, followModel: !config.followModel };
    case 'followProxyTimezone': return { ...config, followProxyTimezone: config.followProxyTimezone === false };
  }
}

export function registerMenu(pi, services, detect = deviceLanguage) {
  const language = detect();
  const text = messages(language);
  const command = {
    description: text.command,
    async handler(_args, ctx) {
      if (!ctx.hasUI) return;
      const select = (title, entries, options) => choose(ctx, text, title, entries, options);
      let provider = ctx.model?.provider, focus;
      while (true) {
        let ids, config;
        try {
          ids = [...new Set(services.providers(ctx))];
          config = structuredClone(services.read());
        } catch (error) {
          ctx.ui.notify(localizeError(error, language, ids ? 'readFailed' : 'unavailable'), 'error');
          return;
        }
        if (!ids.includes(provider)) provider = ids.includes(ctx.model?.provider) ? ctx.model.provider : ids[0];
        const blocked = provider && services.isBlocked?.(provider);
        const menu = { ctx, text, language, services, select, config, ids, provider, blocked };
        try {
          if (!blocked && provider !== ctx.model?.provider) {
            const route = binding(config, provider);
            if (route !== inherit && route !== 'direct') void loadLocation(menu, route);
          }
          focus = await mainMenu(menu, focus);
          if (!focus) return;
          if (focus === 'provider') {
            const selected = await pickProvider(menu);
            if (selected) { provider = selected; focus = 'bind'; }
            continue;
          }
          await saveChange(menu, await perform(menu, focus));
        } catch (error) {
          if (error instanceof ReloadMenu) continue;
          if (!(error instanceof SecureInputUnavailable)) throw error;
          ctx.ui.notify(text.secureInputUnavailable, 'error');
          return;
        }
      }
    },
  };
  pi.registerCommand('proxy', command);
  return command.handler;
}
