// 浏览器侧图片解码：图片字节 → 灰度二值图（Binary）。
// 用 createImageBitmap + OffscreenCanvas（与 SVG 渲染同属浏览器引擎，无需原生依赖）。
// PDF（矢量乐谱，如 Sibelius/MuseScore 导出）经 pdf.js 光栅化为高分辨率位图再走同一路径。
import { rgbaToBinary } from "./preprocess";
import type { Binary } from "./types";

const MAX_W = 2200; // 过大图先缩小，兼顾速度与连通域稳定性
const PDF_W = 2000; // PDF 光栅化目标宽度（矢量图放大到此宽度取墨迹）

/** 是否 PDF 字节（mime 或 %PDF- 魔数）。 */
export function isPdf(bytes: Uint8Array, mime?: string): boolean {
  if (mime === "application/pdf") return true;
  return bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46; // "%PDF"
}

export interface RecognitionPdf {
  pageCount: number;
  decodePage: (pageNumber: number) => Promise<Binary>;
  dispose: () => Promise<void>;
}

/** Use the packaged worker and bitmap codecs. PDF.js may transfer the provided buffer. */
async function loadRecognitionPdf(bytes: Uint8Array) {
  const pdfjs = await import("pdfjs-dist");
  const { default: workerUrl } = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const loading = pdfjs.getDocument({ data: bytes.slice(), wasmUrl: `${import.meta.env.BASE_URL}redist/pdfjs/` });
  try { return { loading, pdf: await loading.promise, ops: pdfjs.OPS }; }
  catch (error) { await loading.destroy(); throw error; }
}

/** Mobile recognition consumes one page and releases its RGBA buffers before the next. */
export async function openRecognitionPdf(bytes: Uint8Array): Promise<RecognitionPdf> {
  const { loading, pdf, ops } = await loadRecognitionPdf(bytes);
  return {
    pageCount: pdf.numPages,
    decodePage: async pageNumber => {
      if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pdf.numPages) throw new Error("PDF 页码超出范围");
      const page = await pdf.getPage(pageNumber);
      let canvas: OffscreenCanvas | null = null;
      try {
        canvas = await pdfPageToCanvas(page, ops);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("无法读取 PDF 页面");
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        return rgbaToBinary(image.data, image.width, image.height);
      } finally {
        if (canvas) { canvas.width = 1; canvas.height = 1; }
        page.cleanup();
      }
    },
    dispose: () => loading.destroy(),
  };
}

/** 图片字节 → ImageData（缩放到 MAX_W 以内）。 */
async function decodeToImageData(bytes: Uint8Array, mime?: string): Promise<ImageData> {
  const blob = new Blob([bytes as BlobPart], mime ? { type: mime } : undefined);
  const bmp = await createImageBitmap(blob);
  const scale = bmp.width > MAX_W ? MAX_W / bmp.width : 1;
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 画布上下文");
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return ctx.getImageData(0, 0, w, h);
}

function newCanvas(w: number, h: number): { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } {
  const canvas = new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 画布上下文");
  return { canvas, ctx };
}

interface PageBitmap {
  source: CanvasImageSource;
  width: number;
  height: number;
}

/** 取本页最大的一张内嵌位图。pdf.js 可能返回 ImageBitmap 或 VideoFrame；尺寸以解码对象为准。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function largestPageBitmap(page: any, OPS: any): Promise<PageBitmap | null> {
  const list = await page.getOperatorList();
  let best: { bitmap: PageBitmap; area: number } | null = null;
  for (let i = 0; i < list.fnArray.length; i++) {
    const fn = list.fnArray[i];
    if (fn !== OPS.paintImageXObject && fn !== OPS.paintImageMaskXObject) continue;
    const arg = list.argsArray[i][0];
    // ImageMask 的参数是 { data: <objId>, ... }；普通图 XObject 的参数是字符串对象名。
    const id: string = arg && typeof arg === "object" ? arg.data : arg;
    if (typeof id !== "string") continue;
    // PDF.js puts images shared across pages in the document's object pool.
    const pool = id.startsWith("g_") ? page.commonObjs : page.objs;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obj: any = await new Promise((resolve) => pool.get(id, resolve)).catch(() => null);
    const source: CanvasImageSource | undefined = obj?.bitmap;
    const width = Number(obj?.width), height = Number(obj?.height);
    if (!source || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) continue;
    const area = width * height;
    if (!best || area > best.area) best = { bitmap: { source, width, height }, area };
  }
  return best?.bitmap ?? null;
}

/** 单页 → 白底画布：优先直接抽取内嵌位图（源本就是 1-bit 扫描图，避免整页矢量合成重画、
 *  并顺带甩掉赞美诗页码/栏目标题等叠加文字）；页面纯矢量（无内嵌图）时退回整页渲染。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function pdfPageToCanvas(page: any, OPS: any): Promise<OffscreenCanvas> {
  const bmp = await largestPageBitmap(page, OPS);
  if (bmp) {
    const scale = bmp.width > PDF_W ? PDF_W / bmp.width : 1;
    const w = Math.round(bmp.width * scale);
    const h = Math.round(bmp.height * scale);
    const { canvas, ctx } = newCanvas(w, h);
    ctx.fillStyle = "#fff"; // ImageMask 只有墨迹为不透明黑、其余透明 → 铺白底
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp.source, 0, 0, w, h);
    return canvas;
  }
  const viewport = page.getViewport({ scale: PDF_W / page.getViewport({ scale: 1 }).width });
  const w = Math.round(viewport.width);
  const h = Math.round(viewport.height);
  const { canvas, ctx } = newCanvas(w, h);
  ctx.fillStyle = "#fff"; // PDF 背景透明 → 铺白底，二值化才认得墨迹
  ctx.fillRect(0, 0, w, h);
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  return canvas;
}

/** PDF 字节 → ImageData：逐页取图后竖向拼接为一张白底长图。 */
async function pdfToImageData(bytes: Uint8Array): Promise<ImageData> {
  const { loading, pdf, ops } = await loadRecognitionPdf(bytes);
  const pages: OffscreenCanvas[] = [];
  try {
    let totalH = 0;
    let maxW = 1;
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      try {
        const canvas = await pdfPageToCanvas(page, ops);
        pages.push(canvas);
        totalH += canvas.height;
        maxW = Math.max(maxW, canvas.width);
      } finally { page.cleanup(); }
    }
    const { ctx } = newCanvas(maxW, totalH);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, maxW, totalH);
    let y = 0;
    for (const canvas of pages) {
      ctx.drawImage(canvas, 0, y);
      y += canvas.height;
    }
    return ctx.getImageData(0, 0, maxW, Math.max(1, totalH));
  } finally {
    for (const canvas of pages) { canvas.width = 1; canvas.height = 1; }
    await loading.destroy();
  }
}

/** 图片/ PDF 字节 → 二值图（前景=墨迹=1）。 */
export async function decodeToBinary(bytes: Uint8Array, mime?: string): Promise<Binary> {
  const img = isPdf(bytes, mime) ? await pdfToImageData(bytes) : await decodeToImageData(bytes, mime);
  return rgbaToBinary(img.data, img.width, img.height);
}
