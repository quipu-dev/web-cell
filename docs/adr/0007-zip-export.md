# 导出只有一个语义：整个 cell 文件夹打成 zip

- 状态：已接受
- 日期：2026-12-29

## 背景

导出此前是 JSON 文本包（`web-cell/1`），二进制附件无法进包，还按「全部 / 仅源码」分两个粒度；
用户要求导出只有一个语义：整个 cell 文件夹打包，取消两个粒度。

## 决定

1. 导出 = 把 `cells/<id>/` 整棵树（源码、记忆、快照、`vendor/`、`deps.json`、`config.json`、
   `data/attachments/` 二进制）打成 zip，条目统一包在一层顶层目录（cell 名）下。
2. zip 读写由 `site/zip.js` 自带实现：写出用 `CompressionStream("deflate-raw")`（不可用时退回
   stored），读入解析中央目录 + deflate-raw 解压，逐条校验 CRC-32；不支持加密与 Zip64。
3. 导入只接受 zip：剥掉唯一顶层目录，按字节写入 `cells/<新 id>/`，`agent.json` 的 `id`
   改写为新 id、名字加 `(copy)`；危险路径（绝对路径、`..`）直接拒绝。
4. 废弃旧的 JSON 文本导出格式，不做兼容导入。

## 代价

- 导出包不再可在文本编辑器里直接翻看；体积由 zip 压缩决定。
- 导入会把包里的整个 cell 目录原样写回（包括 `config.json` 与 `generations/` 快照）。
