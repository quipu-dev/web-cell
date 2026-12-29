---
description: deps：从 npm registry 安装依赖，打包成 vendor/deps 里的 ESM chunk
---

`deps` 工具（`src/host/deps.ts` + 站点 `deps-worker.js`）：

- `add`：`name@version`（或 `name` 取 `latest`，多个用逗号分隔）。向 registry 取元数据与 tarball，按 `dist.integrity`（或旧 `shasum`）校验，浏览器原生 `DecompressionStream` 解压、解 tar（去掉 `package/` 前缀），递归解析 `dependencies`（同一包名只保留一个版本，范围冲突报错）。
- 打包：esbuild-wasm 在专用 Worker 里把每个请求的包连它的依赖闭包打成一个 ESM chunk（`platform: browser`），写进 `vendor/deps/<name>.js`；`react`、`react-dom`、`react/jsx-runtime`、`react/jsx-dev-runtime`、`react-dom/client` 保持 external，以 `__VENDOR:<spec>` 占位，由站点换成细胞 vendor 的 blob URL，因此与页面共用同一个 React 实例。
- 记录：`deps.json` 的 `packages[name]` 记 `version`、`integrity`、`chunk`、`externals` 与依赖闭包的版本；`apply` 的边界检查允许 stage/shell 导入这里列出的包名。
- `remove`：删掉记录与 chunk；都不传则列出已安装。

限制：只支持包根入口（`import "name"`），不支持子路径；Node 内置模块不可用；peer / optional 依赖不装（打包时缺模块会报错）。`verify` 把这些包按 `any` 处理，不做类型检查。
