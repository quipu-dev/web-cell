---
description: read_image：按路径把图片读进附件库并作为工具结果图片进入上下文
---

`read_image` 工具（`src/host/tools.ts` + `src/host/attachments.ts`）：

- 参数只有 `path`；路径规则与 `js` 相同：默认从本细胞根算起，`cells/...` 与 `config/...` 从 OPFS 根算起。
- 按字节识别 PNG / JPEG / GIF / WebP；源文件上限 20 MB，边长上限 16384；其它格式、损坏文件、目录和超大文件返回错误。
- 通过 `AttachmentStore.admit` 校验并按 sha256 存到 `data/attachments/v1/<hash>`；同一张图只存一份，不重写已有对象。
- 工具结果带图片引用与 `sourcePath`；`tool/result` 与 `message/tool` 只记引用，字节不进会话日志；工具行与历史按引用显示图片和来源。
- 组装模型请求时，`message/tool.image` 按与用户图片相同的规则变成 `image_url` content part；模型声明只收文本或附件字节缺失时追加 `[图片已省略：…]` 占位。
- 文本、目录和其它二进制文件仍用 `js`；`read_image` 不是通用文件读取工具。
