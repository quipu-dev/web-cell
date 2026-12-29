---
description: apply：边界检查、浏览器内构建、源码快照与热替换
---

`apply` 工具（`src/host/apply.ts`）依次做：

1. 边界检查：stage / shell 的导入方向与 `shell.css` 的 token 规则；
2. 构建：由站点启动层用 esbuild-wasm 把 `src/ui/main.tsx` 打成 ESM bundle（react 等由 `vendor/` 的预打包文件提供，跨代共用同一实例）；
3. 快照：`src/` 复制到 `generations/<n>/`（保留最近 3 代）；
4. 写一行 `data/run.log`；成功时在当前回合结束后由启动层加载新 bundle、替换页面。

任何一步失败，旧代码继续服务，错误作为工具结果回到模型上下文。
