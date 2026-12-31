---
description: test：在当前 cell 的浏览器 iframe 中运行源码旁的测试
---

`test` 工具（`src/host/test.ts`、`test-runner.ts`、`test-shim.js`）读取当前 OPFS 里的
`src/**/*.test.ts(x)`，由站点用 esbuild-wasm 逐个打包，再在隐藏的同源 iframe 中执行：

- 测试环境是浏览器：有真实 DOM/CSS/OPFS/Worker，没有 Node 内置模块、npm 或 shell；
  `node:fs` 等导入在构建期报错。不要依赖 jsdom。
- `*.test.ts(x)` 是同时可在 Node 的 `pnpm test` 运行的可移植测试；需要真实 DOM 的测试放
  `*.browser.test.ts(x)`，它只在浏览器跑（仓库的 `pnpm test` 排除）。
- 每个测试文件一个独立 iframe；一个文件失败不会阻止其他文件。`path` 限定测试文件或目录，
  `name` 按测试名子串过滤。没有注册任何用例的文件算加载错误。
- 工具结果回到模型：通过返回摘要，失败返回文件、用例名和错误；失败会作为错误工具结果计入
  `maxFailures`。测试工具只读当前源码，不调用 `apply`、不换代码；`apply` 也不自动跑测试。
- 改完源码后先跑受影响的测试，再跑全部；类型用 `verify`，构建与换代用 `apply`。
- 站点级端到端（真实站点启动、模型、registry、宿主/页面换代）不在 `test` 工具里，由仓库
  的 `pnpm test:e2e` 覆盖。
