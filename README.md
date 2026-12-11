# openclaw-kiro-cli

An [OpenClaw](https://github.com/openclaw/openclaw) plugin that adds Kiro's Claude models to the OpenClaw model picker. Each turn runs the local `kiro-cli` with your own Kiro login. Kiro's built-in tools are all denied; the model only gets the OpenClaw tools that OpenClaw grants for that turn.

Models: `kiro/claude-opus-5-5`, `kiro/claude-sonnet-5-5`, `kiro/claude-haiku-5-5` (Kiro native ids `claude-*-5.5`).

## How it works

- Every turn starts `kiro-cli acp --agent-engine v3` and talks to it over ACP (JSON-RPC on stdio).
- In ordinary local turns, OpenClaw can provide `ls`, `read`, `write`, `edit`, `apply_patch`, `exec`, and `process` through its MCP bridge. Restricted turns still get only the tools the host grants for that turn.
- Before sending the prompt, the plugin opens or resumes the Kiro session, verifies the restricted `openclaw` agent and requested model, and waits for the MCP bridge if tools were granted. If verification or connection fails, the prompt is not sent. The plugin then attempts to set the reasoning effort.
- Each OpenClaw conversation gets its own private Kiro working directory (mode `0700`) under `~/.openclaw/kiro-cli/`. Follow-up turns resume the same Kiro session with `session/load`.

## Requirements

- OpenClaw `2026.12.4` or later.
- [Kiro CLI](https://kiro.dev/cli/) with ACP and the v3 agent engine, installed at `~/.local/bin/kiro-cli` (or set `command`, below).
- A Kiro account with access to the Claude models, logged in with `kiro-cli login`.
- Linux or macOS. Node.js 22+ to build from source.

## Install

From ClawHub (once published):

```bash
openclaw plugins install clawhub:openclaw-kiro-cli
```

From source:

```bash
git clone https://github.com/saladinyao-cyber/openclaw-kiro-cli.git
cd openclaw-kiro-cli
npm install
npm run build
openclaw plugins install ./
```

Then register the models and enable the plugin. The example patch adds the provider entry OpenClaw needs for the picker:

```bash
openclaw config patch --file examples/openclaw.patch.json5 --dry-run
openclaw config patch --file examples/openclaw.patch.json5
```

`models.providers.kiro.baseUrl` is a placeholder that is never contacted; `agentRuntime.id` must be `kiro`. Restart the Gateway (or reload the plugin), then pick a `kiro/...` model in a new chat.

## Configuration

All settings are optional and live under `plugins.entries.kiro-cli.config`:

| Key | Default | Meaning |
|---|---|---|
| `proxy` | unset (direct) | Proxy URL for the Kiro subprocess only: `http://`, `https://`, `socks5://` or `socks5h://`. Loopback always bypasses it, so the OpenClaw tool bridge stays local. |
| `command` | `~/.local/bin/kiro-cli` | Absolute path to `kiro-cli`. |
| `stateDir` | `~/.openclaw/kiro-cli` | Absolute path of the private state root. |

```bash
openclaw config set plugins.entries.kiro-cli.config.proxy "http://127.0.0.1:8080"
```

### Why a proxy may be needed

Kiro decides which models an account can use partly from the network location it sees. From some network egress points (for example some regions or data-center IPs) Kiro lists only non-Claude models such as Grok, Kimi or DeepSeek, and choosing a Claude model fails with "not available". Check with:

```bash
kiro-cli chat --list-models
```

If Claude is missing there, route only Kiro through a proxy whose exit Kiro accepts, and set `proxy` to it. The proxy setting does not affect the rest of OpenClaw.

## Reasoning effort

The thinking level you choose in OpenClaw is sent to Kiro as `effortLevel` on every turn, for all three models:

| OpenClaw thinking | Kiro `effortLevel` |
|---|---|
| `off`, `minimal`, `low` | `low` |
| `medium` | `medium` |
| `high` | `high` |
| `xhigh` | `xhigh` |
| `max` | `max` |
| `adaptive` or anything else | not set; Kiro keeps the session's current level |

Kiro publishes the full list of levels about half a second after a model is selected, so the plugin waits for it (up to 15 s) and retries up to three times. If the level still cannot be set, the turn runs anyway and the Gateway log gets one line: `[kiro-cli] effort level not applied: ...`.

Kiro's own defaults for a new session are currently `medium` for Opus and Haiku and `high` for Sonnet. The level is stored in the Kiro session, so a resumed chat keeps the last level unless you change it.

## Security

- **Tools:** the plugin answers every Kiro permission request itself. It approves only tools served by the `openclaw` MCP server, for the current session, that OpenClaw allowed for this turn. Built-in Kiro tools (shell, file read/write, web) and any other MCP server are rejected. OpenClaw's own tool policy and approvals still apply to every call.
- **Agent profile:** the generated Kiro agent denies the `builtin` capability, does not load `mcp.json` or Powers, and lists only the OpenClaw MCP server.
- **Global Kiro customizations:** the plugin refuses to run if `~/.kiro/hooks`, `~/.kiro/workflows`, `~/.kiro/plugins` or `~/.kiro/steering` contain anything, because Kiro would load them into the restricted session. Move them aside to use this plugin.
- **Credentials:** the plugin never reads or forwards `KIRO_API_KEY`; Kiro uses its own native login. The per-turn OpenClaw MCP token reaches Kiro only through the subprocess environment; the agent profile on disk holds only `${...}` references.
- **Environment:** the Kiro subprocess gets a minimal, exact environment (`HOME`, a fixed `PATH`, locale, session-bus variables, the MCP grant and the optional proxy). Nothing else from the Gateway environment is passed.
- **Files:** state directories are `0700` and binding/profile files are `0600`. Symlinked or foreign-owned paths are rejected.

## Known limitations

- **Billing:** Kiro bills in credits from your Kiro plan. OpenClaw shows a cost of 0 for these models because it does not track Kiro credits; it is not free. Credits used per turn are reported in the turn metadata.
- **`xhigh` and `max`:** Kiro accepts these levels and the plugin sets them, but their effect has not been verified over long use.
- **Prompt caching:** Kiro manages caching itself with no public TTL or setting. The plugin keeps the agent profile unchanged between turns to help cache hits, but cache behavior over ACP has not been measured.
- **Images:** models are registered with image input so OpenClaw offers screen/computer tools; screenshots returned by OpenClaw tools reach the model. Images attached directly to a chat message are only referenced by path, and Kiro cannot read them because its file tools are disabled.
- No streaming steer, no native compaction, and no Kiro side-question mode.
- Rate limits: many parallel Kiro turns per minute (for example from schedules) can hit Kiro's `ClientThrottleError`.

## Development

```bash
npm install
# Tests run the compiled plugin against a fake kiro-cli and need the OpenClaw
# plugin SDK at runtime: `npm install --no-save openclaw`, or symlink an
# existing OpenClaw install to node_modules/openclaw.
npm test
npm run lint:openclaw   # openclaw plugins lint
npm run validate        # clawhub package validate
```

Source is TypeScript in `src/`; `dist/` is the compiled output that OpenClaw loads. Typings for the two OpenClaw SDK subpaths used are in `types/openclaw-sdk/`.

## License

MIT

---

## 中文简介

这个 OpenClaw 插件把 Kiro 的 Claude 模型（Opus、Sonnet、Haiku 5.5）加进 OpenClaw 的模型选单。每轮用本机 `kiro-cli` 和你自己的 Kiro 登录运行；Kiro 自带工具全部禁用，模型只能用 OpenClaw 本轮授予的工具。

- 安装与配置见上文 Install、Configuration。
- 普通本地对话可通过 OpenClaw 的工具桥调用文件和命令工具；受限回合仍只能使用 OpenClaw 当轮允许的工具。
- 部分网络出口下 Kiro 看不到 Claude 模型（`kiro-cli chat --list-models` 里没有 Claude）。这时给插件配置 `proxy`，只让 Kiro 子进程走代理。
- OpenClaw 里选的思考档位每轮都会设成 Kiro 的推理档位，对应关系见上文表格。
- 费用：Kiro 按 credits 扣套餐额度，OpenClaw 显示 0 只是没有统计。
