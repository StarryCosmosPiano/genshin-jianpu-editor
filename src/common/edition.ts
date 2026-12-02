declare const __BROWSER_LITE__: boolean;
declare const __BROWSER_CMD__: boolean;

export const browserLite = typeof __BROWSER_LITE__ !== "undefined" && __BROWSER_LITE__;
export const browserCmd = typeof __BROWSER_CMD__ !== "undefined" && __BROWSER_CMD__;
export const recognitionEditionMessage = "图片和 PDF 识谱请使用完整版。";
