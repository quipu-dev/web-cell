# OPFS 当闭包，浏览器内 esbuild-wasm 构建，vendor 预打包

- 状态：已接受
- 日期：2026-12-29

## 背景

纯前端 cell 没有 Node、没有文件系统。细胞的数据几乎全是文件形状（源码树、会话 jsonl、
快照、日志），要能被模型用路径操作、被另一个 cell 或文件页的浏览器修复。

## 决定

1. 存储用 OPFS：`cells/<id>/` 是闭包与记忆；路径从细胞根算起，`cells/<other>/...` 可指向别的细胞。
   文件页的浏览器直接读写 OPFS，是外部修复通道。
2. 细胞源码是 TypeScript/TSX，由站点启动层的 esbuild-wasm Worker 构建；Worker 直接读 OPFS，
   插件解析相对导入、把裸说明符解析为预打包 vendor 的 blob URL。入口在 ADR 0011 拆成宿主
   `src/host/main.ts` 与页面 `src/ui/main.tsx` 两个产物。
3. `vendor/` 预打包 react / react-dom / react/jsx-runtime / react-dom/client / react-markdown /
   remark-gfm，随模板写入每个 cell；跨文件依赖用 `__VENDOR:` 占位符，加载时替换为 blob URL，
   保证跨代共用一个 React 实例（`hot.ts` 原地换 App 的前提）。
4. `js` 工具在 module Worker 里把 snippet 作为 blob 模块 `import()`，不用 `new Function`，
   所以 CSP 只需要 `blob:` 与 `wasm-unsafe-eval`，不需要 `unsafe-eval`。

## 代价

- esbuild-wasm 约 14MB，首次加载 1–2 秒；Worker 常驻复用。
- 每个 cell 一份 vendor（几百 KB），复制自足但多 cell 有重复。
- 模块图不能卸载，刷新是唯一回收方式。

## 备选

- IDB 存全部数据：模型操作和跨 cell 修复都要理解 key 方案，且磁盘上是 LevelDB 二进制。
- 每个依赖一个自包含 bundle：react-markdown 会用 hooks，需要与 app 同一个 React 实例。
