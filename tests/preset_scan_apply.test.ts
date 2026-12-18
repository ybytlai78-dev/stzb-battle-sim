/** @vitest-environment jsdom */
/**
 * 识图确认卡 → 保存预设 → 落入所选队伍。
 * 锁住 presetPanel 的接线：saveScanned 成功后必须把新预设交给 apply，不能只存档。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openPresetPanel, type PresetPanelDeps } from '../web/presetPanel';
import { addPreset, type PresetFile, type TeamPreset, type TeamSide } from '../web/presetStore';
import type { SlotState } from '../web/teamEditor';

vi.mock('../web/presetScanVision', () => ({
  scanImageToDataUrl: vi.fn(async () => 'data:image/png;base64,AA=='),
  recognizeTeam: vi.fn(async () => ({
    side: null,
    slots: [
      { position: '大营', heroName: '司马炎', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['谋议宏图', '白刃', '兵无常势'] },
      { position: '中军', heroName: '乐进', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['奋疾先登', '百战无怯', '击势'] },
      { position: '前锋', heroName: '于禁', redness: 0, level: 40, faction: null, troopType: null, skillNames: ['当敌制决', '以诱待来', '胜敌益强'] },
    ],
    unrecognized: [],
  })),
}));

afterEach(() => {
  document.body.innerHTML = '';
});

describe('识图结果落入队伍', () => {
  it('选蓝队后保存 → 新预设真正替换蓝队槽位（不只是给预设标记 side）', async () => {
    let file: PresetFile = { maxNo: 0, list: [] };
    const team: Record<TeamSide, SlotState[]> = { red: [], blue: [] };
    const saveScanned: NonNullable<PresetPanelDeps['saveScanned']> = vi.fn((input) => {
      const saved = addPreset(file, { name: input.name, side: input.side, slots: input.slots });
      if (!saved) return { error: '保存失败' };
      file = saved.file;
      return { presetId: saved.preset.id };
    });
    const apply = vi.fn((preset: TeamPreset, side: TeamSide) => {
      team[side] = structuredClone(preset.slots);
    });
    openPresetPanel({
      getPresets: () => file.list,
      saveCurrent: () => ({ presetId: 'x' }),
      apply,
      rename: () => ({ presetId: 'x' }),
      remove: () => {},
      saveScanned,
    });

    (document.querySelector('.preset-upload') as HTMLElement).click();
    const input = document.querySelector('.scan-file') as HTMLInputElement;
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File([new Uint8Array([1, 2, 3])], 'team.jpg', { type: 'image/jpeg' })],
    });
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(document.querySelector('.scan-save')).not.toBeNull());

    (document.querySelector('.scan-side-btn[data-side="blue"]') as HTMLElement).click();
    (document.querySelector('.scan-save') as HTMLElement).click();

    expect(saveScanned).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][1]).toBe('blue');
    expect(file.list).toHaveLength(1);
    expect(file.list[0].side).toBe('blue');
    expect(team.red).toHaveLength(0);
    expect(team.blue.map((s) => s.heroId)).toEqual(['h703', 'h685', 'h796']);
    expect(team.blue.map((s) => s.extraSkillIds)).toEqual([
      ['bairen', 'bingwu_changshi'],
      ['baizhan_wuqie', 'jishi'],
      ['yiyou_dailai', 'shengdi_yiqiang'],
    ]);
    for (const slot of team.blue) {
      expect(slot.level).toBe(40);
      expect(slot.redness).toBe(0);
      expect(slot.freePoints).toEqual({ attack: 0, defense: 0, strategy: 0, speed: 0 });
    }
  });
});
