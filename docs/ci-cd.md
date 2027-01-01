# CI/CD 与自动发布

> 每次向 `main` 推送代码，GitHub Actions 自动完成：校验 → 计算版本 → 提交版本号 → 并行打包全平台产物（Linux/Windows/macOS、deb/rpm、Android、iOS、Docker）→ 汇总发布 npm 包与 GitHub Release。无需手动打 tag。

## 流水线总览

工作流文件：`.github/workflows/release.yml`（`CI & Release`）。

```
push main / PR ──► verify（类型检查 · 单测 · 构建 · npm 包内容检查 · 启动冒烟）
                              │
                         仅 main
                              ▼
                         version（计算下一个版本 → 推送版本提交到 main）
                              │
        ┌──────────┬──────────┼──────────┬──────────┐
        ▼          ▼          ▼          ▼          ▼
     package     android      ios       docker   （并行）
   Linux/Win/    Release   未签名 IPA   GHCR
   macOS/deb/     APK
     rpm
        └──────────┴──────────┴──────────┴──────────┘
                              ▼
                         release（汇总全部产物）
                           1. 下载 release-* artifacts
                           2. npm publish（已存在该版本则跳过）
                           3. 重新生成 checksums.txt
                           4. 生成变更日志 + 全平台安装说明
                           5. gh release create/upload（幂等）
```

- 触发：`push` 到 `main`、`pull_request` 到 `main`、`workflow_dispatch` 手动触发。
- 权限：顶层只读；`version` 申请 `contents: write`，`docker` 申请 `packages: write`，`release` 申请 `contents: write` + `id-token: write`。
- 并发：`concurrency.group = ci-release-<ref>` 且 `cancel-in-progress: false`，同一分支发布串行，避免两次运行抢同一个版本号。
- PR 只跑 `verify`，不发布。
- `android` / `ios` 标记了 `continue-on-error: true`；`release` 用 `if: always() && version/package/docker 成功` 兜底，即使移动端构建失败也照常发布其余产物。

## 版本策略

版本号由流水线自动推导，默认**递增 patch**：

| 场景 | 行为 |
| --- | --- |
| 仓库里还没有 `v*` tag | 直接使用 `package.json` 的版本 |
| `package.json` 版本 **高于** 最新 tag | 直接发布该版本（手动升 minor/major 的方式） |
| `package.json` 版本等于或低于最新 tag | 最新 tag 的 patch + 1，并自动提交 `chore(release): vX.Y.Z [skip ci]` |
| 目标 tag 已存在（失败重跑） | 继续向后跳一个 patch，保证不覆盖历史发行版 |

`version` job 先推送版本提交，后续 `package/android/ios/docker/release` 都以 `ref: main` 取该提交为基线；`version` 的 `outputs` 负责把版本号、tag、镜像名传给下游。

## 每次发布产出

| 产物 | 位置 | 说明 |
| --- | --- | --- |
| `nexuscontrol@X.Y.Z`（npm） | npmjs.com | `npm install -g nexuscontrol`，也可 `npx nexuscontrol`；包内只含 `dist/`、`bin/`、README、LICENSE |
| `nexuscontrol-vX.Y.Z.tar.gz` | GitHub Release | 源码 + 构建产物 + 部署脚本（本地 `package.sh` 产物，CI 中为 `package.sh` 输出之一） |
| `nexuscontrol-vX.Y.Z-linux-amd64.tar.gz` | GitHub Release | Linux 预构建包，含生产依赖与 `install-service.sh` |
| `nexuscontrol_X.Y.Z_amd64.deb` | GitHub Release | nfpm 构建，含 systemd 单元与 `/etc/nexuscontrol/nexus.env` |
| `nexuscontrol-X.Y.Z-1.x86_64.rpm` | GitHub Release | nfpm 构建 |
| `nexuscontrol-vX.Y.Z-windows-x64.zip` | GitHub Release | 便携包（内置 Node 22 运行时，首次运行装依赖） |
| `nexuscontrol-vX.Y.Z-windows-x64-setup.exe` | GitHub Release | NSIS 安装器（同一 zip 为载荷） |
| `nexuscontrol-vX.Y.Z-macos-universal.tar.gz` | GitHub Release | 需本机 Node 22+，附 LaunchAgent 模板 |
| `nexuscontrol-vX.Y.Z-android.apk` | GitHub Release | Android WebView 壳（debug 签名，可侧载） |
| `nexuscontrol-vX.Y.Z-ios-unsigned.ipa` | GitHub Release | 未签名 IPA，需自签（iOS job 失败时缺失，不阻塞发布） |
| `nexuscontrol-vX.Y.Z-harmony-source.zip` | GitHub Release | 鸿蒙 ArkTS 源码工程 |
| `checksums.txt` | GitHub Release | 汇总全部产物 SHA-256，`sha256sum -c` 验证 |
| `ghcr.io/<owner>/nexuscontrol:X.Y.Z` 与 `:latest` | GHCR | 多阶段 Dockerfile，非 root 运行 |
| Release Notes | GitHub Release 页面 | 上次 tag 以来的非 merge 提交 + 全平台安装说明 + 一键安装命令 |

