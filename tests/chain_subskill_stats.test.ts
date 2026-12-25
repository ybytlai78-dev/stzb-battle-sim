/**
 * 链式战法（含子战法的战法）的**杀伤统计归属 + 子战法标识**（用户 2026-10-23 报障）。
 *
 * 报障：「战报统计里部分含子战法的战法统计不到杀伤」，点名的有王允【连环计】、典藏【河内世泽】；
 * 口径「参照刘秀（光武中兴）的战报统计方式」——事件归父战法、子战法名另标。
 *
 * 本文件守住的契约：
 *  ① 子战法的 damage / skill_cast / status 事件 `skillId` / `skillName` = **父战法**，
 *     子战法名放在 `subSkill`（详情战报据此显示「连环计·伐谋」「河内世泽·火辎」）；
 *  ② `computeDetailedStats` 里父战法一行拿到全部次数与杀伤，子战法不再单独成行（= 报障的「杀伤 0」消失）；
 *  ③ 子战法挂出的 DoT（火辎 / 毒泉）状态 `sourceSkillId` = 父战法 —— 否则滞后跳伤（本步之后才发生）
 *     会继续记在子战法那一行，杀伤仍然漏；
 *  ④ 其徐如林（司马懿·晋 h807）的**相邻跳伤 = 包内机制码 546 株杀（诛杀）**：该笔伤害事件带
 *     `subSkill: '诛杀'`，详情战报在其旁边标〈诛杀〉。
 */
import { describe, it, expect } from 'vitest';
import { actUnit, applyDamage, inflictStatus, triggerActiveSkill, triggerCommandSkills, type CombatContext } from '../src/engine/action';
import { computeDetailedStats } from '../src/engine/stats';
import type { BattleEvent, General, Position, Skill, UnitState } from '../src/engine/types';
import { SKILL_REGISTRY } from '../src/data/skills';
import { Rng } from '../src/engine/rng';
import { reportToText } from '../src/engine/report';

function general(id: string, position: Position, patch: Partial<General> = {}): General {
  return {
    id,
    name: id,
    rarity: '5星',
    cost: 3,
    faction: '汉',
    tags: [],
    mutualExclusionGroup: null,
    troopType: 'cavalry',
    position,
    attack: 90,
    defense: 80,
    strategy: 95,
    speed: 90,
    attackRange: 5,
    maxTroops: 10000,
    mainSkillName: '',
    skillDesc: '',
    activeSkillIds: [],
    passiveSkillIds: [],
    commandSkillIds: [],
    pursuitSkillIds: [],
    morale: 100,
    ...patch,
  };
}

function unit(g: General, side: 'my' | 'enemy'): UnitState {
  return {
    general: g,
    side,
    troops: g.maxTroops,
    wounded: 0,
    totalDead: 0,
    alive: true,
    statuses: [],
    preparations: [],
  };
}

function makeCtx(my: UnitState[], enemy: UnitState[], seed = 7): CombatContext {
  return {
    rng: new Rng(seed),
    myTeam: my,
    enemyTeam: enemy,
    events: [],
    skills: new Map<string, Skill>(Object.entries(SKILL_REGISTRY)),
    lockedCommands: [],
    stackBuffs: [],
    currentRound: 1,
  };
}

/** 必定发动（去掉发动率对断言的影响） */
const sure = (id: string, patch: Partial<Skill> = {}): Skill =>
  ({ ...(SKILL_REGISTRY[id] as Skill), triggerRate: 1, ...patch }) as Skill;

function cast(ctx: CombatContext, caster: UnitState, skill: Skill) {
  triggerActiveSkill(ctx, caster, skill, ctx.enemyTeam, ctx.myTeam, [...ctx.myTeam, ...ctx.enemyTeam]);
}

type DamageEv = Extract<BattleEvent, { type: 'damage' }>;
const damages = (ctx: CombatContext): DamageEv[] =>
  ctx.events.filter((e): e is DamageEv => e.type === 'damage');

