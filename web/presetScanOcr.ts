/**
 * 预设识图 · 本地脚本识别（纯逻辑，不依赖 DOM / onnxruntime）
 * ---------------------------------------------------------------------------
 * OCR 只负责给出文字框；这里把文字框拼成队伍：
 *   · 左侧姓名区找武将（去重名后按纵坐标分到 大营 / 中军 / 前锋）；
 *   · 画像右侧的金色字标用二值模板匹配区分 SP / XP（和同名普通将分开）；
 *   · 每行找库内战法名；四字名错一个字（如「百战无去」）才做唯一的模糊纠正。
 * 截出来的名字仍交给 `matchTeamScan` 对齐库内 id；本文件不碰 AI 模型。
 */
import { SKILL_REGISTRY } from '../src/data/skills';
import { ALL_HEROES } from './heroes';
import { normalizeName } from './advisor/box';
import { SCAN_LEVEL, SCAN_POSITIONS, type ScanPosition, type TeamScanJson } from './presetScan';
import type { ScannedSlotJson } from './presetScan';

export type HeroMark = 'SP' | 'XP' | null;

export interface OcrTextLine {
  text: string;
  score?: number;
  box?: ReadonlyArray<ReadonlyArray<number>>;
}

export interface OcrResult {
  texts: OcrTextLine[];
  /** Gutenye OCR 把图片缩到了这个尺寸；框坐标在缩后图上。缺省视为与工作画布同尺寸。 */
  resizedImageWidth?: number;
  resizedImageHeight?: number;
}

export interface ParseTeamOcrOpts {
  /** 送进 OCR 的工作画布尺寸（像素） */
  width: number;
  height: number;
  /** 字典可注入，默认用站内全量武将 / 战法库 */
  heroNames?: ReadonlyArray<string>;
  skillNames?: ReadonlyArray<string>;
}

export interface HeroRowInfo {
  slot: number;
  baseName: string;
  textMark: HeroMark;
  /** 姓名 OCR 框的竖直中心（工作画布像素），用作 SP/XP 字标搜索的锚 */
  cy: number;
  /** 与相邻姓名行的间距（像素） */
  gap: number;
}

export interface TeamOcrParse {
  raw: TeamScanJson;
  /** 与 raw.slots 同下标；没认出姓名的槽位为 undefined */
  rows: Array<HeroRowInfo | undefined>;
}

// ─────────────────────────── 文字归一化 / 几何 ───────────────────────────

/** 对齐用名字（去掉 OCR 会夹带的标点，只留汉字、字母、数字）。 */
function cleanName(s: unknown): string {
  return normalizeName(s).replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '');
}

const isCjk = (c: string): boolean => c >= '\u4e00' && c <= '\u9fff';

interface Token {
  text: string;
  norm: string;
  score: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  cx: number;
  cy: number;
}

function boxToken(line: OcrTextLine, sx: number, sy: number): Token | null {
  const text = String(line.text ?? '');
  const box = line.box;
  if (!text || !Array.isArray(box) || !box.length) return null;
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const pt of box) {
    if (!pt || !Number.isFinite(Number(pt[0])) || !Number.isFinite(Number(pt[1]))) continue;
    const x = Number(pt[0]) * sx;
    const y = Number(pt[1]) * sy;
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (!Number.isFinite(left) || right < left || bottom < top) return null;
  return {
    text,
    norm: cleanName(text),
    score: Number.isFinite(Number(line.score)) ? Number(line.score) : 0,
    left,
    right,
    top,
    bottom,
    cx: (left + right) / 2,
    cy: (top + bottom) / 2,
  };
}

// ─────────────────────────── 战法字典 / 行内匹配 ───────────────────────────

interface SkillPattern {
  norm: string;
  name: string;
  len: number;
}

