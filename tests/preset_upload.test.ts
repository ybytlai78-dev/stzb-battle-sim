/** @vitest-environment jsdom */
/**
 * 预设识图 · 上传弹窗（jsdom）
 * ---------------------------------------------------------------------------
 * 锁的是用户验收那条链：选图 → **本地脚本识图**（测试注入同签名的假识别函数）→ **确认卡**（三将 + 白板 + 战法，可改名 / 可切队 / 可点候选修正）
 * → 「落入队伍并保存」（交给注入的 `save`，等价 main.ts 的 `saveSlotsAsPreset`；随后由预设面板落入所选队伍）。
 * 读图本身由注入的 `recognize` 给出原始名字 JSON，不加载模型、不打网络。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openPresetUploadDialog, type PresetScanSaveInput, type PresetUploadHandle } from '../web/presetUpload';
import { openPresetPanel } from '../web/presetPanel';
import type { TeamScanJson } from '../web/presetScan';

const IMG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

let handle: PresetUploadHandle | null = null;

afterEach(() => {
  handle?.close();
  handle = null;
  document.body.innerHTML = '';
});

/** 等假识别的 Promise 链跑完（recognize() → 对齐 → 渲染确认卡） */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
};

const texts = (sel: string): string[] => [...document.querySelectorAll(sel)].map((e) => (e.textContent ?? '').trim());

/** 脚本识图吐出的原始名字（白板 / 40 级）；对齐层仍走真实 matchTeamScan。 */
const SCRIPT_SCAN: TeamScanJson = {
  side: null,
  slots: [
    { position: '大营', heroName: '司马炎', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['谋议宏图', '白刃', '兵无常势'] },
    { position: '中军', heroName: '乐进', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['奋疾先登', '百战无怯', '击势'] },
    { position: '前锋', heroName: '于禁', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['当敌制决', '以诱待来', '胜敌益强'] },
  ],
  unrecognized: [],
};

function mount(opts: {
  reply?: TeamScanJson;
  fail?: string;
  save?: (i: PresetScanSaveInput) => { error?: string; presetId?: string };
  recognize?: (image: string, o?: { onProgress?: (stage: 'engine' | 'recognize') => void }) => Promise<TeamScanJson>;
} = {}) {
  const save = vi.fn(opts.save ?? (() => ({ presetId: 'p_scan_1' })));
  const onSaved = vi.fn();
  const recognize = vi.fn(
    opts.recognize ??
      (async (_image: string, o?: { onProgress?: (stage: 'engine' | 'recognize') => void }) => {
        o?.onProgress?.('engine');
        o?.onProgress?.('recognize');
        if (opts.fail) throw new Error(opts.fail);
        return opts.reply ?? SCRIPT_SCAN;
      })
  );
  handle = openPresetUploadDialog({
    save,
    onSaved,
    images: [IMG],
    recognize,
  });
  return { save, onSaved, recognize };
}

