# 这个细胞的运行契约

- **闭包**：`cells/<id>/` 下的全部文件（`src/`、`docs/`、`catalog/`、`AGENTS.md`、`agent.json`、`vendor/`、`deps.json`），在浏览器 OPFS 里。
- **记忆**：`data/`（`sessions/<id>/session.jsonl`、`sessions/current`、`run.log`、`config.json`）。
- **快照**：`generations/<n>/`（`src/` 与 `AGENTS.md`，保留最近 3 代）。
- **构建**：站点启动层用 esbuild-wasm 把 `src/ui/main.tsx` 打成 ESM bundle；`vendor/` 里的 react、react-dom、react-markdown、remark-gfm 预打包文件作为 external 引用，跨代共用同一实例。
- **采纳**：`apply` 校验边界并构建成功后，当前回合结束由启动层导入新 bundle、调用 `mount(container, ctx)`，新 App 渲染进同一个 React root；失败时旧 bundle 继续服务。
- **工具**：`read` / `write` / `edit` / `list` / `js` / `apply`。`js` 在 Web Worker 里执行，注入同一套 `read/write/edit/list/log`；没有硬超时，模型可传 `timeout`，用户可停止回合来中断。
- **配置**：模型 baseURL / model / API Key 存在浏览器本地（站点主页），不在细胞目录里。
