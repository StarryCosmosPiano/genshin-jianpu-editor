# Windows x64 原生构建

## 使用系统浏览器的轻量安装包

在 Windows x64 的 Visual Studio 开发者 PowerShell 中准备 Node.js 22、Rust MSVC 工具链、Windows SDK 和 NSIS 3。若 `makensis.exe` 位于 PATH 之外，可将环境变量 `MAKENSIS` 设为该文件的完整路径。

```powershell
npm ci
npm run package:browser-lite
$setup = Get-Item 'artifacts/browser-lite/*-browser-lite-setup.exe'
./delivery/browser-lite/verify-install.ps1 -Installer $setup.FullName
```

验收脚本使用尚未安装轻量版的 Windows 账户，测试开始菜单快捷方式、重复启动、服务退出、端口占用和卸载保留用户乐谱。在本机 Chrome 与 Edge 中阻断外部请求，验证编辑和保存、五线谱 PDF 导出及合成琴音暂停。GitHub 的 `Windows Browser Lite` 工作流使用相同的构建和验收入口。

轻量版把前端、字体和内置示例编入本机启动器。启动器仅监听 `127.0.0.1:17863`，通过 Windows 的 HTTP 默认处理程序打开编辑器。识谱模型、WebView2 和 SF2 不随该安装包分发。

## 风物琴 CMD 免安装 ZIP

从仓库根目录用 Node.js 22 和 npm 构建。默认音源路径是 `src/assets/soundfonts/风物琴（全音域短延音）.sf2`。也可给打包命令传入这份原始 SF2 的路径，或已经包含它的 CMD 版发布 ZIP。打包器只接受 SHA-256 为 `cb43d3224177d4a68b60a2b2af4a440d8a4dae02628027c80097c25e97dd96a2` 的原始音源。

```powershell
npm ci
npm run package:browser-lite:zip
$zip = Get-Item 'artifacts/browser-lite/*-browser-lite-portable.zip'
./delivery/browser-lite/verify-cmd.ps1 -PortableZip $zip.FullName
```

`browser-cmd` 构建与主版共用编辑、排版、播放和导出代码。ZIP 包括 `启动原琴助手.cmd`、网页资源、文件清单、风物琴音源和说明。双击后使用 Windows 自带的 PowerShell 和 .NET 在固定回环地址提供清单内的资源，用系统默认浏览器打开。首次播放或输入试听加载 SF2。验证覆盖真实 CMD 启动、重复启动、端口占用、正常退出、Chrome/Edge 断网编辑和导出、实际风物琴音频及暂停静音。

## Tauri 完整版

本项目的 Windows 发布包使用 Tauri、Microsoft WebView2 和原生 ONNX Runtime。Windows 专用配置位于 `src-tauri/tauri.windows.conf.json`，会与主配置自动合并；主配置中的字体及 OCR 模型资源继续保留。

## Windows 上重建

准备 Node.js/npm、Rust stable、Visual Studio C++ Build Tools 和 Windows SDK 后，在项目目录执行：

```powershell
npm ci
rustup target add x86_64-pc-windows-msvc
npm run tauri build -- --target x86_64-pc-windows-msvc -- --locked
```

Tauri 会先运行 `npm run build` 构建前端，再构建 Rust 主程序和 NSIS 安装器。Windows 配置将安装器类型限定为 NSIS，并保留 `offlineInstaller` 模式，将微软 WebView2 离线安装器嵌入安装包。

输出位置：

- 主程序：`src-tauri/target/x86_64-pc-windows-msvc/release/jpeditor.exe`
- 安装器：`src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`

## Linux 上交叉构建

本次发布采用 Tauri 官方支持的 Linux → Windows MSVC + NSIS 路径。需要 clang、LLD、LLVM 资源编译器（llvm-rc）、NSIS，以及 cargo-xwin。本次使用 Rust/Cargo 1.99.1、cargo-xwin 0.23.1、LLVM/LLD 18.1.3、NSIS 3.09。

```bash
rustup target add x86_64-pc-windows-msvc
python3 -m pip install cargo-xwin==0.23.1
npm ci
XWIN_ARCH=x86_64 npm run tauri build -- --runner cargo-xwin --target x86_64-pc-windows-msvc -- --locked
```

