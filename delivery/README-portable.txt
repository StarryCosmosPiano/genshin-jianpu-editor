原琴助手编辑器 · 便携浏览器版
========================================

一、Windows 启动

1. 将压缩包完整解压到一个普通文件夹。不要直接在压缩包预览窗口运行。
2. 双击 start-windows.cmd。Windows x64 便携包已带 runtime/node.exe，
   不需要安装 Node.js，也不需要运行 npm install。
3. 浏览器会打开本机地址，例如 http://127.0.0.1:1420/。
   请使用本机的 Microsoft Edge 或 Google Chrome，以使用完整的文件读写功能。
   如果默认浏览器未打开，复制命令窗口显示的地址到 Edge/Chrome。
4. 使用时保留命令窗口；结束时在该窗口按 Ctrl+C，或关闭窗口。

中文路径和空格路径可用。默认端口被其他程序占用时，启动器会尝试后续端口；
仍无可用端口时由系统分配。以命令窗口中实际显示的地址为准。
浏览器保存的设置按地址和端口分别保存。若换了端口，可能需要重新选择文件或设置。
启动器只监听本机 127.0.0.1，不会向同一网络的其他计算机开放服务。

二、macOS / Linux

Windows 附带的 node.exe 不能在 macOS/Linux 上运行。这两类系统需要先有
Node.js 18 或更新版本，然后在解压目录中执行：

    sh ./start-unix.sh

也可以为脚本添加执行权限后直接运行。无需安装项目的 npm 依赖。
如果已另行放入适用于本机的 runtime/node，脚本会优先使用它。

三、离线能力与文件

编辑器网页、字体和随包分发的资源由本机静态服务提供。日常编辑与本地导入、
导出不需要开发服务器。云端接口、远程音色或其他在线服务仍需对应的网络与配置。
浏览器需要用户选择/授权才能访问本地文件。请定期导出重要乐谱文件。
SF2 音色和私人音频未随包提供，相关功能需要用户自行准备有权使用的资源。

web/                         已编译网页与静态资源
portable-server.mjs           仅依赖 Node.js 标准库的本机服务
start-windows.cmd             Windows 启动入口
start-unix.sh                 macOS/Linux 启动入口
runtime/                     Windows 包的 Node.js 与完整许可证
licenses/                    收集的依赖许可证及索引
build-info.json              版本、运行时校验值与包的能力范围

四、QQ 适配器（如包中包含 qq-score-editor/）

该目录提供编译好的转换 CLI、简谱/五线谱渲染入口和渲染所需的 Node.js 依赖。
它供已有 QQ 机器人宿主集成，不是一个可以独立登录 QQ 的完整机器人。
请同时保留原有机器人配置，按其集成方式替换对应适配器文件。

渲染默认使用本机 Microsoft Edge；如需指定其他兼容浏览器，可设置
BROWSER_EXECUTABLE_PATH 为浏览器可执行文件路径，或设置 BROWSER_CHANNEL。
包内未下载 Playwright 浏览器。转换 CLI 本身不需要浏览器。

本次续交新增独立本机整曲视频工具 score-video.mjs，已编译入口随包提供。
它从母版生成 MP4 与带透明通道的 WebM，默认和最大渲染预算均为 60 分钟，
支持较短时限与主动取消。另需自行安装 FluidSynth、FFmpeg、FFprobe，并提供
有权使用的 SF2。音源和这些外部媒体工具未捆绑。具体用法见适配器 README.md。
报告原来的 QQ bridge 宿主和线上会话集成不在交接包内，本次没有修改或部署它。

五、开发与版本说明

本成品是便携浏览器版，包含真实的 Windows Node.js 运行时和预编译网页。
原生 Tauri 桌面安装包另行提供。完整可编辑源码在源码压缩包中。

高级启动示例：

    runtime\node.exe portable-server.mjs --port 1420 --no-open
    node portable-server.mjs --port 0 --no-open

--port 0 表示让系统直接分配空闲端口。--no-open 表示只启动服务，不自动打开浏览器。
启动失败时先检查是否完整解压，以及 web/index.html 和运行时是否存在。

六、许可证

保留根目录 LICENSE、THIRD_PARTY_NOTICES.md、licenses/ 与 runtime/ 下的
许可和来源记录；QQ 目录中的 upstream/LICENSE 和依赖许可也须一同保留。
第三方字体、OCR 模型和其他依赖按各自许可证分发，不受项目 MIT 许可统一覆盖。

七、本仓库源码中的构建入口

以上说明适用于已组装的便携成品。本仓库的 delivery/ 仅保存组装与启动源码；
直接在此目录双击启动器不会生成网页或 Node.js 运行时。

在本仓库根目录先执行 npm ci、npm run build，然后执行：

    node delivery/package-portable.mjs --output <新的输出目录>

默认使用本仓库根目录作为编辑器源码目录，读取其 dist/。也可用 --editor
显式指定其他编辑器源码目录；--dist 可单独覆盖已构建网页位置。
如需包含 QQ 导出/视频适配器，先在实际适配器目录执行 npm run build，
再追加 --qq-adapter <适配器目录>。适配器在独立 QQ Bot 项目中，不在本仓库根目录。
Windows 免安装 Node.js 的成品还需显式传入 --windows-runtime 和 --runtime-license；
此组装脚本不自动下载运行时，不修改已有输出目录。详见 --help。

    node delivery/verify-portable.mjs

仅验证静态服务与路径边界，不等于完整编辑器回归或原生 Windows 安装器验收。
verification/ 内保留的是返回源码包的原始历史验收记录，其路径和环境描述
属于第三方构建环境；当前本机合并验证另存于 artifacts/source-merge/。