describe('连环计（王允 h693）· 子战法归属父战法', () => {
  const setup = () => {
    // 谋略 120 > 目标 60 → 迷阵那一步也会结算（伐谋 → 迷阵 两段伤害）
    const caster = unit(general('wangyun', '大营', { strategy: 120, attackRange: 4 }), 'my');
    const foes = [
      unit(general('e1', '前锋', { strategy: 60 }), 'enemy'),
      unit(general('e2', '中军', { strategy: 60 }), 'enemy'),
    ];
    const ctx = makeCtx([caster], foes);
    cast(ctx, caster, sure('lianhuanji'));
    return { ctx, caster, foes };
  };

  it('伤害事件记父战法（连环计），子战法名放 subSkill', () => {
    const { ctx } = setup();
    const dmg = damages(ctx);
    expect(dmg.length).toBeGreaterThan(0);
    for (const d of dmg) {
      expect(d.skillId).toBe('lianhuanji');
      expect(d.skillName).toBe('连环计');
      expect(d.subSkill).toBeTruthy();
    }
    expect(new Set(dmg.map((d) => d.subSkill))).toContain('伐谋');
  });

  it('skill_cast / skill_target 也记父战法，并带子战法名', () => {
    const { ctx } = setup();
    // 父战法自身的「发动」那一条不带 subSkill（它不是子战法），子战法的每一条都带
    const casts = ctx.events.filter(
      (e): e is Extract<BattleEvent, { type: 'skill_cast' }> => e.type === 'skill_cast'
    );
    expect(casts.every((c) => c.skillId === 'lianhuanji' && c.skillName === '连环计')).toBe(true);
    const chainCasts = casts.filter((c) => c.subSkill);
    expect(chainCasts.length).toBeGreaterThan(0);
    expect(chainCasts.map((c) => c.subSkill)).toContain('伐谋');
    expect(casts.length - chainCasts.length).toBe(1); // 只剩连环计自身那一次

    const targets = ctx.events.filter(
      (e): e is Extract<BattleEvent, { type: 'skill_target' }> => e.type === 'skill_target'
    );
    expect(targets.every((t) => t.skillId === 'lianhuanji')).toBe(true);
    expect(targets.filter((t) => t.subSkill).length).toBeGreaterThan(0);
  });

  it('统计里【连环计】一行拿到次数与杀伤，子战法不再单独成行（报障的「杀伤 0」）', () => {
    const { ctx, caster, foes } = setup();
    const stats = computeDetailedStats(ctx.events, [caster, ...foes]);
    const row = stats.find((s) => s.unitId === 'wangyun');
    expect(row).toBeTruthy();
    const main = row!.skills.find((s) => s.skillId === 'lianhuanji');
    expect(main).toBeTruthy();
    expect(main!.castCount).toBeGreaterThan(0);
    expect(main!.damage).toBeGreaterThan(0);
    // 子战法（伐谋 / 迷阵 / 落雷）不再有自己的统计行
    for (const sub of ['famou', 'mizhen', 'luolei']) {
      expect(row!.skills.find((s) => s.skillId === sub)).toBeUndefined();
    }
    // 父战法一行的杀伤 = 全部子战法伤害之和
    const total = damages(ctx).reduce((a, d) => a + d.damage, 0);
    expect(main!.damage).toBe(total);
  });

  it('文本战报标出子战法（【连环计·伐谋】与伤害行〈伐谋〉）', () => {
    const { ctx, caster, foes } = setup();
    const text = reportToText({
      events: ctx.events,
      myTeam: [caster.general],
      enemyTeam: foes.map((f) => f.general),
      seed: 7,
      maxRounds: 1,
      result: 'win',
      rounds: 1,
      finalMyTroops: [caster.troops],
      finalEnemyTroops: foes.map((f) => f.troops),
      finalMyWounded: [0],
      finalEnemyWounded: [0],
      finalMyDead: [0],
      finalEnemyDead: [0],
      stats: [],
    } as unknown as Parameters<typeof reportToText>[0]);
    expect(text).toContain('【连环计·伐谋】');
    expect(text).toContain('〈伐谋〉');
  });
});

