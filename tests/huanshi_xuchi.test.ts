import { beforeAll, expect, it } from 'vitest';
import { HERO_REGISTRY, initHeroDB, level40 } from '../src/data/heroes';
import { SKILL_REGISTRY } from '../src/data/skills';
import { applyDamage, effectiveStat, inflictStatus, triggerCommandSkills, type CombatContext } from '../src/engine/action';
import { Rng } from '../src/engine/rng';
import type { Position, UnitState } from '../src/engine/types';

beforeAll(async () => { await initHeroDB(); });

function setup(seed: number) {
  function unit(id: string, position: Position): UnitState {
    const caster = id === 'h771';
    const general = { ...level40(HERO_REGISTRY[id]), position, commandSkillIds: caster ? ['huanshi_xuchi'] : [], passiveSkillIds: [] };
    return {
      general, side: caster ? 'my' : 'enemy', troops: general.maxTroops, alive: true,
      wounded: 0, totalDead: 0, statuses: [], preparations: [],
    };
  }
  const caster = unit('h771', '中军');
  const enemies = [unit('h24', '大营'), unit('h807', '中军'), unit('h23', '前锋')];
  const ctx: CombatContext = {
    rng: new Rng(seed), currentRound: 0, events: [], myTeam: [caster], enemyTeam: enemies,
    skills: new Map(Object.entries(SKILL_REGISTRY)), lockedCommands: [], stackBuffs: [],
  };
  triggerCommandSkills(ctx, caster);
  const targets = ctx.lockedCommands[0].targets;
  expect(new Set(targets).size).toBe(2);
  expect(targets.every(t => enemies.includes(t))).toBe(true);
  expect(enemies.every(t => t.statuses.length === 0)).toBe(true);
  ctx.currentRound = 1;
  function hit(victim: UnitState) {
    const start = ctx.events.length;
    applyDamage(ctx, victim, 10, caster, 'strategy', 'skill');
    return ctx.events.slice(start).flatMap(e =>
      e.type === 'skill_trigger' && e.skillId === 'huanshi_xuchi' ? [e.targetId] : []);
  }
  return { ctx, enemies, targets, hit };
}

it('缓师徐持在准备阶段随机锁定两名敌军', () => {
  const pairs = new Set<string>();
  for (let seed = 1; seed <= 20; seed++) {
    pairs.add(setup(seed).targets.map(t => t.general.id).sort().join(','));
  }
  expect(pairs.size).toBe(3);
});

it('仅对本回合已行动的锁定者本人每次受伤判定两次，跨回合和阵亡均不补选', () => {
  const { ctx, enemies, targets, hit } = setup(11);
  const [a, b] = targets;
  const other = enemies.find(t => !targets.includes(t))!;
  expect(hit(a)).toEqual([]);
  for (const u of enemies) u.hasActedThisRound = true;
  expect(hit(other)).toEqual([]);
  expect(hit(a)).toEqual([a.general.id, a.general.id]);
  expect(hit(a)).toEqual([a.general.id, a.general.id]);
  a.alive = false;
  a.troops = 0;
  ctx.currentRound++;
  b.hasActedThisRound = false;
  expect(hit(b)).toEqual([]);
  expect(hit(other)).toEqual([]);
  b.hasActedThisRound = true;
  expect(hit(b)).toEqual([b.general.id, b.general.id]);
  expect(other.statuses).toEqual([]);
});

it('单项降至零的当次仍判举贤，已为零的项不再判，其他项照常判定', () => {
  const { ctx, targets: [victim], hit } = setup(11);
  const han: UnitState = {
    ...ctx.myTeam[0], general: { ...level40(HERO_REGISTRY.h794), position: '大营', commandSkillIds: ['juxian_jueji'] },
    statuses: [], preparations: [],
  };
  ctx.myTeam.push(han);
  triggerCommandSkills(ctx, han);
  const triggers = () => ctx.events.filter(e => e.type === 'skill_trigger' && e.skillId === 'juxian_jueji').length;
  const types = ['attack_buff', 'defense_buff', 'strategy_buff', 'speed_buff'] as const;
  const lower = (type: typeof types[number]) => inflictStatus(ctx, victim,
    { type, amount: -500, duration: 999, stack: true }, 'command', 'huanshi_xuchi', 'h771');
  for (const [i, type] of types.entries()) {
    lower(type);
    lower(type);
    expect(triggers()).toBe(i + 1);
  }
  for (const kind of ['attack', 'defense', 'strategy', 'speed'] as const) {
    expect(effectiveStat(victim, kind)).toBe(0);
  }
  victim.hasActedThisRound = true;
  expect(hit(victim)).toEqual([victim.general.id, victim.general.id]);
  expect(triggers()).toBe(4);
});

it('百分比减益和固定值减益结算后，速度与行动排序使用的速度均不低于零', () => {
  const { ctx, targets: [victim] } = setup(11);
  inflictStatus(ctx, victim, { type: 'speed_buff', amount: -120, percent: true, duration: 999 }, 'command', 'test');
  expect(effectiveStat(victim, 'speed')).toBe(0);
  expect(effectiveStat(victim, 'speed', { ignoreExpired: true })).toBe(0);
});
