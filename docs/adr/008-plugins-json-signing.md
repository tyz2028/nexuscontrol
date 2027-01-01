# ADR-008 plugins.json 签名与 registry.yaml 防篡改

- 状态：已定稿（阶段 0，阶段 14 落地）

## 决策
- `nexus-plugins/registry.yaml` 一行一个 repo；仓库开启分支保护 + CODEOWNERS，合并需维护者审批，CI 禁止直接推主干。
- CI 每日爬取 stars / latest release / last commit，生成 `plugins.json`（含 schemaVersion、generatedAt、plugins[]、revokedKeys[]），并用**发布私钥（CI secret）Ed25519 签名**，产物为 `plugins.json` + `plugins.json.sig`。
- 控制台拉取 `plugins.json` 后用 ADR-004 内置公钥验签；验签失败或列表凭证不合法 → 使用上次成功缓存并提示（标灰，不阻塞其他功能）。
- 控制台拉起本地缓存时同样校验内容哈希，防止磁盘篡改。

## 理由
- 索引是供应链入口；静态索引 + 签名可避免运行时依赖 GitHub API 的可用性与限流问题，也避免索引被恶意篡改后分发恶意插件。

## 后果
- 发布私钥泄露需走 ADR-004 轮换与吊销流程。

## 验收
- 阶段 14 测试：篡改 plugins.json 任意字段 → 验签失败；无签名索引被拒绝；回退缓存生效。
