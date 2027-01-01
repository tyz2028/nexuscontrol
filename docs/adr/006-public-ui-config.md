# ADR-006 匿名端点字段级过滤

- 状态：已定稿（阶段 0，阶段 1a 实现，阶段 13 扩展）
- 相关：阶段 13 外观与吉祥物、阶段 8 权限

## 决策
- `GET /api/ui/public` 返回类型 `PublicUIConfig`，采用**白名单构造**而非黑名单删除。
- 白名单字段：`loginTitle, loginSubtitle, sidebarName, footerText, emptyStateText, theme, themes[]（仅 id/label/description）, backgroundUrl, mascot{id,name,size,enabled}, density, radius, fontFamily`。
- 另维护 `FORBIDDEN_UI_KEYS` 黑名单（adminPassword, providers, apiKeys, users, audit, databasePath, sessionSecret, credentials, permissions, plugins, backupPath, env, tokens），作为**纵深防御断言**：任何输出对象递归检查，命中即抛错（500 视为缺陷）而不是静默返回。
- 单元测试断言：向存储写入含敏感键的恶意配置后，公开端点输出既不包含黑名单键，也不包含未在白名单的字段。

## 理由
- 白名单天然免疫“新增字段忘记过滤”的泄漏；黑名单断言把错误暴露在测试阶段。

## 验收
- `tests/unit/publicUiConfig.test.ts`：白名单外字段全部剔除；注入黑名单键触发断言失败；匿名请求拿不到管理字段。
