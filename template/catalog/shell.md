---
description: 对话面板外壳：浮球、面板、转录、会话、任务、设置
---

`src/shell/` 是从参考实现复制来的 React 外壳，不发起网络请求：所有数据与回调由 `src/ui/App.tsx` 通过 `CellShell` 的 props 注入。

边界：shell 只能导入 `react`、`react-dom`、`react-markdown`、`remark-gfm`、已安装的依赖（`deps.json` 里的包名）与 `src/shell/` 内部；`shell.css` 只消费 `src/ui/tokens.css` 的变量，不定义 `:root` 或自己的变量。

返回主页按钮由 shell 渲染（`CellShell` 的 `onHome`），`src/ui/App.tsx` 传入 `ctx.goHome()`；按钮的样式与去留都在细胞源码里。`src/ui/base.css` 提供按钮、输入框等元素基线，站点启动层不写 cell 节点样式。

浏览器 cell 没有后台任务，「任务」tab 隐藏（只保留对话 / 会话 / 设置）。

设置页按浏览器语境写：「运行」一节只有重建并热替换与失败上限，没有端口与进程重启；文案用「机器默认」而不是宿主文件路径。
