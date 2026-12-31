# 浏览器内 cell 测试：agent 的 `test` 工具，隐藏 iframe 执行

- 状态：已接受
- 日期：2026-12-31

## 背景

模板里的 `*.test.ts` 原先只在仓库 Node 侧由 Vitest 运行。cell 运行时没有 Node、shell
或 npm；`apply` 和 `verify` 都会跳过测试文件，所以浏览器里的 agent 只能改代码、查类型和
构建，不能验证逻辑。模板里还混有 `node:fs`、`node:zlib`、`node:crypto` 等只能在 Node
跑的测试。

直接在 Web Worker 里执行测试不够：当前 markdown 测试使用
`react-dom/server` 的 `renderToStaticMarkup`，它在没有 `document` 的 Worker 里会抛
`ReferenceError: document is not defined`（`react-dom/server.browser` 的流式入口才能在
Worker 里运行）。真实 DOM、CSS 和组件测试本来就需要一个浏览器 document，而宿主按
[0011](0011-host-page-generations.md) 不碰 DOM。给读者做测试按钮也没有必要：测试结果
是给模型修代码用的，按钮只能给人类看一份需要再交给 agent 解释的输出。

## 决定

1. 增加 `test` 工具，由 cell 宿主定义；测试运行器、发现、过滤、超时策略和
   `vitest` shim 都在 cell 源码里。站点新增两个低层能力：用 esbuild-wasm 打包一个测试
   入口，以及在隐藏的同源 iframe 中执行 bundle；`CellCtx` 用 `runTestFile` 借出它们。
   不增加 `CellApi` 方法，不做测试按钮或页签。测试 iframe 不加载单独的 HTML 文档：
   父页面在 `about:blank` 里注入只加载 `/test/runner.js` 的 HTML。Cloudflare Pages 会把
   `.html` 请求 308 到无扩展名路径，而 Service Worker 不能把重定向响应当作导航响应返回。
2. `test` 工具发现 `src/**/*.test.ts(x)`，逐个文件打包，每个文件在全新的 iframe 中执行。
   构建沿用 cell 的 vendor/deps 解析，并把 `vitest` 映射到内联 shim；Node 内置模块在
   构建期明确报错。iframe 有真实 DOM/CSS，`?raw` 读取文件和 CSS import 都由测试构建器
   处理。`react-dom/server` 的浏览器构建是站点测试资产，不进入 cell vendor。
3. 测试按环境分为两类：`*.test.ts(x)` 是可在 Node 和浏览器运行的可移植测试；
   `*.browser.test.ts(x)` 只能在浏览器运行，不进入 `pnpm test`，但会被 `test` 工具和
   模板契约 e2e 运行。测试不依赖 jsdom，测试文件仍然不做类型检查。
4. `pnpm test` 继续在 Node 跑可移植的 cell 测试与站点逻辑测试；`pnpm test:e2e` 新增长期
   契约场景：新建模板 cell，用真实 `test` 工具运行全部模板测试，并覆盖失败、Node import、
   语法错误、无用例、DOM/CSS、文件隔离和过滤。站点启动、模型 stub、registry、宿主/页面
   换代等完整站点场景仍只由仓库 e2e 运行，不在 cell 工具内。

## 代价

- 测试和 cell 代码同源同权限，能读 OPFS 与 `config/credentials.env`；这与 cell 源码本身
  的信任边界相同，不额外隔离测试。
- shim 只实现 `describe` / `it` / `expect` 的常用子集（现有模板用到的 matcher 加上
  `not`、`resolves`、`rejects` 和不对称 matcher），不支持 `vi`、快照、伪造计时器或
  自定义环境。
- 同源 iframe 与浏览器共享主线程；单测超时能覆盖异步等待，但同步死循环仍会卡住标签页。
- 测试工具和运行器是宿主源码，改了它们需要 `apply` 才生效；测试文件与 shim 每次从
  OPFS 现读。站点打包 Worker 和 iframe 能力不在 cell 源码里。
- 旧 cell 不自动迁移，也不会有测试入口；新模板 cell 才有。
- 测试文件仍不经过 `verify` 的类型检查；`verify` 只检查非测试源码。
