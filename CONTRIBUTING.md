# 参与贡献 NexusControl

感谢你愿意改进 NexusControl！请先阅读以下约定，让协作更顺畅。

## 开发环境

- Node.js **22+**（`node -v`），npm 10+
- 可选：`/usr/bin/chromium`（端到端测试与截图）、Docker、Android SDK（构建 APK）

```bash
npm ci
npm run dev            # tsx watch，默认 http://127.0.0.1:8080
npx vitest run         # 单测与集成测试（约 80 项）
npx playwright test    # E2E（自动在 8099 端口起测试服务）
npm run build          # tsc + 复制前端与插件宿主
```

## 提交规范

提交信息使用中文，推荐 Conventional Commits 前缀：`feat:`、`fix:`、`docs:`、`ci:`、`refactor:`、`chore:`。
修改 `main` 分支会用 GitHub Actions 自动校验、递增版本、发布 npm 包 / GHCR 镜像 / 全平台安装包。

## 代码约定

- 后端位于 `src/server/`（TypeScript ESM），新增模块需通过 `createApp` 注入，并在 `App` 接口暴露。
- 所有 `/api/*` 路由必须：分组 `api`（或明确理由的 `public`/`auth`）、校验会话、写操作记入审计、使用 `HttpError` 返回结构化错误。
- 敏感配置（Token、SSH 凭证、连接器配置）必须用主密码派生 DEK 经 AES-256-GCM 加密后入库，不得明文落盘或回显。
- 前端位于 `src/web/`（零构建 Vanilla SPA）：新增视图需同时补充 `NAV`、`viewHTML`、`refreshCurrent`、事件委托与 i18n 键；移动端底部 Tab 必须可用。
- 失败路径（后端不可用、权限拒绝、签名错误、限流、超时）必须显式降级并给出可操作提示，不允许静默吞错。
- SQLite 变更通过 `src/server/db.ts` 的增量 migration（`0004_…`），禁止修改已发布迁移；保持 WAL、外键与 `busy_timeout=5000`。

## 插件贡献

插件源码在独立仓库 [tyz2028/nexus-plugins](https://github.com/tyz2028/nexus-plugins) 维护；本仓库提供签名与索引构建脚本（`scripts/plugin-sign.mjs`、`scripts/build-registry.mjs`）。插件必须声明最小权限，网络访问需配合 `allowedHosts` 白名单。

## 测试要求

- 修复缺陷请添加能复现问题的自动化测试（单元或 E2E）。
- 涉及 UI 的变更请更新 `docs/screenshots/` 截图（`node scripts/screenshots.mjs`）。
- 涉及打包脚本的变更请运行 `VERSION=x.y.z TAG=vx.y.z bash scripts/package.sh` 验证产物。

## 安全

漏洞请通过 GitHub Security Advisory 私密报告，切勿公开提交 Issue 或 PR。详见 [SECURITY.md](SECURITY.md)。

## 表达规范：禁用 emoji

界面文案、文档、CLI 输出与 Release Notes 中不使用 emoji 或装饰性符号（包括勾叉类、火箭、星星等 Unicode 图形符号）；状态用中文文字（`已完成`、`部分完成`）或 `[OK]` / `[WARN]` / `[FAIL]` 表达，图标使用内联 SVG 或 `src/web/icons/` 中的图片资源。
