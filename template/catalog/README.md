# 能力地图

一个能力一个 Markdown 文件，第一行写 `description:`；正文按需阅读。这个细胞的目录：

- `stage.md`：页面正文（`src/stage/App.tsx`），agent 长出来的界面住这里。
- `shell.md`：对话面板外壳（`src/shell/`），harness 的一部分，可改。
- `apply.md`：`apply` 的校验、构建、快照与热替换。
- `deps.md`：`deps` 工具的依赖安装、打包与 `deps.json`。
- `verify.md`：`verify` 的浏览器内类型检查。
- `test.md`：`test` 工具的浏览器测试运行、分层与结果。
- `config.md`：机器级 `config/` 四文件与细胞级 `config.json`、解析顺序与失败上限。
- `read-image.md`：`read_image` 的路径规则、图片附件存储与工具消息里的图片。
- `sessions.md`：会话格式词表、读不了与只读的会话、插话、续跑预算与历史增量。
