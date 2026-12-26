# pi-provider-proxy

[English](#english) · [更新记录](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md)

为 Pi 的每个模型服务商分别配置 HTTP、HTTPS 或 SOCKS5 代理。例如，让 ChatGPT 订阅账号走 SOCKS5，同时让本地 Ollama 直连。`/proxy` 菜单会跟随设备语言显示中文或英文。

## 环境要求

- Node.js 22.19.0 或更高版本。
- Pi `^1.7.0`，已在 Pi 1.7.0、1.10.0、1.11.0 和 1.12.0 上验证。要在 `models.json` 中声明分类或图片模型，请使用 Pi 1.11.0 或更高版本。

## 安装与升级

从 npm 安装：

```sh
pi install npm:@zllf/pi-provider-proxy
```

升级已安装的扩展：

```sh
pi update npm:@zllf/pi-provider-proxy
```

也可以固定到 GitHub 发布标签，例如 0.5.0 版本：

```sh
pi install git:github.com/Zllf/pi-provider-proxy@v0.5.0
```

安装或升级后，在已打开的 Pi 会话中执行 `/reload`，再输入 `/proxy`。

## 使用 `/proxy` 配置

1. 打开「选择服务商」查看各服务商的路由。`✓` 表示正在配置的服务商，「当前模型」标记实际会话使用的服务商。选择配置对象会保留当前模型。
2. 在「切换代理」中选择「添加并使用新代理」，输入简称，再粘贴完整代理地址或选择保存地址的环境变量。也可以选择已有路由。
   - **继承（Pi 默认设置）**：不为该服务商绑定路由，沿用 Pi 原有网络行为。
   - **直连（绕过代理）**：绕过 Pi 的环境代理设置，直接连接目标。
   - **某个共享代理配置**：通过该配置连接目标。
3. 修改从下一次请求生效；已经开始的回答继续使用原路由直至结束。
4. 使用「测试连接」向服务商端点发送 `HEAD` 请求；仅包含分类或图片模型的服务商也可以测试。测试只请求一个端点，按当前模型、首个聊天模型、首个分类模型、首个图片模型的顺序选取。结果页会显示延迟、状态码，支持重新测试。`401` 或 `403` 表示已收到目标站点响应。`407` 表示代理要求认证，尚未验证目标站点。

用 ↑↓ 或 j/k 移动，Enter 选择，Esc 逐级返回。空间不足时用 PgUp / PgDn 翻阅测试结果。菜单打开期间若共享配置变化，测试会提示重新选择，防止用旧名称展示新路由的结果。

主菜单「添加代理」仅保存配置。「我的代理」可查看绑定、重命名、修改地址或删除。重命名同步更新所有绑定。如果有服务商因协议变更而被拦截，请先为该服务商选择「继承」解除绑定。详情页可通过该代理测试所选服务商，测试期间保留原绑定。

共享配置可以被多个服务商复用。正在使用的配置必须先解除绑定才能删除。若另一个 Pi 进程修改了配置，当前会话会要求执行 `/reload`，避免覆盖其他进程的修改。共享同一个 `ModelRuntime` 的会话共用配置，在任一会话执行 `/reload` 即可刷新；已开始的请求继续使用原路由。

如果 `~/.pi/agent/provider-proxy.json` 存在但无法读取或校验失败，扩展会临时拦截**所有模型请求**。修复文件后执行 `/reload` 即可恢复。

## 代理协议

代理地址只包含协议、可选凭据、主机和可选端口；除末尾可选的 `/` 外，不接受路径、查询参数或片段。

| 协议 | 行为 |
| --- | --- |
| `http://host:port` | 通过 HTTP 代理的 `CONNECT` 隧道访问目标。 |
| `https://host:port` | 先使用 TLS 连接代理，再建立 `CONNECT` 隧道。 |
| `socks5://host:port` | 使用 SOCKS5；目标域名在本机解析。 |
| `socks5h://host:port` | 使用 SOCKS5；目标域名交给代理解析。 |

HTTPS 代理和 HTTPS 目标均验证 TLS 证书。显式选择的代理不会应用 `NO_PROXY`；「直连」则会绕过环境代理。带用户名或密码的地址示例：

```text
socks5h://user:password@127.0.0.1:1080
```

URL 用户信息中的特殊字符应按 URL 规则编码，例如将密码中的 `@` 写成 `%40`。

## 支持的 Provider

### Pi 内置 Provider

- `openai-codex`
- `openai`
- `anthropic`
- `google`
- `google-ai-ultra`（Pi Google AI Ultra OAuth 订阅）
- `deepseek`
- `openrouter`
- `typesafe`（仅内置分类模型，在包含该内置服务商的 Pi 版本中可用）

`google-ai-ultra` 需要 Pi 1.11.0 或更高版本，并复用 Pi `/login` 保存的订阅凭据。

在 Pi 1.11.0 及以上版本中，也可以在 `models.json` 里为这些内置 Provider 补充或覆盖下列分类和图片模型。聊天模型仍须使用该内置 Provider 原本支持的聊天协议。

### `models.json` 自定义 Provider

自定义 Provider 不能定义自己的 `oauth`。即使复用内置 Provider 的 ID，也不能用 `oauth: "radius"` 等配置替换其认证实现；无法确认 OAuth 来源时，扩展会拦截该绑定，不会按 ID 调用内置登录或续期服务。移除 Radius 后，内置绑定会拒绝带 `gateway` 的旧 OAuth 访问和刷新令牌，应退出并重新登录正确的服务商。

如果包含聊天模型（省略 `type` 或设为 `"chat"`），所有聊天模型最终只能使用以下四种协议中的同一种：

- `openai-completions`
- `openai-responses`
- `anthropic-messages`
- `google-generative-ai`

从 Pi 1.11.0 起，自定义 Provider 可以只配置分类或图片模型，也可以混合使用聊天、分类和图片模型。旧版 Pi 会忽略 `type`，把所有条目当作聊天模型。

- 同一 Provider 的所有模型共用一个代理绑定。不同类型的模型可以使用相同的 `id`。
- Provider 顶层的 `api` 只作用于聊天模型。如果条目和 Provider 都省略 `api`，Pi 可从已有聊天模型继承协议。
- `classifier` 和 `image` 只能从同类型、同 `id` 的内置模型或前面声明的条目继承 `api`。同类型、同 `id` 重复声明时，按合并后生效的协议检查。
- `classifier` 条目必须填写 `contextWindow`。
- 需要按模型单独设置请求头等字段时，按类型分别使用 `modelOverrides`（聊天）、`classifierModelOverrides`（分类）和 `imageModelOverrides`（图片），避免同 `id` 不同类型互相影响。

受支持的 `classifier` 协议：

- `typesafe-system-one`
- `cloudflare-workers-ai-system-one`
- `openai-decisions`
- `llama-cpp-classify`
- `pi-decision`

受支持的 `image` 协议：

- `openrouter-images`
- `openrouter-chat-images`
- `pi-image`

Pi 1.11.0 及以上版本的 `models.json` 示例（混合类型与纯图片 Provider）：

```json
{
  "providers": {
    "gateway": {
      "baseUrl": "https://gateway.example/v1",
      "api": "openai-completions",
      "apiKey": "$GATEWAY_API_KEY",
      "models": [
        { "id": "default" },
        { "id": "default", "type": "classifier", "api": "pi-decision", "contextWindow": 32768 },
        { "id": "default", "type": "image", "api": "pi-image" }
      ],
      "modelOverrides": { "default": { "headers": { "x-kind": "chat" } } },
      "classifierModelOverrides": { "default": { "headers": { "x-kind": "classifier" } } },
      "imageModelOverrides": { "default": { "headers": { "x-kind": "image" } } }
    },
    "image-only": {
      "baseUrl": "https://images.example/v1",
      "apiKey": "$IMAGES_API_KEY",
      "models": [
        { "id": "poster", "type": "image", "api": "pi-image" }
      ]
    }
  }
}
```

用 `/model` 刷新目录后，新增的受支持分类和图片模型沿用已有绑定。已删除的模型、密钥和请求头不再生效，即使其他扩展复制了原生 Provider 并改名。委托给旧实例的请求在 `/reload` 后仍遵循当前绑定或「继承」设置。若无法确认第三方扩展的路由，请求会被拦截。

- 修改地址后，先用 `/model` 刷新目录，再执行 `/reload`。当前聊天模型的 ID 和协议不变时，扩展会尝试切换到新地址；若仍提示模型已变更，请用 `/model` 重新选择。旧会话模型不能访问新端点凭据，SDK 调用方应重新获取模型对象。
- 新增或更改聊天协议后，请执行 `/reload` 重新校验；在此之前，新协议的请求会被拦截。
- 如果已绑定的 Provider 尚未加载、Pi 配置合并失败，或定向刷新后配置与目录不同步，只拦截受影响的 Provider，不会回落到内置地址，也不会混用请求头。修复配置后，依次执行 `/model` 和 `/reload`。
- 协议不受支持时，请恢复原协议并执行 `/reload`，或在 `/proxy` 中选择「继承」解除绑定。解绑后不再限制协议，但仍会检查旧模型的端点。
- 启动、修复配置或解绑时，扩展会单独更新受影响的 Provider。若提示可用列表更新失败，请检查该 Provider 并用 `/model` 刷新。

### ChatGPT 订阅 / Codex

选择 `openai-codex` 可复用 Pi `/login` 保存的订阅凭据。绑定路由后：

- 未开启网络跟随时，Codex 使用 SSE。
- 开启「网络跟随当前模型」后，若请求开始时进程默认路由与 Codex 的绑定一致，Codex 优先使用 WebSocket，并在需要时回退到 SSE。即使子会话在握手前切换了路由，握手和回退请求仍走原绑定。若请求开始时默认网络正跟随其他路由，Codex 使用 SSE。
- Pi 进程内的登录换票和令牌续期也走该 Provider 的路由。
- 系统浏览器中的授权页面仍使用浏览器自己的网络设置。

对于支持 OAuth 的其他内置 Provider，绑定路由同样应用于 Pi 进程内的登录和令牌续期。

### Google AI Ultra 订阅

选择 `google-ai-ultra` 可复用 Pi `/login` 保存的 Google AI Ultra 订阅凭据。模型请求、OAuth 授权码交换和令牌续期均使用该 Provider 的绑定路由；浏览器中的 Google 授权页面仍使用浏览器自己的网络设置。

## 时区跟随代理所在地

**默认开启，已有配置升级后也生效。** 当前模型绑定代理时，扩展会通过该代理向 `https://ipwho.is/` 发起 HTTPS 请求。服务会看到代理出口 IP。查询请求不携带模型凭据或会话内容。查看其他服务商或代理详情时也会按需查询该代理的所在地。要在首次启动前关闭自动查询，可在 `~/.pi/agent/provider-proxy.json` 顶层设置 `"followProxyTimezone": false`。关闭后仍可在代理详情中手动刷新所在地。

- `pi --offline` 或设置 `PI_OFFLINE=1`、`true`、`yes` 时暂停自动查询，保留手动刷新。此时手动查询只更新代理信息，Pi 保持原时区。
- 面板分别显示 Pi 实际时区、当前时间和代理出口的估计所在地、时区及当地时间。单次查询限时 3 秒，成功结果在内存缓存 6 小时。动态出口变化后可选择「刷新所在地信息」。
- 网络故障后从 1 分钟开始逐次延长重试间隔，最长 1 小时。所在地服务返回 403 后暂停自动重试，可手动刷新。返回 429 后自动和手动查询都要等待 `Retry-After` 指定的时间。未给出有效等待时间时默认等待 24 小时。
- 「时区跟随代理所在地」独立于网络跟随。Pi 进程的 `TZ` 跟随活跃模型的代理。切换到直连或继承、关闭开关、查询失败或最后一个会话退出时恢复原值。
- 同一进程的会话共用时区，新建子进程通常会继承。其他代理详情中的当地时间仅供查看。系统时区、外部浏览器、UTC 时间戳和已缓存的时间格式化对象不受影响。服务端如何展示登录时间由服务端决定。

## Pi 网络跟随当前模型

该开关**默认关闭**。关闭时，Provider 绑定用于模型请求以及上述 Codex 登录和续期，但不会改变其他同进程请求的默认网络路径。如果希望额度查询、自动命名等扩展请求也使用当前模型的出口，可在 `/proxy` 中开启「网络跟随当前模型」。

开启后，以下使用进程默认网络设置的请求会跟随当前 Provider 的路由：

- 默认 `fetch`，包括在开启前已保存的 `fetch` 引用；
- Undici 的默认请求与 WebSocket；
- Node.js `http` / `https` 默认客户端。

切换模型或更改绑定时，新请求使用新出口。当前 Provider 选择「继承」或关闭开关后，恢复 Pi 原有网络设置。

主会话和子会话共享同一个 `ModelRuntime` 时，进程默认网络跟随最近启动、选模或发起对话的会话。该会话退出后，恢复到上一个仍在运行的会话。

以下流量不被改写：

- 回环地址（如 `localhost`、`127.0.0.1` 和 `::1`），它们继续使用原有连接方式，适用于本地 Ollama 和 OAuth 回调；
- 显式指定 dispatcher、agent 或代理的客户端；
- `git`、`npm`、`curl` 等独立子进程；
- 系统浏览器。

> 回环地址豁免只适用于“网络跟随”接管的会话请求。Provider 自身的模型请求仍严格使用该 Provider 选择的路由；这也包括支持的图片生成、分类和 deferred 请求。本地服务需要直连时，请为其选择「直连」。

## 密码与环境变量

可以直接在代理 URL 中输入用户名和密码。输入框只显示星号，但**完整 URL 会以明文保存**在：

```text
~/.pi/agent/provider-proxy.json
```

在 macOS 和 Linux 上，扩展以 `0600` 权限写入配置文件。不要把该文件提交到仓库、粘贴到 issue 或发送给他人。

也可以保存 `$NAME` 形式的环境变量引用，而不是直接保存 URL：

```sh
export MY_PROXY='socks5h://user:password@proxy.example:1080'
```

然后在「添加配置」中选择环境变量来源，并选择或输入 `MY_PROXY`。配置文件中只保存 `$MY_PROXY`。环境变量必须存在于 Pi 进程的环境中，其值必须是完整的受支持代理 URL；变量未设置或为空时，使用该路由的请求会报错。请在定义了该变量的环境中启动 Pi；在另一个 shell 中修改导出值不会更新已经运行的 Pi 进程，需要从更新后的环境重启 Pi。

环境变量并非加密存储：进程环境、shell 历史和启动脚本也可能暴露秘密。请按本机的安全实践管理它们。

## 连接行为

- 扩展管理的直连和代理请求默认使用 HTTP/1.1，与 Pi 一致。模型请求和到 HTTPS 代理的连接只协商 HTTP/1.1。选择「继承」时保留 Pi 原有网络行为。
- 开启「网络跟随当前模型」后，如果调用方使用 Node.js 原生 `https` 客户端并显式设置了 `ALPNProtocols`，扩展会保留该设置，用于与目标站点协商协议。
- 共享同一个 `ModelRuntime` 的 Pi 会话共用每个 Provider 的代理注册和连接池。子会话退出不会关闭其他会话仍在使用的路由。每个目标站点最多并发使用 4 条连接，空闲连接最长保留 90 秒，实际时长取决于上游。
- 更换路由后，新请求使用新连接；已开始的流继续使用旧连接，结束后旧连接会被关闭。
- SOCKS5 建连时限为 20 秒，调用方可以设置更短的请求期限。
- 扩展接管的连接在请求发出前遇到重置时，会在同一路由上最多补试 3 次；补试须在首次建连后的 5 秒内启动。请求已经发出后不会因响应重置而自动重放。

## 本地开发与测试

```sh
npm ci
npm test
pi -e .
```

`npm ci` 会按开发依赖安装 Pi 1.12.0（peer 兼容范围为 `^1.7.0`）。`pi -e .` 从当前目录加载扩展，无需先构建。修改后在 Pi 中执行 `/reload`。

测试使用 Node.js 内置测试运行器和本地夹具服务器，覆盖配置、菜单、代理传输、连接池、OAuth、网络跟随、Provider 注册、分类/图片模型路由以及 Pi CLI/TUI 集成。运行单个测试文件：

```sh
node --test test/config.test.js
```

旧版 Pi 会跳过依赖 `models.json` 类型声明的用例，仍会测试内置 `typesafe` 分类模型。部分 TUI 测试需要 Python 3 和 POSIX PTY，在不支持的平台上会跳过。测试不需要真实 Provider 账号或外部代理。贡献代码前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## English

[中文](#pi-provider-proxy) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

Configure separate HTTP, HTTPS, or SOCKS5 routes for each Pi model provider. For example, send a ChatGPT subscription through SOCKS5 while keeping local Ollama direct. The `/proxy` menu follows the device language and supports English and Chinese.

### Requirements

- Node.js 22.19.0 or newer.
- Pi `^1.7.0`, tested with Pi 1.7.0, 1.10.0, 1.11.0, and 1.12.0. Declaring classifier or image models in `models.json` requires Pi 1.11.0 or newer.

### Install and upgrade

Install from npm:

```sh
pi install npm:@zllf/pi-provider-proxy
```

Upgrade an existing installation:

```sh
pi update npm:@zllf/pi-provider-proxy
```

You can also pin a GitHub release tag, for example version 0.5.0:

```sh
pi install git:github.com/Zllf/pi-provider-proxy@v0.5.0
```

After installing or upgrading, run `/reload` in an open Pi session, then enter `/proxy`.

### Configure with `/proxy`

1. Open **Select provider** to see each route. `✓` marks the provider being edited. **Active model** identifies the provider in use. Selecting a provider here keeps the active model unchanged.
2. Open **Switch proxy** → **Add and use a new proxy**. Enter a name, then paste the complete proxy URL or select an environment variable. You can also select an existing route.
   - **Inherit (Pi default)**: remove the provider binding and keep Pi's existing network behavior.
   - **Direct (bypass proxy)**: connect directly, bypassing Pi's environment proxy settings.
   - **A shared profile**: connect through that proxy profile.
3. Changes apply to the next request. Responses already in progress keep their original route until they finish.
4. Use **Test connection** to send a `HEAD` request to the provider endpoint; providers with only classifier or image models are supported too. Each test probes one endpoint, chosen in order from the active model, first chat model, first classifier model, or first image model. The results show latency and HTTP status and let you retry. `401` or `403` means the target responded. `407` means the proxy requires authentication and target connectivity remains unverified.

Use ↑↓ or j/k to move, Enter to select and Esc to go back one level. Use PgUp / PgDn to page through test results on short terminals. If shared settings change, the menu asks you to reselect the route before testing again.

**Add proxy** saves a profile without binding it. **My proxies** shows usage and lets you rename, edit or delete profiles. Renaming updates every binding. If a protocol change has blocked a provider, select **Inherit** for that provider before renaming its profile. Testing a profile against the selected provider leaves its existing binding in place.

A shared profile can serve multiple providers. Unbind a profile before deleting it. If another Pi process changes the settings, the current session asks you to run `/reload` rather than overwriting those changes. Sessions sharing a `ModelRuntime` share their settings. Running `/reload` in any of them refreshes the settings for all of them without rerouting requests already in progress.

If `~/.pi/agent/provider-proxy.json` exists but cannot be read or fails validation, the extension temporarily blocks **all model requests** until you fix the file and run `/reload`.

### Proxy protocols

Proxy URLs contain a scheme, optional credentials, a host, and an optional port. Paths other than an optional trailing `/`, query strings, and fragments are not accepted.

| Scheme | Behavior |
| --- | --- |
| `http://host:port` | Reach the target through an HTTP proxy `CONNECT` tunnel. |
| `https://host:port` | Establish TLS to the proxy, then create a `CONNECT` tunnel. |
| `socks5://host:port` | Use SOCKS5 and resolve target hostnames locally. |
| `socks5h://host:port` | Use SOCKS5 and let the proxy resolve target hostnames. |

TLS certificates are verified for both HTTPS proxies and HTTPS targets. Explicit proxy routes do not apply `NO_PROXY`; **Direct** bypasses environment proxies. A URL with credentials looks like:

```text
socks5h://user:password@127.0.0.1:1080
```

Percent-encode special characters in URL user information; for example, encode `@` in a password as `%40`.

### Supported providers

#### Built-in Pi providers

- `openai-codex`
- `openai`
- `anthropic`
- `google`
- `google-ai-ultra` (Pi Google AI Ultra OAuth subscription)
- `deepseek`
- `openrouter`
- `typesafe` (built-in classifier provider, available on Pi versions that include it)

`google-ai-ultra` requires Pi 1.11.0 or newer and reuses the subscription credentials saved by Pi `/login`.

On Pi 1.11.0 and newer, you can also overlay supported `classifier` and `image` models onto these built-in providers in `models.json`; any chat entries must stay on chat protocols already supported by that built-in provider.

#### Custom providers in `models.json`

Custom providers cannot define their own `oauth`. Reusing a built-in provider ID does not allow replacing its authentication with `oauth: "radius"` or another custom implementation; if the OAuth issuer cannot be verified, the extension blocks the binding rather than invoking the built-in login or refresh service by ID. After removing Radius, built-in bindings reject stored OAuth access and refresh tokens with a `gateway` field; sign out and sign in again with the intended provider.

If a custom provider includes chat models (`type` omitted or `"chat"`), all of its effective chat models must use one shared protocol from this list:

- `openai-completions`
- `openai-responses`
- `anthropic-messages`
- `google-generative-ai`

Starting with Pi 1.11.0, a custom provider can serve only classifier or image models, or mix them with chat models. Earlier Pi versions ignore `type` and treat every entry as a chat model.

- All models under a provider share its proxy binding. Models of different types can use the same `id`.
- A provider-level `api` applies to chat models only. If both the entry and the provider omit `api`, Pi can inherit it from an existing chat model.
- A `classifier` or `image` can only inherit `api` from a built-in model or an earlier entry with the same type and ID. For repeated definitions of the same type and ID, the extension checks the final effective API.
- Every `classifier` entry must set `contextWindow`.
- To override per-model fields such as headers without colliding across types that share an `id`, use `modelOverrides` (chat), `classifierModelOverrides` (classifier), and `imageModelOverrides` (image).

Supported `classifier` protocols:

- `typesafe-system-one`
- `cloudflare-workers-ai-system-one`
- `openai-decisions`
- `llama-cpp-classify`
- `pi-decision`

Supported `image` protocols:

- `openrouter-images`
- `openrouter-chat-images`
- `pi-image`

Example `models.json` for Pi 1.11.0+ (a mixed provider and an image-only provider):

```json
{
  "providers": {
    "gateway": {
      "baseUrl": "https://gateway.example/v1",
      "api": "openai-completions",
      "apiKey": "$GATEWAY_API_KEY",
      "models": [
        { "id": "default" },
        { "id": "default", "type": "classifier", "api": "pi-decision", "contextWindow": 32768 },
        { "id": "default", "type": "image", "api": "pi-image" }
      ],
      "modelOverrides": { "default": { "headers": { "x-kind": "chat" } } },
      "classifierModelOverrides": { "default": { "headers": { "x-kind": "classifier" } } },
      "imageModelOverrides": { "default": { "headers": { "x-kind": "image" } } }
    },
    "image-only": {
      "baseUrl": "https://images.example/v1",
      "apiKey": "$IMAGES_API_KEY",
      "models": [
        { "id": "poster", "type": "image", "api": "pi-image" }
      ]
    }
  }
}
```

After a `/model` refresh, new supported classifier and image models use the existing binding. Removed models, keys, and headers no longer apply, even if another extension copies and renames a native provider. Calls delegated to a previous instance still use the current binding or **Inherit** after `/reload`. Requests are blocked if the extension cannot verify a third-party provider's route.

- After changing a provider address, refresh the catalog with `/model` and run `/reload`. If the current chat model keeps the same ID and API, the extension tries to switch to the new address; if Pi still reports a model change, select it again with `/model`. Stale session models cannot access new endpoint credentials, and SDK callers should fetch a fresh model object.
- Run `/reload` after adding or changing a chat protocol; requests using the new protocol are blocked until then.
- If a bound provider has not loaded yet, Pi fails to compose its configuration, or a scoped refresh leaves settings out of sync with the catalog, only that provider is blocked instead of falling back to the built-in address or mixing headers. Fix the configuration, then run `/model` and `/reload`.
- If the protocol is unsupported, restore the original protocol and run `/reload`, or select **Inherit** in `/proxy` to remove the binding. This lifts protocol restrictions but keeps endpoint checks for stale models.
- On startup, after a configuration fix, or when you remove a binding, the extension updates availability separately for each affected provider. If the update fails, check that provider and refresh with `/model`.

#### ChatGPT subscriptions / Codex

Select `openai-codex` to reuse the subscription credentials saved by Pi `/login`. With a managed route:

- Codex uses SSE while network following is off.
- With **Follow active model network** enabled, Codex prefers WebSocket and falls back to SSE if the process default matches its bound route at request start. Both the handshake and fallback use that binding even if a subagent changes the default before the connection opens. If the default already differs at request start, Codex uses SSE.
- Login token exchange and token refresh inside the Pi process also use that provider route.
- Authorization pages in the system browser still use the browser's own network settings.

For other built-in providers that support OAuth, the bound route also applies to in-process login and token refresh.

### Google AI Ultra subscription

Select `google-ai-ultra` to reuse the Google AI Ultra subscription credentials saved by Pi `/login`. Model requests, the OAuth authorization-code exchange and token refresh all use the provider's bound route; Google's authorization page in the system browser keeps the browser's own network settings.

### Follow proxy time zone

**On by default, including upgrades.** When the active model uses a proxy, the extension queries `https://ipwho.is/` through that proxy. The service sees the exit IP. The lookup excludes model credentials and session content. Viewing another provider or proxy’s details also looks up its location as needed. To disable automatic requests before first launch, set `"followProxyTimezone": false` at the top level of `~/.pi/agent/provider-proxy.json`. You can still refresh a location manually in the profile details.

- `pi --offline` and `PI_OFFLINE` values `1`, `true` and `yes` pause automatic queries. Explicit refreshes still update the displayed proxy information while keeping Pi’s original time zone.
- The panel separates Pi’s effective time zone and clock from the proxy’s estimated location, time zone and local time. Lookups time out after three seconds. Successful results stay in memory for six hours. Use **Refresh location** after an exit IP changes.
- After network failures the retry delay doubles from one minute to a maximum of one hour. A 403 from the location service pauses automatic retries until a manual refresh. After a 429, automatic and manual queries wait for `Retry-After`, defaulting to 24 hours when no valid delay is supplied.
- This switch works independently of network following. The Pi process sets `TZ` based on the active model’s proxy. Direct or inherited routing, disabling the switch, lookup failure and final session shutdown restore the original value.
- Sessions in one process share a time zone. New child processes usually inherit it. Viewing another proxy’s local time leaves the active model’s time zone in place. The OS, external browsers, UTC timestamps and existing cached formatters keep their settings. Remote services control how they display login times.

### Pi network follows active model

This option is **off by default**. While off, provider bindings cover model requests and the Codex login and refresh operations described above, but do not change the default network path for other same-process requests. Enable **Follow active model network** in `/proxy` when extension requests such as quota checks or automatic naming should also use the active model's egress route.

When enabled, requests using process defaults follow the active provider route:

- default `fetch`, including `fetch` references captured before the option was enabled;
- Undici default requests and WebSocket;
- Node.js `http` / `https` default clients.

New requests use the new route after a model switch or binding change. Selecting **Inherit** for the active provider or turning the option off restores Pi's original network settings.

When a parent and its subagents share a `ModelRuntime`, process defaults follow the session that most recently started, selected a model, or began a run. When that session exits, the previous live session takes over.

The following traffic is not rewritten:

- loopback destinations such as `localhost`, `127.0.0.1`, and `::1`, which retain their original connection behavior for local Ollama and OAuth callbacks;
- clients that explicitly select a dispatcher, agent, or proxy;
- separate child processes such as `git`, `npm`, and `curl`;
- the system browser.

> The loopback exemption applies only to session requests intercepted by network following. A provider's own model requests strictly use its selected route, including supported image, classifier, and deferred operations; select **Direct** for a local provider that must not use a proxy.

### Passwords and environment variables

You can enter a username and password directly in the proxy URL. The input field displays masks, but **the complete URL is stored in plain text** at:

```text
~/.pi/agent/provider-proxy.json
```

On macOS and Linux, the extension writes the configuration file with mode `0600`. Never commit this file, paste it into an issue, or send it to another person.

Alternatively, store a `$NAME` environment-variable reference instead of the URL itself:

```sh
export MY_PROXY='socks5h://user:password@proxy.example:1080'
```

When adding a profile, choose the environment-variable source, then select or enter `MY_PROXY`. Only `$MY_PROXY` is saved in the configuration file. The variable must exist in the Pi process environment and contain a complete supported proxy URL. Requests using the route fail if the variable is unset or empty. Start Pi from an environment that defines it. Changing an exported value in another shell does not update an already-running Pi process; restart Pi from the updated environment instead.

Environment variables are not encrypted storage: process environments, shell history, and startup scripts can also expose secrets. Manage them according to your local security practices.

### Connection behavior

- Managed direct and proxied requests default to HTTP/1.1, just like Pi. Model requests and connections to HTTPS proxies negotiate only HTTP/1.1. **Inherit** keeps Pi’s original network behavior.
- With **Follow active model network** enabled, the native Node.js `https` client still uses any `ALPNProtocols` you explicitly set when negotiating with the destination server.
- Pi sessions sharing a `ModelRuntime` reuse one proxy registration and connection pool per provider. Closing a subagent leaves routes used by other live sessions intact. Each target origin uses at most 4 concurrent connections, and idle connections are retained for up to 90 seconds, subject to upstream behavior.
- After a route change, new requests use new connections. Existing streams finish on their old connections, which are then closed.
- The SOCKS5 connection timeout is 20 seconds; callers can impose shorter request deadlines.
- If a managed connection resets before the request is sent, the extension retries on the same route at most 3 times, starting retries within 5 seconds of the first connection attempt. A request is not automatically replayed after it has been sent.

### Local development and tests

```sh
npm ci
npm test
pi -e .
```

`npm ci` installs Pi 1.12.0 from `devDependencies` (the peer range is `^1.7.0`). `pi -e .` loads the extension from the checkout; no build step is required. Run `/reload` in Pi after making changes.

Tests use Node's built-in test runner and local fixture servers. They cover configuration, menus, proxy transports, connection pooling, OAuth, network following, provider registration, classifier and image model routing, and Pi CLI/TUI integration. Run one test file with:

```sh
node --test test/config.test.js
```

On older Pi versions, tests that require typed `models.json` entries are skipped. The built-in `typesafe` classifier is still tested. Some TUI tests require Python 3 and a POSIX PTY and are skipped on unsupported platforms. Tests do not require real provider accounts or external proxies. Read [CONTRIBUTING.md](CONTRIBUTING.md) before contributing code.
