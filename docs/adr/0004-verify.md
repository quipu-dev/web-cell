# 类型检查：站点静态资源里的 TypeScript 5 + 专用 Worker

- 状态：已接受
- 日期：2026-12-29

## 背景

`apply` 用 esbuild 构建：它只查语法与导入，不查类型。细胞需要独立的类型检查能力，
但浏览器里没有 Node，也无法用 npm 的 `typescript` 7.x（该包只提供平台原生可执行文件，
不随 npm 包发布 WebAssembly 二进制与 `lib.*.d.ts`）。

## 决定

1. devDependency 的 `typescript` 用 5.9.x（经典 JS 编译器）；`scripts/build.mjs` 把
   `typescript.js`、`lib.*.d.ts` 闭包清单、以及 `@types/react` / `@types/react-dom` /
   `csstype` 的 `.d.ts` 拷到站点静态资源 `/ts/`，并生成 lib / types 两个清单。
2. `site/verify-worker.js` 是经典 Worker（`importScripts` 加载 TS），自带虚拟
   `CompilerHost`：直接读 OPFS 里的 `src/**/*.ts(x)`（跳过测试），同步解析相对导入与
   裸说明符；`react` 等走 `/ts/types`，`react-markdown` / `remark-gfm` 与 `deps.json`
   里安装的依赖用环境模块垫片（按 `any`）。选项 `strict + bundler + react-jsx + noEmit`。
3. `verify` 是独立工具，不进 `apply`：只读检查，不改文件、不构建、不换页。宿主
   `src/host/verify.ts` 维护一个惰性 Worker（`cell.dispose()` 时终止），结果格式化后作为
   工具结果返回（上限 40 条 / 8000 字符）。

## 代价

- 站点静态资源多约 12 MB（`typescript.js` 8.7 MB + lib 3.3 MB 的一部分 + 类型声明），
  首次 verify 要下载并在 Worker 里解析；浏览器缓存与 Worker 常驻让后续调用很快。
- `strict` 会报出 esbuild 不介意的问题（隐式 any、`unknown` 作 JSX 等），模型需要改代码；
  模板默认源码按这套选项保持零错误。
- 依赖包不做类型检查（按 `any`），要精确类型需把 `.d.ts` 引入站点资源。