function buildSkillPatterns(names: ReadonlyArray<string>): { all: SkillPattern[]; byLen: Map<number, SkillPattern[]> } {
  const seen = new Map<string, string>();
  for (const raw of names) {
    const name = String(raw ?? '').trim();
    const norm = cleanName(name);
    if (norm.length < 2 || !seen.has(norm)) seen.set(norm, name);
  }
  const all = [...seen].map(([norm, name]) => ({ norm, name, len: norm.length })).sort((a, b) => b.len - a.len);
  const byLen = new Map<number, SkillPattern[]>();
  for (const p of all) {
    if (p.len < 3) continue; // 两个字的名字不做纠错（太容易把界面词认成战法）
    byLen.set(p.len, [...(byLen.get(p.len) ?? []), p]);
  }
  return { all, byLen };
}

function hamming(a: string, b: string): number {
  if (a.length !== b.length) return Infinity;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) d += 1;
  return d;
}

interface FoundSkill {
  name: string;
  at: number;
}

/** 一行 OCR 文本里找战法名：先全串精确、再对剩下的连续汉字做 1 字差唯一纠正。 */
function findSkillsInToken(norm: string, patterns: ReturnType<typeof buildSkillPatterns>): FoundSkill[] {
  if (!norm) return [];
  const taken = new Uint8Array(norm.length);
  const found: FoundSkill[] = [];
  for (const p of patterns.all) {
    let from = 0;
    while (from <= norm.length - p.len) {
      const at = norm.indexOf(p.norm, from);
      if (at < 0) break;
      let free = true;
      for (let k = at; k < at + p.len; k += 1) if (taken[k]) { free = false; break; }
      if (free) {
        taken.fill(1, at, at + p.len);
        found.push({ name: p.name, at });
      }
      from = at + 1;
    }
  }

  // 剩下的连续汉字段里找「只有一个库内同长名字差一个字」的窗口。
  const fuzzy: Array<FoundSkill & { len: number }> = [];
  for (let i = 0; i < norm.length; ) {
    if (taken[i] || !isCjk(norm[i])) { i += 1; continue; }
    let j = i;
    while (j < norm.length && !taken[j] && isCjk(norm[j])) j += 1;
    const run = norm.slice(i, j);
    for (const [len, candidates] of patterns.byLen) {
      if (len < 3) continue;
      for (let st = 0; st + len <= run.length; st += 1) {
        const win = run.slice(st, st + len);
        let hit: SkillPattern | null = null;
        let count = 0;
        for (const c of candidates) {
          if (hamming(win, c.norm) === 1) { hit = c; count += 1; if (count > 1) break; }
        }
        if (count === 1 && hit) fuzzy.push({ name: hit.name, at: i + st, len });
      }
    }
    i = j;
  }
  fuzzy.sort((a, b) => a.at - b.at || b.len - a.len);
  const absorbed: Array<[number, number]> = [];
  for (const f of fuzzy) {
    const end = f.at + f.len;
    if (absorbed.some(([a, b]) => f.at < b && end > a)) continue;
    absorbed.push([f.at, end]);
    found.push({ name: f.name, at: f.at });
  }
  return found.sort((a, b) => a.at - b.at);
}

// ─────────────────────────── 武将名 / 营位 ───────────────────────────

interface HeroEntry {
  baseNorm: string;
  baseName: string;
  variants: Set<string>;
}

function buildHeroEntries(names: ReadonlyArray<string>): HeroEntry[] {
  const byBase = new Map<string, HeroEntry>();
  for (const raw of names) {
    const name = String(raw ?? '').trim();
    if (!name) continue;
    const n = cleanName(name);
    const m = /^(SP|XP)(.+)$/.exec(n);
    const baseNorm = m ? m[2] : n;
    if (!baseNorm) continue;
    let e = byBase.get(baseNorm);
    if (!e) {
      e = { baseNorm, baseName: m ? name.replace(/^(SP|XP)/i, '') : name, variants: new Set() };
      byBase.set(baseNorm, e);
    }
    e.variants.add(name);
  }
  return [...byBase.values()].sort((a, b) => b.baseNorm.length - a.baseNorm.length);
}