首次执行时 cargo-xwin 下载并整理 Microsoft CRT/SDK；后续复用本地缓存。所需官方工具/SDK下载和依赖获取仍需网络。离线安装器模式指交付的安装包包含 WebView2 运行时，并不表示首次构建不需要网络。

## Windows 原生 OCR 依赖

Windows 的 `ort` 依赖启用 `load-dynamic`，运行时优先从主程序所在目录加载 `onnxruntime.dll`。这避免默认第三方静态二进制下载端点不可访问造成构建失败；OCR 仍调用原生 ONNX Runtime 的 CPU 推理。

运行库已随源码固定存放于 `native-deps/windows-x64/`，包含：

- Microsoft 官方 ONNX Runtime 1.24.2：`onnxruntime.dll`、`onnxruntime_providers_shared.dll`。
- Microsoft Visual C++ Runtime 14.44.35211：`msvcp140.dll`、`msvcp140_1.dll`、`vcruntime140.dll`、`vcruntime140_1.dll`。
- 上述组件的许可、第三方声明和来源/哈希清单。

`native-deps/windows-x64/manifest.json` 记录官方下载地址、完整下载包 SHA256 及各文件 SHA256。ONNX Runtime 下载包与 Microsoft GitHub 发布元数据中的 SHA256 一致；VC++ 下载包与 Microsoft 官方重定向 URL 中的 SHA256 一致。交付保留原始 DLL 字节，没有重签名或修改这些库。

仅复制 `jpeditor.exe` 不构成完整便携版。运行时 DLL 应放在 EXE 同目录，同时需要主配置声明的 `Bravura.otf`、`ocr/rec.onnx`、`ocr/det.onnx` 及许可目录。推荐直接分发生成的完整 NSIS 安装器。

## 构建依据

- Tauri 官方 Windows 安装器与跨平台构建文档：<https://v2.tauri.app/distribute/windows-installer/>
- cargo-xwin 官方项目：<https://github.com/rust-cross/cargo-xwin>
- Microsoft ONNX Runtime 1.24.2 官方发布：<https://github.com/microsoft/onnxruntime/releases/tag/v1.24.2>
- Microsoft C++ 运行库部署说明：<https://learn.microsoft.com/en-us/cpp/windows/choosing-a-deployment-method?view=msvc-170>

## 本次交付构建记录

本次隔离构建直接使用已验收的 `dist/`，共 44 个文件、47,903,155 字节。按文件相对路径、长度和 SHA256 生成的规范化清单 SHA256 为：

```text
f7378a2f6b2cc3f71d666a593f42a9b1fff32ce2dd44da88aba32c8f8f8188cd
```

交叉构建覆盖文件仅将 `build.beforeBuildCommand` 设为空，以避免重复生成已核验的前端；交付源码主配置继续保留 `npm run build`。实际执行：

```bash
node node_modules/@tauri-apps/cli/tauri.js build \
  --runner cargo-xwin --target x86_64-pc-windows-msvc \
  --config src-tauri/cross-build.conf.json --ci -- \
  --locked --config profile.release.package.jpeditor.codegen-units=1
```

本次为项目自身设置单个代码生成单元（codegen unit），解决当前构建环境首次编译出现空对象文件的问题。其余依赖和业务源码没有因此修改。工具和最终产物详情见交付构建记录。

## 本机源码中的便携浏览器版入口

`delivery/` 保存便携浏览器版的组装、启动和服务回归源码。先在本项目根目录
执行 `npm run build`，再执行以下命令，将已构建的 `dist/` 组装到一个新目录：

```powershell
node delivery/package-portable.mjs --output C:/Temp/yuanqin-portable-new
node delivery/verify-portable.mjs
```

默认编辑器路径已适配当前仓库布局（`delivery/` 的上一级）。可以用 `--editor`
或 `--dist` 覆盖。QQ 适配器位于独立项目，需先构建并通过 `--qq-adapter` 显式指定。
Windows 便携包若需要自带 Node.js，还需提供 `--windows-runtime` 与对应完整
`--runtime-license`；脚本不下载或安装这些工具。完整参数见 `--help` 和
`delivery/README-portable.txt`。这些命令生成浏览器版，不替代上文 Tauri 原生构建。

`delivery/verification/` 是返回修复包的历史验收归档，本次本机合并检查记录
位于 `artifacts/source-merge/2026-11-04-affc5a/`。本机未安装 Cargo，未重新构建
Windows 原生安装器；运行库哈希与资源映射已单独静态核对。
