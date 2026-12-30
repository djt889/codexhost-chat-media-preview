# <img src="assets/icon.png" width="42" alt=""> 聊天媒体预览 · Chat Media Preview

在电脑或手机打开 **CodexHost Web**，直接在回复里看视频、听音频。常见格式可以先用浏览器播放，想看封面、波形或逐帧审片，再到设置里启用 FFmpeg。

[下载安装包](https://github.com/djt889/codexhost-chat-media-preview/releases/latest/download/chat-media-preview.zip) · [版本说明](https://github.com/djt889/codexhost-chat-media-preview/releases) · [反馈问题](https://github.com/djt889/codexhost-chat-media-preview/issues)

## 界面预览

| 电脑网页 | 手机网页 |
| --- | --- |
| ![电脑端视频和音频卡片](assets/player-desktop.jpg) | ![手机端视频和音频卡片](assets/player-mobile.jpg) |
| ![电脑端工具设置](assets/settings-desktop.png) | ![手机端工具设置](assets/settings-mobile.png) |

播放器截图由插件在独立示例页中渲染，封面和波形由插件后台读取示例媒体生成。设置截图来自 CodexHost。手机布局使用 390 像素宽的模拟视口。

## 开始使用

1. 下载上方的 `chat-media-preview.zip`，在 CodexHost 插件中心选择「导入插件」，选中 ZIP 并启用。
2. 在电脑或手机浏览器打开 CodexHost Web，让助手在回复里提供电脑上视频或音频的文件链接。
3. 点卡片播放。手机访问期间请保持电脑上的 CodexHost 运行。

聊天播放器使用 Web 扩展接口。桌面应用里的独立设置页只用于管理工具。

只在助手正式回复正文里给本地视频和音频加播放器。文件改动列表、普通网页和 Markdown 正文不添加媒体卡片。媒体和缓存保留在电脑上，手机通过当前 CodexHost 连接按需读取。插件不单独开放媒体端口，也不会上传本地媒体。

## 使用

- 播放前停留片刻显示封面或波形。最后点击的播放器优先。音频播放时显示实时频谱。
- 手机点画面显示或收起控件。使用全屏按钮，系统不支持时会在网页里铺满。没有双击全屏和 F 键。
- 画质按钮在可用时显示。自动模式下点击切换至固定原画，再点切到流畅，继续点击回到自动。
- 暂停后点画面左上角的信息标签进入审片工具，可请求原片 JPEG、前后帧、播放诊断、切换缩略图和续播。
- 60 秒及以上的长片默认记住位置。最初和末尾 5 秒不保存。记录只保存在当前浏览器，可在审片面板清除。
- 聚焦卡片后用空格播放或暂停。视频左右键逐帧，音频左右键跳 5 秒。

## 播放策略

- MP4、M4V、MOV、WebM、OGV、MP3、WAV、M4A、AAC、FLAC、OGG、Opus 优先交给浏览器直接播放。浏览器支持的编码无需等待 FFmpeg。
- MKV 和 OGA 会尝试用不复制文件的别名播放。AVI、FLV、WMV、MXF、部分特殊编码等会尝试换封装或生成兼容预览。扩展名只代表外壳，内部编码仍由浏览器决定。
- 桌面和适合直放的媒体走宿主原有按字节取文件接口。手机高码率或较长视频优先尝试 2 秒分段，按缓冲情况和实际接收速度选择 360、540、720、1080 档。浏览器不支持分段或分段出错时回退到兼容播放。
- 分段或转换需要 FFmpeg。插件优先使用插件目录、插件数据目录、`FFMPEG_DIR` 和系统 `PATH` 中的 `ffmpeg`、`ffprobe`。转码时会先查看可用编码器，LGPL 版没有 `libx264` 时自动使用 Windows Media Foundation 的 H.264 编码器。

## FFmpeg 设置

打开插件设置页后可执行以下操作。

- 首页显示 FFmpeg 和 FFprobe 的用途、版本和可用状态。展开「工具详情」查看完整版本、目录和下载来源。
- 已就绪时无需操作。只有下载总大小已知时才显示百分比进度条，其他阶段直接说明正在做什么。
- 在 Windows x64 上点击下载，查看实时进度，必要时取消，再次检查。
- 下载完成后自动校验 SHA-256，再只提取 `ffmpeg.exe` 和 `ffprobe.exe`。压缩包不进入插件发布包。
- 当前下载源是 FFmpeg-Builds 的 Windows x64 LGPL ZIP。固定 SHA-256 为 `71fbe73320f381dac1812015af60f78563e0d10e96d4b4d0e0156723fe1c78a8`。
- 自动下载只支持 Windows x64。其他系统可以把匹配系统的 `ffmpeg` 和 `ffprobe` 放入 `FFMPEG_DIR`，或加入 `PATH`。
- FFmpeg 不可用时，浏览器本来就能播放的媒体仍可尝试直接播放。需要探测、封面、波形、抽帧、分段或转换的功能会显示原因，并提供不含完整本地路径的“复制给 AI”排查文本。

## 缓存与隐私

- 完整预览缓存目标为 4 GiB，封面 256 MiB，分段 384 MiB。正在使用的文件和写入中的任务可能暂时占用额外空间。
- 播放诊断只导出测量值。复制给 AI 的文本会隐藏完整本地路径，并过滤疑似令牌、密码和密钥字段。
- 默认音轨优先，暂不提供手动切换音轨。波形最多处理一小时，无法读取时保留占位波形。

## 安装与回退

在 CodexHost 插件中心导入本地 ZIP 并确认安装。同一标识更新后重新打开会话。需要回退时导入保留的旧版包。仅向可信设备授权访问宿主。

FFmpeg 使用 FFmpeg-Builds 提供的 LGPL 构建，许可证随其发布包提供。插件自身不重新分发 FFmpeg 二进制文件。