function markFromPrefix(prefix: string): HeroMark {
  if (/(SP|XP)$/.test(prefix)) return /SP$/.test(prefix) ? 'SP' : 'XP';
  return null;
}

function roleHint(prefix: string): ScanPosition | null {
  if (!prefix) return null;
  if (/大营$/.test(prefix)) return '大营';
  if (/中军$/.test(prefix)) return '中军';
  if (/前锋$/.test(prefix)) return '前锋';
  const last = prefix[prefix.length - 1];
  if (last === '营') return '大营';
  if (last === '军' || last === '中') return '中军';
  if (last === '前' || last === '锋') return '前锋';
  return null;
}

interface HeroHit {
  tokenIndex: number;
  baseNorm: string;
  baseName: string;
  textMark: HeroMark;
  role: ScanPosition | null;
  cy: number;
  left: number;
  order: number;
}

function heroHits(tokens: Token[], entries: HeroEntry[], width: number): HeroHit[] {
  const hits: HeroHit[] = [];
  tokens.forEach((tok, tokenIndex) => {
    if (!tok.norm || tok.cx >= width * 0.38) return;
    const occupied = new Uint8Array(tok.norm.length);
    for (const e of entries) {
      let from = 0;
      while (from <= tok.norm.length - e.baseNorm.length) {
        const at = tok.norm.indexOf(e.baseNorm, from);
        if (at < 0) break;
        if (e.baseNorm.length >= 2) {
          let free = true;
          for (let k = at; k < at + e.baseNorm.length; k += 1) if (occupied[k]) { free = false; break; }
          if (free) {
            occupied.fill(1, at, at + e.baseNorm.length);
            const prefix = tok.norm.slice(Math.max(0, at - 3), at);
            hits.push({
              tokenIndex,
              baseNorm: e.baseNorm,
              baseName: e.baseName,
              textMark: markFromPrefix(prefix),
              role: roleHint(prefix),
              cy: tok.cy,
              left: tok.left,
              order: at,
            });
          }
        }
        from = at + 1;
      }
    }
  });

  // 同一行重复读出的同一个人只留一条（首条优先）。
  hits.sort((a, b) => a.cy - b.cy || a.left - b.left || a.order - b.order);
  const kept: HeroHit[] = [];
  for (const h of hits) {
    if (kept.some((k) => k.baseNorm === h.baseNorm && Math.abs(k.cy - h.cy) < 20)) continue;
    kept.push(h);
  }
  return kept;
}

// ─────────────────────────── 金色 SP / XP 字标 ───────────────────────────

// 从实机样本抠出的金字二值掩膜（1 = 金色笔画）。SP 来自 2640 宽「部队阵容」的角标；
// XP 只有「武将详情」的参考样张，故按多种宽度匹配并抬高阈值，只作保守判定。
const SP_MASK = [
  '0000000000000000100000000000000',
  '0000000000000100000000000000000',
  '0000000000000000000000000000000',
  '0000000101111100000000000000000',
  '0000001111111100010000000000000',
  '0000011111111100000000000000000',
  '0000111111111110000000000000000',
  '0001111111110000000000000000000',
  '0011111111000000000001000000000',
  '0011111100000000000011000000000',
  '0011111000000000001111111100000',
  '0011111111000001111111111111100',
  '0000111111111111111111111111110',
  '0000000110011111111110000011111',
  '0000000000001110111100000001111',
  '0000000000011110111100000011110',
  '0000000000111110111000000111110',
  '0000000011111101111000001111100',
  '0000001111111001111000111111000',
  '0000111111110011110111111100000',
  '1111011111100011111011101000000',
  '1111111110000011101000000000000',
  '0111110000000111100000000000000',
  '1000000000000111100000000000000',
  '0000000000000111000000000000000',
  '0000000000001111000000000000000',
  '0000000000001111000000000000000',
  '0000000000011110000000000000000',
  '0000000000011110000000000000000',
  '0000000000111100000000000000000',
  '0000000000111100000000000000000',
  '0000000000011000000000000000000',
  '0000000000011000000000000000000',
  '0000000000110000000000000000000',
  '0000000000110000000000000000000',
  '0000000001000000000000000000000',
];

