import { describe, it, expect } from 'vitest';
import {
  actUnit,
  applyDamage,
  inflictStatus,
  outputConditionMatches,
  recoverTroops,
  triggerActiveSkill,
  type CombatContext,
} from '../src/engine/action';
import { Rng } from '../src/engine/rng';
import { SKILL_REGISTRY } from '../src/data/skills';
import type { General, Position, Skill, UnitState } from '../src/engine/types';

function dummyUnit(
  id: string,
  position: Position,
  extra: Partial<General> = {},
  side: 'my' | 'enemy' = 'my'
): UnitState {
  const g: General = {
    id, name: id, rarity: '5星', cost: 3, faction: '汉', tags: [],
    mutualExclusionGroup: null, troopType: 'infantry', position,
    attack: 100, defense: 100, strategy: 100, speed: 50, attackRange: 3, maxTroops: 10000,
    mainSkillName: '', skillDesc: '', activeSkillIds: [], passiveSkillIds: [],
    commandSkillIds: [], pursuitSkillIds: [], morale: 100, ...extra,
  };
  return {
    general: g, side, troops: g.maxTroops, wounded: 0, totalDead: 0,
    alive: true, statuses: [], preparations: [], hasActedThisRound: false,
  };
}

function makeCtx(my: UnitState[], enemy: UnitState[], seed = 7): CombatContext {
  return {
    rng: new Rng(seed), myTeam: my, enemyTeam: enemy, events: [],
    skills: new Map<string, Skill>(Object.entries(SKILL_REGISTRY)),
    lockedCommands: [], stackBuffs: [], currentRound: 1,
  };
}

describe('2026-12 平衡调整：数据落地', () => {
  const raw = (id: string) => SKILL_REGISTRY[id] as any;

  it('火势风威：发动率 45%，有燃烧升档至 169，否则 111', () => {
    const skill = SKILL_REGISTRY.huoshi_fengwei;
    expect(skill.triggerRate).toBe(0.45);
    const outputs = (skill as any).output;
    expect(outputs[0]).toMatchObject({
      kind: 'conditional', require: { enemyHasAnyStatuses: ['burning'] },
      outputs: [{ kind: 'strategy_damage', rate: 169, strategyScaled: true, growthRate: 0.95 }],
    });
    expect(outputs[1]).toMatchObject({
      kind: 'conditional', unless: { enemyHasAnyStatuses: ['burning'] },
      outputs: [{ kind: 'strategy_damage', rate: 111, strategyScaled: true, growthRate: 0.95 }],
    });
  });

  it('长坂之吼：敌军三人全犹豫时 550 并无视规避，否则 450', () => {
    const outputs = (SKILL_REGISTRY.changban_zhihou as any).output;
    expect(outputs[0]).toMatchObject({
      kind: 'conditional', require: { enemyAllHaveStatuses: ['hesitation'] },
      outputs: [{ kind: 'physical_damage', rate: 550, ignoresEvasion: true, ignoresTroopCounter: true }],
    });
    expect(outputs[1]).toMatchObject({
      kind: 'conditional', unless: { enemyAllHaveStatuses: ['hesitation'] },
      outputs: [{ kind: 'physical_damage', rate: 450 }],
    });
  });

  it('其余主战法与拆解战法关键数值', () => {
    expect(SKILL_REGISTRY.weizhen_heshuo.triggerRate).toBe(0.8);
    expect(SKILL_REGISTRY.weizhen_heshuo.output).toMatchObject([
      { kind: 'physical_damage', rate: 240 },
      { kind: 'inflict_status', status: { type: 'damage_boost', rate: 0.3 } },
      { kind: 'inflict_status', status: { type: 'damage_boost', rate: 0.3 } },
    ]);
    expect(raw('sanjun_duoshuai').afterAct.output[0].options[0][0]).toMatchObject({ rate: 220 });
    expect(raw('sanjun_duoshuai').afterAct.output[0].options[1][0]).toMatchObject({ rate: 120 });
    expect(SKILL_REGISTRY.zishan_jiangbiao).toMatchObject({ triggerRate: 0.5, triggerRateBoostPerCast: 0.03 });
    expect(SKILL_REGISTRY.zishan_jiangbiao.output).toMatchObject([
      { kind: 'physical_damage', rate: 60 },
      { kind: 'heal', rate: 120 },
      { kind: 'strategy_damage', rate: 200, ratePerCast: 40 },
    ]);
    expect(raw('niaoyun_shanbing').roundRepeat).toMatchObject({ rate: 0.4, rateIncrementPerRound: 0.1 });
    expect(SKILL_REGISTRY.niaoyun_shanbing.output).toMatchObject([
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.8, damageType: 'physical' } },
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.8, damageType: 'strategy' } },
    ]);
    expect(SKILL_REGISTRY.luli_tongxin.dapingCastBuff?.atActorActStart).toBe(true);
    expect(SKILL_REGISTRY.jiezhong_jinzhi.output).toMatchObject([
      { kind: 'inflict_status', status: { type: 'cowardice' } },
      { kind: 'inflict_status', targetMode: 'all', status: { type: 'damage_reduce', rate: 0.3 } },
      { kind: 'inflict_status', targetMode: 'all', status: { type: 'damage_boost', rate: 0.3 } },
    ]);
    expect(raw('shoujing_quedi').initialOutput).toMatchObject([
      { kind: 'inflict_status', status: { type: 'heal_boost', rate: 0.15 } },
    ]);
    expect(raw('shoujing_quedi').delayedOutputs?.map((d: any) => d.atRound)).toEqual([2, 4, 6, 8]);
    for (const d of raw('shoujing_quedi').delayedOutputs ?? []) {
      expect(d.output[0]).toMatchObject({ kind: 'strategy_damage', rate: 150 });
    }
    expect(raw('taoyuanjieyi').roundStartRepeat?.output.slice(0, 2).map((r: any) => r.outputs[0])).toMatchObject([
      { kind: 'heal', rate: 185 },
      { kind: 'strategy_damage', rate: 140 },
    ]);
  });
});

