# 工具面：read/write/edit/list 是 js 的快捷方式，js 不设硬超时

- 状态：已被 [0012](0012-js-only-file-tools.md) 取代
- 日期：2026-12-29

## 背景

浏览器里没有 shell。agent 需要一个执行出口；同时模型对文件操作有稳定、短小的工具调用习惯。

## 决定

1. 工具面是 `read` / `write` / `edit` / `list` / `js` / `apply`。
2. `read` / `write` / `edit` / `list` 只是 `js` 注入函数（`read/write/edit/list/log`）的薄封装：
   实现只有 `template/src/host/vfs.ts` 一份，路径解析、身份保护、大小上限都在那里。
   `read` 保留是因为图片附件管线属于宿主，且读文本更直接。
3. `js` 在 Web Worker 里执行：不传 `timeout` 就没有上限，模型可传 `timeout` 秒数；
   用户停止回合会终止 Worker。长任务不跨刷新存活，检查点由脚本自己写文件。
4. `apply` 不放进 js：它触发热替换与回合交接，从工具调用中间触发会换掉正在执行的代码。

## 代价

- Worker 与页面同源，脚本可绕过注入 API 直接访问 OPFS；身份保护是防误伤的约定，不是安全边界。
- 没有硬超时的长任务在页面关闭时丢失。
