# 更新日志 / Changelog

本项目的重要变更记录在此文件中。版本遵循[语义化版本规范](https://semver.org/lang/zh-CN/)。本更新日志从 0.2.0 开始；更早的历史请参阅 Git 标签和提交记录。\
All notable changes to this project are documented here. Versions follow [Semantic Versioning](https://semver.org/). This changelog starts with 0.2.0; earlier history is available in the Git tags and commit log.

## [0.6.0] - 2026-12-26

### 新增 / Added

- 为 Pi 的 `google-ai-ultra` Provider 添加代理路由，覆盖模型请求、OAuth 授权码交换和令牌续期。\
  Added proxy routing for Pi's `google-ai-ultra` provider, including model requests, OAuth authorization-code exchange and token refresh.

### 兼容性 / Compatibility

- 将开发依赖和锁文件更新到 Pi 1.12.0，并通过 Pi 1.12.0 的完整测试套件。\
  Updated the development dependencies and lockfile to Pi 1.12.0 and passed the full test suite against Pi 1.12.0.

## [0.5.0] - 2026-12-21

### 新增 / Added

- 为 Pi 内置的 `typesafe` 分类 Provider 添加受管路由支持。\
  Added managed routing for Pi's built-in `typesafe` classifier provider.
- 在 Pi 1.11.0 及以上版本中，支持 `models.json` 的 5 种分类协议和 3 种图片协议。内置和自定义 Provider 下的模型共用代理绑定，即使 ID 相同，也保留各自的协议和请求头。\
  Added support for five classifier and three image APIs in `models.json` on Pi 1.11.0+. Models on the same built-in or custom provider share a binding but keep their own protocols and headers, even when their IDs match.
- 仅包含分类或图片模型的 Provider 现在也可在 `/proxy` 中测试连接；每次按当前模型、首个聊天模型、首个分类模型、首个图片模型的顺序只测试一个端点。\
  Enabled `/proxy` connection tests for providers without chat models. Each test probes one endpoint: the active model, then the first available chat, classifier, or image model, in that order.

### 修复 / Fixed

- 修复混合类型 Provider、省略聊天协议或重复声明同类型同 ID 模型时的误拦截，按模型类型和 Pi 合并后生效的协议检查。\
  Fixed false blocks for mixed-type providers, inherited chat APIs, and repeated declarations of the same model type and ID by checking effective protocols per model type after merging.
- 修复刷新模型列表后，Pi 可能绕过代理直接调用新协议的问题。新增的受支持分类和图片模型沿用现有绑定；未确认的聊天协议和不支持的协议会被拦截。\
  Fixed a proxy bypass when a catalog refresh introduced a new API. Newly added supported classifiers and image models use the existing binding; unapproved chat APIs and unsupported protocols are blocked.
- 认证前后均核对模型协议和端点，防止新凭据发往旧地址。选择「继承」解除绑定后，此检查仍然有效。\
  Checked the model API and endpoint before and after authentication to keep new credentials off stale endpoints, even after selecting **Inherit**.
- 阻止自定义 OAuth 借用内置 Provider ID 调用内置登录或续期服务。移除 Radius 后，内置绑定也会拒绝带 `gateway` 的旧 OAuth 访问和刷新令牌，应退出并重新登录正确的服务商。\
  Prevented custom OAuth from using a built-in provider ID to invoke built-in login or refresh services. After removing Radius, built-in bindings also reject stored OAuth access and refresh tokens with a `gateway` field; sign out and sign in again with the intended provider.
- 受影响 Provider 的可用列表在启动、修复和解绑时独立更新；保存无关设置不再中断模型发现。\
  Updated model availability independently for affected providers on startup, after fixes, and on unbind; saving unrelated settings no longer interrupts model discovery.
- `/model` 刷新后不再保留已删除的模型、密钥或请求头，即使其他扩展复制了原生 Provider 并改名。委托给旧实例的请求在 `/reload` 后仍遵循当前绑定或「继承」设置。\
  Stopped `/model` refreshes from retaining removed models, keys, or headers, even when another extension copies and renames a native provider. Calls delegated to a previous instance now respect the current binding or **Inherit** after `/reload`.
- 已绑定的 Provider 未加载、初始化或配置合并失败、定向刷新后配置与目录不一致时，只拦截该 Provider 的请求，避免回落到内置地址或混用请求头。\
  Blocked requests to a bound provider if it failed to load, initialize, or merge configuration, or if a scoped refresh left its catalog out of sync. This prevents fallback to the built-in endpoint or mixing headers without interrupting healthy bindings.
- 修复 `provider-proxy.json` 无法读取或校验失败时，不在支持列表中的 Provider 未被拦截的问题；现在会临时拦截所有模型请求，修复文件后执行 `/reload` 恢复。\
  Fixed unreadable or invalid `provider-proxy.json` settings leaving providers outside the supported catalog unblocked. All model requests are now temporarily blocked until the file is fixed and `/reload` is run.

## [0.4.1] - 2026-12-19

### 修复 / Fixed

- 扩展管理的直连和代理请求改为默认使用 HTTP/1.1，与 Pi 保持一致，避免模型请求因协商 HTTP/2 而出现 `NGHTTP2_PROTOCOL_ERROR`。Node.js 原生 `https` 客户端显式设置的 `ALPNProtocols` 不受影响。\
  Managed direct and proxied requests now default to HTTP/1.1 to match Pi and avoid `NGHTTP2_PROTOCOL_ERROR` on model requests. Explicit `ALPNProtocols` settings in the native Node.js `https` client are unchanged.

## [0.4.0] - 2026-12-16

### 升级注意事项 / Upgrade notes

- **时区跟随默认开启，已有配置升级后也会生效。** 扩展通过绑定的代理向 `ipwho.is` 查询所在地，该服务可见代理出口 IP。Pi 进程会使用当前模型代理所在地的时区。\
  **Time zone following is on by default, including on upgrade.** The extension queries `ipwho.is` through the bound proxy. The service sees the proxy’s exit IP. Pi uses the time zone of the active model’s proxy.
- 可在 `/proxy` 关闭「时区跟随代理所在地」。如需在首次启动前关闭自动查询，请在 `~/.pi/agent/provider-proxy.json` 顶层设置 `"followProxyTimezone": false`。\
  Turn off **Follow proxy time zone** in `/proxy`. To disable automatic lookups before first launch, set `"followProxyTimezone": false` at the top level of `~/.pi/agent/provider-proxy.json`.

### 新增 / Added

- `/proxy` 分组面板可查看服务商路由、代理所在地、Pi 实际时区和代理当地时间，支持添加并绑定代理、查看使用情况和重命名。\
  The grouped `/proxy` dashboard shows provider routes, proxy locations, Pi’s effective time zone and local time at the exit. Create and bind a proxy, review its usage or rename it.
- 连接测试显示延迟和 HTTP 状态，支持重试和小窗口翻页。可在代理详情中测试其他代理，保留当前绑定。\
  Connection tests show latency and HTTP status, support retries and page through results on short terminals. Test another proxy from its details without changing the active binding.

### 改进 / Changed

- 菜单支持逐级返回，移动光标时保持高度稳定。长代理名称和地址可分行显示，选中背景覆盖整项。\
  Esc goes back one level. The menu stays the same height as you move the cursor. Long proxy names and addresses can span two rows with a single selection highlight.
- 所在地查询结果缓存 6 小时，可手动刷新。离线模式暂停自动查询，网络故障时逐步延长重试间隔，并遵循服务端限流等待时间。\
  Location results are cached for six hours and can be refreshed manually. Automatic lookups pause in offline mode, back off after network failures and respect rate limits.

## [0.3.2] - 2026-12-14

### 修复 / Fixed

- 修复共享模型运行时的子会话退出后，主会话或其他子会话报 `Model proxy session is closed.` 的问题。\
  Fixed `Model proxy session is closed.` in a parent or sibling session after a subagent sharing the model runtime exits.
- 固定 Codex WebSocket 握手使用的请求路由，避免其他会话切换模型时改变出口。请求开始时默认路由与绑定不一致则使用 SSE。\
  Pinned Codex WebSocket handshakes to the request route across concurrent model switches. Codex uses SSE if the default route differs at request start.
- 子会话重新注册 Provider 时，仍会拦截配置无效或协议已变更的请求。\
  Kept invalid configuration and stale protocol guards in place when a subagent re-registers a provider.
- 修复其他会话仍在运行时 `/reload` 无法刷新共享代理配置的问题。\
  Fixed `/reload` not refreshing shared proxy settings while another session is live.
- 直接调用 SDK 的 `session.dispose()` 也会释放该会话的代理资源。\
  Released proxy resources when an SDK host calls `session.dispose()` without a shutdown event.

## [0.3.1] - 2026-12-12

### 修复 / Fixed

- 修复与其他扩展组合时普通 Provider 注册在回滚或 reload 后丢失。\
  Preserved ordinary extension Provider registrations across rollback and reload.
- 让支持的图片、分类、deferred 操作和内置 OAuth login/refresh 使用绑定的 Provider 路由。\
  Routed supported image, classifier, deferred, and built-in OAuth operations through the bound Provider route.
- 让 SOCKS5 本地 DNS 查询响应请求取消。\
  Made local SOCKS5 DNS lookups respond to request cancellation.

## [0.3.0] - 2026-12-07

### 新增 / Added

- 为 Pi 内置的 `google` Provider 添加受管路由支持。\
  Added managed routing for Pi's built-in `google` provider.
- 支持使用 `google-generative-ai` 协议的 `models.json` 自定义 Provider。\
  Added support for custom `models.json` providers using the `google-generative-ai` protocol.
- 新增 Google Provider 路由和旧绑定的 CLI 与生命周期测试覆盖。\
  Added CLI and lifecycle coverage for Google provider routing and stale bindings.

## [0.2.6] - 2026-12-02

### 新增 / Added

- 为 `models.json` 添加 JSONC 解析，支持注释、尾随逗号和 BOM。\
  Added JSONC parsing for `models.json`, including comments, trailing commas, and BOM handling.
- 将过期协议防护扩展到直接模型注册表请求和会话启动早期。\
  Extended stale-protocol guards to direct model registry requests and early session startup.

### 变更 / Changed

- 增强配置锁，支持失效锁恢复，同时保留活跃写入者造成的冲突。\
  Hardened configuration locking with stale-lock recovery while preserving conflicts from active writers.
- 在有效 Provider 注册之上组合受管 Provider，保留现有鉴权、模型和流行为。\
  Composed managed providers over the effective provider registration, preserving existing authentication, models, and stream behavior.
- 为 Provider 激活或配置保存失败添加回滚。\
  Added rollback for provider activation or configuration-save failures.

### 修复 / Fixed

- 将取消传递到挂起的连接尝试，并在关闭时关闭挂起的模型流传输。\
  Propagated cancellation through pending connection attempts and closed pending model stream transports during shutdown.

## [0.2.5] - 2026-12-02

### 变更 / Changed

- 当 **Pi 网络跟随当前模型 / Pi network follows active model** 开启时，保留 Codex 自动传输选择，允许使用 WebSocket 并回退到 SSE。\
  Preserved Codex automatic transport selection when Pi networking follows the active model, allowing WebSocket with SSE fallback.
- 网络跟随关闭时，受管模型路由中的 Codex 继续使用 SSE。\
  Kept Codex on SSE for managed model routes when network following is disabled.

## [0.2.4] - 2026-12-01

### 修复 / Fixed

- 在 `/reload` 期间注销扩展拥有的 Provider，使新的扩展实例可以正常注册它们。\
  Unregistered providers owned by the extension during `/reload` so a new extension instance can register them cleanly.
- 在重新加载后释放已移除的模型绑定及其路由状态。\
  Released removed model bindings and their routing state across reloads.

## [0.2.3] - 2026-12-01

### 新增 / Added

- 新增连接早期 socket 重置后的同路由重试，最多三次；重试必须在首次尝试后的五秒内启动。\
  Added up to three same-route connection retries after early socket resets, bounded to retry starts within five seconds of the first attempt.
- 为挂起的连接尝试和 SOCKS 握手添加取消处理。\
  Added cancellation handling for pending connection attempts and SOCKS handshakes.

### 变更 / Changed

- 将重试限制在连接建立阶段，因此已经发送到目标的模型请求不会被自动重放。\
  Limited retries to connection setup so a model request already sent to the target is not automatically replayed.

## [0.2.2] - 2026-12-01

### 新增 / Added

- 跨多轮对话复用模型代理连接，每个目标源最多四条连接，空闲连接最长保留 90 秒。\
  Reused model proxy connections across turns, with up to four connections per target origin and a 90-second idle keep-alive limit.
- 添加 Codex SSE 流排空，以便在响应完成后释放连接。\
  Added Codex SSE stream draining to release connections after completed responses.

### 变更 / Changed

- 路由变更后，允许进行中的流在原有传输上完成，然后关闭退役的传输。\
  Allowed in-flight streams to finish on their previous transport after a route change, then closed the retired transport.
- 当基于环境变量的路由无法继续解析时，关闭空闲的模型连接池。\
  Closed idle model connection pools when an environment-backed route could no longer be resolved.

## [0.2.1] - 2026-12-01

### 修复 / Fixed

- 在 Pi `/reload` 以及会话启动早期的扩展请求中保留会话代理路由。\
  Preserved session proxy routing across Pi `/reload` and requests made by extensions early in session startup.
- 当 Pi 替换默认 HTTP dispatcher 时保持路由生效，并在关闭时干净地恢复宿主网络。\
  Kept routing effective when Pi replaces its default HTTP dispatcher and restored host networking cleanly on shutdown.
- 通过宿主扩展加载器解析 Pi 的扩展运行器，避免使用单独的开发 SDK 实例。\
  Resolved Pi's extension runner through the host extension loader to avoid using a separate development SDK instance.

## [0.2.0] - 2026-12-01

### 新增 / Added

- 添加可选的 **Pi 网络跟随当前模型 / Pi network follows active model** 路由，默认关闭。\
  Added opt-in **Pi network follows active model** routing, disabled by default.
- 将默认 `fetch`、Undici、WebSocket 和 Node.js `http` / `https` 流量路由到当前模型 Provider 的路由。\
  Routed default `fetch`, Undici, WebSocket, and Node.js `http` / `https` traffic through the active model provider's route.
- 切换模型或更新绑定后，将路由变更应用于新请求，同时保留回环连接和显式配置的客户端。\
  Applied route changes to new requests after model switches or binding updates, while preserving loopback connections and explicitly configured clients.

[0.5.0]: https://github.com/Zllf/pi-provider-proxy/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/Zllf/pi-provider-proxy/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Zllf/pi-provider-proxy/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/Zllf/pi-provider-proxy/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/Zllf/pi-provider-proxy/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Zllf/pi-provider-proxy/compare/v0.2.6...v0.3.0
[0.2.6]: https://github.com/Zllf/pi-provider-proxy/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/Zllf/pi-provider-proxy/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/Zllf/pi-provider-proxy/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/Zllf/pi-provider-proxy/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/Zllf/pi-provider-proxy/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/Zllf/pi-provider-proxy/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Zllf/pi-provider-proxy/releases/tag/v0.2.0