describe('2026-12 平衡调整：机制测试', () => {
  it('条件段：任一敌人燃烧 / 敌军三人全犹豫 / 施法者站位', () => {
    const caster = dummyUnit('caster', '大营');
    const foes = ['e1', 'e2', 'e3'].map((id) => dummyUnit(id, '前锋', {}, 'enemy'));
    const ctx = makeCtx([caster], foes);
    expect(outputConditionMatches(ctx, caster, { enemyHasAnyStatuses: ['burning'] })).toBe(false);
    inflictStatus(ctx, foes[1], { type: 'burning', duration: 2, rate: 100, growthRate: 1 }, 'active', 'test_fire', caster.general.id);
    expect(outputConditionMatches(ctx, caster, { enemyHasAnyStatuses: ['burning'] })).toBe(true);

    expect(outputConditionMatches(ctx, caster, { enemyAllHaveStatuses: ['hesitation'] })).toBe(false);
    for (const f of foes) inflictStatus(ctx, f, { type: 'hesitation', duration: 1 }, 'active', 'test_hes', caster.general.id);
    expect(outputConditionMatches(ctx, caster, { enemyAllHaveStatuses: ['hesitation'] })).toBe(true);
    foes[2].alive = false;
    expect(outputConditionMatches(ctx, caster, { enemyAllHaveStatuses: ['hesitation'] })).toBe(false);
    foes[2].alive = true;
    foes[0].statuses = foes[0].statuses.filter((s) => s.type !== 'hesitation');
    expect(outputConditionMatches(ctx, caster, { enemyAllHaveStatuses: ['hesitation'] })).toBe(false);

    caster.general.position = '大营';
    expect(outputConditionMatches(ctx, caster, { casterPositions: ['前锋', '中军'] })).toBe(false);
    caster.general.position = '中军';
    expect(outputConditionMatches(ctx, caster, { casterPositions: ['前锋', '中军'] })).toBe(true);
  });

  it('火势风威：敌军无燃烧时 111 档，有燃烧任一单体时本次伤害升到 169 档', () => {
    const caster = dummyUnit('caster', '大营', { strategy: 120 });
    const foes = ['e1', 'e2', 'e3'].map((id) => dummyUnit(id, '前锋', {}, 'enemy'));
    const ctx = makeCtx([caster], foes);
    const skill = { ...SKILL_REGISTRY.huoshi_fengwei, prepare: false, triggerRate: 1 } as Skill;
    triggerActiveSkill(ctx, caster, skill, foes, [caster], foes);
    const first = ctx.events.find((e) => e.type === 'damage' && e.skillId === 'huoshi_fengwei' && e.damageType === 'strategy');
    const firstRate = first?.type === 'damage' ? first.damageRate : undefined;
    expect(firstRate).toBe(149); // 111 + 0.95 × (120−80)

    ctx.events = [];
    inflictStatus(ctx, foes[1], { type: 'burning', duration: 2, rate: 100, growthRate: 1 }, 'active', 'test_fire', caster.general.id);
    triggerActiveSkill(ctx, caster, skill, foes, [caster], foes);
    const boosted = ctx.events.find((e) => e.type === 'damage' && e.skillId === 'huoshi_fengwei' && e.damageType === 'strategy');
    const boostedRate = boosted?.type === 'damage' ? boosted.damageRate : undefined;
    expect(boostedRate).toBe(207); // 169 + 0.95 × (120−80)
  });

  it('青丘媚祸：受击判定率 50% 受谋略缩放（80→50%，120→56%）', () => {
    for (const [strategy, expected] of [[80, 50], [120, 56]] as const) {
      const fox = dummyUnit('fox', '大营', { strategy, commandSkillIds: ['qingqiu_meihuo'] });
      const foe = dummyUnit('foe', '前锋', {}, 'enemy');
      const ctx = makeCtx([fox], [foe]);
      applyDamage(ctx, fox, 100, foe, 'physical', 'basic');
      const trig = ctx.events.find((e) => e.type === 'skill_trigger' && e.skillId === 'qingqiu_meihuo');
      expect(trig).toMatchObject({ baseRate: expected, morale: 100 });
    }
  });

  it('自擅江表：每次成功发动后发动率 +3%，可叠到 100%', () => {
    const caster = dummyUnit('sunquan', '前锋');
    const ctx = makeCtx([caster], []);
    ctx.rng.chance = () => true;
    ctx.skillCastCounters = new Map([['sunquan:test_rate_boost', 2]]);
    const skill = {
      id: 'test_rate_boost', name: '测试递增', type: 'active', prepare: false,
      range: 1, triggerRate: 0.5, triggerRateBoostPerCast: 0.03,
      targetMode: 'self', tags: [], output: [],
    } as unknown as Skill;
    triggerActiveSkill(ctx, caster, skill, [], [caster], []);
    const ev = ctx.events.find((e) => e.type === 'skill_trigger' && e.skillId === 'test_rate_boost');
    expect(ev).toMatchObject({ baseRate: 56, success: true });
    expect(ctx.skillCastCounters?.get('sunquan:test_rate_boost')).toBe(3);
  });

  it('勠力同心：大营每次行动前即给前锋/中军叠 1 层，最多 2 层（无需发动主动）', () => {
    const holder = dummyUnit('holder', '大营', { commandSkillIds: ['luli_tongxin'] });
    const front = dummyUnit('front', '前锋');
    const middle = dummyUnit('middle', '中军');
    const foe = dummyUnit('foe', '前锋', {}, 'enemy');
    const ctx = makeCtx([holder, front, middle], [foe]);
    actUnit(ctx, holder);
    for (const u of [front, middle]) {
      const s = u.statuses.find((x) => x.type === 'damage_boost' && x.sourceSkillId === 'luli_tongxin');
      expect(s).toMatchObject({ rate: 0.4, stacks: 1, direction: 'caused' });
      if (s?.type === 'damage_boost') expect(s.skillTypes).toEqual(['active', 'pursuit']);
    }
    expect(holder.statuses.some((x) => x.type === 'damage_boost' && x.sourceSkillId === 'luli_tongxin')).toBe(false);

    ctx.currentRound = 2;
    actUnit(ctx, holder);
    for (const u of [front, middle]) {
      const s = u.statuses.find((x) => x.type === 'damage_boost' && x.sourceSkillId === 'luli_tongxin');
      expect(s).toMatchObject({ rate: 0.8, stacks: 2 });
    }
  });

  it('桃园结义称号：受恢复者自身叠 5% 减伤，与普通被动减伤共存，最多 20 层', () => {
    const a = dummyUnit('h16', '前锋', { maxTroops: 10000 });
    const b = dummyUnit('h22', '中军', { maxTroops: 10000 });
    const c = dummyUnit('h26', '大营', { maxTroops: 10000 });
    a.troops = 1000;
    const ctx = makeCtx([a, b, c], [dummyUnit('foe', '前锋', {}, 'enemy')]);
    inflictStatus(ctx, a, { type: 'damage_reduce', rate: 0.3, duration: 2 }, 'passive', 'other_passive');
    recoverTroops(ctx, a, 10);

    const titleStatuses = () => a.statuses.filter((s) => s.type === 'damage_reduce' && s.sourceSkillId === 'title:t293418');
    expect(titleStatuses()).toHaveLength(1);
    expect(titleStatuses()[0]).toMatchObject({ rate: 0.05, stacks: 1 });
    expect(a.statuses.some((s) => s.type === 'damage_reduce' && s.sourceSkillId === 'other_passive')).toBe(true);

    for (let i = 0; i < 25; i++) recoverTroops(ctx, a, 10);
    expect(titleStatuses()[0]).toMatchObject({ stacks: 20 });
    const stacked = titleStatuses()[0];
    if (stacked?.type === 'damage_reduce') expect(stacked.rate).toBeCloseTo(1, 10);

    const alone = dummyUnit('h16', '前锋');
    const ctxNoTitle = makeCtx([alone], [dummyUnit('foe2', '前锋', {}, 'enemy')]);
    alone.troops = 1000;
    recoverTroops(ctxNoTitle, alone, 10);
    expect(alone.statuses.some((s) => s.type === 'damage_reduce' && s.sourceSkillId === 'title:t293418')).toBe(false);
  });
});
