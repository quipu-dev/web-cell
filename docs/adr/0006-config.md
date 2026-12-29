# 配置：OPFS `config/` 四文件 + 细胞 `config.json`，选不到就 fail closed

- 状态：已接受
- 日期：2026-12-29

## 背景

纯前端细胞没有 `~/.config/softlet`，但参考实现的机器默认、模型目录、密钥与约定仍需一个
跨 cell 共享的落点；每个 cell 还要能钉住完整模型配置，且配置出错时不能悄悄回落到官方端点。

## 决定

1. 机器级配置放 OPFS `config/` 的四个文本文件：`AGENTS.md`、`models.json`、`settings.json`、
   `credentials.env`。设置页提供快速设置与语义检查提示；四个原文件只在文件页编辑（见
   ADR-0010）；密钥只认 `credentials.env`，不进细胞目录、导出包或 tracked 文件。
2. 细胞级 `cells/<id>/config.json` 存可选完整 `model` pin 与 `maxFailures`（整包 zip 导出见 ADR-0007）。
3. 解析顺序：代码默认（官方端点）← 机器默认 ← 细胞 pin。`settings.json` 选不到或 pin 不完整/无效时
   fail closed（`Config.error` 非空，回合不发请求），不回落官方端点。
4. `maxFailures` 真正生效：每回合统计 `isError` 的工具结果，累计达到上限（正整数；`"off"` 关闭；
   默认 4）时本轮写 `turn/end {status:"failed", reason:"max_failures_reached"}` 与通知并停止。

## 代价

- 设置页的语义检查是 site 启动层的一份轻量实现（不导入细胞代码），与宿主解析器是两份代码；
  最终裁定仍以宿主 `config.ts` 为准。
- 机器配置在浏览器 profile 内：换浏览器或清站点数据就丢，没有导入导出入口。
