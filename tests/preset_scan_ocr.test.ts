/**
 * 预设识图 · 本地脚本解析（纯逻辑，不加载 OCR 引擎）
 * ---------------------------------------------------------------------------
 * 夹具是两张真截图（「配将台阵容」「部队阵容」）长边缩到 1400 后的 PP-OCR 原样输出：
 *   A = 甘宁 / 司马炎 / 魏延，各 3 条可学战法；
 *   B = SP太史慈 / 陆抗 / 曹植，各 2 条战法（空槽「可学习」不能当成战法名字）。
 * SP 字标用 B 图的实际像素；XP 用武将详情样张的字形贴到 1400 画布验字形与尺度。
 */
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  applyHeroMarks,
  detectHeroMarks,
  parseTeamOcr,
  scanHeroMarks,
  type OcrResult,
} from '../web/presetScanOcr';
import { matchTeamScan, toSlotStates } from '../web/presetScan';

const loadOcr = (key: 'A' | 'B'): OcrResult & { srcW: number; srcH: number } =>
  JSON.parse(readFileSync(new URL(`./fixtures/preset_ocr_${key}_1400.json`, import.meta.url), 'utf8'));

const parseFixture = (key: 'A' | 'B') => {
  const ocr = loadOcr(key);
  return parseTeamOcr(ocr, { width: ocr.srcW, height: ocr.srcH });
};

describe('「配将台阵容」真截图 A', () => {
  const parsed = parseFixture('A');

  it('三将按 大营 / 中军 / 前锋 读出，战法不串行', () => {
    expect(parsed.raw.slots).toEqual([
      { position: '大营', heroName: '甘宁', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['侵掠如火', '及锋而试', '汜水关'] },
      { position: '中军', heroName: '司马炎', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['谋议宏图', '重整旗鼓', '正始之变'] },
      { position: '前锋', heroName: '魏延', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['奇兵拒北', '垒实迎击', '浑水摸鱼'] },
    ]);
  });

  it('OCR 误字「泡水关」→ 库里唯一近邻「汜水关」；对齐后无警告、默认白板不加点', () => {
    const res = matchTeamScan(applyHeroMarks(parsed, parsed.rows.map(() => null)));
    expect(res.slots.map((s) => s.heroId)).toEqual(['h34', 'h703', 'weiyan']);
    expect(res.slots.map((s) => s.mainSkillName)).toEqual(['侵掠如火', '谋议宏图', '奇兵拒北']);
    expect(res.slots.map((s) => s.extraSkillNames)).toEqual([
      ['及锋而试', '汜水关'],
      ['重整旗鼓', '正始之变'],
      ['垒实迎击', '浑水摸鱼'],
    ]);
    expect(res.issues).toEqual([]);
    const states = toSlotStates(res);
    expect(states.map((s) => s.level)).toEqual([40, 40, 40]);
    expect(states.map((s) => s.redness)).toEqual([0, 0, 0]);
    for (const s of states) expect(s.freePoints).toEqual({ attack: 0, defense: 0, strategy: 0, speed: 0 });
  });
});

describe('「部队阵容」真截图 B', () => {
  const parsed = parseFixture('B');

  it('三将 / 六条战法全对（含模糊纠正「百战无去」→「百战无怯」），空槽不算战法名', () => {
    expect(parsed.raw.slots).toEqual([
      { position: '大营', heroName: '太史慈', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['方阵掩杀', '先驱突击'] },
      { position: '中军', heroName: '陆抗', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['西陵克晋', '磐阵善守'] },
      { position: '前锋', heroName: '曹植', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['七步释嫌', '百战无怯'] },
    ]);
  });

  it('画像旁 SP 字标补上「SP太史慈」→ 对齐 h102003（不是普通太史慈）且无主战法警告', () => {
    const res = matchTeamScan(applyHeroMarks(parsed, ['SP', null, null]), { allowMissingSkills: true });
    expect(res.slots.map((s) => s.heroName)).toEqual(['SP太史慈', '陆抗', '曹植']);
    expect(res.slots.map((s) => s.heroId)).toEqual(['h102003', 'h574', 'h672']);
    expect(res.slots.map((s) => s.mainSkillName)).toEqual(['方阵掩杀', '西陵克晋', '七步释嫌']);
    expect(res.slots.map((s) => s.extraSkillNames)).toEqual([['先驱突击'], ['磐阵善守'], ['百战无怯']]);
    expect(res.issues).toEqual([]);
    // 漏了 SP 字标会落到普通太史慈、主战法对不上（反例守卫：字标是必须的输入）
    const noMark = matchTeamScan(applyHeroMarks(parsed, [null, null, null]), { allowMissingSkills: true });
    expect(noMark.slots[0].heroId).toBe('taishici');
    expect(noMark.issues.some((i) => i.rule === 'main-skill' && i.slot === 0)).toBe(true);
  });

  it('两战法只发「主战法按第一条」警告；旧调用方默认的 skill-count 口径仍在', () => {
    const res = matchTeamScan(applyHeroMarks(parsed, ['SP', null, null]), { allowMissingSkills: true });
    expect(res.issues.filter((i) => i.rule === 'skill-count')).toHaveLength(0);
    const legacy = matchTeamScan(applyHeroMarks(parsed, ['SP', null, null]), { allowMissingSkills: false });
    expect(legacy.issues.filter((i) => i.rule === 'skill-count')).toHaveLength(3);
  });
});

