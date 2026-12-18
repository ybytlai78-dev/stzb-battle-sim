/**
 * 预设识图 · 本地脚本识别（浏览器运行时）
 * ---------------------------------------------------------------------------
 * 游戏「配将台阵容」「部队阵容」截图 → OCR 文字框 + 字标模板 → 队伍结构。
 *   · **不调用任何模型 / 传输层 / 设置项**：PP-OCR 在本机浏览器（onnxruntime-web WASM）里跑；
 *   · 模型文件放 `public/ocr/`，随站点静态资源走 `BASE_URL`（部署子路径也能取到）；
 *   · 先缩到长边 1400 再进 OCR，坐标用原画布宽高比换算；文字与像素的判定在 `presetScanOcr.ts`；
 *   · 识别出的武将默认白板（红度 0）、等级 40 不加点，库内对齐仍交给 `matchTeamScan`。
 */
import {
  applyHeroMarks,
  detectHeroMarks,
  parseTeamOcr,
  type HeroMark,
  type OcrResult,
  type TeamOcrParse,
} from './presetScanOcr';
import wasmModuleUrl from './ocrRuntime/ort-wasm-simd-threaded.mjs?url';
import type { TeamScanJson } from './presetScan';

/** 单张原图上限（超过就明确拒绝，不静默截断） */
export const SCAN_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
/** 送进 OCR 工作画布的长边上限——与真实截图探针验证过的输入口径一致 */
export const SCAN_OCR_MAX_EDGE = 1400;

/** OCR 引擎加载 / 识别的进度（上传弹窗拿来显示「首次要加载本地模型」）。 */
export type ScanRecognizeStage = 'engine' | 'recognize';
export interface RecognizeTeamOpts {
  onProgress?: (stage: ScanRecognizeStage) => void;
}

// ─────────────────────────── 图片读取 / 缩放 ───────────────────────────

/** 浏览器 File → 原图 data URL（不重新编码、不丢细节；只检查大小与 MIME）。 */
export async function scanImageToDataUrl(file: Blob): Promise<string> {
  if (file.size > SCAN_IMAGE_MAX_BYTES) {
    throw new Error(
      `这张截图 ${(file.size / 1024 / 1024).toFixed(1)}MB，超过 ${SCAN_IMAGE_MAX_BYTES / 1024 / 1024}MB 上限——压一下或换张图再传`
    );
  }
  const url = await new Promise<string>((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result ?? ''));
    fr.onerror = () => reject(new Error('读不出这张图片（FileReader 失败）'));
    fr.readAsDataURL(file);
  });
  if (!/^data:image\//.test(url)) throw new Error('这不是图片文件（只支持 png / jpg / webp 截图）');
  return url;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片解码失败（文件损坏或不是浏览器支持的图片格式）'));
    img.src = src;
  });
}

/** data URL → 长边 ≤1400 的 RGBA 工作画布（小图不放大）。 */
export async function decodeScanImage(dataUrl: string): Promise<ImageData> {
  if (!dataUrl || !/^data:image\//.test(dataUrl)) throw new Error('还没有截图——先选一张游戏阵容截图');
  const img = await loadImage(dataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) throw new Error('图片宽高为 0，无法识别');
  const scale = Math.min(1, SCAN_OCR_MAX_EDGE / Math.max(w, h));
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('浏览器画布不可用，没法读取图片');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height);
}

// ─────────────────────────── 本地 OCR 引擎（懒加载、单例） ───────────────────────────

interface ScanOcrEngine {
  detect(image: ImageData, options?: Record<string, unknown>): Promise<OcrResult>;
}

let enginePromise: Promise<ScanOcrEngine> | null = null;

function assetRoot(): string {
  const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
  return `${base}ocr/`;
}

/** 首次真正识图时才加载 OCR + WASM（不拖慢主站首屏）；失败后下次可重试。 */
export function loadScanOcrEngine(): Promise<ScanOcrEngine> {
  if (!enginePromise) {
    enginePromise = (async (): Promise<ScanOcrEngine> => {
      const root = assetRoot();
      // vite 把裸导入 `onnxruntime-web` 别名到 wasm-only 构建，和 OCR 包内部是同一个模块实例。
      const ort = await import('onnxruntime-web');
      // .wasm 二进制放 public/ocr；胶水 .mjs 走 Vite 资产 URL（直接放 public 会被 dev 拒作模块导入）。
      ort.env.wasm.wasmPaths = { wasm: `${root}ort-wasm-simd-threaded.wasm`, mjs: wasmModuleUrl };
      ort.env.wasm.numThreads = 1;
      const { default: Ocr } = await import('@gutenye/ocr-browser');
      const engine = await Ocr.create({
        models: {
          detectionPath: `${root}ch_PP-OCRv4_det_infer.onnx`,
          recognitionPath: `${root}ch_PP-OCRv4_rec_infer.onnx`,
          dictionaryPath: `${root}ppocr_keys_v1.txt`,
        },
        onnxOptions: { executionProviders: ['wasm'] },
      });
      return engine as unknown as ScanOcrEngine;
    })().catch((e) => {
      enginePromise = null;
      const msg = (e as Error)?.message ?? String(e);
      throw new Error(`本地识别引擎加载失败：${msg}`);
    });
  }
  return enginePromise;
}

/** 测试 / 诊断：清掉已创建的引擎，下次重新加载（正常界面不调用）。 */
export function resetScanOcrEngine(): void {
  enginePromise = null;
}

// ─────────────────────────── 识图主入口 ───────────────────────────

/**
 * 一张阵容截图 → 识别 JSON。
 * 用本地 PP-OCR 读姓名 / 战法名，再用金色字标模板区分 SP / XP；不调用模型。
 * 结果里红度恒 0、等级恒 40，后续交给 `matchTeamScan` 对齐库内 id。
 */
export async function recognizeTeam(image: string, opts: RecognizeTeamOpts = {}): Promise<TeamScanJson> {
  opts.onProgress?.('engine');
  const [ocr, imageData] = await Promise.all([loadScanOcrEngine(), decodeScanImage(image)]);
  opts.onProgress?.('recognize');
  const result = await ocr.detect(imageData);
  const parsed: TeamOcrParse = parseTeamOcr(result, { width: imageData.width, height: imageData.height });
  const marks: HeroMark[] = detectHeroMarks(imageData.data, imageData.width, imageData.height, parsed.rows);
  return applyHeroMarks(parsed, marks);
}
