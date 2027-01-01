# Gopeed B站视频下载扩展

使用 [Gopeed](https://gopeed.com) 下载哔哩哔哩视频和分 P 视频。

> 需要 Gopeed 版本 >= 2.0.0。
>
> Gopeed v2.0.0 可继续粘贴链接并按扩展设置下载。网页按钮需要 Gopeed 2.1.0+ 和 Gopeed 浏览器扩展 2.0.0+。在文件树中调整画质、HDR 和仅音频需要支持文件选项的 Gopeed 版本。

## 功能特性

- **视频下载** — 粘贴 B 站视频链接或 `b23.tv` 分享短链即可下载。
- **分 P 批量下载** — 支持下载全部分 P、指定分 P 或分 P 范围。
- **最高 8K 画质** — 支持选择最高 8K 画质，实际可用画质取决于视频源和账号权限。
- **自动合并音视频** — 通过 FFmpeg 自动将分离的音视频合并为一个 MP4。支持流式输入的 Gopeed 会分别连续读取视频和音频，避免 CDN 分段响应的 ETag 不一致导致合并中断。旧版仍使用 HTTP 输入。
- **画质选择** — 支持设置画质和备选画质，以及开启 HDR、杜比视界，需视频源及账号权限支持。
- **下载弹幕** — 在支持资源预览的 Gopeed 中打开文件树顶部的「下载弹幕」，为每个分 P 添加一个可单独勾选的 XML 文件。开关默认关闭。通过 HTTP 直接下载当前弹幕列表，需要支持 deflate 解压的 Gopeed，不含完整历史弹幕。
- **预览大小** — 优先读取轨道字节数，缺失时按码率和时长估算。合并视频计入音轨。实际大小以下载结果为准。

## 安装

打开 Gopeed 的扩展页面，输入 `https://github.com/monkeyWie/gopeed-extension-bilibili`，点击安装。

## 使用说明

打开 Gopeed 的**创建任务**面板，粘贴 B 站视频链接，点击下载即可。以下是链接示例，请将 `BV_ID` 或 `SHORT_CODE` 替换为实际值：

| 类型 | 示例链接 |
| --- | --- |
| 分享短链 | `https://b23.tv/SHORT_CODE` |
| 视频或全部分 P | `https://www.bilibili.com/video/BV_ID` |
| 指定分 P | `https://www.bilibili.com/video/BV_ID?p=2` |
| 分 P 范围 | `https://www.bilibili.com/video/BV_ID?p=1-3` |

![](image/demo.gif)

### 分 P 视频

在 B 站右侧「视频选集」列表中，悬停到某一行并点击下载图标，只解析这一集，无需切换播放。浏览器将该行的 `data-key` 通过 `req.labels.cid` 传给扩展。视频下方的「下载视频」仍会列出全部分 P。

不指定 `p` 参数时会解析全部分 P，可在创建任务面板选择需要下载的视频。也可以使用 `p=2-` 下载第 2 P 及之后的视频，或使用 `p=-3` 下载前 3 P。

在 App 粘贴 B 站的合集分享链接（跳转地址带有 `share_from=season`）时，文件树会列出合集里各个视频的分 P。链接指定了 `p` 时，优先按当前视频的分 P 范围解析。

下载合集或一次解析超过 20 个分 P 时，扩展先列出标题，等各任务开始时再获取播放地址。预览支持优先画质、仅下载音频和弹幕，实际画质和大小在下载时确定。需要查看某个分 P 的可用画质和预估大小时，可以直接选择该行的下载按钮，或在 App 中指定较小的分 P 范围。

### 画质与 Cookie

在支持网页按钮的版本中，B 站视频页的「下载视频」只调用本扩展的 `onResolve`。按钮在清单的 `browser.anchors` 中声明了 `cookies: true`，点击后可以使用浏览器提供的同源 Cookie 和页面 UA。

在支持解析选项的 Gopeed 版本里，浏览器里可以直接在文件名右侧调整本次下载的选项。多分 P 视频可先在文件夹行批量设置，再单独调整某一集。

- 打开「仅下载音频」开关后，保存名变为 `.m4a`，画质和动态范围随即隐藏。关闭开关会恢复之前的选择。
- 只有当前分 P 返回了可用的 HDR 轨道，才会出现「动态范围」。HDR 选项标出轨道的实际分辨率，切回「常规」后可以重新选择普通画质。

[文件选项草案](https://github.com/GopeedLab/gopeed/blob/codex/extension-download-options-rfc/_docs/extension-download-options.md#文件选项回调)中的回调已接入本开发分支。每个分 P 通过 `file.onOptionsChange` 返回当前文件名和可见选项。切回音视频后恢复先前的画质，隐藏字段不提交。开始下载和重试时，扩展从 `req.extension.options` 读取本次保存的选值。

在扩展设置中选择需要的画质；指定画质不可用时，会使用设置的备选画质。需要登录或大会员权限的画质，请配置具有相应权限的 B 站账号 Cookie。

1. 打开 B 站视频页面，按 `F12` 打开开发者工具，切换到**网络**选项卡。

![](image/cookie-1.png)

2. 刷新页面，找到 `api.bilibili.com` 的请求，复制请求头中的 `cookie` 值。

![](image/cookie-2.png)

3. 打开 Gopeed 的扩展设置，填写**网站 Cookie**，保存后重新创建任务。

![](image/cookie-3.png)

## 声明

本项目代码全部开源，仅供学习交流使用，不得用于商业用途，如有侵权请联系作者删除。

## 相关链接

- [bili-api](https://github.com/renmu123/biliAPI)
- [Gopeed 扩展开发文档](https://docs.gopeed.com/zh/dev-extension.html)

### 浏览器站点增强

视频页和首页卡片都支持网页下载。单视频在按钮旁选择清晰度、仅下载音频或附带弹幕。分 P 视频与包含多个可识别视频的 UGC 合集打开文件树。视频下方的入口会展开全部分 P，粘贴到 App 的链接仍按原有 p 参数处理。

在「订阅合集」左侧点击「下载合集」，勾选需要的集数。合集默认全选，可先取消全选。预览只读合集目录，支持优先画质、仅下载音频和弹幕。每个任务开始时才获取播放地址，优先画质不可用时使用扩展的画质备选设置，因此合集列表不预报大小或分辨率。悬停单集并点击下载图标可查看该集的可用画质和预估大小，无需切换播放。

## 本地开发

使用 Node.js 22.12+ 和 pnpm 10。Rspack 将扩展打包到 `dist/index.js`。最后一条命令使用真实 Gopeed 内核在线解析公开链接，可通过 `GOPEED_CLI` 指定本地可执行文件。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm smoke "https://www.bilibili.com/video/BV1xx411c7mD/"
```
