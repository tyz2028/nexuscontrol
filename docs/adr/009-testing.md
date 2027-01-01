# ADR-009 测试框架与故障注入

- 状态：已定稿（阶段 0，贯穿全阶段）

## 决策
- 单测/集成：**vitest**（node 环境，forks 池，单文件隔离临时数据目录）。
- E2E：**@playwright/test** + 系统 Chromium（`CHROMIUM_PATH` 覆盖默认 `/usr/bin/chromium`）。
- 失败路径统一通过环境变量注入：`NEXUS_FAULT_INJECT=translate_down,gateway_timeout,notifier_fail,crash_in_step`（逗号分隔，运行时可读）。
- 崩溃恢复测试：测试进程以 `NEXUS_FAULT_INJECT=crash_in_step` fork 子进程执行任务，子进程在 Step 执行中 `process.kill(pid,'SIGKILL')`，父进程重启应用后断言状态机恢复结果。
- 每个阶段验收至少一条失败/降级路径自动化测试；CI 跑全量 `npm test`。

## 理由
- 规格指定；vitest 与 TS/ESM 无缝，playwright 适合真实浏览器验收登录/主题/上传。

## 验收
- `npm test` 全绿；E2E 覆盖初始化 → 登录 → 任务 → 主题切换 → 故障注入降级。
