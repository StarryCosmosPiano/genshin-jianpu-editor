// Example scores shipped in the repository's examples/ folder. `?url` lets Vite
// serve the bundled files in dev and production, including subpath deployments.
import avidMidiUrl from "../../../examples/Avid - 86 -不存在的战区.mid?url";
import pianoDemoUrl from "../../../examples/piano-demo.jpwabc?url";
import ensembleUrl from "../../../examples/multitrack-ensemble.jpwabc?url";
import ornamentsUrl from "../../../examples/ornaments-tempo-demo.jpwabc?url";
import keyboardTxtUrl from "../../../examples/多连音与双向延音_键盘谱（含元数据）.txt?url";

export interface ScoreExample {
  id: string;
  title: string;
  description: string;
  /** Short format mark shown beside the title. */
  mark: string;
  file: string;
  url: string;
}

export const EXAMPLES: ScoreExample[] = [
  { id: "avid", title: "Avid - 86", description: "导入 MIDI，自动分析节拍与调号后转谱", mark: "MIDI", file: "Avid - 86 -不存在的战区.mid", url: avidMidiUrl },
  { id: "piano", title: "钢琴双手简谱", description: "右手、左手两行同步排版与播放", mark: "JPW", file: "piano-demo.jpwabc", url: pianoDemoUrl },
  { id: "ensemble", title: "多轨总谱", description: "钢琴两个声部与小提琴同步排版", mark: "JPW", file: "multitrack-ensemble.jpwabc", url: ensembleUrl },
  { id: "ornaments", title: "琶音、倚音与速度变化", description: "装饰音、渐快渐慢和速度标记", mark: "JPW", file: "ornaments-tempo-demo.jpwabc", url: ornamentsUrl },
  { id: "keyboard", title: "多连音键盘谱", description: "键盘谱 TXT：多连音与双向延音", mark: "TXT", file: "多连音与双向延音_键盘谱（含元数据）.txt", url: keyboardTxtUrl },
];
