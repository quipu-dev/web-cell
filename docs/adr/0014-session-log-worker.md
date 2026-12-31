# 会话日志的追加与读取交给 cell 自己的 Worker

- 状态：已接受
- 日期：2026-12-30

## 背景

会话 JSONL 每次追加都整读整写；流式 partial 每 400ms 追加一次，长会话（数 MB）上的成本随文件线性增长，且并发追加会因读-改-写竞争丢失记录或重复 `seq`。OPFS 的 `FileSystemWritableFileStream` 没有追加模式；`createWritable({keepExistingData: true})` 仍是整文件复制。`createSyncAccessHandle` 只存在于 Worker，且打开期间独占文件；主线程读取（`getFile()`）仍可用。

## 决定

1. 整个 `SessionStore`（读、写、列表、当前指针、删除、重命名）搬进 cell 自己的 Worker：`src/host/session-worker.js`。主线程的 `src/host/session-client.ts` 只做消息转发；Worker 源码由 host 从本 cell 的 OPFS 源文件读出，用 Blob module Worker 启动。Worker 不可用或源码缺失时，主线程退回旧的 `Vfs` 版 `SessionStore`。
2. 追加由 Worker 内的会话层完成：读文件尾部得到最后一条合法记录的 `seq` 和当前大小（只读尾部窗口，必要时扩大），再让底层以“每次操作打开一个 sync access handle → 校验 `getSize()` 等于预期大小 → 在末尾写入 → `flush` → 关闭”的方式追加。大小不等返回冲突并重读重试；打开遇到 `NoModificationAllowedError` 时退避重试；`createSyncAccessHandle` 缺失时退回整文件重写的旧行为。不依赖 Web Locks。
3. 文件内容读取在 Worker 内使用 `getFile()` 快照（不拿独占句柄），只有追加走 sync handle；目录枚举、删除、指针写入仍用异步 OPFS API。每个 Worker 内同一 session 的追加按 Promise 队列串行化。
4. `seq` 与记录格式逻辑位于 Worker 的会话层；主线程不再解析整份 JSONL（结构化克隆的读取仍在）。Worker 不改变 partial 继续写入 JSONL 的约定，也不引入上下文预算/裁剪。
5. Worker 作为 cell 的源码文件随模板复制。多个标签页或新旧宿主只会通过独占句柄、大小校验与重试保证单条追加不丢；站点按 [0018](0018-cell-single-tab.md) 给 cell 路由独占租约，同一 cell 同时只在一个标签页打开，不再有多个标签页同时驱动同一 cell 的回合。

## 代价

- `session-worker.js` 是自包含 JS（不能从 Blob Worker 导入 cell 的其它模块），不参与 `tsc` / `verify` 的类型检查；Node 单测用内存文件适配器直接导入它验证格式、尾部扫描、冲突重试与回退。
- 每次追加一次打开/关闭 sync handle 有开销（毫秒级每次），换来不长期占锁、可跨宿主代际、可与外部编辑共存。
- 读取仍会返回完整记录并跨 Worker 克隆；`history` / `buildMessages` / `list` 的全量解析成本未改变。
