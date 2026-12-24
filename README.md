# dsh-wechat-relay

[![ci](https://github.com/donglingyu12/dsh-wechat-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/donglingyu12/dsh-wechat-relay/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

把 **微信 ClawBot** 接到 **DeepSeek Harness (DSH)** 的桥接服务：微信发消息 → DSH Agent 处理 → 回复发回微信。同一份 npm 包既可作为**独立 CLI** 运行，也是一个**DSH bundle**（可随 DSH 自动启动）。

- 不走公网、不需要服务器、不需要 OpenClaw；
- 使用微信官方 ClawBot/iLink 通道（经 `weixin-mcp` 封装）；
- 通过 **ACP（Agent Client Protocol）** 驱动 DSH，模型、推理强度可配置；
- 可作为 DSH 插件安装：自动启动/重启 relay，随插件禁用而停止；
- 可选把 `weixin-mcp` 的发送/联系人能力作为 MCP 工具挂进 DSH；
- 只允许扫码的微信账号本人使用（可扩展白名单）。

> 这是社区项目，与腾讯、DeepSeek 官方均无关联。`weixin-mcp` 是第三方开源包，并非腾讯官方 SDK；微信 ClawBot 的功能可用性、接口和条款可能变化，请自行评估使用风险并遵守相关协议。

## 它是什么，不是什么

**是：**

```text
微信 ClawBot 官方插件 / iLink
        ↓  消息
weixin-mcp（第三方包，长轮询收消息 + 发送消息）
        ↓  localhost webhook
dsh-wechat-relay（本项目）
        ↓  ACP over stdio（启动独立的 DSH Agent 进程）
DeepSeek Harness  dsh --profile acp
        ↓
你的模型 provider（DeepSeek API、DSH 内已配置的其他 provider）
```

**不是：**

- 不是只能作为 DSH 插件。同一份代码有两种运行方式：独立 CLI（适合服务器/自定义守护）和 DSH bundle（`package.json` 中带 `dsh.bundle`，随 DSH 自动启停）。两种方式都通过公开的 ACP 协议驱动独立的 DSH Agent 进程，不依赖 DSH 内部会话 API；前提是能启动 **acp** profile。
- 不是公众号机器人，也不是企业微信机器人。对端是微信里 ClawBot 授权出来的那个机器人会话。
- 不是群机器人。目前只处理私聊文字；图片/语音/文件会回复“暂不支持文字以外的消息”。
- 不是模型代理。**API key/DSH 登录凭据由 DSH 自己管理，本项目不保存模型密钥。**
- 不保证“合规免责”：ClawBot 是官方通道，但 `weixin-mcp` 是社区实现；能否用于你的场景、账号能否使用 ClawBot 插件，需要你自行确认。

> 它和当前 DSH GUI 对话是**独立的 ACP 会话**：共用一个 `~/.dsh` 凭据和工具环境，但不共享 GUI 当前对话的上下文。会话按微信用户 id 持久化，重启后通过 ACP `session/resume` 恢复。

## 特性

- 微信 ClawBot 扫码登录，二维码 PNG 自动刷新
- 每个微信用户一个持久化 DSH 会话
- 模型 / 推理强度通过 ACP 配置；`models` 命令查看实时模型目录
- 只接收扫码账号本人；额外白名单 `allowedUsers`
- 默认不自动批准需要授权的工具（`autoApprove: false`）；可显式开启
- 300 秒活跃时间单轮超时（可改；电脑休眠期间不计时），超时自动中止并向微信回提示，避免永无止境的 Agent 循环
- 可选 MCP 桥：自动启动 `weixin-mcp` HTTP MCP（`/mcp`），提供 `weixin_send` 等工具
- 全程仅监听 `127.0.0.1`；日志默认不记录消息正文或 token

## 前置条件

| 依赖 | 说明 |
|---|---|
| Node.js | `>= 20`（开发和测试使用 `v22.22.2`）。如果直接运行 npm 版 DSH CLI，DSH 自身要求 Node `^24.22.3 \|\| >=26.13.1` |
| DeepSeek Harness | 已验证 `0.3.0-rc.3`。需要有可用的 **acp** profile，并且 DSH 里已经配置好可用的模型 provider/credentials |
| 微信 | 最新版，有「微信 ClawBot」入口（`我 → 设置 → 插件 → 微信 ClawBot`） |
| 平台 | 逻辑为跨平台 Node；**目前只验证了 Windows x64**。`dshNode`/`dshBin` 需按系统路径填写 |
| DSH 插件模式 | DSH `0.3.0-rc.3`（`engines.dsh: ^0.3.0-rc.3`）；需要 DSH 的插件管理能力（Desktop/Web profile 自带） |

## 快速开始

以下命令在仓库根目录执行（Windows PowerShell / 任意终端）。

### 1. 安装依赖

```bash
npm install
```

### 2. 生成配置

```bash
node src/cli.mjs init
# 写入 ~/.dsh-wechat-relay/config.json（Windows 为 C:\Users\<你>\.dsh-wechat-relay\config.json）
```

如果在 DSH 的 shell 环境中运行，`init` 会自动探测 `DSH_NODE_EXECUTABLE` / `DSH_INSTALL_DIR` / `DSH_HOME`。否则请编辑配置，最关键的是 `dshNode`、`dshBin`、`dshHome` 和可选的 `model`。

也可以复制模板：

```bash
cp config.example.json config.local.json
node src/cli.mjs doctor --config config.local.json
```

### 3. 登录微信 ClawBot

```bash
node src/cli.mjs login
```

终端会打印二维码图片路径（默认 `<stateDir>/qr/weixin-login.png`，首次 `stateDir` 是 `~/.dsh-wechat-relay/state`）。用手机微信扫码并确认；需要最新版微信且能启用 ClawBot 插件。二维码过期会自动刷新同一个文件。

登录凭证保存在 `~/.weixin-mcp/accounts/`（由 `weixin-mcp` 管理），**不要提交到 Git**。

### 4. 查看 DSH 可用的模型

```bash
node src/cli.mjs models
```

输出示例（实际取决于你的 DSH provider 配置）：

```text
DSH 当前可用的模型（来自 acp profile 的实时模型目录）：

  DeepSeek API [deepseek-official]
    deepseek-official/deepseek-v4-flash   ← 当前
    deepseek-official/deepseek-flash
    deepseek-official/deepseek-v4-pro

  DeepSeek Account [deepseek-account]
    deepseek-account/deepseek-flash
    ...

推理强度（reasoningEffort）可选值：
    off  Off
    low  Low
    high  High   ← 当前
    max  Max
```

### 5. 启动

```bash
node src/cli.mjs start
```

启动后日志会显示 webhook 地址、健康检查地址和 `DSH ACP 已连接`。然后打开微信里的 ClawBot 会话，发一条文字消息即可。

按 `Ctrl+C` 停止。它当前是**前台常驻**进程；长期运行请用系统的进程管理器：

- Windows：任务计划程序启动 `node <仓库>\src\cli.mjs start`；或使用 [pm2](https://pm2.keymetrics.io/)
- macOS/Linux：systemd / launchd / pm2 等
- Windows 上也可以使用 `pm2 start src/cli.mjs --name dsh-wechat-relay -- start`

安装为命令行工具（可选）：

```bash
npm link          # 之后可直接用 dsh-wechat-relay start / models / ...
# 或 npm install -g .
```

## 作为 DSH 插件使用（v0.2.0+）

仓库根目录本身就是 DSH bundle（`package.json` 的 `dsh.bundle.patch` → `cordis.patch.yml`），Host 插件入口是 `src/plugin.mjs`。安装并启用后，DSH 加载时会：

- 以子进程启动 `dsh-wechat-relay start --config ~/.dsh-wechat-relay/config.json`；如果 relay 子进程退出，会自动重试
- 如果检测到同端口的 relay 已在运行（例如你手动启动了 CLI），不重复启动，并定期重新检测
- 插件禁用/卸载时，只停止它自己启动的 relay 子进程（Windows 用进程树清理）
- 配置不存在时自动生成默认 `config.json`（DSH shell 环境下会自动带上 DSH 路径）
- 没有独立的设置面板；模型和端口等仍改 `~/.dsh-wechat-relay/config.json`。首次使用仍需按上面的「快速开始」完成 `login` 扫码授权

安装方式（当前仓库未发布到 npm 时）：

```bash
# DSH CLI（把 desktop 换成你的 profile 名）
dsh plugin --profile desktop add github:donglingyu12/dsh-wechat-relay
```

> DSH CLI 的 `dsh plugin` 会把参数转给 pnpm，因此需要系统 PATH 中能执行 `pnpm`。DSH Desktop 的 **Plugins → Add plugin** 使用内置 pnpm，不需要额外配置。

或在 DSH Desktop 的 **Plugins → Add plugin** 中输入仓库地址/本地仓库目录。安装器也会验证 `engines.dsh` 与依赖。发布到 npm 后改用：

```bash
dsh plugin --profile desktop add dsh-wechat-relay
```

> 也可以同时保留 CLI 作为备用启动方式。插件和独立 CLI 不会同时启动两个 relay：插件检测到已有健康实例时会等待。
>
> 注意：`dsh plugin add` 的 pnpm 默认可能忽略 24 小时内新发布的 npm 版本；要立刻测试请写明确版本号（如 `dsh-wechat-relay@0.2.0`）。

## 配置

默认配置路径：`~/.dsh-wechat-relay/config.json`；也可以用 `--config <path>` 或环境变量 `DSH_WECHAT_RELAY_CONFIG` 指定。

模板见 [config.example.json](config.example.json)。

| 字段 | 默认 | 说明 |
|---|---|---|
| `dshNode` | `""`（回退为环境变量 `DSH_NODE_EXECUTABLE` 或当前 `process.execPath`） | 运行 DSH CLI 的 Node/Electron 可执行文件。DSH Desktop (Windows) 通常填 `...\DeepSeek Harness.exe`；普通 Node CLI 环境填 `node` 或 Node 24+ 的绝对路径 |
| `dshBin` | `""`（回退为 `DSH_INSTALL_DIR\lib\bin.js`） | DSH 的 `lib/bin.js` 完整路径。DSH Desktop 的路径常在 `resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js` |
| `dshHome` | `~/.dsh` | DSH 的 home；relay 通过 `DSH_HOME` 把它传给 ACP 子进程 |
| `acpProfile` | `acp` | DSH 的 ACP profile 名。模型目录/凭据来自这个 profile |
| `sessionCwd` | `workspace`（相对 config 所在目录） | DSH Agent 的工作目录；会为每个微信用户创建持久化会话。不是严格沙箱 |
| `model.provider` | `""` | 模型 provider id（如 `deepseek-official`）。与 `model.model` 同时填或同时留空 |
| `model.model` | `""` | 模型 id（如 `deepseek-v4-flash`） |
| `model.reasoningEffort` | `""` | 推理强度值（如 `low`/`high`/`max`）；取 `models` 输出中的值，留空不修改。模型不支持时启动会报错 |
| `bridgePort` | `8787` | webhook/健康检查端口（仅 `127.0.0.1`） |
| `mcpPort` | `3001` | weixin-mcp HTTP MCP 端口（仅 `127.0.0.1`） |
| `allowedUsers` | `[]` | 允许的微信用户 id；为空 = 只允许扫码账号本人 |
| `replyChunkSize` | `1800` | 超长回复分条发送的最大字符数 |
| `promptTimeoutMs` | `300000` | 单次 DSH 处理的活跃时间预算（毫秒）；超时会关闭 ACP 连接并向微信回提示。电脑休眠造成的大时间间隔不计入预算 |
| `autoApprove` | `false` | 是否自动批准 DSH 的工具授权请求（本次允许）。开启前请了解它会赋予微信另一端的 Agent 本机工具能力 |
| `stateDir` | 配置文件旁的 `state/` | 运行状态/日志目录。一般无需配置，可按需显式指定绝对路径 |

### 模型如何配置

1. **先在 DSH 中配置 provider**（账号、API key、base URL、可用模型等）。relay 只负责选模型，不保存模型密钥。模型列表来自 DSH 的 `acp` profile；如果该 profile 里没有你想要的 provider，需要先按 DSH 的模型/provider 配置方式把它加到 acp profile（例如通过 DSH 的 `llm-pi-ai` / 模型设置，或 profile patch）。
2. 运行 `node src/cli.mjs models`，看可用列表和当前值。
3. 在 `config.json` 写：

```json
{
  "model": {
    "provider": "deepseek-official",
    "model": "deepseek-v4-flash",
    "reasoningEffort": "high"
  }
}
```

4. `model` 三项全留空 → 使用 DSH `acp` profile 的默认模型和默认推理强度。

说明：relay 在每次 `session/new` 或 `session/resume` 后通过 ACP `session/set_config_option` 应用配置；也就是说已有会话在下次恢复时也会切到配置的模型/强度。该模型选择属于 relay 的 ACP 会话，不会改变 DSH Desktop GUI 里当前会话使用的模型。

验证模型是否可用也可以单独运行：

```bash
node src/cli.mjs models
# 如果配置的模型/强度不可用，start 时日志和微信错误回复会提示可选值
```

## 命令行

```text
node src/cli.mjs init    [--config path] [--force]
node src/cli.mjs login   [--config path]
node src/cli.mjs start   [--config path] [--dry-run] [--verbose]
node src/cli.mjs status  [--config path]
node src/cli.mjs models  [--config path]
node src/cli.mjs doctor  [--config path]
```

- `status`：请求 `http://127.0.0.1:<bridgePort>/health` 并打印 JSON。
- `doctor`：检查配置路径、DSH 路径、登录凭证、relay 健康状态；不消耗模型 token。
- `start --dry-run`：不启动 weixin-mcp，也不真正发微信；把将要发送的回复写入 `<stateDir>/dryrun-outbox.jsonl`。用于不打扰真实微信的测试。
- `start --verbose`：额外打印 DSH stderr 与 weixin-mcp 输出。

## 可选：把微信 MCP 工具挂进 DSH

relay 运行并登录后，会在 `http://127.0.0.1:<mcpPort>/mcp` 启动 `weixin-mcp` 的 HTTP MCP，提供：

- `weixin_send`：发送文本（需要对方发过消息/有联系人上下文）
- `weixin_contacts`：联系人
- `weixin_get_config`
- `weixin_poll`：**在 webhook 模式下会报错**——收消息由 relay 负责，不要并行再轮询

如果你希望 DSH 里也能主动调用 `weixin_send`，可在 DSH Desktop 的 profile patch（如 `~/.dsh/profiles/desktop/cordis.patch.yml`，改前备份）追加一条 MCP server row：

```yaml
- insert:
    - id: mcp-server-weixin
      name: "@deepseek-ai/dsh-mcp-manager/server"
      config:
        serverName: weixin
        transport: streamable-http
        url: http://127.0.0.1:3001/mcp
```

重启或热加载 DSH 后，可在工具列表看到 `mcp__weixin__weixin_send` 等工具。**这只用于“DSH 主动发消息”的工具能力；自动收发回复不依赖它。** 不同 DSH 版本对 server row 的写法可能不同，请以对应版本的 MCP 文档为准。若不用这个能力，可以忽略本节。

## 为什么仍保留独立 CLI？

DSH bundle 只是自动启动/停止的薄封装，核心收发与 ACP 会话都在子进程中：

- 独立 CLI 适合 systemd、Task Scheduler、pm2、Docker 或没有 DSH GUI 的机器；
- DSH 插件适合希望“打开 DSH 就自动在线”的桌面用户；
- 两者共享同一份 `config.json` 和状态目录，并会互相避让，避免重复轮询同一个微信账号；
- 插件壳只使用 DSH 的 bundle / `ctx.effect` 生命周期，不调用内部会话 API；ACP 子进程仍由 relay 管理，DSH 升级时影响面更小。

## 安全与隐私

- **默认只允许扫码账号本人**。其他人发消息会记录“忽略未授权发送者”。不要把 `allowedUsers` 设成 `*`（不支持通配符）。
- **模型处理的内容会发给 provider**。不要在微信里发密码、密钥、私密数据。
- **工具权限**：默认 `autoApprove: false`，需要权限的 DSH 工具请求会被取消。若改为 `true`，relay 会自动选择“本次允许”，等于把本机文件和终端操作权限交给微信另一端的 Agent；请谨慎。即使为 `false`，DSH 内不需要额外授权的基础工具仍可能直接运行；`sessionCwd` 不是严格沙箱。
- **不要提交** `config*.json`（除 example）、`state/`、`qr/`、`workspace/`、`node_modules/`；本仓库 `.gitignore` 已覆盖。
- **微信 token** 位于 `~/.weixin-mcp/accounts/`；`contacts.json` 也包含对话上下文。不要分享这些文件。
- 日志只记录元数据/长度/错误，不记录消息正文。但 DSH 自己的会话日志（`~/.dsh/sessions`）会保存对话，按 DSH 的数据策略管理。
- 所有监听都是 `127.0.0.1`；不要把端口反向代理到公网。
- 不要在同一个微信账号上同时运行其他 `weixin-mcp start`/`poll --watch` 或 OpenClaw 微信插件，以免抢同一个 iLink 游标。

## 已知限制与故障排查

- **`doctor` 对 `.asar` 路径显示为 ASAR 安装路径**：这是正常的。DSH Desktop 打包在 app.asar 里，普通 Node 无法用 `existsSync` 检查，但用 `dshNode`（Electron）启动时可以读取。
- **`models`/`start` 报模型不可用**：按输出里的可用列表改 `config.json`，或先把对应 provider 配进 DSH 的 `acp` profile。也先运行 `models` 看 DSH 实际返回了什么。
- **启动报 `dshBin`/`dshNode` 错误**：检查配置路径。Windows 上的 DSH Desktop 通常是 `...\DeepSeek Harness.exe`（`dshNode`）+ `...\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js`（`dshBin`）。如果使用 Node 24+ 直接跑 DSH CLI，则 `dshNode` 可以是 `node`。
- **微信发消息没回复**：运行 `node src/cli.mjs status`，检查 `acpAlive`、`weixinServerRunning`；看 `<stateDir>/relay.log` 是否出现“收到微信消息”、是否“忽略未授权发送者”；确认微信里发的是**文字**消息。
- **二维码过期**：重新运行 `login`，或直接查看同一个自动刷新的 `qr/weixin-login.png`；需要最新版微信并启用 ClawBot 插件。
- **Agent 卡在长时间工具循环**：默认 300 秒活跃时间后会中止并回提示（按实际活跃时间计算，电脑睡眠/休眠的时间不计入；普通 `setTimeout` 在电脑唤醒后会立刻误触发，所以这里使用了活跃时间 watchdog）。可以调小/调大 `promptTimeoutMs`。超时后 relay 会自动重连 ACP，下一条消息会恢复该用户的持久化会话。如要清空某用户的会话记忆，先停服务，然后删除 `<stateDir>/sessions.json`（或备份后写 `{}`）再启动；已有对话日志仍在 DSH 的 sessions 中。
- **agent 不应查看 relay 自身状态**：每条转发消息都会带一段前缀，明确要求 DSH 直接回答、不要检查/等待桥接器状态或日志；`sessionCwd` 默认也不在 relay 源码/状态目录内。
- **端口被占用**：改 `bridgePort`/`mcpPort`（互补冲突），以及可选的 DSH MCP row 中对应 URL。

## 开发与测试

```bash
npm test
```

单元测试覆盖：配置解析、回复分块（含 UTF-16 代理对）、消息文本提取、模型选项解析。

回归测试（默认不联网，只写本地 outbox）：创建一份 `config.local.json`，设置 `allowedUsers: ["dryrun@im.wechat"]`、非冲突端口，然后：

```bash
node src/cli.mjs start --config config.local.json --dry-run --verbose
```

再向 `http://127.0.0.1:<bridgePort>/weixin-hook` POST 一个模拟的 `weixin_messages` 载荷，回复会写入 `state/dryrun-outbox.jsonl`，不会发到真实微信。可用真实 DSH ACP + 真实模型验证链路。

## 目录

```text
src/
  cli.mjs      命令行入口（init/login/start/status/models/doctor）
  config.mjs   配置模板、加载、校验、路径解析
  relay.mjs    常驻 relay：HTTP webhook/health、DSH ACP 会话、微信发送、MCP 子进程
  plugin.mjs   DSH bundle 的 Host 插件：自动启停 relay 子进程、避让手动实例
  acp.mjs      DSH ACP 客户端封装（会话、模型/推理强度配置、prompt、权限）
  login.mjs    微信 ClawBot 扫码登录
  text.mjs     提示前缀、回复分块、消息提取、模型选项解析
  watchdog.mjs 活跃时间看门狗（忽略电脑休眠造成的时间跳变）
  logger.mjs   控制台 + 文件日志
test/          node --test 单元测试
cordis.patch.yml  DSH bundle patch（插入 wechat-relay Host 插件）
locale/        DSH 插件标题/描述（en、zh）
icon.svg       DSH 插件图标
config.example.json
```

## 相关项目与致谢

- [weixin-mcp](https://github.com/bkmashiro/weixin-mcp)：本项目的微信 ClawBot/iLink 收发依赖（npx/npm 安装，MIT 许可见其 README；注意其 npm 包未声明 `license` 字段，使用/分发前请自行核实）。
- [@agentclientprotocol/sdk](https://www.npmjs.com/package/@agentclientprotocol/sdk)：ACP 客户端库（Apache-2.0）。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：DeepSeek Harness / DSH（MIT，按 DSH 安装实际为准）。
- 同类开源项目： [gtaifu/dsh-wechat-bridge](https://github.com/gtaifu/dsh-wechat-bridge)（独立 iLink 直连 + DSH headless）与 [Culeot/dsh-wechat-bot](https://github.com/Culeot/dsh-wechat-bot)（DSH Settings 插件面板）。本项目采用 ACP 独立进程 + 可配置模型的路线，包名特意使用 `dsh-wechat-relay` 以避开它们的 npm 名称。

## License

[MIT](LICENSE)。这是社区项目，不隶属于腾讯或 DeepSeek，也不代表其官方支持。
