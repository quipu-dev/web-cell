# 这个细胞是一个纯前端软件

整个细胞活在浏览器的 OPFS 里（`cells/<id>/`），没有 Node、没有 shell、没有文件系统进程。源码是 TypeScript/TSX，由浏览器内的 esbuild-wasm 打包。

## 约定

- 用户说「页面」时指 `src/stage/App.tsx` 渲染的正文（`.stage`），不是对话面板；浮层 / 面板 / tab 属于 `src/shell/`。
- `.stage` 要能整块替换：里面不放 harness 的自述（名字、版本、使用说明），那些属于设置页；空着的正文才是可改的正文。
- 页面（`src/stage/`）与面板（`src/shell/`）、宿主（`src/host/`）的依赖方向由 `apply` 的边界检查锁定：stage 只能导入 react/react-dom、已安装的依赖（`deps.json` 里的包名）与 stage 内部；shell 只能导入 react、react-dom、react-markdown、remark-gfm、已安装的依赖与 shell 内部；样式只消费 `src/ui/tokens.css` 的变量。
- 页面样式自包含：`src/ui/base.css` 提供元素基线与移动端输入尺寸，`src/ui/tokens.css` 定义变量；站点启动层不给 cell 节点套样式。返回主页控件在 `src/shell/`，由 `src/ui/App.tsx` 传入 `ctx.goHome()`，属于 cell 源码，可改可删。
- 改完 `src/` 后调用 `apply`：它做边界检查、构建、写一代快照，并在当前回合结束后热替换页面。构建失败时旧代码继续服务，错误回到下一轮上下文。
- 类型检查用 `verify` 工具（浏览器内 `tsc --noEmit`，检查 `src/` 全部 `.ts/.tsx`，跳过 `*.test.ts`）；它只读、不构建，与 `apply` 互相独立。已安装依赖在 verify 里按 `any` 处理。
- 没有 shell：执行代码用 `js` 工具（Web Worker 里的 JS，注入 `read/write/edit/list/log`，无硬超时）。用户可停止整个回合，也可在运行中的 `js` 工具行上点「停止这次调用」只终止该 Worker（工具结果记为中断，回合继续）；`write` / `edit` / `list` 工具只是 `js` 的快捷方式，同一套宿主函数。
- 第三方库用 `deps` 工具安装（npm registry tarball → integrity 校验 → 递归 dependencies → esbuild-wasm 打成 `vendor/deps/<name>.js`，记录进 `deps.json`）；react、react-dom 等保持 external，共用 vendor 的同一实例。只支持包根入口。
- 机器配置在 OPFS 的 `config/`（`AGENTS.md`、`models.json`、`settings.json`、`credentials.env`），由主页「机器配置」编辑；本细胞的本地配置是 `config.json`（可选的完整 `model` pin 与 `maxFailures`）。密钥只在 `config/credentials.env`，不要把密钥写进细胞源码或 docs。
- 长任务（`js` 不传 timeout）不跨页面刷新存活：把中间状态写进文件。

## 目录

- `src/host/`：宿主（OPFS 存储、会话、上下文块、模型请求、工具、apply）。
- `src/ui/`：页面胶水（App、实时事件归并、原地换页、主题、元素基线、tokens）。
- `src/shell/`：对话面板外壳（对话 / 会话 / 任务 / 设置、转录、用量）。
- `src/stage/`：页面正文，默认空。
- `docs/`、`catalog/`、`vendor/`、`deps.json`。

## 验证

改一块先看工具报错；`verify` 查类型，`apply` 做边界检查与构建。没有 Node 侧的 `pnpm test`。
