# 稿序与 Lumen 的 Markdown 联动协议 v1

从 0.6.0 起，TextCompare 更名为「稿序」。为兼容现有 Lumen 客户端，文中的 TextCompare 仍指稿序，服务发现、协议标识和端口规则保持不变。

TextCompare 可以把当前稿件送到 Lumen 编辑，再接收回传稿并打开对比。Lumen 也可以主动把一块 Markdown 文档白板送到 TextCompare，编辑后可回到原白板审阅。

## 双方在线检查

| 应用 | 首选服务地址 | Bonjour 服务名及 `app` |
| --- | --- | --- |
| TextCompare | `http://127.0.0.1:4387` | `textcompare` |
| Lumen | `http://127.0.0.1:4388` | `lumen` |

双方都在应用运行期间监听 IPv4 回环地址 `127.0.0.1`。`GET /api/markdown-bridge/v1/health` 返回 HTTP 200 和 JSON。TextCompare 的 `app` 为 `textcompare`，并用 `acceptsLumenDrafts: true` 表明支持接收独立稿件。Lumen 用 `acceptsDraftReturns: true` 表明支持原白板审阅。

在 macOS 上，首选端口被占用时监听端口 `0`，由系统分配空闲端口。监听成功后，通过 Bonjour 在 `local.` 域登记 `_tc-lumen-md._tcp`，使用 `kDNSServiceInterfaceIndexLocalOnly`。发送、回传、重试和重新打开旧对比时都解析对方的服务名，并在实际端口验证健康接口。HTTP 始终连接 `127.0.0.1`。

```json
{"app":"lumen","protocol":"textcompare-lumen-markdown","version":1}
```

发送稿件前，调用方核对 `app`、`protocol` 和 `version`。连接被拒绝时提示「Lumen 没有打开」或「TextCompare 没有打开」。能够连接但返回值不匹配时提示版本不兼容。超时单独提示服务未响应。TextCompare 探测等待 1.6 秒，导入确认等待 12 秒。

HTTP 调用从双方的本机后端发起，网页和 WebView 继续调用各自的本机后端。服务校验 `Host` 为自己的 `127.0.0.1:端口`，POST 使用 `Content-Type: application/json`，可带 `charset=utf-8`。跨站网页不能调用对端，接口无需 CORS 响应。请求不跟随重定向。联动基于同一台机器上运行的应用，健康响应确定协议身份，回传凭据绑定到一次发送。普通文件导入和导出无需启动另一款应用。

TextCompare 的 `TEXTCOMPARE_PORT` 与 Lumen 的 `LUMEN_MARKDOWN_BRIDGE_PORT` 设置首选监听端口。显式设置对端端口 `TEXTCOMPARE_LUMEN_PORT` 或 `LUMEN_TEXTCOMPARE_PORT` 会优先使用该端口。测试实例可用相同的 `MARKDOWN_BRIDGE_SERVICE_SCOPE` 隔离服务名。找不到 Bonjour 登记时，可使用经过健康检查的回传地址或默认端口，以兼容旧版。

## 接收来自 TextCompare 的 Markdown

Lumen 的 `POST /api/markdown-bridge/v1/import` 接收 TextCompare 发来的稿件。`token` 示例是 43 字符的 Base64URL 字符串，实际每次发送都有新的随机值。

```json
{
  "transferId": "7dc2748a-2e28-42d3-befa-f8a9b5367ad0",
  "document": {"name":"论文.md","text":"# 论文\r\n\r\n## 方法\r\n保留 LaTeX $x^2$。\r\n"},
  "reply": {
    "url": "http://127.0.0.1:4387/api/markdown-bridge/v1/return",
    "token": "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFA"
  }
}
```

- `transferId` 是小写 UUID，用作一次导入的稳定键。
- `document.name` 是无路径的 `.md` 文件名，最多 255 个 UTF-16 代码单元，扩展名大小写均可。拒绝路径分隔符和控制字符。
- `document.text` 是 Markdown 字符串，UTF-8 字节数上限为 5,242,880，不含 NUL。JSON 整包上限为 33,554,432 字节。保留换行、空行、末尾换行、公式、代码围栏和未修改的原文。序列化时可以 JSON 转义，解码后的文本应与原稿一致。
- `reply.url` 必须是 `http://127.0.0.1:<端口>/api/markdown-bridge/v1/return`，端口在 1 到 65535 之间，无用户名、密码、查询参数或片段。回传地址作为兼容旧版的提示。稿件编号和 token 随往返保留，回传优先查询 TextCompare 当前端口。请求和错误日志中只记录状态及 ID，凭据和正文保存在稿件的本机记录中。

