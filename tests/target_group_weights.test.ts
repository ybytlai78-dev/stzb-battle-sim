/**
 * 群体目标数在区间内的取值权重。
 *
 * 包内只给区间：`tb_cfg_skill_detail.select_type = 32 + 下限`（33→1、34→2）、`attack_max` = 上限
 * 三人可选时 AB、AC、BC 和 ABC 等概率。
 * 未登记的区间（`[1,2]` / `[1,3]`）保持闭区间均匀，本文件同时守这两条。
 */
import { describe, it, expect } from 'vitest';
import {
  expectedGroupCount,
  groupCountWeights,
  rollGroupCount,
  skillTargets,
} from '../src/engine/target';
import type { CombatContext } from '../src/engine/action';
import type { General, UnitState } from '../src/engine/types';
import { Rng } from '../src/engine/rng';
import { SKILL_REGISTRY } from '../src/data/skills';
import { triggerActiveSkill } from '../src/engine/action';
import { attrFactor, unitDamage } from '../src/engine/formulas';

function makeUnit(id: string, position: General['position']): UnitState {
  return {
    general: {
      id,
      name: id,
      rarity: '5星',
      cost: 3,
      faction: '吴',
      tags: [],
      mutualExclusionGroup: null,
      troopType: 'archer',
      position,
      attack: 100,
      defense: 100,
      strategy: 100,
      speed: 50,
      attackRange: 3,
      maxTroops: 10000,
      mainSkillName: '',
      skillDesc: '',
      activeSkillIds: [],
      passiveSkillIds: [],
      commandSkillIds: [],
      pursuitSkillIds: [],
      morale: 100,
    },
    side: 'enemy',
    troops: 10000,
    wounded: 0,
    totalDead: 0,
    alive: true,
    statuses: [],
    preparations: [],
  };
}

function makeCtx(seed: number): CombatContext {
  return {
    rng: new Rng(seed),
    myTeam: [],
    enemyTeam: [],
    events: [],
    skills: new Map(),
    lockedCommands: [],
    stackBuffs: [],
    currentRound: 1,
  };
}

