# 插件双市场与工作技能（Skills）指南

## 一、插件市场（一键安装）

v0.4.0 新增独立的「插件市场」页（侧栏直接可见；原「插件运行时」页顶部也提供醒目跳转按钮）。市场分为两大来源，统一使用「一键安装」按钮。

### 1. 精选原生工具市场（12 款，离线可用，零权限审批）

这 12 个插件为 NexusControl 内置的纯 JS 工具包，**无需访问外网、无需签名、无权限弹窗**，点击后 1 秒内安装启用，安装后即可在「管理 → 调用原生工具」中直接执行：

| 插件 ID | 名称 | 代表工具函数 |
| --- | --- | --- |
| `nexus.json-format` | JSON 格式化与校验 | `format` / `query`（点路径取值）/ `sortKeys` |
| `nexus.text-toolkit` | 文本批处理工具箱 | 字数统计、去重、排序、大小写转换 |
| `nexus.time-calc` | 时间与日期计算器 | 日期差、时间偏移、时间戳互转 |
| `nexus.hash-digest` | SHA-256 与随机串工具 | `sha256` / 随机 Token 生成 |
| `nexus.regex-tester` | 正则表达式测试器 | 匹配位置、分组提取、替换 |
| `nexus.csv-kit` | CSV / JSON 互转 | CSV 转 JSON 对象数组与反向转换 |
| `nexus.text-diff` | 文本差异对比 Diff | 行级差异高亮输出 |
| `nexus.color-convert` | 颜色编码转换与对比度 | HEX/RGB 互转、WCAG 对比度计算 |
| `nexus.unit-convert` | 单位与进制换算 | 存储/网络单位、2~36 进制转换 |
| `nexus.markdown-kit` | Markdown 结构提取 | 标题大纲、链接清单、去标记纯文本 |
| `nexus.prompt-render` | 提示词模板渲染器 | `{{变量}}` 模板插值与占位检查 |
| `nexus.list-ops` | 清单去重与集合运算 | 并集、交集、差集、去重计数 |

调用接口与原有插件运行时完全兼容：`POST /api/plugins/:id/call`，请求体 `{"tool": "format", "input": {"text": "{\"a\":1}"}}`。

### 2. Octopus 官方插件市场（在线 36+ 插件与主题）

市场自动拉取 `https://octoterm.si/v1/plugins/catalog`（支持中文名称与简介、分类筛选、关键词搜索、下载量、权限标签、风险等级与包体积展示）。

**安全校验与安装流程**：

1. 市场索引中的 `sha256` 必须是 64 位十六进制；下载地址默认强制与市场同源且使用 HTTPS（本机回环或显式 `NEXUS_OCTO_MARKET_TRUST=1` 仅用于自测）。
2. 下载包上限 16MB，SHA-256 强比对不一致直接拒绝安装（`CHECKSUM_MISMATCH`）。
3. 使用 `fflate` 解压，防御 Zip Slip 路径穿越、文件数超过 2000 或解压总大小超过 64MB 的异常包。
4. 包内 `plugin.json` 的 `id` 必须与索引一致；包内声明的权限原样展示为 `octopusPermissions` 标签。

**Jaunt 沙箱桥（VM 沙箱内运行官方 ESM 插件）**：

Octopus 插件的入口是 ESM `main.js`，通过 `import { mcp, storage, net, ... } from 'octopus'` 调用宿主 API。NexusControl 内置了一个独立的沙箱宿主进程 `octo-plugin-host.mjs`：

- 以 `node --experimental-vm-modules` 启动独立子进程，通过 `vm.SourceTextModule` 在隔离 V8 上下文中加载插件 ESM 及相对依赖模块。
- 内置 Octopus 官方插件 SDK `octopus-sdk.js`（来自 Octopus 仓库，遵循其 MITNC-1.1 许可证，许可证全文随包附带于 `src/server/vendor/OCTOPUS-LICENSE.txt` 与根目录 `THIRD_PARTY_NOTICES.md`，并补了 Node 22 下的 `Uint8Array.fromBase64` polyfill），因此**沙箱内运行时不依赖外网下载 SDK**。
- 通过 `globalThis.__oct_post` / `__oct_sync` 桥接以下宿主能力：
  - `storage`（插件独立目录持久化 JSON 存储）、`config.get`、`env`、权限查询；
  - `net.fetch`（带超时、响应大小限制与私网 SSRF 防护）、`timer` 定时器回调；
  - `process.run`（仅允许插件 manifest 中 `permissions.process.run` 白名单内声明的命令，默认拒绝未声明命令）、受限 `fs` 读写（限制在插件目录与工作区根内）；
  - `mcp.registerTool`（收集为可调用工具）、`commands.register`、`plugins.exports.publish`（导出方法）。
