---
description: 会话格式词表、读不了与只读的会话、插话、续跑预算与历史增量
---

入口：`src/host/session.ts`、`src/host/session-worker.js`、`src/host/session-client.ts`（格式、词表、状态、缓存）；`src/host/conversation.ts`（模型输入投影）；`src/host/turn.ts`、`src/host/resume-notice.ts`、`src/host/inbox.ts`（续跑与待发插话）；`src/host/history.ts`（历史投影与增量）；`src/ui/App.tsx`（页面游标与合并）。

- format 是固定词表身份：`SESSION_FORMATS` 在宿主与 Worker 各有一份相同副本，测试锁定对齐；`SESSION_FORMAT` 是当前写 format。新会话写当前 format；已知旧 format 原样读写；`session.v1.jsonl` 与缺 `format` 的 `version: 1` header 原位兼容。未知 format 或坏 header 的会话在列表里可见（未打开、未修改）；已知 format 含词表外记录时只读；当前会话读不了时新建会话，旧文件不动；不做自动转换。
- 追加在任何写入前检查该会话的词表；日志里已有词表外记录时拒绝追加。只读会话不能发送、插话、改名或续跑；自动恢复跳过它。
- 系统提示词按会话冻结：请求用会话里最新的 `session/prompt` 文本，不随宿主换代码改新文本。模型输入由 `conversation.ts` 从日志投影：插话按 `turn/request` 的携带位置进入，缺结果的工具调用补一条说明可能已生效的结果，未完成草稿接续，跨模型 reasoning 丢弃。待发插话由日志基线之后、未被任何请求列出的 steer 派生，不存宿主内存。
- 自动续跑每回合最多 2 次（`MAX_AUTO_RESUME`）；reload 交接与手动继续不设上限；预算耗尽写 `turn/abandon {reason:"limit"}` 并留待手动继续。
- `cell.history(after?)` 返回 `{head, prefix, items, cursor}`；只在完成的回合边界复用前缀，`head` 是提示词快照。页面按游标与 head 长度合并尾段，旧响应丢弃。Worker 按路径、大小与 mtime 缓存解析结果（最近 8 个），跨 Worker 的短暂读失败会重试。

验证：`pnpm test template/src/host/session.test.ts template/src/host/session-worker.test.ts template/src/host/conversation.test.ts template/src/host/turn.test.ts template/src/host/inbox.test.ts template/src/host/history.test.ts`，以及 `pnpm test:e2e tests/e2e/session-policy.e2e.ts`。