## Secrets 与令牌

| Secret | 用途 | 备注 |
| --- | --- | --- |
| `GITHUB_TOKEN` | 推送版本提交、推 GHCR、创建 Release | Actions 自动注入，无需配置 |
| `NPM_TOKEN` | `npm publish` | npm granular token（仅 `tyz2028` 账号、`nexuscontrol` 包读写权限），已写入仓库 Actions Secrets；不落地在仓库文件中 |

- 在 `Settings → Secrets and variables → Actions` 里更新或轮换 `NPM_TOKEN` 即可，仓库代码只引用 `${{ secrets.NPM_TOKEN }}`。
- 未配置 `NPM_TOKEN` 时发布步骤会输出 warning 并跳过 npm，Release 其他产物照常发布。
- npm 发布步骤幂等：先用 `npm view nexuscontrol@<version>` 检查，已存在则跳过；发布失败重试 3 次。
- npm granular token 若设置了有效期，到期前需在 npm 网站重新生成并更新该 Secret（GitHub 会在 60 天/90 天前提醒部分类型的过期 Secret）。
- 不要在任何提交里写入真实令牌；`scripts/plugin-keygen.mjs` 输出的插件签名私钥同样只放本地或 CI Secret，绝不入库。

## 需要的仓库设置（一次性）

1. 仓库公开（`tyz2028/nexuscontrol`），默认分支 `main`。
2. `Settings → Actions → General`：Workflow permissions 保持默认只读即可（job 内已按需申请）。
3. `ghcr.io` 首次推送后在 Packages 页面将包可见性设为 Public（或保持私有并先 `docker login ghcr.io`）。
4. npm 侧：包名 `nexuscontrol` 归属 `tyz2028`，发布令牌为 granular token 且带 `Read and write` 权限（同时需要 `packages:read` 以便发布后核对）。

## 手动重跑 / 回滚

- 重跑：`Actions → CI & Release → Run workflow`（选 `main`），或对失败 run 点 `Re-run jobs`。发布步骤幂等：已存在 tag 会跳到下一个 patch，已存在 Release 原地更新资产与说明，已存在 npm 版本自动跳过。
- 回滚：`gh release edit vX.Y.Z --draft` 下架页面，或推荐部署上一个 tag；npm 侧可 `npm deprecate nexuscontrol@X.Y.Z "原因"` 提示用户降级（npm 不支持删除已发布版本后重发同版本号）。数据层回滚按 `docs/deployment.md` 的备份恢复流程。
- 发布失败排查顺序：`verify` 类型检查/单测 → `version` 提交推送（分支保护/令牌权限）→ `package` 的 `package.sh`/nfpm/NSIS → `android` Gradle 与 SDK 版本 → `ios` 的 XcodeGen/xcodebuild → `docker` 登录与 `packages: write` → `release` 的 npm 鉴权与 `gh release` 权限。

## 已跑通的发布记录

| 版本 | 说明 |
| --- | --- |
| `v0.1.0` | 首次发布：校验通过，产出发行包 + `.sha256`、GHCR 镜像、GitHub Release |
| `v0.1.1` | 验证自动递增 patch、自动生成 `chore(release): v0.1.1 [skip ci]` 提交 |
| `v0.1.2` | 修复发行包误带空 `release/` 目录 |
| `v0.2.0` | 七 job 流水线：全平台安装包、npm 发布（`nexuscontrol@0.2.0` 可安装）、插件/隧道等新功能；Android/iOS 构建失败但被 `always()` 兜底，未阻塞发布 |
| `v0.2.1` | 修复 Android SDK 与 iOS 部署目标后七 job 全绿：Release 同时包含 APK 与未签名 IPA，npm `latest` 指向 `0.2.1`，校验和验证通过 |

## 本地等价检查

推送前本地跑一遍与 `verify` 相同的步骤：

```bash
npm ci && npx tsc --noEmit && npx vitest run && npm run build && npm pack --dry-run
```

打包相关可本地预演：`bash scripts/package.sh`（需 `zip`，可选 `nfpm`、`nsis`），以及 `cd platforms/android && ./gradlew assembleRelease`。全部通过后 `git push` 即自动发布，也可 `gh workflow run "CI & Release" --repo tyz2028/nexuscontrol` 手动触发。
