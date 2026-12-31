# 这个仓库是一个纯前端细胞站点

站点启动层在 `site/`，种子细胞闭包在 `template/`。用户浏览器里的 cell 活在 OPFS 的
`cells/<id>/` 里；本仓库只提供站点和模板，不持有用户数据。

## 约定

- `site/` 不导入任何 cell 代码；`template/` 里的细胞源码由浏览器内的 esbuild-wasm 构建，不依赖本仓库的构建。
- cell 路由下，启动层只渲染加载中、加载失败（含 cell 已被另一个标签页占用的占用面）两个启动面和空容器；返回主页按钮、浮层、正文由 cell 源码渲染。宿主 CSS 只作用于主页与启动面，cell 在 `template/src/ui/base.css` 自带元素基线；离开 cell 时启动层清空 cell 的 `<style>`。
- 改 `template/src/shell/` 时保持与参考实现一致的边界：shell 只能导入 react / react-dom / react-markdown / remark-gfm 与 shell 内部；`shell.css` 只消费 `src/ui/tokens.css` 的变量。`apply` 的边界检查与 `pnpm test` 都锁这条。
- 细胞构建两个产物：宿主 `template/src/host/main.ts` 与页面 `template/src/ui/main.tsx`；`site/` 的运行时分别持有当前宿主与当前页面。页面与宿主不能运行时互导，只共享 `template/src/contract.ts` 的类型。`apply` 立即换宿主（调用它的回合在工具边界交接），页面产物变化只由读者点「更新」就地换新；决策见 `docs/adr/0011-host-page-generations.md`。
- cell 路由由站点按 cellId 用 Web Locks 独占租约：同一 cell 同时只在一个标签页打开，其他标签页显示占用面、不启动宿主；锁持有到离开路由，标签页关闭或崩溃由浏览器释放。页面隐藏、冻结或 bfcache 中仍持锁。决策见 `docs/adr/0018-cell-single-tab.md`。
- 宿主与页面需要 cell 私有的双向消息时，用运行时持有的 `ctx.link`（宿主）/`cell.link`（页面），类型是 `CellLink`：只连接当前一代宿主与当前页面，换代时重置，不跨代排队；对端不在时 `post` 返回 `false`。普通事件与方法仍分别走 `CellEvent` / `CellApi`。决策见 `docs/adr/0019-host-page-link.md`。
- 细胞工具面是 `js` / `read_image` / `apply` / `deps` / `verify` / `test`；文件操作全部在 `js` 里用 OPFS 原生 API 完成，不注入 helper；`read_image` 只按路径把图片读进上下文（复用附件库），不是通用文件工具；`test` 在当前 cell 的隐藏同源 iframe 里运行 `src/**/*.test.ts(x)`，测试环境是浏览器（没有 Node、不用 jsdom），只读当前源码、不构建不换代码。删除不可恢复；移动/重命名由脚本自己处理。决策见 `docs/adr/0012-js-only-file-tools.md`、`docs/adr/0013-read-image-tool.md` 与 `docs/adr/0017-browser-cell-tests.md`。
- 模板由构建产出版本与逐文件 SHA-256；主页自动检查版本，用户确认后才下载更新。首份模板自动预取到 OPFS `system/template/`，之后新建 cell 从缓存复制，且创建后留在主页，不自动打开。
- 机器配置在 OPFS `config/`（`AGENTS.md` / `models.json` / `settings.json` / `credentials.env`），由主页编辑；密钥只存在于 `config/credentials.env`，不进任何 tracked 文件或细胞目录。细胞级配置是 `cells/<id>/config.json`（可选 `model` pin 与 `maxFailures`），不随导出包走。
- 跟踪文件里不写本机绝对路径、主机名、密钥。
- 文档只写当前状态；决策与代价放 `docs/adr/`。

## 验证

```sh
pnpm build          # 产出 dist/site
pnpm check          # tsc --noEmit（template/src）
pnpm test           # Node 单测与跨层集成测试（vitest）
pnpm test:e2e       # 浏览器端到端场景（headless Chrome + stub 模型；先 build）
pnpm probe          # 核心生命周期浏览器冒烟（test:e2e 的子集；先 build）
pnpm verify         # build + check + test + test:e2e
```

改了 `site/` 或 `template/` 后跑 `pnpm verify`。测试分层与放置规则见 `tests/README.md`。
