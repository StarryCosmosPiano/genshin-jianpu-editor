# 第三方开源声明 / Third-Party Notices

本文件用于集中说明原琴简谱编辑器直接继承、移植或随源码分发的主要第三方内容。
完整的 JavaScript / Rust 依赖及其版本分别记录在 `package-lock.json` 和
`src-tauri/Cargo.lock` 中。

This file lists the principal third-party projects inherited, ported, or
distributed with Genshin Jianpu Editor. Complete JavaScript and Rust dependency
versions are recorded in `package-lock.json` and `src-tauri/Cargo.lock`.

## jpeditor

- 来源 / Source: <https://github.com/lodebar2026/jpeditor>
- 原作者 / Original author: `lodebar2026`
- 许可证 / License: MIT
- 说明 / Notes: 本项目是在 jpeditor 基础上的二次开发，保留原仓库 Git 历史及
  `LICENSE` 中的原版权声明。This project is derived from jpeditor and retains
  its Git history and original copyright notice.

## abc2xml

- 作者 / Author: Willem G. Vree
- 原始版权 / Original copyright: Copyright (C) 2012–2018 Willem G. Vree
- 项目主页 / Homepage: <https://wim.vree.org/>
- 许可证 / License: GNU Lesser General Public License (LGPL), as stated in
  the original source
- 位置 / Location: `src/abc/`
- 说明 / Notes: `abc2xml.py` 的 TypeScript 移植，用于 ABC → MusicXML。
  TypeScript port of `abc2xml.py` for ABC-to-MusicXML conversion.

## Bravura

- 项目 / Project: Bravura music font
- 来源 / Source: <https://github.com/steinbergmedia/bravura>
- 许可证 / License: SIL Open Font License 1.1
- 位置 / Location: `public/redist/Bravura*` and
  `public/redist/bravura_metadata.json`

Bravura 字体和元数据不属于项目 MIT 许可证的覆盖范围。
The Bravura font and metadata are not covered by the project's MIT license.

## VexFlow

- 来源 / Source: <https://github.com/vexflow/vexflow>
- 版本 / Version: 5.0.0
- 许可证 / License: MIT
- 版权 / Copyright: 2023-present VexFlow contributors; 2010-2022 Mohit Muthanna Cheppudira
- 用途 / Usage: 五线谱只读预览的 SVG 排版与绘制；按需加载、本地分发。
- 随应用附带完整许可 / Bundled license: `public/redist/vexflow-LICENSE.txt`

## PaddleOCR models

- 来源 / Source: <https://github.com/PaddlePaddle/PaddleOCR>
- 许可证 / License: Apache License 2.0
- 位置 / Location: `public/redist/ocr/`
- 说明 / Notes: PP-OCR detection and recognition models converted to ONNX
  for local browser and desktop inference.

## PDF.js

- 来源 / Source: <https://github.com/mozilla/pdf.js>
- 许可证 / License: Apache License 2.0
- 说明 / Notes: `pdfjs-dist` and its image-decoder WebAssembly assets are
  used for PDF input.

## coi-serviceworker

- 来源 / Source: <https://github.com/gzuidhof/coi-serviceworker>
- 许可证 / License: MIT
- 位置 / Location: `public/coi-serviceworker.js`

## SoundFont files

Windows 风物琴 CMD 免安装 ZIP 附带「风物琴（全音域短延音）.sf2」，包内路径为 `site/soundfonts/Windsong-Lyre.sf2`。音源内的制作署名为 StarryCosmos，预设名为 Windsong Lyre。原始音频声明为 © HoYoverse / miHoYo. All rights reserved. 文件原注说明用于非商业同人用途，保留原始 SF2 字节和声明。项目的 MIT 许可仅适用于相应的软件代码。

The Windows CMD portable ZIP includes the Windsong Lyre SoundFont. Its embedded credits identify StarryCosmos as the SoundFont creator and HoYoverse / miHoYo as the original audio rights holder. Its embedded notice describes non-commercial fan use. The source tree and desktop installers keep SoundFonts user-supplied.

## Windows native runtime dependencies

- ONNX Runtime: Microsoft official release 1.24.2, MIT License; distribution
  includes the original LICENSE, ThirdPartyNotices.txt and Privacy.md.
- Microsoft Visual C++ Runtime: version 14.44.35211, original Microsoft
  redistributable license terms; four required x64 DLLs are distributed next
  to the application executable with English and Simplified Chinese licenses.
- Source URLs and SHA256 checksums: `native-deps/windows-x64/manifest.json`.
- Runtime and license mappings: `src-tauri/tauri.windows.conf.json`.
- Full Bravura font license: `native-deps/licenses/Bravura-OFL.txt`.

这些第三方运行库和字体遵循各自许可，不属于项目 MIT 许可证的覆盖范围。
These runtime libraries and fonts retain their own license terms.