const XP_MASK = [
  '0000000000000010010000000',
  '0000000000000100010000000',
  '0000000000111001000000000',
  '0000000111111110001000000',
  '0000000011111100110011110',
  '0000000011111111110011011',
  '0000000111111111111000101',
  '0000001110011111110000111',
  '0000011100001111110011111',
  '0000110000000011111111110',
  '0000100000000011111111000',
  '0000100000000011100000000',
  '0000000000000111000000000',
  '0000000000000111000000000',
  '0000000000000111000000000',
  '0000000000001110000000000',
  '0000000000001110000000000',
  '0000000000111100000000000',
  '1000000000011100000000000',
  '1110001000011111000000000',
  '0111000001111110000000000',
  '1111110000011110000000000',
  '1101000000000000000000000',
  '0100000000000000000000000',
];

interface Mask {
  w: number;
  h: number;
  data: Float32Array;
}

function binaryMask(rows: string[]): Mask {
  const h = rows.length;
  const w = rows[0].length;
  const data = new Float32Array(w * h);
  rows.forEach((r, y) => { for (let x = 0; x < w; x += 1) data[y * w + x] = r[x] === '1' ? 1 : 0; });
  return { w, h, data };
}

/** 二值掩膜面积重采样（等价 cv2.INTER_AREA）：缩小时取覆盖比例，放大时复制像素。 */
function resizeMask(src: Mask, w: number, h: number): Mask {
  const out = new Float32Array(w * h);
  for (let sy = 0; sy < src.h; sy += 1) {
    const y0 = (sy * h) / src.h;
    const y1 = ((sy + 1) * h) / src.h;
    for (let sx = 0; sx < src.w; sx += 1) {
      if (!src.data[sy * src.w + sx]) continue;
      const x0 = (sx * w) / src.w;
      const x1 = ((sx + 1) * w) / src.w;
      for (let oy = Math.floor(y0); oy < Math.ceil(y1); oy += 1) {
        const oy0 = Math.max(y0, oy);
        const oy1 = Math.min(y1, oy + 1);
        if (oy1 <= oy0) continue;
        for (let ox = Math.floor(x0); ox < Math.ceil(x1); ox += 1) {
          const ox0 = Math.max(x0, ox);
          const ox1 = Math.min(x1, ox + 1);
          if (ox1 <= ox0) continue;
          out[oy * w + ox] += (oy1 - oy0) * (ox1 - ox0);
        }
      }
    }
  }
  return { w, h, data: out };
}

/**
 * 金色二值掩膜（HSV 阈值来自 CV 原型：H 20°..80°，S>60，V>100）。
 * 直接吃 RGBA（ImageData.data）。
 */
export function goldMask(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  const n = Math.min(width * height, Math.floor(rgba.length / 4));
  for (let i = 0; i < n; i += 1) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const mx = Math.max(r, g, b);
    if (mx <= 100) continue;
    const mn = Math.min(r, g, b);
    const d = mx - mn;
    if (!d) continue;
    const s = (d * 255) / mx;
    if (s <= 60) continue;
    let h: number;
    if (mx === r) h = ((g - b) / d) * 60;
    else if (mx === g) h = (2 + (b - r) / d) * 60;
    else h = (4 + (r - g) / d) * 60;
    if (h < 0) h += 360;
    if (h >= 20 && h <= 80) out[i] = 1;
  }
  return out;
}

interface TemplateMatch {
  score: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PreparedTemplate extends Mask {
  sum: number;
  sumSq: number;
  varT: number;
}

function prepareTemplate(m: Mask): PreparedTemplate {
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < m.data.length; i += 1) {
    const v = m.data[i];
    if (v > 0.001) { sum += v; sumSq += v * v; }
  }
  const area = m.w * m.h;
  return { ...m, sum, sumSq, varT: sumSq - (sum * sum) / area };
}