先接收并持久化工作文档及往返信息，再启动导图的构建并把它带到前台。导入耗时可以和显示流程解耦，健康检查和接收确认不需要等待长文渲染。首次接收返回 HTTP 201，收到相同 `transferId` 和同一份发送内容时复用原稿并返回 HTTP 200。重试时已有的导图改动应保留。若同一个 ID 收到不同内容或凭据，返回 HTTP 409。

```json
{"transferId":"7dc2748a-2e28-42d3-befa-f8a9b5367ad0","accepted":true}
```

这类确认响应使用 `application/json`，大小不超过 16 KiB。TextCompare 会检查返回的 `transferId` 以及 `accepted`。确认丢失时，TextCompare 的「重新发送到 Lumen」会使用同一个 ID、原稿和凭据。

## 在 Lumen 编辑导图

1. 把 `#` 到 `######` 以及 Setext 标题按 Markdown 规则转成树，保留导言、标题级别和兄弟顺序。代码围栏、引用里的示例和公式里的符号照原文处理。同级分支用花括号连接，沿用 Lumen 现有平移、缩放、折叠与定位。
2. 支持「标题」和「详情」模式。详情卡显示该标题的直属 Markdown 正文与公式，长正文可滚动阅读，子章节在各自的卡片里展示。双击节点进入对应章节的宽编辑视图。源码、所见即所得和导图共用章节位置。点击公式可改 LaTeX 并实时预览，长文按视区加载。
3. 对标题和正文做局部更新。删除分支只移除该标题、直属正文及后代章节，支持撤销。兄弟章节的字节、顺序、空行和换行格式均参与无损往返验证。节点拖动、画布缩放和折叠仅更新视图。
4. 保留「导出 Markdown」另存 `.md`，另加「送回 TextCompare」。两项都使用同一份当前 Markdown，包括刚完成的编辑和删除。文件导出可从普通 Finder 导入的 Markdown 进入；「送回 TextCompare」适用于带有往返记录的稿件。

## 将当前稿送回 TextCompare

请求前通过 Bonjour 查找 TextCompare 当前端口并访问 `/api/markdown-bridge/v1/health`。需要兼容旧版时使用 `reply.url` 中的端口。CodeMirror 或 ProseMirror 中尚未保存的文字变更也必须先同步进当前稿。

向已确认的本机端口发 `POST /api/markdown-bridge/v1/return`，用 `Authorization: Bearer <reply.token>` 携带原始 token。保持没有 `Origin` 请求头。`transferId` 沿用导入 ID。每次要送回一份新的修改稿时，Lumen 生成新的小写 UUID `returnId`。网络重试继续使用同一个 `returnId` 和同一份文件。

```json
{
  "transferId":"7dc2748a-2e28-42d3-befa-f8a9b5367ad0",
  "returnId":"871e9990-845a-4da9-8911-22500280f31c",
  "document":{"name":"论文-Lumen.md","text":"# 论文\r\n\r\n## 方法\r\n更新为 $x^3$。\r\n"}
}
```

TextCompare 首次接受时返回 HTTP 201，相同编号和内容重试时返回 HTTP 200。收到后可以告知用户稿件已送回。若 `openedInDesktop` 为 `true`，TextCompare 已在自己的 Mac 窗口打开对比。如果为 `false`，Lumen 可以把确认响应中的 `comparisonUrl` 交给系统浏览器，并保留可点击的「打开回传对比」入口。收到确认时用实际发往的端口核对 URL，片段应为 `#lumen/<transferId>/<returnId>`。之后重新打开对比时，用同一组编号与再次发现的端口生成地址。

```json
{
  "transferId":"7dc2748a-2e28-42d3-befa-f8a9b5367ad0",
  "returnId":"871e9990-845a-4da9-8911-22500280f31c",
  "comparisonUrl":"http://127.0.0.1:4387/#lumen/7dc2748a-2e28-42d3-befa-f8a9b5367ad0/871e9990-845a-4da9-8911-22500280f31c",
  "openedInDesktop":false
}
```

