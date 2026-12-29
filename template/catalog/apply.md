---
description: apply：边界检查、浏览器内构建宿主与页面、立即换宿主、快照与读者触发的页面更新
---

`apply` 工具（`src/host/apply.ts`）依次做：

1. 边界检查：stage / shell 的导入方向、页面与宿主不能运行时互导，以及 `shell.css` 的 token 规则；
2. 构建：站点启动层用 esbuild-wasm 分别打包 `src/host/main.ts` 与 `src/ui/main.tsx`；react 等由 `vendor/` 的预打包文件提供，跨代共用同一实例；
3. 比较两个产物的内容摘要；都没变时返回 unchanged，不写快照、不提示页面、不交回合；
4. 有变化时把 `src/` 复制到 `generations/<n>/`（保留最近 3 代），导入并校验新宿主、比较工具表；
5. 宿主立即热替换。调用 `apply` 的那个回合在当前工具步骤结束后写 `turn/end {status:"interrupted", reason:"reload"}`，新宿主用新代码以 `turn/resume` 继续同一回合，下一次模型请求使用新工具集；`tool_catalog` 与 `project_instructions` 的变化作为上下文更新块追加。结果带回工具表与 `addedTools` / `removedTools`；
6. 页面产物变化只发出「待更新页面」事件，不重启宿主也不自动刷新。shell 在面板顶部提示「更新」（浮球显示过期状态），读者点击后导入新页面并原子换进同一 React root；设置页可改为自动（等流式回合结束）。同一批工具调用里排在 `apply` 之后的调用仍由旧宿主执行；建议单独调用 `apply`。

任何一步失败，旧宿主与旧页面继续服务，错误作为工具结果回到模型上下文。页面更新失败也保留旧页面，可再从提示重试。