function bestNcc(
  gold: Uint8Array,
  width: number,
  height: number,
  int: Float64Array,
  int2: Float64Array,
  tpl: PreparedTemplate,
  x0: number,
  x1: number,
  y0: number,
  y1: number
): TemplateMatch | null {
  const rows = y1 - y0 + 1;
  const cols = x1 - x0 + 1;
  if (rows <= 0 || cols <= 0 || tpl.varT < 1e-6) return null;
  const dot = new Float32Array(cols * rows);
  for (let ty = 0; ty < tpl.h; ty += 1) {
    for (let tx = 0; tx < tpl.w; tx += 1) {
      const tv = tpl.data[ty * tpl.w + tx];
      if (tv <= 0.001) continue;
      for (let y = 0; y < rows; y += 1) {
        const g = (y + y0 + ty) * width + x0 + tx;
        const d = y * cols;
        for (let x = 0; x < cols; x += 1) dot[d + x] += tv * gold[g + x];
      }
    }
  }
  const stride = width + 1;
  const area = tpl.w * tpl.h;
  let bestScore = -Infinity;
  let bestX = 0;
  let bestY = 0;
  for (let y = 0; y < rows; y += 1) {
    const ya = y + y0;
    const yb = ya + tpl.h;
    for (let x = 0; x < cols; x += 1) {
      const xa = x + x0;
      const xb = xa + tpl.w;
      const sumI =
        int[yb * stride + xb] - int[ya * stride + xb] - int[yb * stride + xa] + int[ya * stride + xa];
      if (sumI < 5) continue;
      const sumI2 =
        int2[yb * stride + xb] - int2[ya * stride + xb] - int2[yb * stride + xa] + int2[ya * stride + xa];
      const varI = sumI2 - (sumI * sumI) / area;
      if (varI <= 1) continue;
      const score = (dot[y * cols + x] - (tpl.sum * sumI) / area) / Math.sqrt(tpl.varT * varI);
      if (score > bestScore) {
        bestScore = score;
        bestX = x;
        bestY = y;
      }
    }
  }
  if (!Number.isFinite(bestScore)) return null;
  return { score: bestScore, x: x0 + bestX, y: y0 + bestY, w: tpl.w, h: tpl.h };
}

const SP_TEMPLATE = binaryMask(SP_MASK);
const XP_TEMPLATE = binaryMask(XP_MASK);
const SP_THRESHOLD = 0.66;
const XP_THRESHOLD = 0.66;
const XP_SCALES = [0.8, 1.0, 1.25, 1.55, 1.9, 2.3, 2.8, 3.4];

export interface HeroMarkScan {
  mark: HeroMark;
  /** 命中模板的 NCC 分数（未命中时为候选最高分；缺图时 0）。 */
  score: number;
  spScore: number;
  xpScore: number;
  /** 命中 / 最高分候选框（工作画布像素） */
  box: { x: number; y: number; w: number; h: number } | null;
}

/**
 * 在每行姓名的右侧找 SP / XP 字标。返回与 rows 同下标的判定（无字标 / 不识 → null）。
 * 缺图时全部返回 null（纯文字解析仍可用）。
 */
export function detectHeroMarks(
  rgba: Uint8ClampedArray | Uint8Array | null | undefined,
  width: number,
  height: number,
  rows: ReadonlyArray<HeroRowInfo | undefined>
): HeroMark[] {
  return scanHeroMarks(rgba, width, height, rows).map((s) => s.mark);
}

