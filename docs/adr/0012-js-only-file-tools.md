# 工具面只留 js：文件操作走 OPFS 原生 API，不注入 helper

- 状态：已接受（工具面新增 `read_image` 例外见 [0013](0013-read-image-tool.md)，新增 `test` 例外见 [0017](0017-browser-cell-tests.md)）
- 日期：2026-12-29

## 背景

浏览器里没有 shell。此前的工具面是 `read` / `write` / `edit` / `list` 加 `js`，前四个只是
宿主 VFS 的快捷方式，而 `js` Worker 本来就能直接访问 OPFS。工具面因此缺 `delete`、
`rename`、`move`；主仓可用 shell 兜底，这里没有 shell，只能靠 `js` 自己做，于是同一类文件
操作被拆成两套约定。已有 cell 用只留 `js` 的宿主完成了 44 个 OPFS 文件任务和页面开发。

## 决定

1. 工具面是 `js` / `apply` / `deps` / `verify`；去掉 `read` / `write` / `edit` / `list`。后续 `read_image`（0013）与 `test`（0017）作为独立能力加入。
2. `js` 的 Worker 不注入任何 helper，片段直接用浏览器原生 OPFS API：
   `navigator.storage.getDirectory()` 是根，本细胞在 `cells/<id>/`，机器配置在 `config/`。
   删除用 `removeEntry(name, { recursive: true })`；移动/重命名在 `FileSystemHandle.move`
   可用时用它，否则读/复制到新路径再删旧路径。
3. 宿主内部的 `Vfs` 保留，继续服务会话、配置、`apply` 快照、`deps` 与附件；它
   不再作为模型可见的文件工具。
4. 路径与删除安全只靠提示词约束。`js` 与页面同源，本来就能直接访问整个 OPFS；
   删除不可恢复，`generations/` 也只快照 `src/` 与 `AGENTS.md`。
5. `apply` 不放进 `js`：它触发热替换与回合交接，从工具调用中间触发会换掉正在执行的代码。

## 代价

- 没有 `read` 的行数/字节截断、没有 `edit` 的唯一匹配检查；模型必须自己限制输出、确认目标串
  唯一，并处理 OPFS 的异步句柄与 `close()` 提交语义。
- 每次 `js` 调用都是新 Worker，路径遍历和读写样板要在片段里重写；模型可能写错 API。
- 删除不可恢复，路径安全没有强制边界；误删其他 cell 或 `config/` 只能靠导出备份。
- `FileSystemHandle.move` 不是所有浏览器/句柄都可用，移动目录可能退化为递归复制再删除，
  中途失败会留下部分状态。