describe('上传图片 · 识别队伍（确认卡）', () => {
  it('选完图自动识别，确认卡三行 = 大营/中军/前锋 + 红度 + 主战法/装配战法', async () => {
    mount();
    await flush();
    expect(texts('.scan-pos')).toEqual(['大营', '中军', '前锋']);
    expect(texts('.scan-name')).toEqual(['司马炎', '乐进', '于禁']);
    // 等级一律 40（截图上是 50，确认卡显示落库口径）
    expect(texts('.scan-lv')).toEqual(['Lv.40', 'Lv.40', 'Lv.40']);
    // 九条战法：3 主 + 6 装配
    expect(document.querySelectorAll('.scan-skill')).toHaveLength(9);
    expect(texts('.scan-skill.main')).toEqual(['谋议宏图', '奋疾先登', '当敌制决']);
    // 预设名预填 = 三名，落队默认红队
    expect((document.querySelector('.scan-name-input') as HTMLInputElement).value).toBe('识图·司马炎-乐进-于禁');
    expect(document.querySelector('.scan-side-btn.on')?.getAttribute('data-side')).toBe('red');
  });

  it('点「落入队伍并保存」→ 交给 save（三槽 / 白板 0 红 / 等级 40 / 不加点 / 装配战法），成功后关窗并回调', async () => {
    const { save, onSaved } = mount();
    await flush();
    expect(document.querySelector('.scan-save')?.textContent).toBe('落入队伍并保存');
    (document.querySelector('.scan-save') as HTMLElement).click();

    expect(save).toHaveBeenCalledTimes(1);
    const input = save.mock.calls[0][0] as PresetScanSaveInput;
    expect(input.name).toBe('识图·司马炎-乐进-于禁');
    expect(input.side).toBe('red');
    expect(input.slots).toHaveLength(3);
    expect(input.slots.map((s) => s.heroId)).toEqual(['h703', 'h685', 'h796']);
    expect(input.slots.map((s) => s.level)).toEqual([40, 40, 40]);
    expect(input.slots.map((s) => s.redness)).toEqual([0, 0, 0]);
    for (const s of input.slots) expect(s.freePoints).toEqual({ attack: 0, defense: 0, strategy: 0, speed: 0 });
    // 主战法不进 extraSkillIds（否则引擎会判定两次），每槽恰好 2 条装配战法
    for (const s of input.slots) expect(s.extraSkillIds).toHaveLength(2);
    expect(onSaved).toHaveBeenCalledWith('p_scan_1');
    expect(document.querySelector('.scan-modal')).toBeNull();
  });

  it('切到蓝队 → side 跟着变', async () => {
    const { save } = mount();
    await flush();
    (document.querySelector('.scan-side-btn[data-side="blue"]') as HTMLElement).click();
    (document.querySelector('.scan-save') as HTMLElement).click();
    expect((save.mock.calls[0][0] as PresetScanSaveInput).side).toBe('blue');
  });

  it('预设名可改（空名回落到自动名）', async () => {
    const { save } = mount();
    await flush();
    const input = document.querySelector('.scan-name-input') as HTMLInputElement;
    input.value = '我的司马炎队';
    (document.querySelector('.scan-save') as HTMLElement).click();
    expect((save.mock.calls[0][0] as PresetScanSaveInput).name).toBe('我的司马炎队');
  });

  it('保存失败（比如同队重复武将）→ 弹窗不关，把错误写在页脚', async () => {
    const { save } = mount({ save: () => ({ error: '识别结果不能直接存：队内重复武将（司马炎）' }) });
    await flush();
    (document.querySelector('.scan-save') as HTMLElement).click();
    expect(save).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.scan-foot-hint')?.textContent).toContain('队内重复武将');
    expect(document.querySelector('.scan-modal')).not.toBeNull();
  });

  it('同名多版：列出候选，点一下就能定案并落库', async () => {
    const { save } = mount({
      reply: {
        slots: [
          { position: '大营', heroName: '吕布', redness: 5, skillNames: [] },
          { position: '中军', heroName: '司马炎', redness: 5, skillNames: [] },
          { position: '前锋', heroName: '甘宁', redness: 5, skillNames: [] },
        ],
      },
    });
    await flush();
    expect(texts('.scan-tag')).toEqual(['未识别']);
    const picks = [...document.querySelectorAll<HTMLElement>('.scan-pick')];
    expect(picks.length).toBeGreaterThan(1);
    picks[0].click();
    // 定案后不再是「未识别」，武将行出现
    expect(document.querySelectorAll('.scan-tag')).toHaveLength(0);
    (document.querySelector('.scan-save') as HTMLElement).click();
    const input = save.mock.calls[0][0] as PresetScanSaveInput;
    expect(input.slots[0].heroId).toBe(picks[0].dataset.id);
  });

  it('一个武将都没认出来 → 不落库，页脚提示', async () => {
    const { save } = mount({ reply: { slots: [{ position: '大营', heroName: '查无此将', redness: 0, skillNames: [] }] } });
    await flush();
    (document.querySelector('.scan-save') as HTMLElement).click();
    expect(save).not.toHaveBeenCalled();
    expect(document.querySelector('.scan-foot-hint')?.textContent).toContain('一个武将都没认出来');
  });

  it('读图期间依次报「加载本地模型」「识别名字」进度，完成后进确认卡', async () => {
    let release!: (v: TeamScanJson) => void;
    const stages: string[] = [];
    const recognize = vi.fn((_image: string, o?: { onProgress?: (stage: 'engine' | 'recognize') => void }) => {
      o?.onProgress?.('engine');
      stages.push(document.querySelector('.scan-status')?.textContent ?? '');
      return new Promise<TeamScanJson>((resolve) => {
        release = () => {
          o?.onProgress?.('recognize');
          stages.push(document.querySelector('.scan-status')?.textContent ?? '');
          resolve(SCRIPT_SCAN);
        };
      });
    });
    mount({ recognize });
    await flush();
    expect(recognize).toHaveBeenCalledTimes(1);
    expect(stages[0]).toContain('本地识别模型');
    release(SCRIPT_SCAN);
    await flush();
    expect(stages[1]).toContain('正在识别武将名和战法名');
    expect(document.querySelectorAll('.scan-row')).toHaveLength(3);
  });

  it('识别失败不静默：状态栏给出原因，仍停在选图页', async () => {
    const { save } = mount({ fail: '本地识别引擎加载失败：wasm 取不到' });
    await flush();
    expect(document.querySelector('.scan-status')?.textContent).toContain('识别失败');
    expect(document.querySelector('.scan-status')?.textContent).toContain('wasm 取不到');
    expect(document.querySelector('.scan-status')?.className).toContain('bad');
    expect(save).not.toHaveBeenCalled();
    expect(document.querySelector('.scan-save')).toBeNull();
  });

  it('重选图片回到选图页（确认卡清空）', async () => {
    mount();
    await flush();
    (document.querySelector('.scan-reset') as HTMLElement).click();
    expect(document.querySelector('.scan-drop')).not.toBeNull();
    expect(document.querySelector('.scan-save')).toBeNull();
  });
});

