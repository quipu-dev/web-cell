# read_image：图片读取回到宿主，文本文件仍走 js

- 状态：已接受
- 日期：2026-12-30
- 相关：[0002](0002-tools-and-js.md)（read 同时读图片的理由）、[0012](0012-js-only-file-tools.md)（工具面只留 js）

## 背景

去掉 `read` 时，文本读取可以由 `js` 直接做，但图片不行：`js` 只能把结果作为文本交回，
图片字节不会进入模型上下文。附件通道本身已经存在（`read_image` 复用 `attachments.ts` 的
校验与内容寻址，`message/tool` 也已能携带图片引用），缺的是按路径读图这一入口。

## 决定

1. 工具面新增 `read_image(path)`，只读 PNG / JPEG / GIF / WebP 图片。路径规则与 `js` 相同：
   默认从本细胞根算起，`cells/...` 与 `config/...` 从 OPFS 根算起。
2. 格式、尺寸、源文件上限（20 MB、边长 16384）、按 sha256 内容寻址与不重写已有对象全部复用
   `AttachmentStore.admit`；工具结果带图片引用与 `sourcePath`。
3. `tool/result` 与 `message/tool` 都记录图片引用，字节永不进入会话日志；请求装配把
   `message/tool.image` 按 `#userContent` 的同一规则变成 `image_url` content part，纯文本路由
   或读不到字节时追加稳定的省略占位。
4. 工具行的图片与来源路径由 shell 按引用显示；实时事件同样带上图片引用与数据 URL。
5. 其余文件操作仍只有 `js`，没有重新引入 `read` / `write` / `edit` / `list`。

## 代价

- 文件读取有两个入口：模型要按类型选 `read_image`（图片）或 `js`（文本、目录、其它二进制）。
- 工具结果里的图片 content part 依赖提供方；不支持的路由只能得到占位文字。
- 同一张图每次 `read_image` 都会产生一次工具记录并占用上下文；附件对象不会重复写入。

## 备选

- 让 `js` 返回图片：Worker 只交回文本，视觉内容无法经这条通道进入上下文。
- 恢复通用 `read` 并在里面分流图片：会重新引入整套文本文件工具约定，与只留 `js` 的方向冲突。
