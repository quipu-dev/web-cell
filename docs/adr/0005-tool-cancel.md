# 工具行级单次停止：按 toolCallId 维护可取消句柄

- 状态：已接受
- 日期：2026-12-29

## 背景

`js` 不设硬超时，用户之前只能停止整个回合（`cell.stop()` → abort → 终止所有 Worker）。
一个卡住的 `js` 调用常常只想停掉它自己，让模型拿到「被中断」的工具结果继续下一步。

## 决定

1. 宿主的 `activeWorkers` 从 `Set` 改为 `Map<toolCallId, cancel>`：`runJs` 用
   `context.toolCallId` 注册句柄（清理时删除）；`Cell.cancelTool(toolCallId)` 只调用这一个
   句柄，把工具调用结束为 `isError: true` 的「用户停止了这次调用」，回合继续走到下一次
   模型请求。
2. 整回合停止仍走 `signal` abort（工具结果记为「回合已停止」）；`cell.stop()` 与
   `cell.dispose()` 先 abort 再遍历剩余句柄，行为不变。
3. 界面：`tool-view.ts` 的 `cancellableToolCall(row)` 判断「运行中、有 id 的 `js` 行」；
   `Turn.tsx` 在该行头下方渲染「停止这次调用」按钮，回调经 `Chat` → `CellShell` 的
   `onCancelTool` 由页面接入 `cell.cancelTool`。

## 代价

- 只有 `js` 调用可单次停止（其他工具很快，没有可取消句柄）。
- 被停止的 `js` Worker 直接 terminate，脚本已写出的部分副作用保留；工具结果只说明被中断。