/** 同 detectHeroMarks，但带回分数与框，供阈值校准 / 测试。 */
export function scanHeroMarks(
  rgba: Uint8ClampedArray | Uint8Array | null | undefined,
  width: number,
  height: number,
  rows: ReadonlyArray<HeroRowInfo | undefined>
): HeroMarkScan[] {
  const out: HeroMarkScan[] = rows.map(() => ({ mark: null, score: 0, spScore: 0, xpScore: 0, box: null }));
  if (!rgba || rgba.length < width * height * 4 || width < 100 || height < 100) return out;
  const gold = goldMask(rgba, width, height);
  const stride = width + 1;
  const int = new Float64Array(stride * (height + 1));
  const int2 = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let rs = 0;
    let rs2 = 0;
    const o = (y + 1) * stride;
    const prev = y * stride;
    for (let x = 0; x < width; x += 1) {
      const v = gold[y * width + x];
      rs += v;
      rs2 += v * v;
      int[o + x + 1] = int[prev + x + 1] + rs;
      int2[o + x + 1] = int2[prev + x + 1] + rs2;
    }
  }
  // 两张样张在 2640 宽下 SP 字标约 31 px；换分辨率按画布宽度等比缩。
  const baseW = Math.max(6, Math.round((31 * width) / 2640));
  const spTpl = prepareTemplate(resizeMask(SP_TEMPLATE, baseW, Math.max(1, Math.round((36 * baseW) / 31))));
  const x0 = Math.floor(width * 0.12);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    const half = Math.max(height * 0.045, row.gap * 0.85);
    const y0 = Math.max(0, Math.floor(row.cy - half));
    const y1 = Math.min(height - 1, Math.ceil(row.cy + half));
    const search = (tpl: PreparedTemplate): TemplateMatch | null =>
      bestNcc(
        gold, width, height, int, int2, tpl,
        x0, Math.min(width - tpl.w, Math.ceil(width * 0.72) - tpl.w),
        y0, Math.min(height - tpl.h, y1 - tpl.h + 1)
      );

    const sp = search(spTpl);
    out[i].spScore = sp?.score ?? 0;
    if (sp && sp.score >= SP_THRESHOLD) {
      out[i].mark = 'SP';
      out[i].score = sp.score;
      out[i].box = { x: sp.x, y: sp.y, w: sp.w, h: sp.h };
      continue;
    }

    let best: TemplateMatch | null = null;
    for (const f of XP_SCALES) {
      const w = Math.max(6, Math.round(baseW * f));
      const h = Math.max(6, Math.round((w * XP_TEMPLATE.h) / XP_TEMPLATE.w));
      if (w > width * 0.5 || h > height * 0.5) continue;
      const m = search(prepareTemplate(resizeMask(XP_TEMPLATE, w, h)));
      if (m && (!best || m.score > best.score)) best = m;
    }
    out[i].xpScore = best?.score ?? 0;
    if (best && best.score >= XP_THRESHOLD) {
      out[i].mark = 'XP';
      out[i].score = best.score;
      out[i].box = { x: best.x, y: best.y, w: best.w, h: best.h };
    } else if (sp && sp.score >= 0 && (!best || sp.score >= best.score)) {
      // 未过阈值时仍报 SP 候选分与框（调试 / 校准）。
      out[i].score = sp.score;
      out[i].box = { x: sp.x, y: sp.y, w: sp.w, h: sp.h };
    } else if (best) {
      out[i].score = best.score;
      out[i].box = { x: best.x, y: best.y, w: best.w, h: best.h };
    }
  }
  return out;
}

/** 把像素字标判定（优先）或 OCR 文本里自带的 SP/XP 前缀补到名字上。 */
export function applyHeroMarks(parsed: TeamOcrParse, marks: ReadonlyArray<HeroMark | undefined>): TeamScanJson {
  return {
    ...parsed.raw,
    slots: parsed.raw.slots.map((slot, i) => {
      const row = parsed.rows[i];
      if (!row) return slot;
      const mark = marks[i] ?? row.textMark;
      return { ...slot, heroName: `${mark ?? ''}${row.baseName}` };
    }),
  };
}

// ─────────────────────────── 入口：OCR 结果 → TeamScanJson ───────────────────────────

