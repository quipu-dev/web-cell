---
description: 配置：机器级 config/ 四文件与细胞级 config.json，解析顺序与失败上限
---

**机器级**（OPFS `config/`，主页「机器配置」可编辑，所有 cell 共享）：

- `AGENTS.md`：机器级约定，排在细胞自己的 `AGENTS.md` 之前进入 `project_instructions` 块。
- `models.json`：`providers.<id>` 的 `baseURL`、`apiKeyEnv`（变量名）、可选 `sessionHeader`，以及 `models[]`（`id`、`reasoning`、`inputModalities`、`contextWindow` 等）。
- `settings.json`：`defaultProvider` / `defaultModel` / 可选 `defaultThinkingLevel`。
- `credentials.env`：每行 `NAME=value`，供 `apiKeyEnv` 引用；不随导出包走。

**细胞级**（`cells/<id>/config.json`）：可选完整 `model` pin（`provider`/`baseURL`/`model` 等）与 `maxFailures`；整包 zip 导出会带上它。

**解析顺序**：代码默认（官方端点）← 机器默认 ← 细胞 pin。`settings.json` 选不到或 pin 无效时 fail closed：配置带 `error`，不发请求，绝不悄悄回落到官方端点。

**失败上限**：`maxFailures` 是正整数或 `"off"`（默认 4）。同一回合里的失败工具结果累计达到上限时，本轮以 `turn/end {status:"failed", reason:"max_failures_reached"}` 停止并留下通知；成功结果不冲抵计数，下一回合重新计数。
