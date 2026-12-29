---
description: 页面正文：src/stage/App.tsx 是细胞自己的界面
---

`src/stage/App.tsx` 默认导出 `Stage(props: { cell: unknown })`。它被 `src/ui/App.tsx` 渲染在 `.stage` 里。

边界：stage 只能导入 `react`、`react-dom`、已安装的依赖（`deps.json` 里的包名）和 `src/stage/` 内部的文件（`apply` 会检查）。它不能导入 shell 或 host；需要宿主能力时由 `ui/App.tsx` 通过 props 传入。

改完 `src/stage/App.tsx` 后调用 `apply`；页面产物变化后，面板顶部提示「更新」，由读者点击就地换成新正文。