export function parseTeamOcr(result: OcrResult, opts: ParseTeamOcrOpts): TeamOcrParse {
  const { width, height } = opts;
  const results = Array.isArray(result?.texts) ? result.texts : [];
  const sx = width / (Number(result?.resizedImageWidth) > 0 ? Number(result.resizedImageWidth) : width);
  const sy = height / (Number(result?.resizedImageHeight) > 0 ? Number(result.resizedImageHeight) : height);
  const tokens = results
    .map((line) => boxToken(line, sx, sy))
    .filter((t): t is Token => t !== null);
  const heroNames = opts.heroNames ?? ALL_HEROES.map((h) => h.name);
  const skillNames = opts.skillNames ?? Object.values(SKILL_REGISTRY).map((s) => s.name).filter(Boolean);
  const entries = buildHeroEntries(heroNames);
  const patterns = buildSkillPatterns(skillNames);

  const hits = heroHits(tokens, entries, width);
  const bySlot: Array<HeroHit | undefined> = [undefined, undefined, undefined];
  const used = new Set<number>();
  for (const h of hits) {
    if (!h.role) continue;
    const slot = SCAN_POSITIONS.indexOf(h.role);
    if (slot >= 0 && !bySlot[slot] && !used.has(h.tokenIndex)) {
      bySlot[slot] = h;
      used.add(h.tokenIndex);
    }
  }
  for (const h of hits) {
    if (bySlot.includes(h) || used.has(h.tokenIndex)) continue;
    const slot = bySlot.findIndex((x) => !x);
    if (slot < 0) break;
    bySlot[slot] = h;
    used.add(h.tokenIndex);
  }

  const rowCenters = hits.map((h) => h.cy).sort((a, b) => a - b);
  const gaps = rowCenters.map((_, i) => {
    if (rowCenters.length < 2) return height * 0.15;
    if (i === 0) return rowCenters[1] - rowCenters[0];
    if (i === rowCenters.length - 1) return rowCenters[i] - rowCenters[i - 1];
    return Math.min(rowCenters[i] - rowCenters[i - 1], rowCenters[i + 1] - rowCenters[i]);
  });

  const rows: Array<HeroRowInfo | undefined> = [undefined, undefined, undefined];
  const rawSlots: ScannedSlotJson[] = SCAN_POSITIONS.map((position, i) => {
    const h = bySlot[i];
    if (h) {
      const idx = rowCenters.indexOf(h.cy);
      rows[i] = {
        slot: i,
        baseName: h.baseName,
        textMark: h.textMark,
        cy: h.cy,
        gap: Math.max(1, gaps[idx] ?? height * 0.15),
      };
    }
    return {
      position,
      heroName: h ? `${h.textMark ?? ''}${h.baseName}` : '',
      redness: 0,
      level: SCAN_LEVEL,
      faction: null,
      troopType: null,
      skillNames: [],
    };
  });

  // 战法行比姓名 OCR 框的竖直中心低约 0.105 画布高：用每行姓名中心 + 偏移作锚，
  // 而不是拿战法框的中心直接比姓名框（两行样张都会偏到下一行）。
  const rowOffset = height * 0.105;
  const ordered: string[][] = [[], [], []];
  // 同一 token 内按出现位置（已在 findSkillsInToken 排好），跨 token 按框左缘。
  const tokenEntries = tokens
    .map((tok) => ({ tok, found: findSkillsInToken(tok.norm, patterns) }))
    .filter((x) => x.found.length);
  tokenEntries.sort((a, b) => a.tok.left - b.tok.left);
  for (const { tok, found } of tokenEntries) {
    let bestSlot = -1;
    let bestDist = Infinity;
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      if (!r) continue;
      const d = Math.abs(tok.cy - (r.cy + rowOffset));
      if (d < bestDist) { bestDist = d; bestSlot = i; }
    }
    if (bestSlot < 0 || bestDist > height * 0.16) continue;
    for (const f of found) {
      if (!ordered[bestSlot].includes(f.name) && ordered[bestSlot].length < 3) ordered[bestSlot].push(f.name);
    }
  }
  rawSlots.forEach((s, i) => { s.skillNames = ordered[i]; });

  return {
    raw: { side: null, slots: rawSlots, unrecognized: [] },
    rows,
  };
}
