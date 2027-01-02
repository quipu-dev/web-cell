# web-cell

**A pure-frontend Softlet cell that grows in your browser.**

web-cell 把 [Softlet](https://github.com/quipu-dev/softlet) 的 cell 模型带到一个静态站点里：没有后端、没有 Node 进程、没有数据库。一个 cell 的源码、依赖、会话、快照和附件都放在浏览器的 OPFS 里；用户和它对话，agent 直接修改这个 cell 的 TypeScript 源码，在浏览器内构建；宿主立即换新，页面构建就绪后提示读者就地更新。

站点的固定入口是三个页面：**细胞**（打开、新建和备份细胞）、**文件**（浏览、上传、下载和编辑浏览器保存的文件）、**设置**（模型、存储和新建细胞模板）。

[在线使用](https://softlet.pages.dev) · [Softlet 参考实现](https://github.com/quipu-dev/softlet) · [架构决策](docs/adr/)

> 项目仍在早期，OPFS 数据布局、模板格式和页面契约可能变化。重要内容请从细胞列表导出备份。

## 你能做什么

- **边用边长**：cell 的页面不是预先写好的应用。`src/stage/App.tsx` 默认是空的，agent 在对话里根据需求写 React/TypeScript；`apply` 后宿主与工具立即换新，页面则在读者点「更新」后就地换新。
- **对话、会话与停止**：流式回复、运行中插话、停止整个回合，或在单个 `js` 工具运行时只停止那次调用。会话是记忆，不是源码；切换会话不会改变页面。
- **会话的边界**：会话日志带 format 词表身份；读不了的会话在列表里可见但不打开，已知 format 里含词表外记录的会话只读；系统提示词按会话冻结；插话、工具结果与未完成草稿统一从日志投影给模型；自动续跑每回合最多 2 次。历史按回合边界增量返回。
- **依赖、类型与测试**：`deps` 从 npm registry 安装包并在浏览器里打包进 `vendor/deps/`；`verify` 在 Worker 里用 TypeScript 检查 `src/`；`test` 在当前 cell 的浏览器 iframe 里运行 `src/**/*.test.ts(x)`，把失败用例返回给 agent。测试不设页面按钮，也不依赖 Node。
- **不离开浏览器**：没有服务器进程，不需要把代码上传到构建服务。没有 Node 运行时、系统 shell 或服务器端文件系统；执行环境是页面和 Web Worker。
- **完整备份**：细胞菜单把整个 cell 目录打成 zip；导入会生成新的 cell id，并带上源码、记忆、依赖、配置和二进制附件。
- **离线模板**：模板按版本缓存在 OPFS，新建 cell 从本地快照复制；站点自动检查更新，由你在设置页确认后下载。
- **安装与离线外壳**：站点带 manifest、图标和 Service Worker，可安装为 PWA；应用外壳与用过的构建运行时缓存在 Cache Storage，断网后仍能打开已有细胞。模型请求仍需要网络；模板和 vendor 继续由 OPFS 模板缓存按版本管理。

## 一个 cell 在哪里

所有数据都在当前浏览器 origin 的 OPFS 中：

```text
cells/<id>/             一个 cell，也就是一个可增长的文件夹
  agent.json            身份与名字
  config.json           可选的模型 pin、maxFailures
  src/                  host / ui / shell / stage 的 TypeScript 源码
  vendor/               预打包的 React 等运行时和已安装依赖
  deps.json             已安装依赖的记录
  docs/ catalog/        cell 自己的文档与能力地图
  AGENTS.md             cell 自己的约定
  data/                 sessions/、run.log、attachments/ 等记忆
  generations/          源码快照，保留最近三代

config/                 这台浏览器的机器配置
  AGENTS.md             机器级约定，进入每个 cell 的上下文
  models.json           provider 与模型目录
  settings.json         默认 provider / model
  credentials.env       模型密钥

system/template/        站点缓存的新建 cell 模板快照
system/build-cache/     每个 cell 最近一次成功构建（不进入导出）
```

`cells/`、`config/` 和 `system/` 都只是 OPFS 里的目录。细胞工具可以通过 `cells/...`、`config/...` 这样的路径直接访问它们，所以同一 origin 是一个信任边界，而不是多个 cell 之间的权限边界。密钥不会进入版本控制中的文件、`cells/` 目录或导出 zip，但同源页面和 cell 代码可以读取 `config/credentials.env`；不要在这里放共享或生产密钥。

## 工作方式

1. **站点启动层**（`site/`）是静态站点：细胞、文件、设置页面，模板缓存、构建 Worker、加载面与失败面。它不导入任何 cell 代码。
2. **新建 cell**：从模板快照复制到 OPFS 的 `cells/<id>/`，改写 `agent.json`；模板不完整时先下载到 `system/template/`。
3. **打开 cell**：读取 cell 自己的 vendor；按 `src/**`、可用裸说明符和构建运行时版本查找这个 cell 最近一次成功构建。命中时直接装入，未命中才在 Worker 里用 esbuild-wasm 构建宿主入口 `src/host/main.ts` 与页面入口 `src/ui/main.tsx`。构建产物以 `__CELL_IMPORT:` 占位裸导入，装入前替换为当前 vendor/依赖 blob URL。站点把宿主与页面作为两代分别装入：宿主不碰 DOM，页面拿到站点运行时的稳定 cell 接口；正文、浮球、面板和返回主页按钮都由页面源码渲染。同一个 cell 路由同时只在一个标签页打开，其他标签页显示占用面。
4. **对话**：agent 通过 `js` / `read_image` / `apply` / `deps` / `verify` / `test` 工作。文件操作全部在 `js` 里用 OPFS 原生 API 完成，Worker 不注入 helper；`read_image` 只按路径把图片读进上下文；`js` 在 Web Worker 里执行；`verify` 跑 `tsc --noEmit`；`test` 在隐藏同源 iframe 里跑浏览器测试；`deps` 安装 npm 包。
5. **采纳**：源文件写入立即落到 OPFS。`apply` 检查模块导入边界、构建宿主与页面（未命中缓存时）、比较产物摘要、写一代快照。宿主立即热替换：调用 `apply` 的回合在当前工具步骤结束后交给新宿主继续，下一次模型请求使用新工具与更新后的上下文；页面构建只标记待更新，读者在面板顶部点「更新」后就地换新（可在设置里改为回合结束后自动）。构建失败时旧代码继续服务。

站点与 cell 之间只有少量契约：站点提供文件/存储、构建能力、稳定的 `cell` 调用面、当前宿主与当前页面之间的 `CellLink`、`goHome()` 和启动界面；cell 的可见界面归 cell 自己。页面源码不运行时导入宿主，宿主不导入页面，两端只用 `src/contract.ts` 的类型互认。`CellLink` 按代连接、换代重置，不跨代排队；普通事件与方法仍走 `CellEvent` / `CellApi`。站点 CSS 不匹配 cell 节点，cell 自带元素基线（`src/ui/base.css`）。站点不导入 cell 代码，也不提供升级通道：模板更新只影响之后新建的 cell，已有 cell 是冻结副本。

## 快速开始

### 直接在浏览器里使用

1. 打开 [softlet.pages.dev](https://softlet.pages.dev)（或自己部署的站点）。
2. 在「设置」里填一个模型服务、模型名和 API Key。
3. 新建 cell。首次进入站点页面时会预取模板；创建成功后留在细胞列表，从列表打开。
4. 在对话面板里描述你想让页面变成什么，agent 会修改 `src/`；`apply` 后宿主与工具立即换新，页面构建就绪时面板顶部出现「更新」，点击就地换新。

模型请求由浏览器直接发往配置的 `baseURL`，端点需要允许跨域请求（或者由你自己提供一个支持 CORS 的代理）。数据只存在当前 origin 的 OPFS；换域名、换部署预览地址或清除站点数据都会得到另一套数据。

### 本地运行

需要 Node.js 和 pnpm。浏览器需要支持 OPFS、module Web Worker、Compression Streams 和 WebAssembly；自动探针只在 Chrome 上运行，其他浏览器的兼容性请自行验证。

```sh
git clone https://github.com/doucx/web-cell.git
cd web-cell
pnpm install
pnpm build
```

`pnpm build` 生成 `dist/site/`。用任何静态文件服务器托管它即可（不要直接双击打开 `index.html`；OPFS 和 Worker 都需要 http(s) 源）。部分浏览器实现要求 `.wasm` 以 `application/wasm` 返回。完整的浏览器端到端流程用 `pnpm test:e2e` 跑（先 build）：每个场景启动静态服务器、stub 模型、registry 和 headless Chrome；`pnpm probe` 只跑其中的核心生命周期冒烟。

## 开发与验证

```sh
pnpm build      # 生成 dist/site/
pnpm check      # tsc --noEmit，检查 template/src
pnpm test       # Node 单测与跨层集成测试（vitest，不需要浏览器）
pnpm test:e2e   # 浏览器场景（headless Chrome；先 build）
pnpm probe      # 核心生命周期浏览器冒烟（test:e2e 的子集；先 build）
pnpm verify     # build + check + test + test:e2e
pnpm deploy     # 构建并用 wrangler 部署到 Cloudflare Pages
```

`pnpm test` 覆盖可在 Node 跑的细胞测试、`tests/unit/` 的站点纯函数和 `tests/integration/` 的仓库级边界检查。`pnpm test:e2e` 覆盖真实浏览器的创建/构建/换代/页面更新/工具/依赖/类型检查/崩溃恢复/zip/移动端，以及用 `test` 工具运行模板全部测试的契约场景；每层放什么见 [tests/README.md](tests/README.md)。改动 `site/` 或 `template/` 后，提交前跑 `pnpm verify`。

仓库自带 Cloudflare Pages 配置（`wrangler.toml`）。部署到自己的项目时，先把其中的 `name` 改成自己的 Pages 项目名；首次部署先建一次项目（`pnpm exec wrangler pages project create <name> --production-branch main`），再配置 Wrangler 的登录或 API token。预览部署是不同的 origin，读不到生产域名的 OPFS 数据。

## 仓库结构

| 路径 | 作用 |
|---|---|
| `site/` | 启动层：细胞、文件、设置页面，模板缓存与 cell 构建缓存、OPFS 适配、路由、esbuild-wasm 构建与测试打包 Worker、依赖打包 Worker、类型检查 Worker、隐藏测试 iframe、cell 运行时代理与宿主/页面换代 |
| `template/` | 种子 cell：`src/host`（存储、会话、模型、工具、apply；入口 `main.ts`）、`src/ui`（页面胶水、元素基线、tokens；入口 `main.tsx`）、`src/shell`（对话面板外壳）、`src/stage`（正文，默认空）、`src/contract.ts`（稳定调用面类型） |
| `scripts/build.mjs` | 产出 `dist/site/`：拷贝站点与模板、生成带版本和逐文件 SHA-256 的模板清单、预打包 React 等 vendor、拷贝 esbuild-wasm、生成构建运行时版本 |
| `tests/support/` | 浏览器场景 harness：CDP、Chrome 启动、静态站点/stub 模型/registry 服务器、隔离环境 |
| `tests/unit/`、`tests/integration/` | 站点纯函数单测与跨层集成测试（Node） |
| `tests/e2e/` | 按功能拆分的 headless Chrome 场景（含最小 OPFS/Worker 页面测试） |
| `docs/adr/` | 架构决策记录 |
| `template/docs/`、`template/catalog/` | cell 自己的运行契约与能力地图，会随 cell 一起复制 |

## 边界与限制

- 这是单浏览器、单 origin 的软件：没有账号、同步、多人协作或服务端权限。OPFS 数据清掉就没了，请导出备份。
- 没有 Node 和 shell；执行环境是页面与 Web Worker，模型生成的代码会在这个 origin 里运行。
- 模型服务需要浏览器可访问并允许 CORS。
- 模板更新不迁移现有 cell；页面契约或数据布局变化时需要自行更新 cell 或重新导入。
- 目前没有稳定的公开 API 或数据格式承诺，项目仍处于早期。

## 与 Softlet 的关系

[Softlet](https://github.com/quipu-dev/softlet) 是 Node 侧的参考实现：一个文件夹就是一个软件，通过对话在运行时生长。web-cell 是它在浏览器里的纯前端对应物，保留了同一套 cell 观念——闭包是一组文件，记忆是会话，工具修改源码，`apply` 让变化可见——把 Node 进程、文件系统和构建替换成了 OPFS、Web Worker 与 esbuild-wasm。参考实现的机器配置在用户目录的 `.config/softlet`，这里对应浏览器 OPFS 的 `config/`。

对话面板外壳来自参考实现；第三方软件的归属与许可信息见 [NOTICE](NOTICE)。

## 许可

Apache License 2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
