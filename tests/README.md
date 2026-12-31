# tests

测试按“在哪个环境里必须成立”和“证明到哪一层”分层；cell 自带的测试与站点仓库测试
是两套所有权，不互相替代。

## Cell 测试

cell 源码旁的 `src/**/*.test.ts(x)` 归 cell 所有，放在 cell 闭包里，由 cell 的
`test` 工具运行。`test` 工具是 agent 用的入口，不是页面按钮；它在当前 cell 的隐藏同源
iframe 里用真实浏览器执行测试，没有 Node、npm 或 jsdom。

- `*.test.ts(x)`：可移植测试。必须能在浏览器通过；同时由仓库 `pnpm test` 在 Node 跑，
  作为快速反馈。不能用 `node:*`，不能导入 `tests/` 或仓库 fixture。
- `*.browser.test.ts(x)`：只能在浏览器跑的测试，例如真实 DOM、CSS、OPFS 或 Worker。
  仓库 `pnpm test` 排除它们；cell 的 `test` 工具和模板契约 e2e 会运行。
- 每个测试文件在独立的 iframe 中运行；测试文件里的 `import { describe, it, expect }
  from "vitest"` 在 cell 浏览器里映射到 `src/host/test-shim.js`，在 Node 里使用真实
  Vitest。shim 只覆盖模板使用的子集：`describe`/`it`/`expect`、常用 matcher、`not`、
  `resolves`/`rejects` 和不对称 matcher；没有 `vi`、快照、伪造计时器或 hooks。
- 测试用假边界：假 `Vfs`、假 `CellApi`、假 fetch。需要真实浏览器行为才使用真实 DOM；
  cell 测试不启动站点、模型或 registry。

`test` 工具在 `src/host/` 有单测（结果格式化、发现/过滤/聚合、shim 语义）；真实打包、
iframe 执行和失败路径由仓库 e2e 覆盖。测试工具自己也被 cell 测试运行，因此模板契约
e2e 是外层校验。

## 仓库测试

- `pnpm test`：Node 和 Vitest，不依赖 `dist/` 或浏览器。包含 `template/src/**/*.test.ts(x)`
  中的可移植 cell 测试、`tests/unit/` 的站点纯函数、`tests/integration/` 的仓库级
  检查（包括模板的 apply 边界）。
- `pnpm test:e2e`：浏览器场景（headless Chrome）。先 `pnpm build`，再跑
  `vitest.e2e.config.ts` 收录的 `tests/e2e/**/*.e2e.ts`。每个文件启动独立的静态站点、
  stub 模型、registry 和浏览器；临时 profile 与端口由 harness 分配并清理。除了创建、
  构建、换代、页面更新、构建缓存、工具、依赖、类型检查、文件页、PWA 和移动端场景，还包括：
  - 用真实 `test` 工具运行模板全部 cell 测试的契约场景；它证明模板测试全部浏览器可跑；
  - 通过临时 cell 夹具验证失败、Node 导入、语法错误、无用例文件、真实 DOM/CSS、文件隔离
    和过滤等运行器行为。
- `pnpm probe`：浏览器核心生命周期冒烟，等同只跑 `tests/e2e/cell-lifecycle.e2e.ts`。
- `pnpm verify`：`build + check + test + test:e2e`。

站点纯函数和不依赖浏览器的跨模块逻辑留在 Node；需要真实浏览器 API 的站点行为放
`tests/e2e/`。cell 的浏览器测试属于 cell，不放进 `tests/`；完整站点集成不属于 cell
工具，留在 `tests/e2e/`。

## 放哪里

- cell 模块的单测或纯跨模块测试：源码旁，`template/src/**/*.test.ts(x)`。
- cell 的真实 DOM/CSS/OPFS/Worker 测试：源码旁，`template/src/**/*.browser.test.ts(x)`。
- 站点纯函数：`tests/unit/`。
- 仓库级跨模块/模板边界检查：`tests/integration/`。
- 浏览器场景：`tests/e2e/`；浏览器辅助与 fixture：`tests/support/`、`tests/e2e/fixtures/`。
- 只跑一个文件或一组：
  - `pnpm test template/src/host/history.test.ts`
  - `pnpm test tests/integration`
  - `pnpm test:e2e tests/e2e/cell-tests.e2e.ts`

## 约定

- 浏览器只跑 Chrome；需要本机可执行的 `google-chrome`（可用 `CHROME_BIN` 覆盖）。
- 每个 e2e 文件自己创建和关闭环境；文件内共享同一 cell 的步骤按声明顺序执行。
- e2e 的静态站点服务器模拟 Cloudflare Pages 的 clean URL：`.html` 请求返回 308，
  无扩展名路径服务对应的 `.html` 文件；测试 iframe 不依赖这种重定向导航。
- 不要在 e2e 里写死端口或固定 profile 路径；用 `tests/support/env.mjs` 与
  `tests/support/browser.mjs`。
- 新增浏览器 API 依赖（OPFS、sync access handle、Blob Worker）时，优先补一个
  `tests/e2e/opfs-session.e2e.ts` 式的最小页面测试，再补完整站点场景。
- 模板里的测试不能导入 `node:*` 或依赖 `jsdom`；需要 Node 的测试不属于模板。
- `test` 工具只读当前源码，不调用 `apply`；类型用 `verify`，构建与换代用 `apply`。
