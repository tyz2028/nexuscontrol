# ADR-007 SQLite 一致性快照

- 状态：已定稿（阶段 0，阶段 10 落地）
- 相关：阶段 10 自动备份、恢复与迁移

## 决策
- SQLite 备份统一使用 **`VACUUM INTO ?`**（在线一致性快照，不阻塞读、含 WAL 中已提交数据），备完执行 `PRAGMA integrity_check`；记录 `schema_version`、sha256、大小。
- 备份文件命名 `nexus-<UTC时间戳>-<schemaVersion>.db`；恢复前先对当前库做一份“恢复前快照”，恢复失败自动回滚。
- PostgreSQL 使用 `pg_dump --format=custom`（文档化命令，阶段 10 实现）。
- 恢复要求重新输入主密码：用备份库中的 users 记录校验，不匹配 → 409 并给恢复指引，不修改现有数据。

## 理由
- `VACUUM INTO` 是 SQLite 官方推荐的在线备份方式，自动处理 WAL 快照一致性，避免直接复制文件导致半提交页。

## 后果
- 备份与恢复期间写队列暂停（单写者队列可控）。

## 验收
- `tests/unit/backup.test.ts`：备份后 integrity_check=ok；错误主密码恢复被显式拒绝且原库未变；正确密码恢复成功。
