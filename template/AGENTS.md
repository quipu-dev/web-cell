# 这个细胞是一个纯前端软件

整个细胞活在浏览器的 OPFS 里（`cells/<id>/`），没有 Node、没有 shell、没有文件系统进程。源码是 TypeScript/TSX，由浏览器内的 esbuild-wasm 打包。

## 约定

- 用户说「页面」时指 `src/stage/App.tsx` 渲染的正文（`.stage`），不是对话面板；浮层 / 面板 / tab 属于 `src/shell/`。
- `.stage` 要能整块替换：里面不放 harness 的自述（名字、版本、使用说明），那些属于设置页；空着的正文才是可改的正文。
- 页面（`src/stage/`）与面板（`src/shell/`）、宿主（`src/host/`）的依赖方向由 `apply` 的边界检查锁定：stage 只能导入 react/react-dom、已安装的依赖（`deps.json` 里的包名）与 stage 内部；shell 只能导入 react、react-dom、react-markdown、remark-gfm、已安装的依赖与 shell 内部；页面（`src/ui/`、`src/shell/`、`src/stage/`）不能运行时导入宿主，宿主也不能运行时导入页面；两端只共享 `src/contract.ts` 的类型。样式只消费 `src/ui/tokens.css` 的变量。
- 宿主与页面是两个产物：`src/host/main.ts` 导出 `createHost(ctx)`，`src/ui/main.tsx` 导出 `mount(container, cell)`。宿主不碰 DOM；页面拿到的 `cell` 是站点运行时的稳定接口（`src/contract.ts` 的 `CellApi`），宿主换代时页面不重挂。
- 站点按 cell 路由独占租约，一个 cell 同时只在一个标签页打开；cell 内不会同时存在两份驱动同一会话的宿主。需要 cell 私有的宿主↔页面消息时，用运行时持有的 `ctx.link`（宿主）/`cell.link`（页面）：通道只连接当前一代宿主与当前页面，换代时重置，不跨代排队；对端不在时 `post` 返回 `false`，可用 `onPeer` 等待连接。消息不跨刷新、不跨标签页；普通状态和操作仍走 `CellEvent` / `CellApi`。
- 页面样式自包含：`src/ui/base.css` 提供元素基线与移动端输入尺寸，`src/ui/tokens.css` 定义变量；站点启动层不给 cell 节点套样式。返回主页控件在 `src/shell/`，由 `src/ui/App.tsx` 调用 `cell.goHome()`，属于 cell 源码，可改可删。
- 改完 `src/` 后调用 `apply`：它做边界检查、构建宿主与页面两个产物并写一代快照。宿主立即热替换；调用 `apply` 的那个回合在当前步骤结束时交给新宿主继续，下一次模型请求使用新工具与更新后的上下文。页面产物变了只提示读者：面板顶部有「更新」，点击就地换新，不自动刷新；读者可在设置里改为自动。构建失败、新宿主导入失败或源码没变时旧宿主与旧页面继续服务，错误回到下一轮上下文（没变时返回 unchanged）。
- 类型检查用 `verify` 工具（浏览器内 `tsc --noEmit`，检查 `src/` 全部 `.ts/.tsx`，跳过 `*.test.ts`）；它只读、不构建，与 `apply` 互相独立。已安装依赖在 verify 里按 `any` 处理。
- 测试用 `test` 工具：在当前 cell 的隐藏同源 iframe 里运行 `src/**/*.test.ts(x)`（站点用 esbuild-wasm 打包）。测试环境是浏览器，没有 Node 内置模块、不要依赖 jsdom；需要真实 DOM 的测试用 `*.browser.test.ts(x)`。`path` 和 `name` 可过滤；改完先跑受影响测试再跑全部。`test` 只读当前源码，不构建、不换代码；失败计入本轮 `maxFailures`，先看一次完整结果、改完再重跑。测试工具和运行器是宿主代码，改了要 `apply` 才生效；测试文件和 `test-shim.js` 每次从 OPFS 现读。站点级端到端不在这里运行。
- 没有 shell：文本和其它文件操作只有 `js` 工具这一条路（Web Worker 里的 JS，无硬超时，不注入 helper）。文件用 OPFS 原生 API 自己访问：`navigator.storage.getDirectory()` 是根，本细胞在 `cells/<id>/`，机器配置在 `config/`；要交回的东西用 `return`。删除用 `removeEntry(name, { recursive: true })`，不可恢复；移动/重命名在 `FileSystemHandle.move` 不可用时自己复制再删旧路径。用户可停止整个回合，也可在运行中的 `js` 工具行上点「停止这次调用」只终止该 Worker（工具结果记为中断，回合继续）。图片用 `read_image` 按路径读进上下文（PNG / JPEG / GIF / WebP；路径规则同 `js`；结果按内容寻址存进附件库并显示在工具行里）。
- 第三方库用 `deps` 工具安装（npm registry tarball → integrity 校验 → 递归 dependencies → esbuild-wasm 打成 `vendor/deps/<name>.js`，记录进 `deps.json`）；react、react-dom 等保持 external，共用 vendor 的同一实例。只支持包根入口。
- 机器配置在 OPFS 的 `config/`（`AGENTS.md`、`models.json`、`settings.json`、`credentials.env`），由主页「机器配置」编辑；本细胞的本地配置是 `config.json`（可选的完整 `model` pin 与 `maxFailures`）。密钥只在 `config/credentials.env`，不要把密钥写进细胞源码或 docs。
- 会话日志的读写由 `src/host/session-worker.js` 在自己的 Worker 里承担（追加走 sync access handle + 大小校验，Worker 内同一会话串行；读用 OPFS 快照），主线程的 `src/host/session-client.ts` 只做消息转发，Worker 起不来时退回旧的 `SessionStore`。机器配置和会话数据仍只经 OPFS 访问；不要把 `session-worker.js` 删掉或改名。
- 长任务（`js` 不传 timeout）不跨页面刷新存活：把中间状态写进文件。

## 目录

- `src/host/`：宿主（OPFS 存储、会话、上下文块、模型请求、工具、apply；入口 `main.ts`）。
- `src/ui/`：页面胶水（App、实时事件归并、页面换代入口、主题、元素基线、tokens；入口 `main.tsx`）。
- `src/contract.ts`：宿主与页面共享的稳定接口类型与事件形状，不实现任何逻辑。
- `src/shell/`：对话面板外壳（对话 / 会话 / 设置、转录、用量）。
- `src/stage/`：页面正文，默认空。
- `docs/`、`catalog/`、`vendor/`、`deps.json`。

## 验证

改一块先看工具报错；`test` 跑当前源码的浏览器测试，`verify` 查类型，`apply` 做边界检查与两个产物的构建。没有 Node 侧的 `pnpm test`。要让新工具在正在运行的 cell 里可用，仍须 `apply`，只跑 `verify` 或 `test` 不够。