| 状态 | 含义 |
| --- | --- |
| 400 | 缺少字段、ID 或 Markdown 格式无效 |
| 403 | 回传凭据或请求来源不符合约定 |
| 404 | TextCompare 中找不到原发送记录 |
| 409 | 同一个 `returnId` 已经用于另一份内容 |
| 413 | Markdown 或请求体超出大小限制 |
| 415 | 请求没有使用 JSON |

失败时保留 Lumen 工作稿和本次回传信息。超时后可重试，重复请求已经收到时只保留一份记录。一次导入可陆续送回多份修改稿，各有独立对比链接。

TextCompare 在本机保留送出稿件的快照与来源版本。回传页用该快照作旧稿，回传稿作新稿，直接显示差异。点击「保存回原系列」后才追加新版本，版本历史里的差异报告仍按系列相邻版本生成。Lumen 无需收集和传输系列 ID、路径或用户设置。

## 实现位置和验收

- 用 TextCompare 编辑器里的「送到 Lumen」发送已归档稿件，先修改一处标题或公式但暂不保存。确认 Lumen 一键生成导图，展开父子节点，正文各归其节。
- 验证直接导出时文件与收到的 Markdown 字节相同。随后在 Lumen 改一个节点正文、删另一个分支，导出并「送回 TextCompare」，确认比较基准包括发送前的未保存改动。保存回原系列后检查相邻历史版本和差异报告。
- 依次测试 Lumen 没开、TextCompare 没开、任一方重启后恢复、导入确认丢失、重复回传以及新 `returnId`。用约 100 到 200 节和上千个公式覆盖长文渲染、折叠和导出。使用带重名标题、跳级、空行、CRLF、公式和围栏的合成样本做字节对比。
- 最后按 Lumen 仓库流程测试并构建 Mac 应用，在真实 Lumen 和 TextCompare 窗口完成一次往返。

## Lumen 主动发送独立稿件

Lumen 先保存当前章节的改动，用整篇文档导出的同一份 Markdown 作为稿件内容。对 TextCompare 进行健康检查并确认 `acceptsLumenDrafts` 为 `true` 后，向它的 `POST /api/markdown-bridge/v1/import` 发送下列 JSON。

```json
{
  "transferId":"58412619-6401-4ff2-a869-b6f6f97c2346",
  "document":{"name":"论文.md","text":"# 论文\r\n\r\n更新为 $x^3$。\r\n"}
}
```

`transferId` 和 `document` 沿用导入规则。同一白板的同一稿件重试使用原编号，发送修改后的稿件时生成新编号。TextCompare 先把稿件保存到本机，再打开编辑器。首次收稿返回 HTTP 201，相同编号和内容返回 HTTP 200，编号内容冲突返回 HTTP 409。

```json
{
  "transferId":"58412619-6401-4ff2-a869-b6f6f97c2346",
  "accepted":true,
  "editorUrl":"http://127.0.0.1:4387/#editor/lumen/58412619-6401-4ff2-a869-b6f6f97c2346",
  "openedInDesktop":true
}
```

Lumen 核对收稿编号与同源编辑地址。网页模式下可用系统浏览器打开验证过的 `editorUrl`。编辑器从 `GET /api/lumen/inbox/<transferId>` 读取收到的稿件，版本系列在用户明确保存时创建。

## 改稿回到原白板

Lumen 可以在发送独立稿件时附带 `reply`。字段和上面的回传约定相同，地址是 Lumen 的 `http://127.0.0.1:<端口>/api/markdown-bridge/v1/return`。Lumen 保留原白板的标识、正文哈希及回传凭据。TextCompare 校验地址为当前可验证的本机 Lumen 服务，凭据保存在本机后端记录中。

编辑时点击「送回原白板」，TextCompare 的后端查找 Lumen 当前端口，向 `/api/markdown-bridge/v1/return` 发送 `{transferId, returnId, document}`，以 `Authorization: Bearer <reply.token>` 绑定原稿。相同编号与稿件的重试复用已存记录。Lumen 确认收稿时返回 `transferId`、`returnId`、`accepted: true` 与 `pending`。`pending: true` 表示已进入待审队列。

Lumen 在原白板展示差异，用户确认后校验当前文档版本，再保存正文和审阅状态。已有章节保留其布局和折叠状态，视野位置与放缩比例在审阅和保存过程中保持。原白板与编辑稿都改过时提示冲突，分别保留两份内容。此前收到的独立稿件可以在原白板状态相同时重新发送，补齐原传输记录的回传绑定。
