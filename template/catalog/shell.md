---
description: 对话面板外壳：浮球、面板、转录、会话、任务、设置
---

`src/shell/` 是从参考实现复制来的 React 外壳，不发起网络请求：所有数据与回调由 `src/ui/App.tsx` 通过 `CellShell` 的 props 注入。

边界：shell 只能导入 `react`、`react-dom`、`react-markdown`、`remark-gfm`、已安装的依赖（`deps.json` 里的包名）与 `src/shell/` 内部；`shell.css` 只消费 `src/ui/tokens.css` 的变量，不定义 `:root` 或自己的变量。

设置页里的「端口」「重启进程」是宿主进程概念，在浏览器 cell 里分别报错与重映射为重新加载 cell。
