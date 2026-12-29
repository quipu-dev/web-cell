---
description: verify：浏览器内 TypeScript 类型检查（tsc --noEmit）
---

`verify` 工具（`src/host/verify.ts` + 站点 `verify-worker.js`）在独立 Worker 里跑 TypeScript 经典编译器的 `tsc --noEmit`：

- 编译器、`lib.*.d.ts` 与 `@types/react` / `@types/react-dom` / `csstype` 作为站点静态资源放在 `/ts/`（`scripts/build.mjs` 从 devDependency 拷贝并生成 lib/types 清单）；Worker 首次运行时加载并缓存。
- 读取 OPFS 里本细胞的 `src/**/*.ts(x)`（跳过 `*.test.ts(x)`），虚拟 `CompilerHost` 同步解析相对导入与裸说明符：`react` / `react-dom` / `react-markdown` / `remark-gfm` 走 `/ts/types` 与内置垫片；`deps.json` 里已安装的依赖声明为无类型环境模块（按 `any`）。
- 选项：`target ES2022`、`module ESNext`、`moduleResolution Bundler`、`jsx react-jsx`、`strict`、`skipLibCheck`、`noEmit`。
- 只读检查：不改文件、不构建、不热替换，与 `apply` 互相独立；错误（文件、行列、TS 码、消息）作为工具结果回到下一轮上下文，最多列 40 条。