describe('SP / XP 文字前缀回退 & 缺像素', () => {
  it('姓名 token 自带前缀时也能区分版本', () => {
    const b = loadOcr('B');
    const ocr: OcrResult = {
      ...b,
      texts: b.texts.map((line) =>
        line.text.includes('太史慈') ? { ...line, text: line.text.replace('太史慈', 'SP太史慈') } : line
      ),
    };
    const p = parseTeamOcr(ocr, { width: b.srcW, height: b.srcH });
    expect(p.rows[0]?.textMark).toBe('SP');
    expect(p.raw.slots[0].heroName).toBe('SP太史慈');
    // 像素没有命中也保留文字前缀
    expect(applyHeroMarks(p, [null, null, null]).slots[0].heroName).toBe('SP太史慈');
  });

  it('没给像素（或尺寸不足）时字标判定全 null，不报错', () => {
    const p = parseFixture('B');
    expect(detectHeroMarks(null, 1400, 645, p.rows)).toEqual([null, null, null]);
    expect(scanHeroMarks(new Uint8ClampedArray(16), 2, 2, p.rows).map((s) => s.mark)).toEqual([null, null, null]);
  });
});

interface PixelBand {
  x: number;
  y: number;
  w: number;
  h: number;
  rgbaZlibBase64: string;
}

const loadMarkPixels = () =>
  JSON.parse(readFileSync(new URL('./fixtures/preset_mark_pixels.json', import.meta.url), 'utf8')) as {
    width: number;
    height: number;
    sp: PixelBand;
    xp: PixelBand;
    xpRow: { slot: number; baseName: string; textMark: null; cy: number; gap: number };
  };

function paintBand(width: number, height: number, band: PixelBand): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  const raw = inflateSync(Buffer.from(band.rgbaZlibBase64, 'base64'));
  expect(raw.length).toBe(band.w * band.h * 4);
  for (let y = 0; y < band.h; y += 1) {
    const from = y * band.w * 4;
    out.set(raw.subarray(from, from + band.w * 4), ((band.y + y) * width + band.x) * 4);
  }
  return out;
}

describe('画像右侧 SP / XP 字标像素识别', () => {
  const fx = loadMarkPixels();
  const parsedB = parseFixture('B');

  it('「部队阵容」实机像素：只有大营太史慈命中 SP，另两行不误报', () => {
    const rgba = paintBand(fx.width, fx.height, fx.sp);
    const res = scanHeroMarks(rgba, fx.width, fx.height, parsedB.rows);
    expect(res.map((r) => r.mark)).toEqual(['SP', null, null]);
    expect(res[0].spScore).toBeGreaterThan(0.8);
    expect(res[0].box).not.toBeNull();
    expect(detectHeroMarks(rgba, fx.width, fx.height, parsedB.rows)).toEqual(['SP', null, null]);
  });

  it('XP 字形在 1400 画布上按模板尺度命中（不是只支持 OCR 文本前缀）', () => {
    const rgba = paintBand(fx.width, fx.height, fx.xp);
    const res = scanHeroMarks(rgba, fx.width, fx.height, [fx.xpRow, undefined, undefined]);
    expect(res[0].mark).toBe('XP');
    expect(res[0].xpScore).toBeGreaterThan(0.9);
    expect(res[1].mark).toBeNull();
  });

  it('同样的 1400 画布没有任何金色字标时不误报', () => {
    const blank = new Uint8ClampedArray(fx.width * fx.height * 4);
    expect(detectHeroMarks(blank, fx.width, fx.height, parsedB.rows)).toEqual([null, null, null]);
  });
});