describe('「预设」面板上的入口', () => {
  const openPanel = (saveScanned?: (i: PresetScanSaveInput) => { error?: string; presetId?: string }): void => {
    openPresetPanel({
      getPresets: () => [],
      saveCurrent: () => ({ presetId: 'x' }),
      saveAsMine: () => ({ presetId: 'x' }),
      apply: () => {},
      rename: () => ({ presetId: 'x' }),
      remove: () => {},
      ...(saveScanned ? { saveScanned } : {}),
    });
  };

  it('注入了 saveScanned 才渲染「上传图片」，位置在标题行（× 左边）', () => {
    openPanel(vi.fn(() => ({ presetId: 'p1' })));
    const btn = document.querySelector('.preset-modal .m-head .preset-upload') as HTMLElement;
    expect(btn).not.toBeNull();
    expect(btn.textContent).toBe('上传图片');
    // 同一行里排在关闭键之前
    const head = document.querySelector('.preset-modal .m-head') as HTMLElement;
    expect([...head.children].map((c) => c.className).indexOf('btn beige preset-upload')).toBeLessThan(
      [...head.children].map((c) => c.className).indexOf('m-close')
    );
  });

  it('没注入 saveScanned（老调用方）→ 不出这个入口', () => {
    openPanel();
    expect(document.querySelector('.preset-upload')).toBeNull();
  });

  it('点「上传图片」→ 打开识图弹窗', () => {
    openPanel(vi.fn(() => ({ presetId: 'p1' })));
    (document.querySelector('.preset-upload') as HTMLElement).click();
    expect(document.querySelector('.scan-modal')).not.toBeNull();
    expect(document.querySelector('.scan-modal .m-head h3')?.textContent).toBe('上传图片 · 识别队伍');
  });
});
