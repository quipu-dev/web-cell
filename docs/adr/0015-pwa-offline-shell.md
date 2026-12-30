# PWA 只缓存站点外壳，模板仍由 OPFS 拥有

- 状态：已接受
- 日期：2026-12-30

## 背景

细胞数据、模板快照和 vendor 已经落在 OPFS，但启动层仍要从网络加载页面、样式、Worker、构建器
和 TypeScript。把站点做成可安装的 PWA，可以让启动层在断网时继续工作，也让浏览器原生地提供
安装入口。代价是多了一层 HTTP 缓存：Service Worker 若缓存 `/template/*` 或 `/vendor/*`，
会和按版本与 SHA-256 校验的 OPFS 模板缓存争夺同一批文件的更新权，模板升级会读到旧字节。

## 决定

1. `site/manifest.webmanifest` 声明 `start_url`/`scope` 为 `/`、`display: standalone`，
   提供 192 和 512 的 `any` 图标，以及单独缩小图形后的 `maskable` 图标；SVG、
   `apple-touch-icon` 和 favicon 单独提供。图标满版底图，maskable 版本的图形收在 80%
   安全圆内。
2. `scripts/build.mjs` 从 `scripts/sw.js` 生成 `dist/site/sw.js`，把应用外壳列表和内容版本
   写进去。版本覆盖所有可能被缓存的文件（站点壳、`/esbuild/`、`/ts/`）以及 Worker 模板；
   模板和 vendor 不在版本内。部署改动这些文件时，Worker 字节和缓存名一起变化。
3. Worker 安装时预缓存站点壳；`/esbuild/` 和 `/ts/` 在首次使用时缓存，之后 cache-first。
   导航只接管 `/` 和 `/index.html`，同样 cache-first；两者都命中缓存的 `/`，因为
   Cloudflare Pages 会把 `/index.html` 重定向到 `/`，缓存重定向响应不能用于导航。激活时
   删除旧版本的 `softlet-shell-*` 缓存，并 `clients.claim()`；不调用 `skipWaiting()`，
   新 Worker 在旧标签页全部关闭后接管。
4. `/template/*`、`/vendor/*`、`/template-manifest.json` 和 `/sw.js` 不拦截，直接走网络；
   其它同源路径、非 GET 请求与跨域请求也不拦截。模板与 vendor 的离线状态、版本检查和
   逐文件哈希仍由 `site/template-cache.js` 独占。
5. 页面用 `site/pwa.js` 在载入后注册 Worker；注册失败只告警，站点退回纯网络模式。CSP 不改，
   现有 `worker-src 'self' blob:` 已允许注册。

## 代价

- 新部署的站点壳可能要在用户关闭并重开标签页后才生效；这是不自动 `skipWaiting()` 的代价。
- 部署版本变化后，按需运行时（esbuild、TypeScript）会在下次使用时重新下载；站点壳本身
  则要在新 Worker 激活时重新拉取。
- 离线只覆盖页面、OPFS 中的细胞和已缓存过的构建/类型检查运行时；模型请求、模板更新和
  依赖安装仍需要网络。
- Service Worker 是生成的纯 JS，不经过 `tsc`；它的注册、预缓存和离线启动由
  `tests/e2e/pwa.e2e.ts` 在真实浏览器里验证。