describe('河内世泽（典藏）· 子战法归属父战法', () => {
  it('随机到的子战法伤害记【河内世泽】，DoT 状态的 sourceSkillId 也是河内世泽（滞后跳伤才算得到）', () => {
    const caster = unit(general('simayi', '大营', { strategy: 130 }), 'my');
    const foes = [
      unit(general('e1', '前锋'), 'enemy'),
      unit(general('e2', '中军'), 'enemy'),
      unit(general('e3', '大营'), 'enemy'),
    ];
    const ctx = makeCtx([caster], foes, 11);
    // 多放几次，覆盖两组随机（组 1：落雷/迷阵/溃堤/夹攻；组 2：伐谋/雀伏/火辎/毒泉）
    for (let i = 0; i < 10; i++) cast(ctx, caster, sure('heneishize'));

    const dmg = damages(ctx);
    expect(dmg.length).toBeGreaterThan(0);
    for (const d of dmg) {
      expect(d.skillId).toBe('heneishize');
      expect(d.skillName).toBe('河内世泽');
      expect(d.subSkill).toBeTruthy();
    }

    // DoT（火辎=燃烧 / 毒泉）状态必须挂父战法 id：跳伤发生在这一步之后，只靠事件窗口标不到
    const dots = foes.flatMap((f) => f.statuses.filter((s) => ['burning', 'sorcery', 'curse', 'panic'].includes(s.type)));
    for (const s of dots) expect(s.sourceSkillId).toBe('heneishize');

    const stats = computeDetailedStats(ctx.events, [caster, ...foes]);
    const row = stats.find((s) => s.unitId === 'simayi')!;
    const main = row.skills.find((s) => s.skillId === 'heneishize')!;
    expect(main.castCount).toBeGreaterThan(0);
    expect(main.damage).toBe(dmg.reduce((a, d) => a + d.damage, 0));
  });
});

