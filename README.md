# web-cell —— 纯前端的 softlet 细胞

一个静态网站，用浏览器 OPFS 当细胞的闭包与记忆：打开网站，填模型配置，新建一个 cell，
在对话面板里说话，agent 就会改 `src/` 里的 TypeScript 源码并 `apply`，页面（`.stage`）随
即长出新的界面。不需要 Node 进程、不需要文件系统、不需要后端。

- 站点地址：`https://softlet.pages.dev`（Cloudflare Pages 项目名 `softlet`；OPFS 按 origin 隔离，换域名等于换一套数据）。
- 细胞活在浏览器的 OPFS 里：`cells/<id>/`。主页有一个简单的文件浏览器，也是外部修复通道。

## 目录

| 路径 | 角色 |
|---|---|
| `site/` | 站点启动层：主页、文件浏览器、OPFS 适配、路由、esbuild-wasm 构建 Worker、依赖打包 Worker 与类型检查 Worker、cell 加载与换代。不被 cell 热换 |
| `template/` | 种子闭包：新建 cell 时复制进 OPFS。`src/host`（OPFS 存储/会话/模型/工具/apply）、`src/ui`（页面胶水与 tokens）、`src/shell`（对话面板外壳，复制自参考实现）、`src/stage`（页面正文，默认空）、`docs/`、`catalog/`、`AGENTS.md` |
| `scripts/build.mjs` | 产出 `dist/site/`：拷贝 site 与 template、生成 `template-manifest.json`、用 esbuild 预打包 `vendor/*.js`、拷贝 esbuild-wasm |
| `tools/probe.mjs` | 端到端探针：静态服务器 + stub 模型 + headless Chrome（CDP） |
| `docs/` | 本仓库的约定与决策记录；细胞自己的文档在 `template/docs/` |

## 命令

```sh
pnpm install
pnpm build          # 产出 dist/site
pnpm probe          # 端到端探针（需要本机有 google-chrome）
pnpm test           # 模板源码测试（host + shell 纯函数，Node 侧 vitest）
pnpm check          # tsc --noEmit（template/src，跳过 *.test.ts）
pnpm deploy         # 构建并用 wrangler 直传 Cloudflare Pages
```

首次部署前建一次项目：`wrangler pages project create softlet --production-branch main`。
之后 `pnpm deploy` 跑 `wrangler pages deploy`（配置在 `wrangler.toml`，输出目录 `dist/site`）。
认证用本机 `wrangler login`，或环境变量 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`。
预览部署是不同 origin，看不到生产域名的数据，不要用它。

## 运行模型

- **闭包**：`cells/<id>/`（`src/`、`vendor/`、`docs/`、`catalog/`、`AGENTS.md`、`agent.json`、`deps.json`）。
- **记忆**：`data/`（`sessions/<id>/session.jsonl`、`run.log`、`config.json`）；`generations/<n>/` 是源码快照（保留 3 代）。
- **机器配置**：OPFS `config/` 下的 `AGENTS.md`、`models.json`、`settings.json`、`credentials.env`，对标参考实现的 `~/.config/softlet`；主页「机器配置」提供快速设置与逐文件编辑。密钥只在 `credentials.env`，不进细胞目录、不随导出包走。
- **细胞配置**：`cells/<id>/config.json` 放可选的完整 `model` pin 与 `maxFailures`；没有 pin 就跟随机器默认。
- **构建**：站点启动层用 esbuild-wasm 在 Worker 里把 `src/ui/main.tsx` 打成 ESM bundle；`vendor/` 里的 react / react-dom / react-markdown / remark-gfm 预打包文件作为 external，跨代共用同一个 React 实例。
- **采纳**：`apply` 做边界检查（stage/shell 导入方向、shell.css 只消费 tokens）+ 构建 + 快照，成功后在当前回合结束时由启动层导入新 bundle、换掉页面；失败保留旧代码、错误回到模型上下文。
- **工具**：`read` / `write` / `edit` / `list` / `js` / `apply` / `deps` / `verify`。`js` 在 Web Worker 里执行，注入同一套 `read/write/edit/list/log`；没有硬超时（模型可传 `timeout`，用户可停止回合）。`verify` 在 Worker 里用站点静态资源提供的 TypeScript（`/ts/`：编译器、lib、React 类型）对 `src/` 跑 `tsc --noEmit`，与 `apply` 互相独立。`deps` 从 npm registry 安装依赖：校验 integrity、递归 `dependencies`、esbuild-wasm 打成一个 ESM chunk 放进 `vendor/deps/` 并记入 `deps.json`（react 等保持 external，共用细胞 vendor 实例）。
- **复制**：主页「导出 zip」把整个 cell 文件夹打成一个 zip（源码、记忆、快照、`vendor/`、`deps.json`、`config.json` 与二进制附件原样字节），导入 zip 总是铸新 id 并改写 `agent.json`；删除 = 删 `cells/<id>/`。主页卡片「重载」重新构建并挂载 cell，cell 加载失败时页面提供「重新加载页面」。
- **持久性**：主页显示 `storage.estimate()` 与是否已申请持久存储，可手动申请；新建 cell 时也会在用户手势内顺手调用 `storage.persist()`。
- **外部修复**：主页的文件浏览器直接读写 OPFS；写坏源码导致 cell 无法加载时，主页照常工作。

## 边界

站点启动层不导入任何 cell 代码；每个 cell 是 OPFS 里一份独立命名空间和一份自己的闭包源码，
互不 require、不共享状态、无权限层、无谱系、无升级通道。站点只做导航与文件存取。
