import { execFileSync } from 'node:child_process';
import { win32 } from 'node:path';

function preferredDeviceLocale(platform, env, run) {
  const options = { encoding: 'utf8', timeout: 800, maxBuffer: 16_384, windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'], shell: false, killSignal: 'SIGKILL' };
  try {
    if (platform === 'darwin') {
      const output = run('/usr/bin/defaults', ['read', '-g', 'AppleLanguages'], options);
      return /^\s*\(\s*["']?([\w-]+)/.exec(output)?.[1];
    }
    if (platform === 'win32') {
      const powershell = win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const output = run(powershell, ['-NoProfile', '-NonInteractive', '-Command', '(Get-UICulture).Name'], options);
      return output.trim();
    }
  } catch { /* Headless hosts can lack platform preferences or the system utility. */ }
}

export function detectLanguage({ platform = process.platform, env = process.env, run = execFileSync,
  intlLocale = () => Intl.DateTimeFormat().resolvedOptions().locale } = {}) {
  const device = preferredDeviceLocale(platform, env, run);
  const locale = [device, env.LC_ALL, env.LC_MESSAGES, env.LANGUAGE?.split(':')[0], env.LANG]
    .find(value => value?.trim()) ?? intlLocale();
  return /^zh(?:$|[-_.@])/i.test(locale?.trim() ?? '') ? 'zh' : 'en';
}

let cachedLanguage;
export function deviceLanguage() {
  return cachedLanguage ??= detectLanguage();
}

const en = {
  title: 'Proxy manager', command: 'Manage provider proxies', provider: 'Provider', none: 'None available', active: 'Active model',
  move: 'move', select: 'select', back: 'Back', close: 'close',
  providerGroup: 'Provider', proxyGroup: 'Proxies', settings: 'Global settings',
  followNetwork: 'Follow active model network', followZone: 'Follow proxy time zone', on: '[ On ]', off: '[ Off ]',
  zoneHint: 'Look up the active proxy via ipwho.is and set the Pi process time zone.',
  chooseProvider: 'Select provider', bind: 'Switch proxy', test: 'Test connection', testHint: 'Connectivity and latency',
  switchHint: 'Use a proxy, connect directly or inherit', providerHint: 'View and edit provider routes',
  inherit: 'Inherit (Pi default)', direct: 'Direct (bypass proxy)', route: 'Route', address: 'Address',
  transport: 'Transport', codexAuto: 'Automatic (WebSocket / SSE)', codexSse: 'SSE',
  profiles: 'My proxies', add: 'Add proxy', addUse: 'Add and use a new proxy', edit: 'Edit proxy address',
  addHint: 'Save a reusable profile', remove: 'Delete proxy', rename: 'Rename proxy', newName: 'New proxy name',
  details: 'Proxy details', profile: 'Proxy', usage: 'Used by', unused: 'Not in use',
  count: n => `${n} saved`, users: n => `${n} provider${n === 1 ? '' : 's'}`,
  piZone: 'Pi time zone', piTime: 'Pi time', proxyZone: 'Proxy time zone', proxyTime: 'Proxy time',
  location: 'Location', refresh: 'Refresh location',
  lookupHint: 'Contact ipwho.is using this proxy.', loading: 'Looking up location…', failedLocation: 'Lookup failed',
  limitedLocation: '429 · Rate limited. Try again later.', deniedLocation: '403 · Lookup denied. You can refresh manually.',
  offline: 'Offline · automatic lookup paused.',
  fallback: 'Lookup failed · proxy time zone unavailable', idle: 'Not checked', zoneOff: 'Automatic lookup off',
  retry: 'Test again', results: 'Connection test', endpoint: 'Endpoint', latency: 'Latency', status: 'Result',
  name: 'New profile name', invalidName: 'Use a short label such as “office” (1–80 characters). URLs and reserved names are invalid.',
  secureInputUnavailable: 'Open /proxy in the Pi terminal to enter this value securely.',
  availabilityFailed: 'Could not update the available model list. Check the provider and refresh with /model.',
  oauthIssuer: 'The stored OAuth credential belongs to a different issuer. Sign out and sign in again with the intended provider.',
  staleConfig: 'Provider settings and model catalog are out of sync. Check models.json, refresh with /model, then run /reload.',
  staleModel: 'The model or its endpoint changed. Select the current model again with /model before retrying.',
  blockedRoute: 'Requests blocked: the provider is unavailable or its protocol or route could not be verified. Check the provider and run /reload, or select Inherit to remove the binding.',
  duplicate: 'A profile with that name already exists.',
  source: 'Proxy source', enter: 'Paste proxy URL', env: 'Choose environment variable',
  variable: 'Environment variable holding the full proxy URL', custom: 'Enter another variable name',
  enterVariable: 'Environment variable name', invalidVar: 'Use a variable name such as MY_PROXY.',
  proxyPrompt: 'Paste the full proxy URL. Credentials are saved locally in plain text.',
  invalidUrl: 'Enter an HTTP, HTTPS, SOCKS5 or SOCKS5H proxy address (host and optional port), or a reference such as $MY_PROXY.',
  affected: providers => `Changing this profile changes the route for ${providers}. Continue?`,
  unbindBeforeRename: providers => `Unbind this profile from blocked providers before renaming it. Select Inherit for ${providers}.`,
  inUse: providers => `Unbind this profile before removing it. Used by ${providers}.`,
  confirmRemove: name => `Remove the shared profile “${name}”?`,
  saved: 'Proxy settings saved.', stale: 'Settings changed while the menu was open. Review the current settings and retry.',
  diskChanged: 'Another session changed the proxy settings. Run /reload to read the current settings.',
  readFailed: 'Could not read proxy settings.', saveFailed: 'Could not apply and save proxy settings.',
  unavailable: 'Could not list supported providers.', probing: 'Testing route', probeFailed: 'Route test failed before an HTTP response was available.',
  explanation: 'Details',
  verdict: { reachable: 'Reachable', auth: 'Access denied', proxyAuth: 'Proxy auth required', httpError: 'HTTP error' },
  reachable: 'Route reachable.', auth: 'Route reachable. The endpoint requires authentication or denied access.',
  proxyAuth: 'The proxy requires authentication. Endpoint connectivity is unverified.',
  httpError: 'Route reachable. The endpoint returned an HTTP error.',
  invalidConfig: 'Proxy configuration is invalid.', envMissing: 'The proxy environment variable is unset or empty.',
  unsupported: 'This provider does not support managed routes.', timeout: 'Route test timed out.',
  network: 'Could not connect. Check the route, endpoint and proxy settings.',
  configIO: 'Could not access the proxy settings file.', unknownProfile: 'The selected profile does not exist.',
  noEndpoint: 'No HTTP endpoint is available for this provider.', failed: 'Proxy operation failed.',
};

const zh = {
  title: '代理管理', command: '管理服务商代理', provider: '服务商', none: '无可用服务商', active: '当前模型',
  move: '移动', select: '选择', back: '返回', close: '关闭',
  providerGroup: '服务商管理', proxyGroup: '代理配置', settings: '全局设置',
  followNetwork: '网络跟随当前模型', followZone: '时区跟随代理所在地', on: '[ 开启 ]', off: '[ 关闭 ]',
  zoneHint: '通过当前模型的代理向 ipwho.is 查询所在地，调整 Pi 进程时区。',
  chooseProvider: '选择服务商', bind: '切换代理', test: '测试连接', testHint: '检查连通性和延迟',
  switchHint: '选择代理、直连或继承默认设置', providerHint: '查看和修改各服务商的路由',
  inherit: '继承（Pi 默认设置）', direct: '直连（绕过代理）', route: '路由', address: '代理地址',
  transport: '传输方式', codexAuto: '自动（WebSocket / SSE）', codexSse: 'SSE',
  profiles: '我的代理', add: '添加代理', addUse: '添加并使用新代理', edit: '修改代理地址',
  addHint: '创建可共享的代理配置', remove: '删除代理', rename: '修改名称', newName: '新的代理名称',
  details: '代理详情', profile: '使用代理', usage: '使用服务商', unused: '未使用',
  count: n => `已保存 ${n} 个代理`, users: n => `${n} 个服务商使用`,
  piZone: 'Pi 时区', piTime: 'Pi 时间', proxyZone: '代理时区', proxyTime: '代理当地时间',
  location: '所在地', refresh: '刷新所在地信息',
  lookupHint: '通过此代理向 ipwho.is 查询出口所在地。', loading: '正在查询所在地…', failedLocation: '查询失败',
  limitedLocation: '429 · 查询受限，请稍后重试。', deniedLocation: '403 · 查询被拒绝，可手动刷新。',
  offline: '离线模式下暂停自动查询。',
  fallback: '查询失败 · 无法获取代理时区', idle: '尚未查询', zoneOff: '自动查询已关闭',
  retry: '重新测试', results: '连接测试', endpoint: '目标地址', latency: '请求延迟', status: '测试结果',
  name: '新配置名称', invalidName: '请输入 1 到 80 个字符的简称，例如“办公室”。名称不能包含网址，也不能使用保留名称。',
  secureInputUnavailable: '请在 Pi 终端打开 /proxy，以遮蔽方式输入。',
  availabilityFailed: '未能更新可用模型列表。请检查服务商并使用 /model 刷新。',
  oauthIssuer: '已保存的 OAuth 凭据来自其他签发方，请退出登录，再登录正确的服务商。',
  staleConfig: '服务商配置与模型目录不一致。请检查 models.json，用 /model 刷新目录后执行 /reload。',
  staleModel: '模型或端点已变更，请使用 /model 重新选择当前模型后再试。',
  blockedRoute: '服务商不可用，或无法确认协议和路由，请求已拦截。请检查服务商配置后执行 /reload，或选择“继承”解除绑定。',
  duplicate: '同名配置已存在。',
  source: '代理地址来源', enter: '粘贴代理地址', env: '选择环境变量',
  variable: '选择保存完整代理地址的环境变量', custom: '输入其他变量名',
  enterVariable: '环境变量名称', invalidVar: '请输入有效的变量名，例如 MY_PROXY。',
  proxyPrompt: '粘贴完整代理地址。内含的用户名和密码将以明文保存在本机。',
  invalidUrl: '请输入 HTTP、HTTPS、SOCKS5 或 SOCKS5H 代理地址（主机和可选端口），或输入 $MY_PROXY 这样的环境变量引用。',
  affected: providers => `修改此配置将更改以下服务商的路由：${providers}。是否继续？`,
  unbindBeforeRename: providers => `请先为已拦截的服务商 ${providers} 选择“继承”解除绑定，再修改代理名称。`,
  inUse: providers => `请先解除绑定再删除此配置。使用中的服务商：${providers}。`,
  confirmRemove: name => `删除共享配置“${name}”？`,
  saved: '代理设置已保存。', stale: '操作期间设置已发生变化，请检查当前设置后重试。',
  diskChanged: '其他会话更改了代理设置，请运行 /reload 重新读取设置。',
  readFailed: '无法读取代理设置。', saveFailed: '无法应用并保存代理设置。',
  unavailable: '无法获取支持的服务商。', probing: '正在测试路由', probeFailed: '路由测试失败，未收到 HTTP 响应。',
  explanation: '说明',
  verdict: { reachable: '路由可达', auth: '访问被拒绝', proxyAuth: '代理要求身份验证', httpError: 'HTTP 错误' },
  reachable: '路由可达。', auth: '路由可达。目标服务要求身份验证或拒绝访问。',
  proxyAuth: '代理要求身份验证，尚未确认目标服务是否可达。',
  httpError: '路由可达。目标服务返回了 HTTP 错误。',
  invalidConfig: '代理配置无效。', envMissing: '代理环境变量未设置或为空。',
  unsupported: '此服务商不支持指定路由。', timeout: '路由测试超时。',
  network: '连接失败。请检查路由、目标服务和代理设置。',
  configIO: '无法访问代理配置文件。', unknownProfile: '所选配置不存在。',
  noEndpoint: '此服务商没有可用的 HTTP 测试地址。', failed: '代理操作失败。',
};

export function messages(language = deviceLanguage()) {
  return language === 'zh' ? zh : en;
}

// Only translate known codes. Exceptions and unknown codes can contain proxy credentials.
const errorKeys = new Map(Object.entries({
  CONFIG_INVALID: 'invalidConfig', CONFIG_IO: 'configIO', CONFIG_CHANGED: 'diskChanged', INVALID_NAME: 'invalidName',
  INVALID_URL: 'invalidUrl', UNKNOWN_PROVIDER: 'unsupported',
  UNKNOWN_PROFILE: 'unknownProfile', ENV_MISSING: 'envMissing', PROBE_FAILED: 'network',
  PROBE_TIMEOUT: 'timeout', NO_ENDPOINT: 'noEndpoint', STALE_BINDING: 'blockedRoute', STALE_MODEL: 'staleModel',
  STALE_CONFIG: 'staleConfig', OAUTH_ISSUER: 'oauthIssuer', AVAILABILITY_FAILED: 'availabilityFailed',
}));

export function localizeError(error, language = deviceLanguage(), fallback = 'failed') {
  return messages(language)[errorKeys.get(error?.code) ?? fallback];
}