describe('其徐如林（司马懿·晋 h807）· 诛杀标注', () => {
  it('强势降低物理伤害，洞察免疫犹豫后驱虎吞狼与诛杀伤害不变', () => {
    const run = (insight: boolean, reduce: boolean) => {
      const xun = unit(general('h24', '大营', { activeSkillIds: ['quhu_tunlang'] }), 'my');
      const sima = unit(general('h807', '中军', { commandSkillIds: ['qixu_rulin'] }), 'my');
      const zhang = unit(general('h29', '中军'), 'enemy');
      const ctx = makeCtx([xun, sima], [zhang, unit(general('front', '前锋'), 'enemy')]);
      ctx.skills.set('quhu_tunlang', sure('quhu_tunlang'));
      triggerCommandSkills(ctx, sima);
      if (insight) inflictStatus(ctx, xun, { type: 'insight', duration: 1 }, 'passive', 'facility:junji');
      triggerActiveSkill(ctx, zhang, sure('qiangshi'), ctx.myTeam, ctx.enemyTeam, [...ctx.enemyTeam, ...ctx.myTeam]);
      expect(xun.statuses.some(s => s.type === 'hesitation')).toBe(!insight);
      if (!reduce) xun.statuses = xun.statuses.filter(s => s.sourceSkillId !== 'qiangshi');
      actUnit(ctx, xun);
      return {
        strategy: damages(ctx).map(e => [e.skillId, e.damage]),
        basic: ctx.events.flatMap(e => e.type === 'attack_hit' && e.sourceId === 'h24' ? [e.damage] : []),
      };
    };
    const normal = run(true, false);
    const affected = run(true, true);
    expect(normal.strategy.map(([id]) => id)).toEqual(['quhu_tunlang', 'qixu_rulin', 'quhu_tunlang', 'qixu_rulin']);
    expect(affected.strategy).toEqual(normal.strategy);
    expect(affected.basic[0]).toBeLessThan(normal.basic[0]);
    expect(run(false, true).strategy).toHaveLength(0);
  });

  it.each([true, false])('驱虎吞狼连续命中不续期，围困覆盖目标两次行动（荀彧先手 %s）', first => {
    const xun = unit(general('h24', '大营'), 'my');
    const foe = unit(general('front', '前锋'), 'enemy');
    const ctx = makeCtx([xun], [foe]);
    const siege = () => foe.statuses.find(s => s.type === 'siege');
    if (!first) actUnit(ctx, foe);
    cast(ctx, xun, sure('quhu_tunlang'));
    expect(siege()?.remaining).toBe(2);
    if (!first) ctx.currentRound++;
    actUnit(ctx, foe);
    if (first) ctx.currentRound++;
    expect(siege()?.remaining).toBe(1);
    cast(ctx, xun, sure('quhu_tunlang'));
    expect(damages(ctx).filter(e => e.skillId === 'quhu_tunlang')).toHaveLength(2);
    expect(ctx.events.filter(e => e.type === 'status_conflict' && e.statusType === 'siege')).toHaveLength(1);
    expect(siege()?.remaining).toBe(1);
    if (!first) ctx.currentRound++;
    actUnit(ctx, foe);
    expect(siege()?.remaining).toBe(0);
    if (first) ctx.currentRound++;
    cast(ctx, xun, sure('quhu_tunlang'));
    expect(siege()?.remaining).toBe(0);
    expect(ctx.events.filter(e => e.type === 'status_conflict' && e.statusType === 'siege')).toHaveLength(2);
    if (!first) ctx.currentRound++;
    actUnit(ctx, foe);
    expect(siege()).toBeUndefined();
    if (first) ctx.currentRound++;
    cast(ctx, xun, sure('quhu_tunlang'));
    expect(siege()?.remaining).toBe(2);
  });

  it('驱虎吞狼直伤被规避时仍判定围困，不触发诛杀', () => {
    const sima = unit(general('h807', '中军', { commandSkillIds: ['qixu_rulin'] }), 'my');
    const xun = unit(general('h24', '大营'), 'my');
    const foes = [unit(general('e1', '前锋'), 'enemy'), unit(general('e2', '中军'), 'enemy')];
    const ctx = makeCtx([xun, sima], foes);
    triggerCommandSkills(ctx, sima);
    for (const t of foes) inflictStatus(ctx, t, { type: 'evasion', stacks: 1 }, 'command', 'test_evasion');
    cast(ctx, xun, sure('quhu_tunlang'));
    expect(damages(ctx)).toHaveLength(0);
    for (const t of foes) expect(t.statuses.find(s => s.type === 'siege')).toMatchObject({ remaining: 2, sourceSkillId: 'quhu_tunlang' });
  });

  it('中军存活时诛杀沿原站位溅射，中军阵亡后前锋和大营互相溅射', () => {
    const sima = unit(general('h807', '中军', { commandSkillIds: ['qixu_rulin'] }), 'my');
    const xun = unit(general('h24', '大营'), 'my');
    const front = unit(general('front', '前锋'), 'enemy');
    const middle = unit(general('middle', '中军'), 'enemy');
    const back = unit(general('back', '大营'), 'enemy');
    const ctx = makeCtx([xun, sima], [back, middle, front]);
    triggerCommandSkills(ctx, sima);
    const splash = (target: UnitState) => {
      const start = damages(ctx).length;
      triggerActiveSkill(ctx, xun, sure('quefu', { range: 5 }), [target], ctx.myTeam, [...ctx.myTeam, ...ctx.enemyTeam]);
      const hits = damages(ctx).slice(start);
      expect(hits[0]).toMatchObject({ skillId: 'quefu', targetId: target.general.id });
      return hits.filter(e => e.subSkill === '诛杀').map(e => e.targetId).sort();
    };
    expect(splash(middle)).toEqual(['back', 'front']);
    expect(splash(front)).toEqual(['middle']);
    expect(splash(back)).toEqual(['middle']);
    applyDamage(ctx, middle, middle.troops, xun, 'physical', 'basic');
    expect(middle.alive).toBe(false);
    expect(splash(front)).toEqual(['back']);
    expect(splash(back)).toEqual(['front']);
    applyDamage(ctx, front, front.troops, xun, 'physical', 'basic');
    expect(splash(back)).toEqual([]);
  });

  it('反计之策降低驱虎吞狼的主动伤害，诛杀按指挥伤害独立结算', () => {
    const run = (counter: boolean) => {
      const xun = unit(general('h24', '大营', { strategy: 300 }), 'my');
      const sima = unit(general('h807', '中军', { strategy: 200, commandSkillIds: ['qixu_rulin'] }), 'my');
      const enemy = unit(general('e1', '前锋', { commandSkillIds: ['fanji_zhence'] }), 'enemy');
      const ctx = makeCtx([xun, sima], [enemy, unit(general('e2', '中军'), 'enemy')]);
      triggerCommandSkills(ctx, sima);
      triggerCommandSkills(ctx, enemy);
      ctx.currentRound = 2;
      for (const u of ctx.myTeam) {
        u.statuses = u.statuses.filter(s => s.sourceSkillId !== 'fanji_zhence' || (counter && s.type !== 'hesitation'));
      }
      cast(ctx, xun, sure('quhu_tunlang'));
      const hits = damages(ctx);
      return {
        direct: hits.filter(d => d.skillId === 'quhu_tunlang').map(d => d.damage),
        splash: hits.filter(d => d.subSkill === '诛杀').map(d => d.damage),
      };
    };
    const normal = run(false);
    const reduced = run(true);
    expect(reduced.direct[0]).toBeLessThan(normal.direct[0]!);
    expect(normal.splash).toHaveLength(2);
    expect(reduced.splash).toEqual(normal.splash);
  });

  it('驱虎吞狼引发的诛杀按魏荀彧当前兵力结算，杀伤计入司马懿', () => {
    const splash = (xunTroops: number, simaTroops: number) => {
      const xun = unit(general('h24', '大营', { strategy: 300 }), 'my');
      const sima = unit(general('h807', '中军', { strategy: 200 }), 'my');
      xun.troops = xunTroops;
      sima.troops = simaTroops;
      const foes = [unit(general('e1', '前锋'), 'enemy'), unit(general('e2', '中军'), 'enemy')];
      const ctx = makeCtx([xun, sima], foes);
      sima.general.commandSkillIds = ['qixu_rulin'];
      triggerCommandSkills(ctx, sima);
      cast(ctx, xun, sure('quhu_tunlang'));
      const hits = damages(ctx).filter(e => e.subSkill === '诛杀');
      expect(hits).toHaveLength(2);
      for (const hit of hits) expect(hit).toMatchObject({ sourceId: 'h24', creditToId: 'h807' });
      return hits.reduce((sum, hit) => sum + hit.damage, 0);
    };
    const full = splash(9000, 9000);
    expect(splash(9000, 1000)).toBe(full);
    expect(splash(1000, 9000)).toBeLessThan(full);
  });

  it('相邻跳伤那笔伤害带 subSkill「诛杀」，统计仍计入【其徐如林】', () => {
    const sima = unit(general('simayi', '大营', { strategy: 150 }), 'my');
    const ally = unit(general('a1', '中军', { strategy: 120 }), 'my');
    const foes = [
      unit(general('e1', '前锋'), 'enemy'),
      unit(general('e2', '中军'), 'enemy'),
      unit(general('e3', '大营'), 'enemy'),
    ];
    const ctx = makeCtx([sima, ally], foes, 5);
    sima.general.commandSkillIds = ['qixu_rulin'];
    triggerCommandSkills(ctx, sima);

    // 友军打策略伤害 → 目标相邻敌军额外吃一次跳伤
    cast(ctx, ally, sure('luolei'));

    const splash = damages(ctx).filter((d) => d.skillId === 'qixu_rulin');
    expect(splash.length).toBeGreaterThan(0);
    for (const s of splash) {
      expect(s.skillName).toBe('其徐如林');
      expect(s.subSkill).toBe('诛杀');
    }

    const stats = computeDetailedStats(ctx.events, [sima, ally, ...foes]);
    const row = stats.find((s) => s.unitId === 'simayi')!;
    const main = row.skills.find((s) => s.skillId === 'qixu_rulin')!;
    expect(main.damage).toBe(splash.reduce((a, d) => a + d.damage, 0));
  });

  it('文本战报在跳伤行前标〈诛杀〉', () => {
    const sima = unit(general('simayi', '大营', { strategy: 150 }), 'my');
    const ally = unit(general('a1', '中军', { strategy: 120 }), 'my');
    const foes = [unit(general('e1', '前锋'), 'enemy'), unit(general('e2', '中军'), 'enemy')];
    const ctx = makeCtx([sima, ally], foes, 6);
    sima.general.commandSkillIds = ['qixu_rulin'];
    triggerCommandSkills(ctx, sima);
    cast(ctx, ally, sure('luolei'));

    const text = reportToText({
      events: ctx.events,
      myTeam: [sima.general, ally.general],
      enemyTeam: foes.map((f) => f.general),
      seed: 6,
      maxRounds: 1,
      result: 'win',
      rounds: 1,
      finalMyTroops: [sima.troops, ally.troops],
      finalEnemyTroops: foes.map((f) => f.troops),
      finalMyWounded: [0, 0],
      finalEnemyWounded: [0, 0],
      finalMyDead: [0, 0],
      finalEnemyDead: [0, 0],
      stats: [],
    } as unknown as Parameters<typeof reportToText>[0]);
    expect(text).toContain('〈诛杀〉');
  });
});
