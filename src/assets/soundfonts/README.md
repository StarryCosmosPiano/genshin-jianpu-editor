# SF2 音源目录 / SoundFont directory

此目录用于用户自备的 SF2。Windows CMD 免安装 ZIP 单独收录指定的风物琴音源，打包时按 SHA-256 核对原件。音源署名和使用说明见项目根目录的 `THIRD_PARTY_NOTICES.md`。

- 桌面版：在「选项 → 播放音源（SF2）」中点击「打开音源文件夹」，放入你有权使用的
  `.sf2` 文件后点击「刷新音源」。
- 从源码构建网页端：可以把你有权使用的 `.sf2` 文件放入此目录后重新构建。这里的
  `.sf2` 文件已被 Git 忽略，不会意外提交。

This directory holds user-supplied SoundFonts. The Windows CMD portable ZIP includes the specified Windsong Lyre bank, verified by SHA-256 during packaging.

- Desktop app: open **Options → Playback source (SF2) → Open SoundFont
  folder**, add an `.sf2` file you are permitted to use, then refresh the
  catalog.
- Local web build: place an authorized `.sf2` file in this directory before
  building. Files ending in `.sf2` here are ignored by Git.
