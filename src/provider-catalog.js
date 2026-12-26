import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as compat from '@earendil-works/pi-ai/compat';
import { parseModelsJson } from './models-config.js';

const nativeIds = new Set(['openai-codex', 'anthropic', 'openai', 'google', 'google-ai-ultra', 'deepseek', 'openrouter', 'typesafe']);
const compatibleChatApis = new Set([
  'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai',
]);

// Earlier Pi versions interpret every models.json entry as chat, even if it has a type.
const typedModels = typeof compat.getClassifierApiProvider === 'function';
const classifierApis = new Set([
  'typesafe-system-one', 'cloudflare-workers-ai-system-one', 'openai-decisions', 'llama-cpp-classify', 'pi-decision',
]);
const imageApis = new Set(['openrouter-images', 'openrouter-chat-images', 'pi-image']);
const isChat = model => (model?.type ?? 'chat') === 'chat';

function supportsTypedApi(type, api) {
  if (type === 'classifier') return classifierApis.has(api);
  if (type === 'image') return imageApis.has(api);
  return false;
}

export function acceptsProtocol(entry, model) {
  return isChat(model) ? entry.chatApis.has(model.api) : supportsTypedApi(model.type, model.api);
}

// Mirror Pi's ordered upserts. Chat can inherit another chat model's API;
// classifiers and images can only inherit from the same type and ID. Validate
// the resulting catalog, not intermediate definitions that were replaced.
function effectiveChatApis(definition, native) {
  const chat = new Map();
  const operations = new Map([['classifier', new Map()], ['image', new Map()]]);
  for (const model of native?.getAllModels?.() ?? native?.getModels() ?? []) {
    const group = isChat(model) ? chat : operations.get(model.type);
    group?.set(model.id, model.api);
  }
  function defaultChatApi() {
    const apis = new Set(chat.values());
    return apis.has('openai-completions') ? 'openai-completions' : apis.values().next().value;
  }
  for (const model of definition.models) {
    if (!model) return;
    if (isChat(model)) {
      chat.set(model.id, model.api ?? definition.api ?? chat.get(model.id) ?? defaultChatApi());
    } else {
      const group = operations.get(model.type);
      if (!typedModels || !group) return;
      group.set(model.id, model.api ?? group.get(model.id));
    }
  }
  for (const [type, group] of operations) {
    for (const api of group.values()) if (!supportsTypedApi(type, api)) return;
  }
  return new Set(chat.values());
}

export function supportedCatalog(agentDir, builtins) {
  const entries = new Map();
  for (const native of builtins) {
    if (!nativeIds.has(native.id)) continue;
    const chatApis = new Set([...(native.chatApis ?? []), ...native.getModels().map(m => m.api)]);
    entries.set(native.id, { native, chatApis });
  }
  let modelsFile;
  try { modelsFile = parseModelsJson(readFileSync(join(agentDir, 'models.json'), 'utf8')); }
  catch { return entries; } // Pi itself reports models.json errors.
  const builtinIds = new Set(builtins.map(p => p.id));
  for (const [id, definition] of Object.entries(modelsFile?.providers ?? {})) {
    // oauth: "radius" replaces the implementation even for a built-in ID.
    if (definition?.oauth) {
      entries.delete(id);
      continue;
    }
    if (!Array.isArray(definition?.models) || !definition.models.length) continue;
    const entry = entries.get(id);
    const chatApis = effectiveChatApis(definition, entry?.native);
    if (!chatApis) {
      entries.delete(id);
      continue;
    }
    if (entry) {
      if ([...chatApis].some(api => !entry.chatApis.has(api))) entries.delete(id);
    } else if (!builtinIds.has(id) && chatApis.size <= 1) {
      const [api] = chatApis;
      if (!chatApis.size || compatibleChatApis.has(api)) entries.set(id, { chatApis });
    }
  }
  return entries;
}