- 调用时通过桥接分发到对应 `mcp.tool:<id>` handler、命令 handler 或导出函数，单次调用 30 秒超时保护。插件子进程在停用插件、卸载插件或 NexusControl 关闭时自动回收。

> **主题插件一键应用**：包含 `contributes.themes` 的主题包（如 `octopus.theme-apple-glass` 等）无需运行后台代码。安装后点击「工具 / 主题」，页面会列出包内全部主题色板预览，点击「一键应用此主题」会把主题 JSON 的颜色映射为 NexusControl CSS 变量（`--bg`、`--surface`、`--accent`、`--text` 等），写入外观中心并立即全局生效；可随时到「外观」页切回默认清亮白主题。

**调试与代理环境变量**：

- `NEXUS_OCTO_MARKET_URL`：自定义 Octopus 市场基础地址（默认 `https://octoterm.si`）。
- `NEXUS_OCTO_MARKET_TRUST=1`：仅用于本地联调，允许非 HTTPS 和跨源下载地址（公网部署请勿开启）。

## 二、工作技能（Skills，对齐 Octopus `SKILL.md` 规范）

每个技能是一个标准目录，内含带 YAML frontmatter 的 `SKILL.md`：

```markdown
---
name: code-review
description: 结构化代码审查清单
version: 1.0.0
---
# 代码审查步骤
1. 先检查权限与输入校验...
```

### 使用方式

1. **内置技能市场**：「工作技能」页内置 12 个精选技能（代码审查、安全审计、Commit 规范、PR 描述生成、单元测试设计、根因定位、重构建议、TypeScript 严格类型、SQLite 最佳实践、Docker 部署、Bot 团队协作 `/handoff`、Octopus 插件开发），支持单个「一键安装」或「一键安装全部 12 个内置技能」。
2. **手动新建/编辑**：填写名称、描述、正文即可保存为 `SKILL.md`。用户级技能存放在 `<dataDir>/skills/<slug>/`，项目级存放在 `<projectRoot>/.nexus/skills/<slug>/`。
3. **URL / GitHub 导入**：
   - 直接粘贴原始 `SKILL.md` 的 URL；
   - 粘贴 `.zip` 或 `.tar.gz` 压缩包 URL（带 Zip Slip 防护与体积上限，可填写期望的 `sha256` 强制校验）；
   - 直接粘贴 GitHub 目录链接（形如 `https://github.com/<owner>/<repo>/tree/<ref>/<path>`），自动转换为 codeload tar.gz 下载并提取其中的 `SKILL.md`；勾选「使用已连接的 GitHub Token」可拉取私有仓库技能（Token 仅在请求头内存使用，不写入技能文件）。
   - 所有远程下载均经过 SSRF 安全检查，禁止访问内网与云元数据地址（本机回环地址仅限明确测试场景）。

### 一键同步到 8 种编码工具目录

点击任意技能的「管理与同步」，可查看当前 8 个目标目录的安装状态（通过 `.skill-meta.json` 版本标记或 frontmatter 判断），勾选后一键原子同步（先写临时目录再替换，避免半写文件）：

| 目标 ID | 客户端 | 全局目录 | 项目级目录 |
| --- | --- | --- | --- |
| `agents` | 通用 Agents 标准目录 | `~/.agents/skills` | `<root>/.agents/skills` |
| `claude` | Claude Code | `~/.claude/skills` | `<root>/.claude/skills` |
| `codex` | Codex | `~/.codex/skills` | `<root>/.codex/skills` |
| `codebuddy` | CodeBuddy | `~/.codebuddy/skills` | `<root>/.codebuddy/skills` |
| `cursor` | Cursor | `~/.cursor/skills` | `<root>/.cursor/skills` |
| `gemini` | Gemini CLI | `~/.gemini/skills` | `<root>/.gemini/skills` |
| `zcode` | ZCode | `~/.zcode/skills` | `<root>/.zcode/skills` |
| `copilot` | GitHub Copilot | `~/.copilot/skills` | `<root>/.github/skills` |

此外支持填写「额外自定义父目录」（例如测试目录或自定义挂载点），会写入 `<父目录>/<slug>/SKILL.md`。删除技能时可选择是否同时清理已同步的目标目录。
