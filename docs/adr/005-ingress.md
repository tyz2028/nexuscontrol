# ADR-005 统一 ingress 层

- 状态：已定稿（阶段 0，阶段 4 落地）
- 相关：阶段 4 公网入站安全、阶段 8 多平台 webhook

## 决策
- 所有外部请求（CF 隧道、IM webhook、匿名 UI 配置、/api/ui/background 等）先进入统一 `ingress` 层再分发到业务路由。
- ingress 职责：请求 ID 生成、来源识别（CF-Connecting-IP/X-Forwarded-For 仅在 `NEXUS_TRUST_PROXY` 配置的代理层数内采信）、速率限制（令牌桶，按 IP + 路由组）、签名/Origin/CSRF 校验、审计埋点。
- 校验规则：
  - IM webhook：HMAC-SHA256 签名（时间戳 ±5min 防重放）+ 恒定时间比较；伪造签名 → 403 并记审计。
  - 带 Cookie 的写请求：校验 `Origin`/`Referer` 同源；非 GET 要求自定义头 `X-Nexus-CSRF: 1`（双重提交）。
  - 匿名端点组默认 60 req/min/IP。
- TLS 终止位置：默认由反代/CF 终止，控制台只信任显式配置的代理；`NEXUS_TRUST_PROXY=0|1|2` 说明写入部署文档。

## 理由
- 校验与限流集中一处，避免每个路由各写一遍导致遗漏（对应规格硬性约束“所有对外端点必须有速率限制和签名校验”）。

## 后果
- 路由注册时需声明 `ingress` 策略组（public/api/webhook/sensitive）。

## 验收
- 阶段 4 测试：伪造 webhook 签名 403；匿名端点超过 60 req/min 返回 429；跨站 Origin 写请求被拒。
