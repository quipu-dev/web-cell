# tests

测试按运行环境分层；放不进单层的测试不放进这里。

## 四层

- `pnpm test`：源码级 Node 测试，不依赖 `dist/` 或浏览器。包含 `template/src/**/*.test.ts` 的源码单测、`tests/unit/` 的站点纯函数测试、`tests/integration/` 的跨层集成测试（例如历史投影与实时投影的一致性）。
- `pnpm test:e2e`：浏览器场景（headless Chrome）。先 `pnpm build`，再跑 `vitest.e2e.config.ts` 收录的 `tests/e2e/**/*.e2e.ts`。每个文件启动独立的静态站点、stub 模型、registry 与浏览器；临时 profile 与端口由 harness 分配并在结束时清理。
- `pnpm probe`：浏览器核心生命周期冒烟，等同只跑 `tests/e2e/cell-lifecycle.e2e.ts`（同样先 `pnpm build`）。
- `pnpm verify`：`build + check + test + test:e2e`，改动 `site/` 或 `template/` 后的完整验证。

纯逻辑（会话尾部扫描、历史与实时投影、zip、路由）必须能在 Node 中测；只有确实依赖浏览器 API 的行为才放进 `tests/e2e/`。`tests/e2e/opfs-session.e2e.ts` 是轻量浏览器测试的例子：不启动站点或模型，只打开一个最小页面测 OPFS 与 Worker。

## 放哪里

- 单模块或单类的源码单测：放在源码旁边，`*.test.ts`（例如 `template/src/host/session-worker.test.ts`）。
- 站点纯函数：`tests/unit/`。
- 跨模块/跨层（宿主记录 → 页面投影）：`tests/integration/`。
- 浏览器场景：`tests/e2e/`；浏览器辅助与 fixture：`tests/support/`、`tests/e2e/fixtures/`。
- 只跑一个文件/一组：
  - `pnpm test template/src/host/session-worker.test.ts`
  - `pnpm test tests/integration`
  - `pnpm test:e2e tests/e2e/media.e2e.ts`

## 约定

- 浏览器只跑 Chrome；需要本机可执行的 `google-chrome`（可用 `CHROME_BIN` 覆盖）。
- 每个 e2e 文件自己创建和关闭环境；文件内共享同一 cell 的步骤按声明顺序执行，用于走完一条连续流程。
- 不要在 e2e 里写死端口或固定 profile 路径；用 `tests/support/env.mjs` 与 `tests/support/browser.mjs`。
- 新增浏览器 API 依赖（OPFS、sync access handle、Blob Worker）时，优先补一个 `tests/e2e/opfs-session.e2e.ts` 式的最小页面测试，再补完整站点场景。
