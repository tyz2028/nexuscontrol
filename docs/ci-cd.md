# CI/CD 与自动发布

> 每次向 `main` 推送代码，GitHub Actions 自动完成：校验 → 计算版本 → 提交版本号 → 构建发行包 → 推送容器镜像 → 创建 GitHub Release。无需手动打 tag。

## 流水线总览

工作流文件：`.github/workflows/release.yml`（`CI & Release`）。

```
push main / PR ──► verify（类型检查 · 单测 · 构建 · 启动冒烟）
                              │
                              └─(仅 main)─► release
                                             1. 对齐 main 最新提交（fetch-depth: 0 取全部 tag）
                                             2. 按语义化版本计算下一个版本号
                                             3. npm version 同步 package.json / lockfile 并推送版本提交
                                             4. npm ci + npm run build（产物写入 dist/）
                                             5. 打包 nexuscontrol-vX.Y.Z.tar.gz + .sha256
                                             6. docker buildx 推送 ghcr.io/<owner>/nexuscontrol:vX.Y.Z 与 :latest
                                             7. gh release create/upload（幂等：已存在则 edit + upload --clobber）
```

- 触发：`push` 到 `main`、`pull_request` 到 `main`、`workflow_dispatch` 手动触发。
- 权限：顶层只读；`release` job 单独申请 `contents: write` + `packages: write`。
- 并发：`concurrency.group = ci-release-<ref>` 且 `cancel-in-progress: false`，同一分支发布串行，避免两次运行抢同一个版本号。
- PR 只跑 `verify`，不发布。

## 版本策略

版本号由流水线自动推导，默认**递增 patch**（`v0.1.0 → v0.1.1 → v0.1.2 …`）：

| 场景 | 行为 |
| --- | --- |
| 仓库里还没有 `v*` tag | 直接使用 `package.json` 的版本（首次为 `v0.1.0`） |
| `package.json` 版本 **高于** 最新 tag | 直接发布该版本（手动升 minor/major 的发版方式） |
| `package.json` 版本等于或低于最新 tag | 最新 tag 的 patch + 1，并自动提交 `chore(release): vX.Y.Z [skip ci]` |
| 目标 tag 已存在（失败重跑） | 继续向后跳一个 patch，保证不覆盖历史发行版 |

因此：

- 想发 **minor / major**：合并前把 `package.json` 的 `"version"` 改成 `0.2.0` / `1.0.0`，推送 `main` 即可，流水线会直接发 `v0.2.0` / `v1.0.0`。
- 日常合并：什么都不用改，自动 `v0.1.N+1`。
- `/healthz` 与 `/api/auth/status` 的 `version` 字段读取 `package.json`，会与发行 tag 保持一致。

## 每次发布产出

| 产物 | 位置 | 说明 |
| --- | --- | --- |
| `nexuscontrol-vX.Y.Z.tar.gz` | GitHub Release 资产 | 含 `dist/` 构建产物、源码、docs（不含截图）、部署脚本、Docker 文件、`.github/`；不含 `node_modules` 与测试凭据 |
| `nexuscontrol-vX.Y.Z.tar.gz.sha256` | GitHub Release 资产 | 校验文件，`sha256sum -c` 可直接验证 |
| `ghcr.io/<owner>/nexuscontrol:vX.Y.Z` 与 `:latest` | GHCR | 多阶段 Dockerfile 构建，非 root 运行、`mem_limit 256m` 约束由 compose 施加 |
| Release Notes | GitHub Release 页面 | 自动列出上一 tag 以来的非 merge 提交 + 部署命令 + 校验命令 |

## 使用发行包部署

```bash
# 方式一：直接从 GHCR 拉镜像
docker pull ghcr.io/<owner>/nexuscontrol:vX.Y.Z

# 方式二：发行包 + 一键部署
sha256sum -c nexuscontrol-vX.Y.Z.tar.gz.sha256
tar -xzf nexuscontrol-vX.Y.Z.tar.gz && cd nexuscontrol-vX.Y.Z
cp .env.example .env    # 修改 NEXUS_ADMIN_PASSWORD / NEXUS_BIND / NEXUS_TRANSLATE_BACKEND
./deploy.sh up
```

发行包内已含 `dist/`，`./deploy.sh up` 仍会按 Dockerfile 在容器内构建并启动。

## Secrets 与令牌

- 当前流水线**只需要 GitHub 内置的 `GITHUB_TOKEN`**（由 Actions 自动注入，仓库无需配置任何 Secret）。推送版本提交、创建 Release、推送 GHCR 镜像都使用它。
- 因此目前**不需要**把个人访问令牌填进仓库 Secret；个人令牌只用于本地首次推送/后续手工推送。
- 若后续需要让流水线触发其他工作流、绕过分支保护或推送到外部仓库，可在 `Settings → Secrets and variables → Actions` 新增 `RELEASE_TOKEN`，并在 `.github/workflows/release.yml` 的对应步骤把 `${{ secrets.GITHUB_TOKEN }}` 替换为 `${{ secrets.RELEASE_TOKEN }}`。
- 令牌轮换：拿到新令牌后，本地执行 `git remote set-url origin https://github.com/tyz2028/nexuscontrol.git` 即可，仓库里不保存任何令牌；若新增了 Secret，在 Settings 里直接覆盖更新。

## 需要的仓库设置（一次性）

1. 仓库为公开（`tyz2028/nexuscontrol`），默认分支 `main`。
2. `Settings → Actions → General`：Workflow permissions 保持默认的 `Read repository contents and packages permissions` 即可（job 内已显式申请写权限）。
3. `ghcr.io` 首次推送后，在个人 `Packages` 页面将包可见性设为 Public（或保持私有并 `docker login ghcr.io` 后拉取）。
4. 建议为 `main` 开启分支保护时，允许 `github-actions[bot]` 推送，或为发布提交放行；若开启强保护，可改用 `RELEASE_TOKEN` 并加入保护白名单。

## 手动重跑 / 回滚

- 重跑：`Actions → CI & Release → Run workflow`（选 `main`），或对失败的 run 点击 `Re-run jobs`。发布步骤幂等：已存在的 tag 会跳到下一个 patch，已存在的 Release 会被原地更新资产与说明。
- 回滚：`gh release edit vX.Y.Z --draft` 下架页面，或直接推荐用户部署上一个 tag 的资产/镜像；数据层回滚按 `docs/deployment.md` 的备份恢复流程执行。
- 发布失败排查顺序：`verify` 类型检查/单测 → 版本提交推送（分支保护/令牌权限）→ GHCR 登录与 `packages: write` → `gh release create` 的 `contents: write`。

## 已跑通的发布记录

| 触发提交 | 版本 | 说明 |
| --- | --- | --- |
| `25c5ddb` | `v0.1.0` | 首次发布：校验通过，产出发行包 + `.sha256`、GHCR `v0.1.0`/`latest` 镜像、GitHub Release |
| `eb85865` | `v0.1.1` | 验证自动递增 patch、自动生成 `chore(release): v0.1.1 [skip ci]` 提交、再次发布 |
| 打包清理（第三次推送） | `v0.1.2` | 移除发行包内误带的空 `release/` 目录 |

## 本地等价检查

推送前本地跑一遍与 `verify` 相同的步骤（`npm ci && npx tsc --noEmit && npx vitest run && npm run build`），并可用 `gh workflow run "CI & Release" --repo tyz2028/nexuscontrol` 手动触发验证。