describe('groupCount 区间权重（select_type=34 → 3:1）', () => {
  it('权重表登记 [2,3] = [3,1]，未登记区间返回 null（= 均匀）', () => {
    expect(groupCountWeights(2, 3)).toEqual([3, 1]);
    expect(groupCountWeights(1, 2)).toBeNull();
    expect(groupCountWeights(1, 3)).toBeNull();
  });

  it('[2,3] 双目标约占 75%，三目标约占 25%', () => {
    const rng = new Rng(20261106);
    const n = 12000;
    let two = 0;
    for (let i = 0; i < n; i++) {
      const v = rollGroupCount(rng, 2, 3);
      expect(v === 2 || v === 3).toBe(true);
      if (v === 2) two++;
    }
    const rate = two / n;
    expect(Math.abs(rate - 0.75)).toBeLessThan(0.02);
  });

  it('[1,2] / [1,3] 仍按闭区间均匀（未被 34 的口径污染）', () => {
    const n = 12000;
    const rng12 = new Rng(7);
    const c12 = [0, 0];
    for (let i = 0; i < n; i++) c12[rollGroupCount(rng12, 1, 2) - 1]++;
    expect(c12[0] / n).toBeGreaterThan(0.47);
    expect(c12[0] / n).toBeLessThan(0.53);

    const rng13 = new Rng(11);
    const c13 = [0, 0, 0];
    for (let i = 0; i < n; i++) c13[rollGroupCount(rng13, 1, 3) - 1]++;
    for (const c of c13) {
      expect(c / n).toBeGreaterThan(0.30);
      expect(c / n).toBeLessThan(0.37);
    }
  });

  it('每次取值恰好消耗一次 rng.next()（可复现序列不被权重分支打乱）', () => {
    const a = new Rng(99);
    const b = new Rng(99);
    rollGroupCount(a, 2, 3);
    rollGroupCount(a, 1, 2);
    b.next();
    b.next();
    expect(a.next()).toBe(b.next());
  });

  it('期望值：[2,3] = 2.25，[1,2] = 1.5，标量原样', () => {
    expect(expectedGroupCount([2, 3])).toBe(2.25);
    expect(expectedGroupCount([1, 2])).toBe(1.5);
    expect(expectedGroupCount([1, 3])).toBe(2);
    expect(expectedGroupCount(3)).toBe(3);
    expect(expectedGroupCount(undefined)).toBe(2);
  });

  it('三人均可选时四种组合等概率，不足三人时不重复选人', () => {
    const enemies = [makeUnit('e1', '前锋'), makeUnit('e2', '中军'), makeUnit('e3', '大营')];
    const caster = { ...makeUnit('c', '前锋'), side: 'my' as const };
    const ctx = makeCtx(4242);
    ctx.myTeam = [caster];
    ctx.enemyTeam = enemies;
    const n = 12000;
    const counts: Record<string, number> = {};
    for (let i = 0; i < n; i++) {
      const targets = skillTargets(ctx, caster, enemies, 5, 'group', [2, 3]);
      const key = targets.map(t => t.general.id).sort().join('');
      counts[key] = (counts[key] ?? 0) + 1;
    }
    expect(Object.keys(counts).sort()).toEqual(['e1e2', 'e1e2e3', 'e1e3', 'e2e3']);
    for (const count of Object.values(counts)) expect(Math.abs(count / n - 0.25)).toBeLessThan(0.02);
    for (const n of [2, 1, 0]) {
      const pool = enemies.slice(0, n);
      expect(new Set(skillTargets(ctx, caster, pool, 5, 'group', [2, 3]))).toEqual(new Set(pool));
    }
  });

  it('虎豹督军、长坂之吼等按区间抽取，其疾如风仍为全体', () => {
    for (const id of ['hubao_dujun', 'changban_zhihou', 'chuge_siqi', 'yanfen_jizhen', 'qishu_zhechong', 'fengsheng_heli']) {
      expect(SKILL_REGISTRY[id]).toMatchObject({ targetMode: 'group', groupCount: [2, 3] });
    }
    expect(SKILL_REGISTRY.qiji_rufeng).toMatchObject({ targetMode: 'all' });
  });

  it.each(['tieji_jinge', 'bingxing_qiaobian', 'changban_zhihou'])('%s 按已选目标结算同一段伤害', id => {
    const skill = SKILL_REGISTRY[id];
    if (skill.type !== 'active') throw new Error(id);
    const ctx = makeCtx(9);
    const caster = makeUnit('c', '前锋');
    caster.side = 'my';
    ctx.myTeam = [caster];
    const seen = new Set<number>();
    for (let i = 0; i < 50; i++) {
      caster.statuses = [];
      ctx.enemyTeam = [makeUnit('A', '前锋'), makeUnit('B', '中军'), makeUnit('C', '大营')];
      ctx.events = [];
      triggerActiveSkill(ctx, caster, { ...skill, prepare: false, triggerRate: 1 }, ctx.enemyTeam, ctx.myTeam, ctx.enemyTeam);
      const picked = ctx.events.find(e => e.type === 'skill_target' && e.skillId === id);
      if (picked?.type !== 'skill_target') throw new Error(id);
      const hits = ctx.events.flatMap(e => e.type === 'damage' && e.skillId === id ? [e] : []);
      expect(hits.map(e => e.targetId).sort()).toEqual([...picked.targetIds].sort());
      const rates = id === 'tieji_jinge' ? [330, 225] : id === 'bingxing_qiaobian' ? [260, 200] : [450, 450];
      const main = Math.round(unitDamage(caster.troops, 'physical') * (rates[hits.length - 2] / 100) * attrFactor(0));
      for (const hit of hits) expect(hit.breakdown.main).toBe(main);
      seen.add(hits.length);
    }
    expect(seen).toEqual(new Set([2, 3]));
  });
});
