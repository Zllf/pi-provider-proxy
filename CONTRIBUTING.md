# 贡献指南 / Contributing

感谢你为 `pi-provider-proxy` 做出贡献。欢迎提交缺陷报告、文档改进、测试和小而聚焦的代码变更。<br>
Thank you for contributing to `pi-provider-proxy`. Bug reports, documentation improvements, tests, and focused code changes are welcome.

## 开始之前 / Before you start

- 在重复提交前，搜索现有 [issues](https://github.com/Zllf/pi-provider-proxy/issues) 和 [pull requests](https://github.com/Zllf/pi-provider-proxy/pulls)。<br>Search existing issues and pull requests before opening a duplicate.
- 报告缺陷时，请提供操作系统、Node.js 和 Pi 版本、Provider 和协议、代理协议、复现步骤以及相关的脱敏错误信息。<br>For bugs, include your OS, Node.js and Pi versions, provider and protocol, proxy scheme, reproduction steps, and relevant redacted errors.
- 切勿包含真实代理凭据、API Key、OAuth 令牌或 `provider-proxy.json` 的内容。<br>Never include real proxy credentials, API keys, OAuth tokens, or the contents of `provider-proxy.json`.

## 开发环境 / Development setup

使用 Node.js 22.19.0 或更高版本。开发依赖锁定 Pi 1.12.0，`peerDependencies` 保持 `^1.7.0`。CI 还会在 Pi 1.7.0 和 1.10.0 上运行兼容性测试。<br>
Use Node.js 22.19.0 or newer. Development dependencies pin Pi 1.12.0 and `peerDependencies` remain at `^1.7.0`. CI also tests compatibility with Pi 1.7.0 and 1.10.0.

```sh
git clone https://github.com/Zllf/pi-provider-proxy.git
cd pi-provider-proxy
npm ci
npm test
pi -e .
```

`pi -e .` 将当前检出作为 Pi 扩展加载，无需构建。修改后在 Pi 中执行 `/reload`。实验时请使用单独的 Pi 配置目录和本地测试代理，避免影响正常设置和凭据。<br>
`pi -e .` loads the checkout as a Pi extension; there is no build step. Run `/reload` after changes. Use a separate Pi configuration directory and local test proxies when experimenting so your normal settings and credentials are not affected.

## 测试 / Tests

提交变更前运行完整测试套件：<br>Run the complete suite before submitting a change:

```sh
npm test
```

开发期间可运行单个测试文件：<br>Run an individual file while developing:

```sh
node --test test/transport.test.js
```

测试使用 Node.js 内置测试运行器和本地夹具服务器，不需要真实 Provider 账号或外部代理。行为变更应添加或更新回归测试，并保留现有 CLI 和 TUI 集成测试。旧版 Pi 会跳过 `test/typed-models.test.js` 和 `test/pi-cli.test.js` 中依赖 Pi 1.11.0 类型声明的用例，仍会测试内置 `typesafe` 分类模型。部分 TUI 测试需要 Python 3 和 POSIX PTY，在其他平台上可能跳过。<br>
Tests use Node's built-in runner and local fixture servers; real provider accounts and external proxies are not required. Add or update regression tests for behavior changes. Existing CLI and TUI integration tests should be preserved. On older Pi versions, `test/typed-models.test.js` and `test/pi-cli.test.js` skip cases that require Pi 1.11.0 typed model declarations. The built-in `typesafe` classifier is still tested. Some TUI tests require Python 3 and a POSIX PTY and may skip elsewhere.

## 修改代码 / Making changes

- 保持变更聚焦，并遵循现有 JavaScript 风格。<br>Keep changes focused and consistent with the existing JavaScript style.
- 修改网络代码时，保留凭据脱敏、TLS 验证、回环地址处理、取消、路由清理和失败关闭行为。<br>Preserve credential redaction, TLS verification, loopback handling, cancellation, route cleanup, and fail-closed behavior when editing networking code.
- 用户可见行为变更应更新 `README.md`，与发布相关的变更应更新 `CHANGELOG.md`，并保持所有中英双语文档同步。<br>Update `README.md` for user-visible behavior and `CHANGELOG.md` for release-relevant changes. Keep all Chinese and English documentation in sync.
- 不要提交凭据、本地 Pi 配置、临时代理日志或无关的生成文件。<br>Do not commit credentials, local Pi configuration, temporary proxy logs, or unrelated generated files.

## 拉取请求 / Pull requests

提交拉取请求时，清楚说明问题、变更和已运行的测试，并在适用时链接相关 issue。只包含一个逻辑变更的小型拉取请求更容易审查。提交贡献即表示你同意该贡献可依据仓库现有的 [MIT License](LICENSE) 分发。<br>
Open a pull request with a clear description of the problem, the change, and the tests run. Link the related issue when applicable. Small pull requests with one logical change are easier to review. By contributing, you agree that your contribution may be distributed under the repository's existing [MIT License](LICENSE).
