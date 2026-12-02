import type { App } from "../../editor/app";
import { EXAMPLES } from "./examples";
import { requestCloseInspector } from "../inspector";
import { getResolvedTheme, getThemePreference, setThemePreference } from "../theme";
import { isAvailable, modKey, press } from "./controls";

export interface Command {
  id: string;
  group: string;
  label: string;
  hint?: string;
  /** Pinyin, initials and English aliases used for matching. */
  keywords?: string;
  /** Name of an --oi-* icon. */
  icon?: string;
  keys?: string[];
  available?: () => boolean;
  run: () => void | Promise<void>;
}

const button = (id: string, group: string, label: string, icon: string, keywords: string, extra: Partial<Command> = {}): Command => ({
  id, group, label, icon, keywords,
  available: () => isAvailable(id),
  run: () => { press(id); },
  ...extra,
});

const scoreView = (view: "jianpu" | "staff" | "compare"): void => {
  document.dispatchEvent(new CustomEvent("workspace:score-view", { detail: view }));
};
const viewAvailable = (view: string): boolean => {
  const option = document.querySelector<HTMLOptionElement>(`#staff-view-select option[value="${view}"]`);
  return !!option && !option.disabled;
};

/** Load a bundled example through the normal import path (it asks before replacing unsaved work). */
async function openExample(app: App, url: string, file: string): Promise<void> {
  const current = app.beginDocumentRead();
  if (!(await requestCloseInspector()) || !current()) return;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await app.importBytes(new Uint8Array(await response.arrayBuffer()), file, { current });
  } catch (error) {
    if (!current()) return;
    const status = document.getElementById("status");
    if (status) status.textContent = `示例读取失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Commands are rebuilt on every palette open so labels reflect the current state. */
export function buildCommands(app: App): Command[] {
  const textHidden = app.codePaneCollapsed;
  const locked = document.getElementById("btn-preview-lock")?.getAttribute("aria-pressed") === "true";
  const chord = app.chordInputMode;
  const theme = getThemePreference();
  const resolved = getResolvedTheme();

  const commands: Command[] = [
    // 文件
    button("btn-create", "文件", "新建乐谱", "doc-new", "xinjian xj new create 新建 空白"),
    button("btn-open", "文件", "打开或导入文件", "folder-open", "dakai daoru dk dr open import midi musicxml abc txt jpw 图片 识别 omr"),
    button("btn-save", "文件", "保存", "save", "baocun bc save", { keys: [modKey, "S"] }),
    button("btn-saveas", "文件", "另存为", "copy", "lingcunwei lcw save as"),
    button("btn-export", "文件", "导出", "export", "daochu dc export pdf png midi pptx musicxml txt 图片", { hint: "PDF、PNG、MIDI、PPTX、MusicXML、JPW 或文本谱" }),
    button("btn-add-slashes", "文件", "添加斜杠", "slashes", "tianjia xiegang tjxg slash", { hint: "为没有分隔的文本谱补上拍组斜杠" }),
    button("btn-backup-history", "文件", "恢复历史", "history", "huifu lishi hflx backup history"),

    // 编辑
    button("btn-select-mode", "编辑", "选择模式", "cursor", "xuanze xz select"),
    button("btn-input-mode", "编辑", app.inputModeEnabled ? "退出打谱" : "进入打谱", "pen", "dapu dp input note", { keys: ["N"] }),
    button("btn-chord-mode", "编辑", chord ? "关闭和弦模式" : "开启和弦模式", "chord", "hexian hx chord", { hint: "保留当前音符，继续叠加和弦音" }),
    button("btn-undo", "编辑", "撤销", "undo", "chexiao cx undo", { keys: [modKey, "Z"] }),
    button("btn-redo", "编辑", "重做", "redo", "chongzuo cz redo", { keys: [modKey, "Shift", "Z"] }),
    button("btn-preview-lock", "编辑", locked ? "解锁谱面" : "锁定谱面", "lock", "suoding jiesuo sd js lock", { hint: "暂停文本修改引起的实时重排" }),
    {
      id: "toggle-text", group: "编辑", label: textHidden ? "显示文本谱" : "隐藏文本谱", icon: "text",
      keywords: "wenbenpu wbp text source code 文本 源码",
      run: () => app.setCodePaneCollapsed(!app.codePaneCollapsed),
    },

    // 播放
    button("btn-play", "播放", "播放或停止", "play", "bofang tingzhi bf tz play stop", { keys: ["空格"], hint: "从选中的音开始" }),
    button("btn-midi-input", "播放", "MIDI 输入设备", "midi", "midi shuru jianpan sr input keyboard device", { hint: "连接 MIDI 键盘后直接打谱" }),

    // 视图
    { id: "view-jianpu", group: "视图", label: "只看简谱", icon: "text", keywords: "jianpu jp numbered view", available: () => viewAvailable("jianpu"), run: () => scoreView("jianpu") },
    { id: "view-staff", group: "视图", label: "只看五线谱", icon: "staff", keywords: "wuxianpu wxp staff view", available: () => viewAvailable("staff"), run: () => scoreView("staff") },
    { id: "view-compare", group: "视图", label: "简谱与五线谱对照", icon: "layout", keywords: "duizhao dz compare side", available: () => viewAvailable("compare"), run: () => scoreView("compare") },
    button("btn-zoom-in", "视图", "放大", "plus", "fangda fd zoom in", { keys: [modKey, "+"] }),
    button("btn-zoom-out", "视图", "缩小", "minus", "suoxiao sx zoom out", { keys: [modKey, "−"] }),
    button("btn-zoom-reset", "视图", "恢复 100% 缩放", "search", "fuwei huifu suofang zoom reset 100", { keys: [modKey, "0"] }),
    button("btn-prev", "视图", "上一页", "chev-left", "shangyiye syy previous page", { keys: ["PageUp"] }),
    button("btn-next", "视图", "下一页", "chev-right", "xiayiye xyy next page", { keys: ["PageDown"] }),

    // 乐谱
    button("btn-score-settings", "乐谱", "乐谱设置", "score", "yuepu shezhi yp biaoti diaohao paihao sudu shengbu geshi zhuanhuan title key tempo voice format", { hint: "标题、调号、拍号、速度、谱子类型与声部" }),
    button("btn-layout-style", "乐谱", "排版设置", "layout", "paiban pb zhizhang zihao hangju xiaojiexian kedu layout paper font barline", { hint: "纸张、尺寸、谱首、小节线与刻度" }),

    // 外观与应用
    {
      id: "theme-toggle", group: "外观", label: resolved === "dark" ? "切换到浅色外观" : "切换到深色外观",
      icon: resolved === "dark" ? "sun" : "moon", keywords: "waiguan zhuti shense qianse theme dark light",
      run: () => setThemePreference(resolved === "dark" ? "light" : "dark"),
    },
    {
      id: "theme-system", group: "外观", label: theme === "system" ? "外观已跟随系统" : "外观跟随系统", icon: "devices",
      keywords: "gensui xitong system auto theme", available: () => theme !== "system", run: () => setThemePreference("system"),
    },
    button("btn-workspace-mode", "应用", "工作区模式", "devices", "gongzuoqu gzq shouji pingban workspace phone tablet"),
    button("btn-options", "应用", "设置", "settings", "shezhi sz options settings preferences waiguan qidong zidong baocun yinyuan sf2 yinliang kuaijiejian"),
    button("btn-help", "应用", "帮助与记谱法", "help", "bangzhu jipufa bz help notation"),
  ];

  for (const example of EXAMPLES) {
    commands.push({
      id: `example-${example.id}`, group: "示例", label: `打开示例：${example.title}`, hint: example.description, icon: "doc-new",
      keywords: `shili sl example ${example.file}`,
      run: () => openExample(app, example.url, example.file),
    });
  }
  // Keep each group together (later additions join their group), and leave out controls the
  // editor hides on this platform (e.g. desktop-only history).
  const order = [...new Set(commands.map((command) => command.group))];
  return commands
    .map((command, index) => ({ command, index }))
    .sort((a, b) => order.indexOf(a.command.group) - order.indexOf(b.command.group) || a.index - b.index)
    .map(({ command }) => command)
    .filter((command) => {
      const target = document.getElementById(command.id);
      return !(target instanceof HTMLElement && target.hidden);
    });
}
