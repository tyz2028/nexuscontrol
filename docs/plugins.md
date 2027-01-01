# 插件运行时、签名与市场

NexusControl 的插件体系由四部分组成：**清单规范**（`plugin.json`）、**隔离运行时**（子进程 + vm + 受控 fetch）、**签名链**（Ed25519）和**市场索引**（`plugins.json`）。控制台默认读取官方市场 [`tyz2028/nexus-plugins`](https://github.com/tyz2028/nexus-plugins) 的 `plugins.json`，可用 `NEXUS_PLUGIN_REGISTRY_URL` 指向自建市场。

## 1. 插件包结构

```
my-plugin/
  plugin.json         清单（必需）
  index.js            入口脚本（CommonJS，默认 index.js）
  signature.json      签名（发布包内必需；本地开发插件可无）
  skills/             可选，声明之外的附加资源
```

`plugin.json` 字段（完整 JSON Schema 见市场仓库 `schema/plugin.schema.json`）：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 小写字母/数字/`._-`，2–64 位，全局唯一 |
| `name` | 是 | 展示名 |
| `version` | 是 | 语义化版本 |
| `description` | 否 | 一句话说明 |
| `author` / `homepage` | 否 | 来源信息 |
| `entry` | 否 | 入口脚本，默认 `index.js` |
| `permissions` | 否 | 需要人工审批的能力，目前为 `net:fetch` |
| `allowedHosts` | 否 | `net:fetch` 主机白名单，支持 `*.example.com` 与 `*` |
| `skills` | 否 | 声明式技能：`[{ name, description, prompt }]`，安装后写入全局 Skills 表 |
| `dsh` | 否 | 与 DSH 插件格式兼容的扩展字段，原样保留 |

入口脚本示例（`module.exports` 或 `export default` 均可）：

```js
module.exports = {
  tools: {
    greet: async (input, ctx) => ({ message: `你好，${input.name || '世界'}！` }),
  },
};
```

导出契约：`{ tools: { <工具名>: async (input, ctx) => 结果 } }`，单次调用最长 10 秒。`ctx` 含：

- `ctx.fetch(url, init?)`：仅当插件声明 `net:fetch` 且已获批、且目标主机在 `allowedHosts` 内时可用；自动跟随重定向被禁（`redirect: 'manual'`），单次 8 秒超时；未获授权时为 `undefined`。
- `ctx.log(...)`：日志会被截获并返回给调用方（不会污染宿主 stdout）。

## 2. 安全模型

插件运行在独立 Node 子进程中，启动参数为：

```
node --permission --allow-fs-read=<插件目录> --allow-fs-read=<plugin-host.mjs> plugin-host.mjs
```

- **Node 权限模型**：子进程只能读取插件自身目录与宿主脚本，禁止写文件系统、禁止子进程、禁止 worker。
- **`node:vm` 隔离**：插件代码在无 `process` / `require` / `Buffer` 的上下文中执行，只注入最小 API（`console` 与 `ctx`）。
- **受控网络**：唯一的出站通道是宿主注入的 `ctx.fetch`，做主机白名单校验，不提供原始 `fetch`/`http`。
- **权限审批**：带 `permissions` 的插件安装后处于「待授权」，在「插件」页逐项批准后才会获得对应能力；调用未授权的工具返回 409 `APPROVAL_REQUIRED` 与审批单号。
- **隔离环境变量**：子进程只继承 `PATH`、`NODE_ENV`、`SSL_CERT_FILE`、`NODE_EXTRA_CA_CERTS`、`HTTP(S)_PROXY`、`NO_PROXY`，不会看到主进程的任何密钥与数据目录路径。
- **调用审计**：每次工具调用（耗时、成功/失败、输出摘要）写入 `plugin_calls` 表。

### 三档安全模式

通过 `NEXUS_PLUGIN_SIGNATURE_MODE` 配置，或在设置页切换：

| 模式 | 市场安装 | 本地目录安装 | 适用场景 |
| --- | --- | --- | --- |
| `strict`（严格） | 必须验签通过 | 拒绝 | 生产环境 |
| `balanced`（平衡，默认） | 必须验签通过 | 仅 `plugin-dev-*` 前缀的插件可免签 | 日常使用 |
| `developer`（开发者） | 验签通过才能启用 | 允许未签名 | 本地开发调试 |

## 3. 签名链

签名算法为 Ed25519，签名对象是**规范化 JSON**（递归按键名排序后 `JSON.stringify`，见 `scripts/sign-lib.mjs` 的 `canonicalize`）。

1. **插件包签名**：对插件目录内除 `signature.json` 外的文件树计算摘要并签名，写入 `signature.json`（含 `keyId`）。安装时重新计算文件树并验签，任何文件被改动都会失败。
2. **索引签名**：市场 `plugins.json` 整体签名，未签名的索引直接拒绝（市场不可用）。每个条目另附 `sha256` 与包级 `signature`。
3. **可信公钥**：控制台只信任 `src/server/trusted-keys.ts` 内置公钥（当前 `nexus-release-2027`，带 `notBefore` / `notAfter` 有效期），过期即拒绝。
4. **安装流程**：拉取索引 → 验索引签名 → 下载 tgz → 校验 sha256 → 安全解包（防路径穿越、限 40MB）→ 验包签名 → 落盘并登记。

### 生成自己的插件密钥

```bash
node scripts/plugin-keygen.mjs
# 输出公钥（写入 src/server/trusted-keys.ts）与私钥（只保存在本地/CI Secret，切勿提交）
node scripts/plugin-sign.mjs plugins/my-plugin --key /path/to/private-key.b64
```

私钥也可通过环境变量 `NEXUS_PLUGIN_PRIVATE_KEY` 提供；`KEY_ID` 环境变量可覆盖密钥标识。

## 4. 发布到市场

市场仓库结构（[`tyz2028/nexus-plugins`](https://github.com/tyz2028/nexus-plugins)）：

```
plugins/<id>/           插件源码
packages/<id>-<ver>.tgz 打包产物
plugins.json            签名索引
schema/plugin.schema.json
```

发布步骤：

```bash
# 1. 在 plugins/ 下新增或修改插件
# 2. 重建压缩包与签名索引（私钥不入库）
node scripts/build-registry.mjs --dir /path/to/nexus-plugins --key /path/to/private-key.b64
# 3. 提交 plugins/、packages/、plugins.json 并推送
```

`build-registry.mjs` 会为每个插件打 tgz、计算 sha256、对插件目录签名，并把所有条目打包成带签名的 `plugins.json`。控制台端无需改动即可在「插件 → 插件市场」看到并安装。

## 5. 控制台内的操作路径

- **安装**：`POST /api/plugins/install` `{ id, version? }`（市场）或 `{ dir }`（本地目录，须位于 `<数据目录>/plugin-dev/` 下或在开发者模式，否则 403）。
- **列表 / 市场 / 安全模式**：`GET /api/plugins`、`GET /api/plugins/registry`、`GET /api/plugins/security`。
- **权限审批**：`GET /api/plugins/approvals`、`POST /api/plugins/approvals/:id/approve`、`POST /api/plugins/approvals/:id/deny`、`DELETE /api/plugins/:id/grants/:permission`（撤销已授予权限）。
- **调用工具**：`POST /api/plugins/:id/call` `{ tool, input }`。
- **启停/卸载**：`POST /api/plugins/:id/enable` `{ enabled }`、`DELETE /api/plugins/:id`。
- **Skills**：安装插件时其 `skills` 声明同步进 `skills` 表，安装后在「任务与 Agent → Skills」可见。

UI 上对应左侧「插件」页：市场卡片、已装插件表格（状态/权限/调用次数）、审批面板与工具调试框。
