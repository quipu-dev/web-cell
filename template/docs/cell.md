# 这个细胞的运行契约

- **闭包**：`cells/<id>/` 下的全部文件（`src/`、`docs/`、`catalog/`、`AGENTS.md`、`agent.json`、`vendor/`、`deps.json`），在浏览器 OPFS 里。
- **记忆**：`data/`（`sessions/<id>/session.jsonl`、`sessions/current`、`run.log`、`config.json`）。
- **快照**：`generations/<n>/`（`src/` 与 `AGENTS.md`，保留最近 3 代）。
- **构建**：站点启动层用 esbuild-wasm 把 `src/ui/main.tsx` 打成 ESM bundle；`vendor/` 里的 react、react-dom、react-markdown、remark-gfm 预打包文件与 `deps.json` 指向的依赖 chunk（`vendor/deps/<name>.js`）作为 external 引用，跨代共用同一实例。
- **界面**：`src/ui/base.css` 提供元素基线，`src/ui/tokens.css` 定义主题变量；返回主页按钮在 `src/shell/`，调用 `ctx.goHome()`。站点启动层只保留加载中与加载失败面，不给 cell 节点套样式。
- **采纳**：`apply` 校验边界并构建成功后，当前回合结束由启动层导入新 bundle、调用 `mount(container, ctx)`，新 App 渲染进同一个 React root；失败时旧 bundle 继续服务。
- **工具**：`read` / `write` / `edit` / `list` / `js` / `apply` / `deps` / `verify`。`js` 在 Web Worker 里执行，注入同一套 `read/write/edit/list/log`；没有硬超时，模型可传 `timeout`，用户可停止回合，也可在运行中的 `js` 工具行上单次停止该调用（`cell.cancelTool(toolCallId)`，回合继续、结果记为中断）。`verify` 在 Worker 里用 TypeScript 做 `tsc --noEmit` 类型检查（站点静态资源 `/ts/` 提供编译器、lib 与 React 类型；`deps.json` 里的依赖按 `any` 处理；只查类型，不构建、不换代码）。`deps` 管理 npm 依赖：registry 元数据 + tarball、integrity 校验、递归 `dependencies`、esbuild-wasm 打包为单个 ESM chunk 写进 `vendor/deps/` 并更新 `deps.json`（含版本、integrity、chunk、external、依赖闭包）；react 等保持 external。同一包名只保留一个版本，包内依赖范围冲突报错；只支持包根入口。
- **配置**：机器级在 OPFS `config/`（`AGENTS.md` 进入 `project_instructions` 块、`models.json` 服务目录、`settings.json` 默认选择、`credentials.env` 密钥），主页「机器配置」可编辑；细胞级是 `cells/<id>/config.json`（可选完整 `model` pin 与 `maxFailures`）。解析顺序：代码默认 ← 机器默认 ← 细胞 pin；`settings.json` 选不到时 fail closed，不回落官方端点。整包导出（zip）包含整个细胞文件夹（含 `config.json` 与二进制附件）。同一回合里失败的工具结果累计达到 `maxFailures` 次（正整数或 `"off"`，默认 4）时，本轮以 `max_failures_reached` 失败结束。
