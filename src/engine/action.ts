/**
 * 单武将行动阶段 + 指挥/被动管线（率土标准流程，v0.3）
 *   准备阶段【战法】：battle_start 被动 → 一类指挥 → 正式回合单将行动：
 *     被动（round_start）→ 指挥预备/二类 → 混乱检查 → 怯战检查 → 准备检查 → 主动战法(逐个) → 普通攻击(连击×N) → 追击战法(逐个)
 */
import type {
  BattleEvent,
  CommandSkill,
  CreateStatus,
  DamageBreakdown,
  DamageModifierSource,
  DamageModifiers,
  DamageTargetPick,
  DamageType,
  DotStoredDamage,
  DotType,
  OnHealConfig,
  OnHurtConfig,
  OutputCondition,
  PassiveSkill,
  PendingRoundOutput,
  Position,
  RepeatStrategySpec,
  Skill,
  SkillOutput,
  SkillType,
  Status,
  StatusType,
  TroopType,
  TroopRatioCond,
  UnitState,
  WoundedMortalityConfig,
} from './types';
import type { Rng } from './rng';
import { calcDamage, applyTroopCap, scaledValue, roundRate, sumRates, buffMult, calcHealAmount, moraleRate, applyIgnoreDef, troopCounterReduce, HUGE_MODIFIER_RATE } from './formulas';
import { troopCounterReduceOf as secondaryCounterReduceOf, traitCombatModifiers, traitStatBonus, statModOf, effectiveTroopLine, SECONDARY_TROOPS, type TraitCombatContext } from './secondaryTroop';
import { TREASURE_SOURCE_PREFIX, isTreasureSource, treasureLabel } from './treasure-source';
import { isChenshouSource, chenshouLabel } from './chenshou-source';
import { isFacilitySource } from './facility-source';
import { asSubSkillOf, labelSubSkillEvents } from './subSkill';
import { TREASURES_BY_ID, TREASURE_LEVEL_DEFAULT, treasureEffectValue } from '../data/treasures';
import type { TreasureType } from '../data/treasures';
import { TITLE_REGISTRY } from '../data/titles';
import { nearestEnemy, skillTargets, distanceBetween, adjacentUnits, sameSideDistance, attackRangeOf, attackTargetsInRange, attackDistanceBetween, skillRangeOf, POSITION_INDEX, unitsInSkillRange } from './target';

const TITLE_SOURCE_PREFIX = 'title:';

function isTitleSourceId(id: string): boolean {
  return id.startsWith(TITLE_SOURCE_PREFIX);
}

/**
 * 「我军全体士气提升时」触发（佐命晋武，裴秀）：本侧任意单位被施加**正**士气提升后，
 * 由存活携带者对**我军全体存活单位**结算 `output`（每触发一次叠 1 层，上限由状态自身控制）。
 * `ctx.resolvingMoraleRaise` 防递归（监听段自身再挂士气时不回灌）。
 */
function triggerOnMoraleRaise(ctx: CombatContext, raised: UnitState): void {
  if (ctx.resolvingMoraleRaise) return;
  ctx.resolvingMoraleRaise = true;
  try {
    const team = raised.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
    for (const caster of team) {
      if (!caster.alive) continue;
      for (const id of caster.general.commandSkillIds) {
        const skill = resolveSkill(ctx, id);
        if (skill?.type !== 'command' || !skill.onMoraleRaise) continue;
        ctx.events.push({
          type: 'skill_cast',
          unitId: caster.general.id,
          skillId: skill.id,
          skillName: skill.name,
        });
        const allies = team.filter((u) => u.alive);
        executeSkillOutputs(ctx, caster, skill, allies, skill.onMoraleRaise.output);
      }
    }
  } finally {
    ctx.resolvingMoraleRaise = false;
  }
}

/**
 * 一类指挥·每回合结束结算（佐命晋武「每回合结束时，为我军兵力最低单体恢复 2 次兵力」）：
 * 在回合结束的状态 tick 之前，对**战法锁定目标**执行 `roundEndOutput`（施法者阵亡时按
 * `retainAfterDeath` 判定，同一类指挥口径）。
 * 复核：另承载避锐治气「前 4 回合每回合结束时，我军群体将额外触发一次以上效果」——
 * `takenMagnitudeTrigger.roundEndExtra` 时对每个锁定目标**额外触发一次**（不掷几率，**推定**：
 * 官方只写「额外触发一次」，未写是否仍需 50% 判定与阈值累计）。
 */
export function triggerRoundEndCommands(ctx: CombatContext): void {
  for (const l of ctx.lockedCommands) {
    const skill = l.skill;
    if (skill.type !== 'command') continue;
    const mag = skill.takenMagnitudeTrigger;
    const needMag = mag?.roundEndExtra === true && ctx.currentRound <= mag.endRound;
    if (!skill.roundEndOutput && !needMag) continue;
    const caster = ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === l.casterId);
    if (!caster) continue;
    if (!caster.alive && !skill.retainAfterDeath) continue;
    const aliveTargets = l.targets.filter((t) => t.alive);
    if (aliveTargets.length === 0) continue;
    if (needMag && mag) {
      for (const t of aliveTargets) executeSkillOutputs(ctx, t, skill, [t], mag.output);
    }
    if (skill.roundEndOutput) executeSkillOutputs(ctx, caster, skill, aliveTargets, skill.roundEndOutput);
  }
}

/**
 * 「敌军每回合首次受到持续性伤害时」（衔命建功，XP周瑜）：敌方单位本回合首次吃到 DoT 伤害后，
 * 由**对侧**存活携带者按 `rate` 判定（士气修正、逐次发 skill_trigger）；命中则对该敌方单位结算 output。
 * 去重键 `${round}:${skillId}:${targetId}`（「每回合首次」；跨来源不重置，**推定**）。
 */
function triggerOnDotReceived(ctx: CombatContext, target: UnitState): void {
  const casters = target.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const caster of casters) {
    if (!caster.alive) continue;
    for (const id of caster.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (skill?.type !== 'command' || !skill.onDotReceived) continue;
      ctx.dotReceivedKeys ??= new Set();
      const key = `${ctx.currentRound}:${skill.id}:${target.general.id}`;
      if (ctx.dotReceivedKeys.has(key)) continue;
      ctx.dotReceivedKeys.add(key);
      const morale = effectiveMorale(caster);
      const rate = moraleTriggerRate(morale, skill.onDotReceived.rate);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        targetId: target.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(skill.onDotReceived.rate * 100),
        morale,
      });
      if (!success) continue;
      executeSkillOutputs(ctx, caster, skill, [target], skill.onDotReceived.output);
    }
  }
}

/**
 * 「第 N 回合起，敌军陷入持续性伤害时立即额外引发一次该持续伤害」（衔命建功）：DoT 挂上后立即额外跳 1 次。
 * 由**对侧**存活携带者的 `extraTickOnDotApply` 配置驱动；额外跳伤本身不再重复触发本钩子（只调 dealDotDamage）。
 */
function triggerExtraTickOnDotApply(
  ctx: CombatContext,
  target: UnitState,
  dot: Extract<Status, { type: 'sorcery' | 'burning' | 'panic' | 'unrest' | 'curse' | 'ignite' }>
): void {
  const casters = target.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const caster of casters) {
    if (!caster.alive) continue;
    for (const id of caster.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (skill?.type !== 'command' || !skill.extraTickOnDotApply) continue;
      if (ctx.currentRound < skill.extraTickOnDotApply.startRound) continue;
      ctx.events.push({
        type: 'status_changed',
        unitId: target.general.id,
        statusType: dot.type,
        detail: `【${skill.name}】立即额外引发一次持续性伤害`,
      });
      dealDotDamage(ctx, target, dot);
      if (!target.alive || dot.remaining <= 0) return;
    }
  }
}

/**
 * 天子诏令（XP献帝）：每回合开始随机点名一名敌军单体 → 使其「受到所有伤害提升」按份叠加
 * （`takenBoostRate`%，受谋略、持续至战斗结束），并把点名写入 `ctx.decrees`（供首击强制选靶 / 回合内受击追加）。
 * 由 combat.ts 回合开始时调用（`tickRoundStartStatuses` 之后、单位行动之前）。
 */
export function triggerImperialDecrees(ctx: CombatContext): void {
  for (const l of ctx.lockedCommands) {
    const skill = l.skill;
    if (skill.type !== 'command' || !skill.imperialDecree) continue;
    const caster = ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === l.casterId);
    if (!caster) continue;
    if (!caster.alive && !skill.retainAfterDeath) continue;
    const enemies = (caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam).filter((u) => u.alive);
    if (enemies.length === 0) continue;
    const target = enemies[ctx.rng.int(enemies.length)];
    ctx.decrees = (ctx.decrees ?? []).filter((d) => d.round !== ctx.currentRound);
    ctx.decrees.push({ round: ctx.currentRound, skillId: skill.id, casterId: caster.general.id, targetId: target.general.id });
    ctx.events.push({
      type: 'status_changed',
      unitId: target.general.id,
      statusType: 'damage_boost',
      detail: `【${skill.name}】点名为目标（本回合首次伤害/普攻将选中该目标）`,
    });
    executeSkillOutputs(ctx, caster, skill, [target], [
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: skill.imperialDecree.takenBoostRate / 100,
          duration: 999,
          direction: 'taken',
          stack: true,
          strategyScaled: skill.imperialDecree.strategyScaled,
          ...(skill.imperialDecree.growthRate !== undefined ? { growthRate: skill.imperialDecree.growthRate } : {}),
        },
      },
    ]);
  }
}

/**
 * 天子诏令·首击强制选靶：本侧单位**本回合首次**造成伤害（主动战法伤害或普通攻击）时按
 * `forceTargetRate` 判定（士气修正、逐次发 skill_trigger）；命中则返回点名目标（调用方据此改目标，无视距离）。
 * 每「单位 × 回合」只判定一次（`ctx.decreeConsumed`）。
 */
function decreeForceTarget(ctx: CombatContext, unit: UnitState): UnitState | undefined {
  if (!ctx.decrees || ctx.decrees.length === 0) return undefined;
  ctx.decreeConsumed ??= new Set();
  const key = `${ctx.currentRound}:${unit.general.id}`;
  if (ctx.decreeConsumed.has(key)) return undefined;
  for (const d of ctx.decrees) {
    if (d.round !== ctx.currentRound) continue;
    const caster = castUnit(ctx, d.casterId);
    if (!caster || caster.side !== unit.side) continue;
    const skill = resolveSkill(ctx, d.skillId);
    const cfg = skill?.type === 'command' ? skill.imperialDecree : undefined;
    const target = ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === d.targetId && u.alive);
    if (!cfg || !skill) continue;
    ctx.decreeConsumed.add(key);
    const morale = effectiveMorale(unit);
    const rate = moraleTriggerRate(morale, forceTargetRateOf(cfg));
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: unit.general.id,
      targetId: target?.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(forceTargetRateOf(cfg) * 100),
      morale,
    });
    return success ? target : undefined;
  }
  return undefined;
}

/** 首击强制选靶概率（含受谋略缩放：growthRate 给定时按携带者谋略缩放，未确认 → 基值）。 */
function forceTargetRateOf(cfg: NonNullable<CommandSkill['imperialDecree']>): number {
  return cfg.forceTargetRate;
}

/**
 * 天子诏令·回合内受击追加：点名目标本回合累计受到 `threshold` 次伤害时，追加一层受伤提升 + 全属性下降
 * （受谋略、可叠加、持续至战斗结束），每回合只触发一次（恰好达到阈值的那一次）。
 */
function decreePunish(ctx: CombatContext, target: UnitState): void {
  if (!ctx.decrees || ctx.decrees.length === 0) return;
  for (const d of ctx.decrees) {
    if (d.round !== ctx.currentRound || d.targetId !== target.general.id) continue;
    const skill = resolveSkill(ctx, d.skillId);
    const cfg = skill?.type === 'command' ? skill.imperialDecree : undefined;
    const caster = castUnit(ctx, d.casterId);
    if (!cfg || !skill || !caster) continue;
    ctx.decreeCounters ??= new Map();
    const key = `${ctx.currentRound}:${d.skillId}:${target.general.id}`;
    const n = (ctx.decreeCounters.get(key) ?? 0) + 1;
    ctx.decreeCounters.set(key, n);
    if (n !== cfg.threshold) continue;
    ctx.events.push({
      type: 'status_changed',
      unitId: target.general.id,
      statusType: 'damage_boost',
      detail: `【${skill.name}】回合内受到 ${cfg.threshold} 次伤害，追加受伤提升与全属性下降`,
    });
    const attr = (type: 'attack_buff' | 'defense_buff' | 'strategy_buff' | 'speed_buff') =>
      ({ kind: 'inflict_status', status: { type, amount: -cfg.punishAttrPercent, duration: 999, strategyScaled: true, growthRate: cfg.punishGrowthRate ?? 0, stack: true } }) as const;
    executeSkillOutputs(ctx, caster, skill, [target], [
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: cfg.takenBoostRate / 100,
          duration: 999,
          direction: 'taken',
          stack: true,
          strategyScaled: cfg.strategyScaled,
          ...(cfg.growthRate !== undefined ? { growthRate: cfg.growthRate } : {}),
        },
      },
      attr('attack_buff'),
      attr('defense_buff'),
      attr('strategy_buff'),
      attr('speed_buff'),
    ]);
  }
}

/** 是否「不受敌方指挥战法影响」（藤甲突击）：携带者装有任何 commandImmune 被动即为真。 */
function hasCommandImmune(ctx: CombatContext, unit: UnitState): boolean {
  return unit.general.passiveSkillIds.some((id) => {
    const s = resolveSkill(ctx, id);
    return s?.type === 'passive' && s.commandImmune === true;
  });
}

/**
 * 指挥免疫判定（用户 2026-10-27 口径）：**凡是指挥类型的效果**都对免疫指挥的目标不生效 ——
 * 不只是战必 / 反计那类控制状态，指挥战法的**伤害、DoT、延迟结算、相邻溅射**同样整段无效。
 * 允许被选中（`skill_target` 照常列出），但不产生任何实际效果。
 *
 * 两个来源的覆盖范围不同，别混：
 * - 象兵「野性」：不受**任何**指挥战法影响，敌我双向一视同仁（我方指挥增益也吃不到）；
 * - 藤甲突击 `commandImmune`：文案只写「不受**敌方**指挥战法的影响」→ 友方指挥照常生效。
 *
 * @param caster 该战法的施法者；缺省（如施法者已离场）按「象兵」口径判定，藤甲突击不生效
 */
export function isCommandImmuneTarget(
  ctx: CombatContext,
  target: UnitState,
  skillType: SkillType,
  caster?: UnitState
): boolean {
  if (skillType !== 'command') return false;
  if (target.general.secondaryTroop === '象兵') return true;
  if (!caster || caster.side === target.side) return false;
  return hasCommandImmune(ctx, target);
}

/** 记一条 `command_immune_blocked`；同一目标同一战法一次结算只记一条（`reported` 去重，防战报重复行）。 */
function reportCommandImmune(
  ctx: CombatContext,
  target: UnitState,
  skill: Skill,
  reported?: Set<string>
): void {
  const key = target.general.id;
  if (reported) {
    if (reported.has(key)) return;
    reported.add(key);
  }
  ctx.events.push({ type: 'command_immune_blocked', unitId: target.general.id, skillId: skill.id });
}

/** 从目标池里剔掉指挥免疫单位（并记账）。非指挥战法原样返回。 */
function filterCommandImmuneTargets(
  ctx: CombatContext,
  caster: UnitState | undefined,
  skill: Skill,
  targets: UnitState[],
  reported?: Set<string>
): UnitState[] {
  if (skill.type !== 'command' || targets.length === 0) return targets;
  return targets.filter((t) => {
    if (!isCommandImmuneTarget(ctx, t, skill.type, caster)) return true;
    reportCommandImmune(ctx, t, skill, reported);
    return false;
  });
}

/** 施法者站位条件（潜谋远计「仅对自身处于前锋或中军位置时生效」）：不满足 → 本战法整次不生效 */
function passesCasterPosition(skill: Skill, unit: UnitState): boolean {
  const allowed = skill.casterPositions;
  return !allowed || allowed.length === 0 || allowed.includes(unit.general.position);
}

/**
 * 取「某属性最高 / 最低」的单体（举抑臧否）：按**生效属性**比较，并列时取先者；空池返回空数组。
 */
function pickStatUnit(
  pool: UnitState[],
  stat: 'attack' | 'defense' | 'strategy',
  mode: 'highest' | 'lowest'
): UnitState[] {
  if (pool.length === 0) return [];
  const best = pool.reduce((cur, u) => {
    const better =
      mode === 'highest'
        ? effectiveStat(u, stat) > effectiveStat(cur, stat)
        : effectiveStat(u, stat) < effectiveStat(cur, stat);
    return better ? u : cur;
  });
  return [best];
}

/**
 * 兵种克制减伤率（加算进增减伤单一总和）——含**二级兵种改写**：
 *  - 未转换 → 基础相克（被克制方 0.3 减伤）；
 *  - 长枪兵 → 克骑（骑打枪 0.3）、对骑增伤（枪打骑 −0.3）、被弓克（弓打枪 −0.3、枪打弓 0.3）；
 *  - 其余高级兵种 → 沿用基础兵系相克。
 * 负数 = 该次伤害提高（负减伤），由 buffMult 单一总和模型自动抵消。
 */
function troopCounterReduceOf(
  source: UnitState,
  target: UnitState,
  damageType: 'physical' | 'strategy' = 'physical',
): number {
  // 尚武营（设施）：该单位的下一次**物理**伤害无视兵种相克。
  // 策略伤害（如其徐如林〈诛杀〉相邻溅射）不吃这个标记；标记只在这里归零，
  // 真正的消耗在 applyDamage 实际扣兵后（避免一次伤害被 collectDamageModifiers /
  // 预览路径多次读取时提前把标记吃掉）。
  if (damageType === 'physical' && source.facilityIgnoreTroopCounter) return 0;
  return secondaryCounterReduceOf({
    attackerTroop: source.general.troopType,
    attackerSecondary: source.general.secondaryTroop,
    targetTroop: target.general.troopType,
    targetSecondary: target.general.secondaryTroop,
  });
}

/** 四种控制状态（混乱/犹豫/暴走/怯战）：洞察免疫、控制冲突、鸾凤和鸣「控制 +1 目标」共用同一口径 */
const CONTROL_STATUS_TYPES: StatusType[] = ['confusion', 'rampage', 'cowardice', 'hesitation'];

/** 宝物「击虚」计数维：持续性伤害（妖术/燃烧/恐慌/动摇/诅咒/引燃）+ 控制（混乱/暴走/怯战/犹豫） */
const DOT_OR_CONTROL_TYPES: StatusType[] = [...CONTROL_STATUS_TYPES, 'sorcery', 'burning', 'panic', 'unrest', 'curse', 'ignite'];

/** skillTargets 能吃的选敌模式；`self` 等回退 fallback，避免 random_single 被降成 all/group */
type CombatTargetMode = 'single' | 'nearest' | 'random_single' | 'farthest' | 'group' | 'all';
function resolveCombatTargetMode(mode: string | undefined, fallback: CombatTargetMode): CombatTargetMode {
  if (
    mode === 'single' ||
    mode === 'nearest' ||
    mode === 'random_single' ||
    mode === 'farthest' ||
    mode === 'group' ||
    mode === 'all'
  )
    return mode;
  return fallback;
}

/**
 * 伤害段选敌覆盖（兼弱攻昧 / 四世三公 / 知人待士）：返回 0 或 1 个目标。
 * - `'lowest_defense'`：存活敌军中**生效防御最低**者（无视距离，四世三公旧口径）；
 * - `'lowest_defense_in_range'` / `'lowest_strategy_in_range'`：仅战法有效距离内的存活敌军，
 *   取生效防御 / 生效谋略最低者（兼弱攻昧，用户确认口径：按有效距离内选人）；
 * - `'lowest_troops_in_range'`：仅战法有效距离内的存活敌军，取**当前兵力最低**者
 *   （知人待士「对敌军兵力最低单体发动一次策略攻击」，与 `highest_troops_enemy` 同为按当前兵力比较）。
 */
function pickEnemyByDamageTargetPick(
  ctx: CombatContext,
  caster: UnitState,
  enemies: UnitState[],
  range: number,
  pick: DamageTargetPick
): UnitState[] {
  const pool = pick === 'lowest_defense' ? enemies.filter((u) => u.alive) : unitsInSkillRange(ctx, caster, enemies, range);
  // 攻击属性最高（无距离限定，取全部存活敌军）：裸衣鏖战「挑衅攻击属性最高的敌军单体」
  if (pick === 'highest_attack') {
    const alive = enemies.filter((u) => u.alive);
    if (alive.length === 0) return [];
    return [alive.reduce((best, u) => (effectiveStat(u, 'attack') > effectiveStat(best, 'attack') ? u : best))];
  }
  if (pool.length === 0) return [];
  if (pick === 'lowest_troops_in_range') {
    return [pool.reduce((best, u) => (u.troops < best.troops ? u : best))];
  }
  const stat = pick === 'lowest_strategy_in_range' ? 'strategy' : 'defense';
  return [
    pool.reduce((best, u) => (effectiveStat(u, stat) < effectiveStat(best, stat) ? u : best)),
  ];
}

/**
 * 开场上阵兵种集合是否 ⊆ allowed（不论 alive）。
 * **按有效兵系**判定：二级兵种转换后取该二级兵种的兵系（蛮兵 → 步兵系；用户 2026-09-22）。
 * @param team 该侧部署名单
 * @param allowed 允许的兵种（兵系：骑/步/弓）
 */
export function teamPassesTroopFilter(team: UnitState[], allowed: TroopType[]): boolean {
  const set = new Set(team.map((u) => effectiveTroopLine(u.general)));
  for (const t of set) {
    if (!allowed.includes(t)) return false;
  }
  return set.size > 0 || allowed.length === 0;
}

/**
 * 我军出战名单是否「3 名武将阵营两两不同」（合纵连横「我方出战的 3 名武将阵营均不相同时」）。
 * 读部署名单（不论 alive）；名单不足 3 人视为不满足（该条件以 3 将阵容为前提）。
 */
export function teamFactionsDistinct(team: UnitState[]): boolean {
  if (team.length < 3) return false;
  return new Set(team.map((u) => u.general.faction)).size === team.length;
}

/**
 * 我军出战名单是否「3 名武将全部为该性别」（美人计「我方 3 名武将均为女武将时」）。
 * 读部署名单（不论 alive）；名单不足 3 人视为不满足；无性别数据者视为不匹配。
 */
export function teamGendersMatch(team: UnitState[], gender: 'male' | 'female'): boolean {
  if (team.length < 3) return false;
  return team.every((u) => u.general.gender === gender);
}

/**
 * 我军出战名单是否「3 名武将阵营全部相同」（典藏战法【追加】条件，桃园结义：
 * 「若我军 3 名武将阵营相同」）。读部署名单（不论 alive）；名单不足 3 人视为不满足。
 */
export function teamFactionsSame(team: UnitState[]): boolean {
  if (team.length < 3) return false;
  return new Set(team.map((u) => u.general.faction)).size === 1;
}

/**
 * 我军出战名单是否「3 名武将基础攻击距离两两不同」（计险远近「当我军 3 名武将基础攻击距离均不相同时」）。
 * 读部署名单（不论 alive）；名单不足 3 人视为不满足（该条件以 3 将阵容为前提）。
 * 取 `General.attackRange` **面板基础值**——不含二级兵种修正（长弓兵 +1 / 死士 −1）与 range_buff
 * 状态；官方文案写的就是「基础攻击距离」，故与 `target.attackRangeOf`（实际可达距离）区分。
 */
export function teamAttackRangesDistinct(team: UnitState[]): boolean {
  if (team.length < 3) return false;
  return new Set(team.map((u) => u.general.attackRange)).size === team.length;
}

/**
 * 我军出战名单是否「3 名武将兵种全部相同」（典藏战法【追加】条件，凤仪亭 / 鼎足江东：
 * 「若我军 3 名武将兵种相同」）。读部署名单（不论 alive）；名单不足 3 人视为不满足。
 * **按有效兵系**比较（二级兵种转换后取该兵种兵系：蛮兵与步兵同兵系；用户 2026-09-22）。
 */
export function teamTroopsSame(team: UnitState[]): boolean {
  if (team.length < 3) return false;
  return new Set(team.map((u) => effectiveTroopLine(u.general))).size === 1;
}

/**
 * 我军出战名单是否「3 名武将兵系**两两不同**」（形兵之极「我方出战 3 名武将兵系均不相同时」）。
 * 读部署名单（不论 alive）；名单不足 3 人视为不满足；与 `teamFactionsDistinct` 同判定点，
 * **按有效兵系**比较（二级兵种转换后取兵系）。
 */
export function teamTroopsDistinct(team: UnitState[]): boolean {
  if (team.length < 3) return false;
  return new Set(team.map((u) => effectiveTroopLine(u.general))).size === team.length;
}

/**
 * 段级条件判定（典藏战法【追加】，见 `OutputCondition`）：
 * `require` 全部满足 且 `unless` 全部不满足 才返回 true。
 * 未给出的条件维视为「不限」；`casterNames` 按武将名匹配（同名多张卡都算，缚父临危先例）；
 * 整队条件读**我方部署名单**（不论 alive，与 teamFactionDistinct 同判定点）。
 */
export function outputConditionMatches(
  ctx: CombatContext,
  caster: UnitState,
  require?: OutputCondition,
  unless?: OutputCondition
): boolean {
  const check = (cond: OutputCondition | undefined): boolean => {
    if (!cond) return true;
    if (cond.casterNames && cond.casterNames.length > 0) {
      if (!cond.casterNames.includes(caster.general.name)) return false;
    }
    if (cond.casterFactions && cond.casterFactions.length > 0) {
      if (!cond.casterFactions.includes(caster.general.faction)) return false;
    }
    const team = caster.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
    if (cond.teamFactionSame && !teamFactionsSame(team)) return false;
    if (cond.teamTroopSame && !teamTroopsSame(team)) return false;
    // 段级回合窗口 / 回合清单 / 奇偶交替（桃园结义：1~4 回合恢复、第 5 回合起策略攻击、交替援护）
    if (cond.startRound != null && ctx.currentRound < cond.startRound) return false;
    if (cond.endRound != null && ctx.currentRound > cond.endRound) return false;
    if (cond.rounds && !cond.rounds.includes(ctx.currentRound)) return false;
    if (cond.parity != null && (ctx.currentRound - (cond.startRound ?? 1)) % 2 !== cond.parity) return false;
    // 宝物分支（五兵之烈「当授予曹彰不同种类宝物时」）：按**施法者当前佩戴宝物**的种类匹配；
    // 未佩戴宝物 → '其他'（官方「其余宝物或未授予」与「其他」同类）。
    if (cond.casterTreasureKinds && cond.casterTreasureKinds.length > 0) {
      if (!cond.casterTreasureKinds.includes(casterTreasureKind(caster))) return false;
    }
    if (cond.casterPositions && cond.casterPositions.length > 0) {
      if (!cond.casterPositions.includes(caster.general.position)) return false;
    }
    const foes = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
    const aliveHasAny = (foesToCheck: UnitState[], wanted: StatusType[]): boolean =>
      foesToCheck.some((u) => u.alive && u.statuses.some((s) => wanted.includes(s.type)));
    if (cond.enemyHasAnyStatuses && cond.enemyHasAnyStatuses.length > 0) {
      if (!aliveHasAny(foes, cond.enemyHasAnyStatuses)) return false;
    }
    if (cond.enemyAllHaveStatuses && cond.enemyAllHaveStatuses.length > 0) {
      if (
        foes.length !== 3 ||
        foes.some((u) => !u.alive || !u.statuses.some((s) => cond.enemyAllHaveStatuses!.includes(s.type)))
      ) return false;
    }
    return true;
  };
  return check(require) && (unless ? !check(unless) : true);
}

/** 施法者佩戴宝物的种类（`src/data/treasures.ts` 的 type）；未佩戴/宝物 id 无效 → `'其他'` */
export function casterTreasureKind(caster: UnitState): TreasureType {
  const loadout = caster.general.treasure;
  if (!loadout) return '其他';
  return TREASURES_BY_ID[loadout.treasureId]?.type ?? '其他';
}

/** 带发动率属性的战法生效概率 = 基础率 × 施法者士气系数（四舍五入取整到百分位），上限 100% */
function moraleTriggerRate(morale: number, baseRate: number): number {
  return Math.min(1, Math.round(baseRate * moraleRate(morale) * 100) / 100);
}

/**
 * 发动率提升后的基础率（士气封顶前）。
 * **率土口径：「使 X 战法发动率提升 N%」= 与基础发动率直接相加（百分点加算）** ——
 * 例：追击战法基础 30% 受到「提升 100%」→ 130%；超过 100% 由 moraleTriggerRate 封顶为必定发动。
 * ⚠️ 旧实现缺省走乘算（基础率 × (1+rate)），会把「提高 120%」记成 35% → 77%，
 *    与官方「100% 发动率」不符，已按官方口径纠正为缺省相加。
 * `additive: false` 显式声明时才退回乘算；skillTypes 限定战法类型（动如雷震仅追击）；
 * 多种 trigger_boost 按施加顺序逐条相加叠加。
 */
/**
 * 「攻击类」战法：输出段（含 chance_group / random_pick / morale_branch 内层）含物理伤害
 *  （侵掠如火「攻击类主动战法发动率提升 20.0%」的过滤维、宝物「英勇」的过滤维）
 *  ⚠️ 必须与 `isDamageClassSkill` 保持同样的遍历覆盖面：伤害段有 `physical_damage` /
 *     `positional_physical_damage`（按站位结算的物理伤害）/ `strategy_damage` 三种，容器有
 *     `chance_group` / `random_pick` / `morale_branch` / `conditional` 四种容器。漏掉 `positional_physical_damage`
 *     或任一容器（尤其 `conditional` —— 曹彰「五兵之烈」的伤害就挂在条件分支内层）
 *     或 `morale_branch` 会让这类主战法被误判为「非攻击类」→ 宝物「英勇」「善谋」静默失效。
 */
function isAttackClassSkill(skill: Skill): boolean {
  const walk = (outs: SkillOutput[]): boolean =>
    outs.some((o) => {
      if (o.kind === 'physical_damage' || o.kind === 'positional_physical_damage') return true;
      if (o.kind === 'chance_group') return walk(o.outputs);
      if (o.kind === 'random_pick') return walk(o.options.flat());
      if (o.kind === 'morale_branch') return walk(o.high) || walk(o.low);
      if (o.kind === 'conditional') return walk(o.outputs);
      if (o.kind === 'combo_tag') return walk(o.outputs);
      return false;
    });
  return walk(skill.output);
}

/**
 * 谋略型 DoT —— `dealDotDamage` 里 damageType = strategy 的**全部** DoT：
 * 恐慌 / 燃烧 / 妖术 / 妖术诅咒 / 引燃。
 * ⚠️ 动摇 `unrest` 按**物理**伤害结算（`dealDotDamage` 唯一的 strategy 例外），不在其列。
 * 十常侍·乱政的效果池里两类并存，判定必须能区分：抽到恐慌/燃烧/妖术 = 造成策略伤害，
 * 只挂动摇 + 控制 = 不算。
 *
 * 这是「这一段算不算策略伤害」的**单一真源**，三个消费点共用：
 *   · `isStrategyClassSkill`（宝物「筹算」的发动率过滤维）；
 *   · `hasStrategyDamageInNode`（未雨绸缪「造成策略伤害的主动战法」判定）；
 *   · `isStrategySettleOutput`（持节镇西「预结算策略伤害段」的叠层判定）。
 * 用户在 2026-10 报障：庞统【密谋定蜀】整条战法只有恐慌 + 妖术诅咒、没有 `strategy_damage` 段，
 * 旧实现下被判成「不造成策略伤害」→ 宝物【筹算】的发动率提升被整条 `continue` 掉。
 */
const STRATEGY_DOT_TYPES = ['panic', 'burning', 'sorcery', 'curse', 'ignite'] as const;

/** `inflict_status` 段是否施加谋略型 DoT（`status` 可为**数组** —— 乱政的 10 选 1 池即数组口径） */
function hasStrategyDotStatus(status: CreateStatus | CreateStatus[]): boolean {
  const list = Array.isArray(status) ? status : [status];
  return list.some((s) => (STRATEGY_DOT_TYPES as readonly string[]).includes(s.type));
}

/** 「可造成攻击伤害或策略伤害的战法」（甚陷不惧 damageSkillsOnly 过滤维）：输出树含伤害段即可 */
function isDamageClassSkill(skill: Skill): boolean {
  const walk = (outs: SkillOutput[]): boolean =>
    outs.some((o) => {
      if (o.kind === 'physical_damage' || o.kind === 'strategy_damage' || o.kind === 'positional_physical_damage') {
        return true;
      }
      if (o.kind === 'chance_group') return walk(o.outputs);
      if (o.kind === 'random_pick') return walk(o.options.flat());
      if (o.kind === 'morale_branch') return walk(o.high) || walk(o.low);
      if (o.kind === 'conditional') return walk(o.outputs);
      if (o.kind === 'combo_tag') return walk(o.outputs);
      return false;
    });
  return walk(skill.output);
}

/** 「可造成策略伤害的战法」（宝物「筹算」strategySkillsOnly 过滤维）
 *  ⚠️ 与 `isAttackClassSkill` 同理：容器层必须一并下钻，尤其是 `morale_branch`
 *     （士气分支内层才挂 strategy_damage 的主战法会被误判）。
 *  ⚠️ **谋略型 DoT 也算**（`STRATEGY_DOT_TYPES`）：恐慌/燃烧/妖术/妖术诅咒/引燃的伤害不在施加段结算，
 *     由后续跳伤出，但「该战法造成策略伤害」这件事依然成立 —— 庞统【密谋定蜀】整条战法只有
 *     恐慌 + 妖术诅咒，旧判定把它当「非策略战法」→ 宝物【筹算】静默失效（用户 2026-10 报障）。
 *     动摇（物理 DoT）不在其列，见 `STRATEGY_DOT_TYPES`。 */
function isStrategyClassSkill(skill: Skill): boolean {
  const walk = (outs: SkillOutput[]): boolean =>
    outs.some((o) => {
      if (o.kind === 'strategy_damage') return true;
      if (o.kind === 'inflict_status' && hasStrategyDotStatus(o.status)) return true;
      if (o.kind === 'chance_group') return walk(o.outputs);
      if (o.kind === 'random_pick') return walk(o.options.flat());
      if (o.kind === 'morale_branch') return walk(o.high) || walk(o.low);
      if (o.kind === 'conditional') return walk(o.outputs);
      if (o.kind === 'combo_tag') return walk(o.outputs);
      return false;
    });
  return walk(skill.output);
}

/** 宝物「逐胜」：「敌军存活单位中当前兵力最低」判定（按 source 视角取敌方队伍；平手取最低值后受击者亦算命中） */
function isLowestTroopsFoe(ctx: CombatContext, source: UnitState, target: UnitState): boolean {
  const foes = (source.side === 'my' ? ctx.enemyTeam : ctx.myTeam).filter((u) => u.alive);
  if (foes.length === 0) return false;
  return target.troops <= Math.min(...foes.map((u) => u.troops));
}

function boostedBaseRate(unit: UnitState, skillType: SkillType, baseRate: number, skill?: Skill): number {
  let rate = baseRate;
  /** 次数型发动率提升（定军山「下 1 次攻击类主动或追击战法发动率提升 100%」）本次是否命中 */
  const used: Extract<Status, { type: 'trigger_boost' }>[] = [];
  for (const s of unit.statuses) {
    if (s.type !== 'trigger_boost') continue;
    if (s.skillTypes && s.skillTypes.length > 0 && !s.skillTypes.includes(skillType)) continue;
    // 攻击类过滤（侵掠如火）：只对输出含物理伤害的战法生效
    if (s.attackSkillsOnly && (!skill || !isAttackClassSkill(skill))) continue;
    // 仅携带者主战法（甚陷不惧）
    if (s.mainSkillOnly && (!skill || skill.id !== unit.general.mainSkillId)) continue;
    // 仅「可造成攻击伤害或策略伤害的战法」（甚陷不惧）
    if (s.damageSkillsOnly && (!skill || !isDamageClassSkill(skill))) continue;
    // 仅「可造成策略伤害的战法」（宝物「筹算」）
    if (s.strategySkillsOnly && (!skill || !isStrategyClassSkill(skill))) continue;
    // 仅「需要准备的主动战法」（宝物「熟虑」）
    if (s.preparedOnly && (!skill || !('prepare' in skill) || skill.prepare !== true)) continue;
    // 仅**指定战法槽**（尽言直谏：随机 2/3 个主动战法 → 只有被抽中的那些战法吃发动率提升）
    if (s.skillIds && s.skillIds.length > 0 && (!skill || !s.skillIds.includes(skill.id))) continue;
    if (s.additive === false) rate *= 1 + s.rate;
    else rate += s.rate;
    if (s.charges != null) used.push(s);
  }
  // 次数型：本次生效即消耗 1 次（无论发动率判定成败，官方「下 1 次…发动率提升」消耗于该次尝试）
  for (const s of used) {
    s.charges = (s.charges ?? 1) - 1;
    if (s.charges <= 0) unit.statuses = unit.statuses.filter((x) => x !== s);
  }
  return rate;
}

/**
 * 发动率：数字原样；区间则每次用 intInclusive 抽整数百分再 /100。满级战法不走区间。
 */
function rollTriggerRate(rng: Rng, triggerRate: number | [number, number]): number {
  if (!Array.isArray(triggerRate)) return triggerRate;
  return rng.intInclusive(Math.round(triggerRate[0] * 100), Math.round(triggerRate[1] * 100)) / 100;
}

/**
 * CreateStatus.duration：数字原样。区间应在 inflictStatus 入口已掷成数字；若仍是元组则取下界兜底。
 */
function remainingFromDuration(duration: number | [number, number] | undefined): number {
  if (Array.isArray(duration)) return duration[0];
  return duration ?? 0;
}

/**
 * 保留 1 位小数（四舍五入）。
 * 用于**展示型 / 区间端点**数值：官方文案给的就是一位小数（浮动上限 150.0 / 142.6 / 128.8），
 * 与「1% 粒度八舍九入」的 `roundRate`（只用于最终伤害率 / 恢复率 / 增减伤率等 rate 字段）区分开。
 */
function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 策略伤害浮动某一档的展示文案：两端不等 → `80.0%~165.0%`；已收敛到一点 → `127.5%（固定）`。
 * 战报的状态行与伤害行共用同一口径，避免两处各写一套小数位。
 */
function fmtFluxStep(step: { low: number; high: number }): string {
  return step.low === step.high
    ? `${step.low.toFixed(1)}%（固定）`
    : `${step.low.toFixed(1)}%~${step.high.toFixed(1)}%`;
}

/**
 * 取策略伤害浮动在**当前回合**生效的那一档：`steps[回合-1]`，越界取末档。
 * 官方「每回合收敛 1/6、第六回合收敛至 115.0%」= 6 档表（包内 200296 逐档给出），故按回合号直接索引，
 * 不按「持有回合数」——同一场战斗里第 3 回合无论何时挂上都是同一档。
 */
function fluxStepAt(steps: Array<{ low: number; high: number }>, round: number): { low: number; high: number } {
  if (steps.length === 0) return { low: 100, high: 100 };
  const idx = Math.min(Math.max(round, 1), steps.length) - 1;
  return steps[idx];
}

/**
 * 策略伤害浮动（敛微穷极）：取携带者当前回合档位，抽出本次系数。
 * 直接策略伤害与谋略类 DoT（挂上时冻结）共用同一口径 —— 用户 2026-10-24 报障
 * 「刘徽会增幅策略伤害的伤害率，但黄盖的燃烧伤害率一直没变」，旧实现只给 strategy_damage 段用。
 */
function strategyFluxHit(
  ctx: CombatContext,
  unit: UnitState
): { low: number; high: number; factor: number } | undefined {
  const flux = getStatus(unit, 'strategy_flux');
  if (!flux || flux.type !== 'strategy_flux') return undefined;
  const step = fluxStepAt(flux.steps, ctx.currentRound);
  const factor = step.low + (step.high - step.low) * ctx.rng.next();
  return { low: step.low, high: step.high, factor: round1(factor) };
}

/** 指挥战法锁定目标：准备阶段锁定，后续回合/延迟结算用 */
export interface LockedCommand {
  skill: CommandSkill;
  casterId: string;
  targets: UnitState[];
  /** 知己知彼的易伤目标，与造成伤害的我军目标分开存储。 */
  enemyHurtTargets?: UnitState[];
  /** 久战熟谋每层的增伤在准备阶段按施法者当时的谋略结算。 */
  preparedDealStack?: CreateStatus;
  /**
   * roundRepeat 目标侧与战法 targetSide 不同时的预备判定目标（母仪浮梦：规避锁友军，减伤锁敌军）。
   * 缺省沿用 targets。
   */
  repeatTargets?: UnitState[];
  /** 二类指挥动态发动率当前值（未生效 +increment，生效重置为 base） */
  currentRate: number;
  /**
   * 一类指挥 delayedOutput：准备阶段按当时兵力/属性**预算**的伤害基值，到 atRound 打出。
   *
   * ⚠️ 口径变更（用户 2026-11-08 明确否决旧「延迟结算不吃战法增减伤状态」口径）：
   * `breakdown` 是**乘区 = 1 的基值**（base / main 都没有乘过增减伤），乘区在**打出那一刻**
   * 用当时 statuses 现算 —— 战报证据：曹操【大赏三军】【神兵天降】在准备阶段挂上，
   * 而【守城精兵】30% 减伤是第 3 回合才施加的，却也参与了该次白衣渡江结算
   * ⇒ 实时口径，与西乡武功 delayedOutput 实时路径（tests/xixiang_wugong.test.ts:179-182）一致。
   * 属性 / 兵力 / 伤害率仍按准备阶段快照冻结（effectiveStat + 持节镇西叠层顺序不变）。
   */
  storedDamage?: Array<{
    targetId: string;
    damageType: 'physical' | 'strategy';
    /** 已按施法者生效谋略缩放取整的伤害率（%），战报「伤害率」直接用这个值 */
    rate: number;
    /** 乘区 = 1 的三段基值：最终 = troopBase + round(base×mult) + round(main×mult) */
    breakdown: DamageBreakdown;
  }>;
}

export interface CombatContext {
  rng: Rng;
  myTeam: UnitState[];
  enemyTeam: UnitState[];
  events: BattleEvent[];
  /** 战法查找表：id → Skill */
  skills: Map<string, Skill>;
  /** 指挥战法锁定目标（一类预备/延迟结算 + 二类每回合判定共用） */
  lockedCommands: LockedCommand[];
  /** 常驻伤害前叠层 buff（持节镇西）：准备阶段对友军全体注册，友军每次造成/受到伤害前按层叠属性 */
  stackBuffs: StackBuffEffect[];
  /** 我军全体「普攻命中后」钩子（合纵连横）：准备阶段按锁定友军逐单位注册（可选，惰性初始化） */
  basicHitProcs?: BasicHitProcEffect[];
  /** 当前回合数（预备怯战/延迟结算判定用） */
  currentRound: number;
  /**
   * 防守方阵营（守备/以静制动 等「作为防守方」条件）：率土战斗无攻守之分，
   * 缺省 undefined = 无防守方（相关特性不生效）；野地遭遇战/驻守战可由调用方指定。
   */
  defenderSide?: 'my' | 'enemy';
  /**
   * 战法觉醒开关（可选）：列出 id 的战法按觉醒档（15 级）倍率结算。
   * 由 `BattleConfig.awakenedSkillIds` 透传；缺省 undefined = 全部按满级（零回归）。
   * 可选字段：单元测试直接构造 ctx 时可省略。
   */
  awakenedSkillIds?: string[];
  /** 轻骑兵「前 4 次攻击」已用次数计数器（key = 单位 id）；可选字段，单元测试可直接构造 ctx 省略 */
  lightCavalryAttacks?: Map<string, number>;
  /** 二类指挥行动叠层计数器（奋疾先登）：key `${casterId}:${skillId}` → 当前增伤层数。
   *  可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化 */
  actLayerCounters?: Map<string, number>;
  /** 一类指挥「主动主战法发动后叠层」计数器（乘间击隙）：key `${unitId}:${skillId}` → 已发动次数（0..maxStacks）。
   *  **独立于增伤状态**：增伤可能因与指挥增伤冲突而被判「取较高」不生效，但层照叠、满层照出伤
   *  （用户 2026-10-19 报障：旧实现拿增伤状态的 stacks 当计数器，冲突后永远为 0 → 整场不出伤）。
   *  可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化 */
  mainActiveCastCounters?: Map<string, number>;
  /** 层数型受伤减免计数器（百战无怯）：key `${casterId}:${skillId}` → 当前层数（0..maxStacks） */
  stacksReduceCounters?: Map<string, number>;
  /** 兵力阈值首次跨越去重（甚陷不惧）：key `${skillId}:${unitId}:${threshold}` */
  troopThresholdKeys?: Set<string>;
  /** 「每回合首次造成伤害」去重（以直报怨）：key `${回合}:${skillId}:${casterId}` */
  dealFirstKeys?: Set<string>;
  /** 宝物「归心」：我军全体主动战法发动次数计数（key `${unitId}:${sourceSkillId}`） */
  treasureActiveCounters?: Map<string, number>;
  /** 宝物「强固」：「每回合首次受伤减伤」已用标记（key `${回合}:${unitId}:${sourceSkillId}`） */
  firstHitReduceKeys?: Set<string>;
  /** 宝物「燮理」：DoT 每回合首次跳伤恢复去重（key `${回合}:${unitId}:${sourceSkillId}`） */
  dotTickHealKeys?: Set<string>;
  /** 宝物「谋断」：准备型（主）主动战法发动次数（key `${unitId}:${sourceSkillId}`） */
  treasurePrepareCounters?: Map<string, number>;
  /**
   * 「造成伤害后再受一次策略伤害」标记（翕处还张）：按持有者记录，命中其**下一次造成伤害**时结算并消耗。
   */
  dealPunishMarks?: Array<{ holderId: string; casterId: string; skillId: string; rate: number }>;
  /**
   * 「目标下次行动前结算」延迟队列（道行险阻）：目标行动开始前由施法者结算排入的 output。
   */
  pendingStrikes?: Array<{ targetId: string; casterId: string; skillId: string; output: SkillOutput[] }>;
  /**
   * 宝物「穿影」（1132 镂影）的延迟打击队列：携带者每造成 `every` 次攻击伤害入队一次，
   * 在该武将**下次行动开始前**对 `maxDistance` 距离内敌军单体打出一次 `rate%` 攻击（见 triggerTreasureStrikes）。
   */
  treasureStrikes?: Array<{ holderId: string; rate: number; maxDistance: number }>;
  /** 持续型急救计数器（皇裔流离）：战法级共享触发率与总生效次数（全队合计，每达到 N 次提升）。
   *  可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化 */
  firstAidCounters?: FirstAidCounter[];
  /**
   * 回合内子战法集合（光武中兴）：key `${casterId}:${skillId}` → { round, keys }。
   * `combo_tag` 记录已发动的子战法；回合变化即重置（`roundCombo.keys` 全部集齐后结算并清空）。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  roundComboKeys?: Map<string, { round: number; keys: Set<string> }>;
  /** 伤兵机制配置（可选）：缺省 = 机制关闭（单元测试直接构造 ctx 时不受影响）。
   *  runBattle 总是注入（默认 { deathRate: 5, woundedDecayRate: 14 }），引擎战斗默认启用。 */
  woundedMortality?: WoundedMortalityConfig;
  /** 受击触发「每单位每回合首次」（陷储立齐）：key = `${round}:${skillId}:${casterId}:${victimId}` */
  hurtOnceKeys?: Set<string>;
  /** 首次受击必触发已用标记（疮痍累身），键为 `skillId:casterId:victimId` */
  hurtFirstKeys?: Set<string>;
  /**
   * 「每受到 N 次伤害」累计计数（蛮王御众）：key `${victimId}:${skillId}` → 已受击次数（整场累计）。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  hurtEveryCounters?: Map<string, number>;
  /** 兵种一次性触发（虎豹骑冲锋只混乱一次） */
  troopOnce?: Set<string>;
  /** 受击 hook 重入保护：反击/引爆等二次 applyDamage 不再触发 onHurt（防盲侯循环） */
  resolvingHurtHooks?: boolean;
  /**
   * 延迟到指定回合开始的 output（当阳桥 / 正始之变）：发动时锁定目标存入，到点由
   * `triggerPendingRoundOutputs` 在回合开始（单位行动前）结算。可选字段：单元测试可省略。
   */
  pendingRoundOutputs?: PendingRoundOutput[];
  /**
   * 敌军伤害计数（正始之变）：key `${casterId}:${skillId}` → 已累计的「施法者对侧单位打出伤害」次数。
   * 可选字段：单元测试可省略，执行时惰性初始化。
   */
  enemyDamageCounters?: Map<string, number>;
  /**
   * 友军再次发动生效窗口（正始之变）：key `${casterId}:${skillId}` → 生效至第 N 回合（含）。
   * 缺省无窗口 = 赐剑长驱整场生效。可选字段：单元测试可省略。
   */
  skillRecastWindows?: Map<string, number>;
  /**
   * 首次伤害 / 首次普通攻击强制选靶标记（定军山）：按**受标单位**记录，下一次匹配时判定并消耗。
   * 可选字段：单元测试可省略，执行时惰性初始化。
   */
  positionSnipes?: Array<{ unitId: string; casterId: string; skillId: string; position: Position; chance: number }>;
  /**
   * 前 N 次伤害 / 控制抵挡（七擒七纵）：key `${casterId}:${skillId}` → { used, fired }。
   * 可选字段：单元测试可省略，执行时惰性初始化。
   */
  instanceGuards?: Map<string, { used: number; fired: boolean }>;
  /**
   * 单位累计造成伤害（实际扣兵）总计（七擒七纵「造成伤害累计最高的敌军单体」）：
   * key = 单位 id → 累计值。可选字段：单元测试可省略，执行时惰性初始化。
   */
  damageDealtTotals?: Map<string, number>;
  /** 受恢复 hook 重入保护：赏顺伐逆群体奶不再触发 onHeal */
  resolvingHealHooks?: boolean;
  /**
   * 二类指挥友军行动累计（七步释嫌）：key `${casterId}:${skillId}` → 已发动次数。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  allyActCounters?: Map<string, number>;
  /**
   * 被动「发动主动战法后」计数（九伐中原）：key `${casterId}:${skillId}` → 已发动次数（整场累计）。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  afterActiveCounters?: Map<string, number>;
  /**
   * 主动战法成功发动计数（发动率递减：威震河朔）：key `${casterId}:${skillId}` → 已发动次数（整场累计）。
   * 每次实际释放（含准备完成释放）后 +1，用于把基础发动率按 `triggerRateDecayPerCast` 递减。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  skillCastCounters?: Map<string, number>;
  /**
   * 「按造成伤害次数递增发动率」计数（霸王渡江）：key `${casterId}:${skillId}` → 已造成伤害次数
   * （上限取 `skill.chanceBoostPerDamage.maxStacks`）。可选字段：单元测试直接构造 ctx 时可省略，
   * 执行时惰性初始化。
   */
  skillDamageCounters?: Map<string, number>;
  /**
   * 「每试图发动 N 次主动或追击战法后」计数（兵者诡道）：key `${casterId}:${skillId}` → 已试图发动次数
   * （主动与追击共用，整场累计不重置，达到 every 的整数倍时触发一次）。可选字段：单元测试可省略，
   * 执行时惰性初始化。
   */
  skillAttemptCounters?: Map<string, number>;
  /**
   * 「友军首次试图发动主动战法时」待发标记（奇正之势）：发动时选定攻击最高友军登记，
   * 该友军下一次试图发动主动战法时消耗并由其结算 `output`。可选字段：单元测试可省略。
   */
  allyActiveMarks?: Array<{ unitId: string; casterId: string; skillId: string; output: SkillOutput[] }>;
  /**
   * 全队累计伤害计数（徽言龙凤）：key `${casterId}:${skillId}` → 该战法视角下「本侧已造成伤害次数」。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  teamDamageCounters?: Map<string, number>;
  /** 全队累计伤害门槛已激活标记（徽言龙凤）：键同 teamDamageCounters */
  teamThresholdActive?: Set<string>;
  /**
   * 二类指挥·友军监听试图发动主动（谋谟帷幄）：key `${round}:${skillId}:${casterId}:${actorId}` → 已判定，
   * 保证「其每回合首次试图发动主动战法时」对每个发动者只走一次。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  beforeActiveOnceKeys?: Set<string>;
  /**
   * 友军再次发动监听（赐剑长驱）：key `${round}:${skillId}:${casterId}:${actorId}` → 已判定，
   * 保证「友军每回合首次成功释放主动战法后」对每个发动者只判定一次。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  allyRecastOnceKeys?: Set<string>;
  /**
   * 玉玺伤害转移账本（僭号天子）：每侧至多一份（准备阶段注册）。`carried` = 本回合玉玺承担量累积，
   * 回合开始时结算给持有者并清零。可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  sealLedgers?: Array<{ skillId: string; casterId: string; carried: number }>;
  /** 正在结算玉玺结转（防止玉玺 → 持有者的伤害又被玉玺自己转移，形成自循环） */
  sealResolving?: boolean;
  /**
   * 攻心/士气降低计数器（心战为上）：key `${casterId}:${skillId}` → 已触发次数（整场累计，不随回合重置）。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  healOnDamageTriggers?: Map<string, number>;
  /**
   * 行动时分段 `once` 已执行标记（辞后定朝）：key `${skillId}:${casterId}:${段序号}`。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  onActSegmentFired?: Set<string>;
  /**
   * 【扬砂】层数计数器（伏波扬砂）：key `${casterId}:${skillId}` → { acc（未满阈值的累计百分点）, stacks（层数） }。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  stacksConsumeCounters?: Map<string, { acc: number; stacks: number }>;
  /**
   * 【避锐治气】受击增减伤净幅度累计计数器：key `${victimId}:${casterId}:${skillId}` → { acc }。
   * 每满 `threshold` 扣阈值并判定一次；可选字段，执行时惰性初始化。
   */
  takenMagnitudeCounters?: Map<string, { acc: number }>;
  /**
   * 受击触发整场次数上限（持玺兴兵）：key `${casterId}:${skillId}` → 已触发次数（整场累计，不随回合重置）。
   * 可选字段：单元测试直接构造 ctx 时可省略，执行时惰性初始化。
   */
  hurtTriggerCounters?: Map<string, number>;
  /**
   * 「上次行动阶段造成伤害的目标」记忆（持刀从武「友军大营上次行动阶段造成伤害的目标」）：
   * unitId → 该单位**上一次行动阶段**实际造成伤害的敌军 id（去重、按首次命中顺序）。
   * 由 `actUnit` 开始记账、`endUnitAct` 落账；可选字段，单元测试直接构造 ctx 时可省略。
   */
  lastActDamageTargets?: Map<string, string[]>;
  /** 当前正在行动的单位 id（行动阶段记账用；仅 actUnit 期间有值） */
  actingUnitId?: string;
  /** 当前行动阶段内已造成伤害的目标缓冲（endUnitAct 时落账到 lastActDamageTargets） */
  actDamageTargets?: string[];
  /**
   * 「自身造成伤害后追加打击」重入保护（京观垒冢）：追加打击自身造成的伤害不再回灌同一钩子（防递归）。
   */
  resolvingDealStrike?: boolean;
  /** 被动 afterActive「每回合首次」去重（藤甲突击）：key `${回合}:${skillId}:${unitId}` */
  afterActiveRoundKeys?: Set<string>;
  /** 「我军全体士气提升时」重入保护（佐命晋武）：监听段自身再挂士气时不回灌 */
  resolvingMoraleRaise?: boolean;
  /** 「特殊负面效果前」判定重入保护（审时定计）：判定段自身挂负面时不回灌 */
  resolvingSpecialDebuff?: boolean;
  /**
   * 「一类指挥预备/延迟判定」窗口（用户口径）：`triggerPreparedEffectOnAct`（roundRepeat 预备负面）与
   * `triggerDelayedOutputs`（一类指挥 delayedOutput/delayedOutputs 延迟结算）执行期间施加的状态，视为
   * 「一类指挥的预备控制/预备负面」——**抵御对它不生效**（审时定计 `debuffResist` 与七擒七纵
   * `instanceGuard` 控制分支都不掷判定、也不消耗 7 次计数）。
   * 反例（不在窗口内 → 照常可抵御）：一类指挥的即时段、它派生的后续触发（合纵连横普攻后围困）、
   * 二类指挥即时施加、主动 / 追击 / 被动来源。
   */
  resolvingPreparedCommand?: boolean;
  /** 「敌军每回合首次受到持续伤害」去重（衔命建功）：key `${回合}:${skillId}:${targetId}` */
  dotReceivedKeys?: Set<string>;
  /** 伤害分摊重入保护（言出必克 / 雅虑适时）：分摊出去的伤害不再被二次分摊 */
  resolvingDamageShare?: boolean;
  /** 天子诏令·本回合点名（每回合开始时写入，回合内有效） */
  decrees?: Array<{ round: number; skillId: string; casterId: string; targetId: string }>;
  /** 天子诏令·点名目标回合内受击计数：key `${round}:${skillId}:${targetId}` */
  decreeCounters?: Map<string, number>;
  /** 天子诏令·本侧单位本回合「首击强制选靶」已判定：key `${round}:${unitId}` */
  decreeConsumed?: Set<string>;
  /** 友军兵力阈值去重（鏖兵卫主）：key `${skillId}:${casterId}:${threshold}` */
  allyTroopThresholdKeys?: Set<string>;
  /** 一类指挥「每回合开始前几率判定」已触发（锦车持节）：key `${round}:${skillId}` */
  roundStartChanceFired?: Set<string>;
  /** 尽言直谏·窗口监视：本窗口被加持的**战法槽**（任一被加持战法发动 → 下回合数量升级为 3） */
  allySlotBoostWatch?: { skillId: string; casterId: string; slots: Array<{ unitId: string; skillId: string }> };
  /** 尽言直谏·本窗口内是否已有主动战法发动 */
  allySlotBoostFired?: boolean;
}

/** 持续型急救战法级计数器（皇裔流离/金匮要略）：一个战法一个实例，全队共享。
 *  - rate：当前触发率（%），初始为战法配置（如 50），全队总生效次数每达到 triggerUpEvery 次 +triggerUpIncrement
 *  - triggerCount：全队总生效次数（每成功触发一次恢复 +1） */
export interface FirstAidCounter {
  skillId: string;
  casterId: string;
  rate: number;
  triggerCount: number;
}

/** 常驻伤害前叠层效果（持节镇西）：持有者 + 战法配置，友军伤害前触发 */
export interface StackBuffEffect {
  skillId: string;
  casterId: string;
  config: NonNullable<CommandSkill['stackBuff']>;
}

/** 我军全体「普攻命中后」钩子（合纵连横）：准备阶段按锁定友军逐单位注册，该单位普攻命中后判定 */
export interface BasicHitProcEffect {
  skillId: string;
  /** 战法携带者（战报归因 / 状态归属） */
  casterId: string;
  /** 实际生效单位（被注册的我军友军） */
  unitId: string;
  rate: number;
  targetFactionNotSelf?: boolean;
  output: SkillOutput[];
}

/** 暴走/混乱目标池：所有存活单位（不分敌我，不含自己） */
function mixedPool(ctx: CombatContext, unit: UnitState): UnitState[] {
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  return [...allies, ...enemies].filter((t) => t.alive && t !== unit);
}

/**
 * 暴走目标池（用户 2026-10-18 二次口径）：被挂暴走的单位**一切需要选取目标**的效果
 * —— 主动 / 追击 / 被动 / 一类·二类指挥 / 治疗 / 增益 / 标记类 —— 都改从「敌我全体、不含自己」里选，
 * 而不是只从 fallback（通常是敌方）里选。fallback 只在该单位未被暴走时使用。
 */
function rampageAwarePool(ctx: CombatContext, unit: UnitState, fallback: UnitState[]): UnitState[] {
  return hasStatus(unit, 'rampage') ? mixedPool(ctx, unit) : fallback;
}

// ─── 指挥 / 被动管线 ───

/**
 * 指挥战法：准备阶段（战斗开始）触发一次
 *  - 一类（phase='prep'）：只释放一次。buff/状态照常施加；
 *    - roundRepeat 预备负面（战必/措手/白衣）：锁目标，条件满足时判定生效
 *    - delayedOutput（白衣）：按准备时兵力/属性**预先结算伤害**存入 storedDamage，到 atRound 回合直接打出
 *  - 二类（phase='round'）：不在此触发，由武将行动时判定
 */
export function triggerCommandSkills(ctx: CombatContext, unit: UnitState): void {
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const id of unit.general.commandSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'command') continue;
    if (!passesCasterPosition(skill, unit)) continue; // 站位条件（潜谋远计：仅前锋/中军生效）
    if (skill.battleStartOnce) {
      // 当敌制决：入库类型为二类指挥，但效果为战斗开始一次性（self 减伤），不参与每回合判定
      ctx.events.push({
        type: 'unit_act_start',
        unitId: unit.general.id,
        name: unit.general.name,
        position: unit.general.position,
        phase: 'command_skill',
      });
      executeSkillOutputs(ctx, unit, skill, [unit]);
      continue;
    }
    if (skill.phase === 'round') continue; // 二类指挥：行动时判定

    // 一类指挥：准备阶段释放一次
    ctx.events.push({
      type: 'unit_act_start',
      unitId: unit.general.id,
      name: unit.general.name,
      position: unit.general.position,
      phase: 'command_skill',
    });

    // 锁定目标：self → 施法者自己；targetSide='ally' → 友军群体；否则按 targetMode 选敌军
    // 预备负面（roundRepeat）可用 targetMode 覆盖（白衣怯战为 2 目标群体，与全体伤害分离）
    let targets: UnitState[];
    if (skill.targetMode === 'self') {
      targets = [unit];
    } else if (skill.targetSide === 'ally') {
      // 增益型指挥（金匮要略：我军全体减伤；大赏三军：我军群体造成伤害提高）
      // 尊重战法 targetMode（all=全体 / group=群体2目标 / random_single=随机单体），缺省按 group
      const allyMode = resolveCombatTargetMode(skill.targetMode, 'group');
      const pool = skill.excludeSelfTarget ? allies.filter(ally => ally !== unit) : allies;
      targets = skillTargets(ctx, unit, pool, skill.range, allyMode, skill.groupCount);
    } else if (skill.targetSide === 'enemy') {
      // 对敌指挥（白楼独舞：前 3 回合敌军群体减伤）：按 targetMode 选敌军
      const enemyMode = resolveCombatTargetMode(skill.targetMode, 'all');
      targets = filterCommandTargets(skillTargets(ctx, unit, enemies, skill.range, enemyMode, skill.groupCount), skill.type);
    } else {
      const lockMode = resolveCombatTargetMode(skill.roundRepeat?.targetMode ?? skill.targetMode, 'all');
      targets = filterCommandTargets(skillTargets(ctx, unit, enemies, skill.range, lockMode, skill.groupCount), skill.type);
    }
    if (targets.length === 0) continue;
    if (skill.teamTroopFilter && !teamPassesTroopFilter(
      unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam,
      skill.teamTroopFilter
    )) continue;
    // 阵营条件（合纵连横）：我军出战 3 将阵营两两不同，否则整次不生效
    if (skill.teamFactionDistinct && !teamFactionsDistinct(unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam)) continue;
    // 兵系条件（形兵之极）：我军出战 3 将兵系两两不同，否则整次不生效
    if (skill.teamTroopDistinct && !teamTroopsDistinct(unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam)) continue;
    // 基础攻击距离条件（计险远近）：我军出战 3 将基础攻击距离两两不同，否则整次不生效
    if (skill.teamAttackRangeDistinct && !teamAttackRangesDistinct(unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam)) continue;
    // 性别条件（美人计）：我军出战 3 将须全为指定性别，否则整次不生效
    if (skill.teamGenderFilter && !teamGendersMatch(unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam, skill.teamGenderFilter)) continue;
    const enemyHurtTargets = skill.enemyHurtGroupCount == null
      ? undefined
      : skillTargets(ctx, unit, enemies, skill.range, 'group', skill.enemyHurtGroupCount);
    ctx.events.push({
      type: 'skill_target',
      unitId: unit.general.id,
      skillId: skill.id,
      targetIds: (enemyHurtTargets ? targets.concat(enemyHurtTargets) : targets).map((t) => t.general.id),
    });
    ctx.events.push({
      type: 'skill_cast',
      unitId: unit.general.id,
      skillId: skill.id,
      skillName: skill.name,
    });

    // 白衣渡江 delayedOutput：按准备时兵力/属性预先结算伤害（无视规避）
    let storedDamage: LockedCommand['storedDamage'];
    if (skill.delayedOutput) {
      storedDamage = [];
      // 延迟结算目标：默认锁定目标；白衣为全体伤害，用 delayedOutput.targetMode 覆盖
      const mode = resolveCombatTargetMode(skill.delayedOutput.targetMode ?? skill.targetMode, 'all');
      const dmgTargets = skillTargets(ctx, unit, enemies, skill.range, mode);
      // 常驻伤害前叠层（持节镇西）：延迟结算战法在准备阶段对每个目标结算伤害前触发。
      // 2026-10-23 口径：谋略类 DoT（恐慌 / 燃烧 / 妖术 / 引燃）在施加那一刻就冻结伤害，
      // 属「预结算伤害段」⇒ 与 strategy_damage 同等判为 strategy（灵帝的恐慌因此叠谋略而非攻击）；
      // 分兵 / 攻城 / 属性类状态不结算伤害，不参与判定。
      const delayedType: 'physical' | 'strategy' = skill.delayedOutput.output.some(isStrategySettleOutput)
        ? 'strategy'
        : 'physical';
      // 各目标结算一次 → 触发一次「造成伤害前叠层」；全体 3 目标叠 3 层，群体 2 目标叠 2 层
      for (const t of dmgTargets) {
        if (!t.alive) continue;
        triggerStackBuff(ctx, unit, t, delayedType);
      }
      // 各目标伤害按结算时的生效属性（含刚叠的谋略增益层）预存
      for (const t of dmgTargets) {
        if (!t.alive) continue;
        const dmg = computeStoredDamage(ctx, unit, skill, t, skill.delayedOutput.output);
        if (dmg) storedDamage.push({ targetId: t.general.id, ...dmg });
      }
    }

    // delayedOutputs（匠心不竭：R1/R3/R5 分段施加恐慌 / 燃烧 / 妖术）：
    // 准备阶段结算延迟效果**前**先叠一次层（用户 2026-10-23 口径：叠层点扩到「准备阶段结算延迟效果前」）。
    // 只按最早一条条目（atRound 最小）的目标池叠 —— 与 delayedOutput「一次结算 = 一次叠层」同量级；
    // 三条目 × 3 目标会把 maxStacks 直接打满，收益高于吕蒙（3 层）。
    if (skill.delayedOutputs && skill.delayedOutputs.length > 0) {
      const firstEntry = [...skill.delayedOutputs].sort((a, b) => a.atRound - b.atRound)[0];
      stackBeforeDelayedStrategy(ctx, unit, skill, firstEntry.output, targets);
    }

    // roundRepeat 目标侧与战法不同时（母仪浮梦：友军规避 + 敌军减伤）另锁一套预备判定目标
    let repeatTargets: UnitState[] | undefined;
    const rrSide = skill.roundRepeat?.targetSide;
    const skillSide = skill.targetSide ?? 'enemy';
    if (rrSide && rrSide !== skillSide) {
      const rrMode = resolveCombatTargetMode(skill.roundRepeat!.targetMode, 'all');
      const rrPool = rrSide === 'ally' ? allies : enemies;
      repeatTargets = skillTargets(ctx, unit, rrPool, skill.range, rrMode);
    }

    ctx.lockedCommands.push({
      skill,
      casterId: unit.general.id,
      targets,
      enemyHurtTargets,
      preparedDealStack: skill.id === 'jiuzhan_shumou' && skill.allyDealStack && !Array.isArray(skill.allyDealStack)
        ? scaleDirectStatus(skill.allyDealStack.status, unit)
        : undefined,
      repeatTargets,
      currentRate: 1,
      storedDamage,
    });

    // 常驻伤害前叠层（持节镇西）：准备阶段对持有者友军全体注册，友军伤害前按层叠属性
    if (skill.stackBuff) {
      ctx.stackBuffs.push({ skillId: skill.id, casterId: unit.general.id, config: skill.stackBuff });
    }

    // 准备阶段只挂有初始层数的效果，零层战法由锁定目标的首次匹配伤害触发。
    if (skill.allyDealStack) {
      const stacks = Array.isArray(skill.allyDealStack) ? skill.allyDealStack : [skill.allyDealStack];
      for (const t of targets) {
        if (!t.alive) continue;
        for (const cfg of stacks) {
          // `initialLayers: 0`（知己知彼，用户 2026-10-30 口径「初始应该是没有层数的」）：
          // 准备阶段**不挂任何状态**——既不白给 1 层 8%，也不让这条轨白白参与同类型增伤冲突。
          // 首层改由 `triggerAllyDealStack` 在首次匹配伤害判定命中时施加（载体由 `ctx.lockedCommands` 反查）。
          if ((cfg.initialLayers ?? 1) === 0) continue;
          // 注：`endRound` / `requireMoraleBelow` 只在**触发时**过滤（窗口内首次造成伤害才叠层），
          // 准备阶段仍挂"跟踪状态"——否则士气后续降回门槛内时无状态可回溯、整段失效。
          // `initialStatus`（缺省 = status）：跟踪状态本身不该有效果时用（悬权而动挂 amount 0）。
          inflictStatus(ctx, t, scaleDirectStatus(cfg.initialStatus ?? cfg.status, unit), skill.type, skill.id, unit.general.id);
        }
      }
    }

    // 我军全体「普攻命中后」钩子（合纵连横）：准备阶段按锁定友军逐单位注册
    if (skill.basicHitProc) {
      ctx.basicHitProcs ??= [];
      for (const t of targets) {
        if (!t.alive) continue;
        if (ctx.basicHitProcs.some((e) => e.skillId === skill.id && e.unitId === t.general.id)) continue;
        ctx.basicHitProcs.push({
          skillId: skill.id,
          casterId: unit.general.id,
          unitId: t.general.id,
          rate: skill.basicHitProc.rate,
          targetFactionNotSelf: skill.basicHitProc.targetFactionNotSelf,
          output: skill.basicHitProc.output,
        });
      }
    }

    // 玉玺账本（僭号天子）：准备阶段注册；之后我军受击按比例转入，回合开始时结转给持有者
    if (skill.sealTransfer) {
      ctx.sealLedgers ??= [];
      if (!ctx.sealLedgers.some((l) => l.skillId === skill.id && l.casterId === unit.general.id)) {
        ctx.sealLedgers.push({ skillId: skill.id, casterId: unit.general.id, carried: 0 });
      }
    }

    // 准备阶段一次性效果（其疾如风前3回合速度+41）：无条件施加，不参与 roundRepeat 每回合判定
    if (skill.initialOutput) {
      executeSkillOutputs(ctx, unit, skill, targets, skill.initialOutput);
    }

    // 普通一类指挥（无 roundRepeat/delayedOutput/delayedOutputs/onHurt）：直接执行一次（先驱/避其锋芒/共饮）
    // onHurt 战法准备阶段只登记，output 留到受击时结算（盲侯反击 / 缓师 debuff）
    // onAttrChange 战法准备阶段只登记，output 留到属性升降前结算（举贤决机）
    // settleOnFirstRound（虎豹督军/谋议宏图）：准备阶段只释放+锁目标，output 留到第 1 回合开始时结算
    // sealTransfer（僭号天子）：准备阶段只登记玉玺，output 留到受击承担时结算
    if (
      !skill.roundRepeat &&
      !skill.delayedOutput &&
      !skill.delayedOutputs &&
      !skill.onHurt &&
      !skill.onAttrChange &&
      !skill.strategyAdjacentBonus &&
      !skill.sealTransfer &&
      !skill.settleOnFirstRound &&
      !skill.healOnDamage &&
      !skill.avoidOnConsume
    ) {
      if (skill.castChance == null || rollCastChance(ctx, unit, skill, skill.castChance)) {
        executeSkillOutputs(ctx, unit, skill, targets);
      }
    }
  }
}

/**
 * 预备负面效果判定（战必断金/措手不及/白衣渡江前2回合怯战）：
 * 当锁定目标武将行动时判定，命中该目标则按概率生效
 */
export function triggerPreparedEffectOnAct(ctx: CombatContext, unit: UnitState): void {
  const locked = ctx.lockedCommands.filter((l) => l.skill.roundRepeat && l.skill.phase === 'prep');
  for (const l of locked) {
    const { skill, casterId } = l;
    const rr = skill.roundRepeat!;
    if (ctx.currentRound < rr.startRound || ctx.currentRound > rr.endRound) continue;
    const repeatPool = l.repeatTargets ?? l.targets;
    if (!repeatPool.includes(unit)) continue; // 只作用于当前行动的预备判定目标
    if (rr.onlyPositions && !rr.onlyPositions.includes(unit.general.position)) continue; // 站位过滤（美人计 中军）
    if (!unit.alive) continue;
    // 士气修正：预备负面生效几率（战必断金 90% 等）按施法者士气乘算；
    // 每回合几率递增（鸟云山兵 +10%/回合）先加算再走士气
    const caster = castUnit(ctx, casterId);
    const morale = caster ? effectiveMorale(caster) : 100;
    const baseRate = Math.min(1, rr.rate + (rr.rateIncrementPerRound ?? 0) * (ctx.currentRound - rr.startRound));
    const rate = moraleTriggerRate(morale, baseRate);
    ctx.events.push({
      type: 'unit_act_start',
      unitId: casterId,
      name: casterName(ctx, casterId),
      position: '中军',
      phase: 'command_skill',
    });
    // 逐段独立判定（鸟云山兵「两个效果独立判断」）：每段各掷一次、命中段单独结算
    if (rr.independentRolls) {
      for (const out of skill.output) {
        const hit = ctx.rng.chance(rate);
        ctx.events.push({
          type: 'skill_trigger',
          unitId: casterId,
          targetId: unit.general.id,
          skillId: skill.id,
          skillName: skill.name,
          success: hit,
          rate: Math.round(rate * 100),
          baseRate: Math.round(baseRate * 100),
          morale,
        });
        if (hit) runAsPreparedCommand(ctx, () => executeSkillOutputs(ctx, caster ?? unit, skill, [unit], [out]));
      }
      continue;
    }
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: casterId,
      targetId: unit.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(baseRate * 100),
      morale,
    });
    if (!success) continue;
    runAsPreparedCommand(ctx, () => executeSkillOutputs(ctx, caster ?? unit, skill, [unit]));
  }
}

/**
 * 属性升降「之前」判定（举贤决机）：`inflictStatus` 内、属性状态成功施加**之前**（冲突判定之前）触发。
 * 逐条规则命中「侧别 + 升降方向」时，由存活施法者按 rate（一类指挥生效几率 → 走士气）判定，
 * 命中则对**被施加者**结算该条 output；每次判定发 `skill_trigger`（targetId = 被施加者）。
 */
export function triggerOnAttrChange(
  ctx: CombatContext,
  target: UnitState,
  sign: 'up' | 'down'
): void {
  const rulesOf = (s: Skill): NonNullable<CommandSkill['onAttrChange']> | undefined =>
    s.type === 'command' ? s.onAttrChange : undefined;
  for (const l of [...ctx.lockedCommands]) {
    const rules = rulesOf(l.skill);
    if (!rules || rules.length === 0) continue;
    const caster = ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === l.casterId);
    if (!caster) continue;
    if (!caster.alive && !l.skill.retainAfterDeath) continue;
    const victimSide = caster.side === target.side ? 'ally' : 'enemy';
    for (const rule of rules) {
      if (rule.victim !== victimSide || rule.sign !== sign) continue;
      const morale = effectiveMorale(caster);
      const rate = moraleTriggerRate(morale, rule.rate);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        skillId: l.skill.id,
        skillName: l.skill.name,
        targetId: target.general.id,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(rule.rate * 100),
        morale,
      });
      if (!success) continue;
      executeSkillOutputs(ctx, caster, l.skill, [target], rule.output);
      if (!caster.alive) break;
    }
  }
}

/**
 * 全队累计伤害门槛（徽言龙凤）：本侧单位每造成 1 次伤害（实际扣兵 > 0）计数 +1，
 * 达到 `count` 时**激活**该战法 —— 立即对锁定目标结算激活段 output，并允许其 roundStartRepeat 开始执行。
 * 计数与激活标记按「战法 × 施法者」记（ctx.teamDamageCounters / ctx.teamThresholdActive）。
 */
function noteTeamDamage(ctx: CombatContext, source: UnitState): void {
  for (const l of [...ctx.lockedCommands]) {
    const cfg = l.skill.type === 'command' ? l.skill.teamDamageThreshold : undefined;
    if (!cfg) continue;
    const caster = castUnit(ctx, l.casterId);
    if (!caster || caster.side !== source.side) continue;
    // 「友军全体共计造成」不含施法者自身：自身打出的伤害不计入门槛（用户 2026-11-06 口径）。
    if (source.general.id === caster.general.id) continue;
    const key = `${l.casterId}:${l.skill.id}`;
    if (ctx.teamThresholdActive?.has(key)) continue;
    ctx.teamDamageCounters ??= new Map();
    const n = (ctx.teamDamageCounters.get(key) ?? 0) + 1;
    ctx.teamDamageCounters.set(key, n);
    if (n < cfg.count) continue;
    ctx.teamThresholdActive ??= new Set();
    ctx.teamThresholdActive.add(key);
    if (!caster.alive && !l.skill.retainAfterDeath) continue;
    const targets = l.targets.filter((t) => t.alive);
    if (targets.length > 0) executeSkillOutputs(ctx, caster, l.skill, targets, cfg.output);
  }
}

/**
 * 其徐如林：**本侧**单位造成策略伤害生效后，对目标**同侧相邻**单位额外造成一次策略伤害
 * （伤害率 = 原伤害率 × 当前比例；比例 = baseRate + perRound × (当前回合 - 1)，可叠至战斗结束）。
 *  - 光环注册于 `ctx.lockedCommands`（一类指挥）；仅覆盖与施法者**同侧**的伤害来源，施法者阵亡即失效。
 *  - 额外伤害由**原伤害的造成者**结算（沿用其攻击/兵力/增减伤口径），战报 skillId / skillName 记为其徐如林。
 *  - 统计归属光环施法者：友军打出时写 `creditToId`（司马懿的【其徐如林】栏），施法者自己打出则沿用 sourceId。
 *  - 直接构造 damage 事件（不经 strategy_damage 输出分支）→ 不会递归触发本光环。
 */
function triggerStrategyAdjacentBonus(
  ctx: CombatContext,
  source: UnitState,
  target: UnitState,
  originalRate: number
): void {
  const auras = ctx.lockedCommands.filter(
    (l): l is LockedCommand & { skill: CommandSkill } =>
      l.skill.type === 'command' && !!l.skill.strategyAdjacentBonus
  );
  if (auras.length === 0) return;
  const team = target.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  // 诛杀在中军阵亡后连通前锋和大营。击杀中军的这一击仍可溅射两侧。
  const middleDown = team.some(u => u.general.position === '中军' && !u.alive);
  const adjacents = middleDown
    ? team.filter(u => u.alive && u.general.id !== target.general.id)
    : adjacentUnits(target, team);
  if (adjacents.length === 0) return;
  for (const l of auras) {
    const cfg = l.skill.strategyAdjacentBonus!;
    const owner = castUnit(ctx, l.casterId);
    if (!owner) continue;
    if (!owner.alive && !l.skill.retainAfterDeath) continue;
    if (owner.side !== source.side) continue; // 只覆盖「我军全体施加的策略伤害」
    const scaleWith = (v: number, g?: number): number =>
      cfg.strategyScaled && g !== undefined
        ? roundRate(scaledValue(v, g, effectiveStat(owner, 'strategy')))
        : v;
    const ratioPct =
      scaleWith(cfg.baseRate, cfg.growthRate) +
      scaleWith(cfg.perRound, cfg.perRoundGrowthRate ?? cfg.growthRate) *
        Math.max(0, ctx.currentRound - 1);
    const rate = (originalRate * ratioPct) / 100;
    for (const raw of adjacents) {
      if (!raw.alive) continue;
      // 指挥免疫（象兵野性 / 藤甲突击）：其徐如林〈诛杀〉相邻溅射同样是指挥战法效果 → 对免疫目标不产生伤害
      if (isCommandImmuneTarget(ctx, raw, l.skill.type, owner)) {
        reportCommandImmune(ctx, raw, l.skill);
        continue;
      }
      triggerStackBuff(ctx, source, raw, 'strategy');
      const hit: DamageHitContext = { damageSource: 'skill', damageType: 'strategy', skillType: l.skill.type, adjacentStrike: true };
      const { causedMult, takenMult } = damageBoosts(ctx, source, raw, hit);
      // 受击减伤（健卒不殆 / 分险 thisHitReduce）：并进同一求和池（加算），不另开乘区
      const pre = triggerBeforeDamageHooks(ctx, raw, source, hit);
      if (pre.evasionBlocked) continue;
      const reduce = sumReduce(ctx, raw, hit, source) + troopCounterReduceOf(source, raw, 'strategy') + pre.reduce;
      const { damage, breakdown } = calcDamage(
        {
          damageType: 'strategy',
          rate,
          attackerAttack: source.general.attack,
          attackerStrategy: effectiveStat(source, 'strategy'),
          attackerTroops: source.troops,
          targetDefense: raw.general.defense,
          targetStrategy: raw.general.strategy,
          mult: buffMult(causedMult, takenMult, reduce),
        },
        ctx.rng
      );
      const capped = applyTroopCap(damage, raw.troops);
      const mods = collectDamageModifiers(ctx, source, raw, true, hit);
      ctx.events.push({
        type: 'damage',
        sourceId: source.general.id,
        targetId: raw.general.id,
        skillId: l.skill.id,
        skillName: l.skill.name,
        damageType: 'strategy',
        damage: capped,
        breakdown,
        modifiers: mods,
        creditToId: source.general.id === owner.general.id ? undefined : owner.general.id,
        // 诛杀（包内机制码 546 株杀 = 其徐如林 的「相邻跳伤」）：详情战报在这笔伤害旁标〈诛杀〉，
        // 才看得出哪部分是跳伤、哪部分是别的战法打出来的策略伤害（用户 2026-10-23 口径）。
        subSkill: '诛杀',
      });
      applyDamage(ctx, raw, capped, source, 'strategy', 'skill', mods, hit);
    }
  }
}

/** 一类指挥延迟结算：到 atRound 回合自动结算。
 *  ① `delayedOutput`（单次、伤害预存）：白衣渡江第 3 回合打出预先结算的伤害。
 *     战报口径（官方）：「【施法者】【战法】的效果使【目标】损失了X兵力(剩余)」+ 「【目标】的来自【施法者】【战法】的策略攻击伤害效果消失了」
 *  ② `delayedOutputs`（多次、不预存）：匠心不竭第 1/3/5 回合分别对锁定目标施加恐慌 / 燃烧 / 妖术。 */
/**
 * 「预结算策略伤害」的输出段（持节镇西叠层判定口径，用户 2026-10-23 口径）：
 * - `strategy_damage`：直接结算策略伤害；
 * - `inflict_status` 且状态为谋略类 DoT / 引燃（panic / burning / sorcery / curse / ignite）：
 *   在**施加那一刻**就把每次跳伤冻结（`computeDotTickDamage`），伤害已经算完 ⇒ 等同于一次策略伤害结算。
 *   灵帝的恐慌正是这种「预结算伤害段」。
 *
 * ⚠️ 分兵 / 攻城 / 属性类状态**不**属此列：它们只施加状态、不结算伤害，不产生叠层段
 *   （帝临回光的 split / siege / range_buff 因此不参与判定，不存在「物理段叠攻击层」）。
 * DoT 集合与宝物「筹算」/ 未雨绸缪共用 `hasStrategyDotStatus`（`STRATEGY_DOT_TYPES` 单一真源）。
 */
function isStrategySettleOutput(out: SkillOutput): boolean {
  if (out.kind === 'strategy_damage') return true;
  if (out.kind !== 'inflict_status') return false;
  return hasStrategyDotStatus(out.status);
}

/**
 * 延迟结算**前**先叠层（持节镇西）：预结算口径要求叠层发生在伤害冻结之前，
 * 与 `delayedOutput`「先全员叠层、再逐目标预存」同一时序（`triggerCommandSkills` 的 delayedOutput 分支）。
 * 目标池按**段级** `targetSide` / `targetMode` 解析 —— 谋略 DoT 常带 `targetSide:'enemy'`，
 * 与战法整体目标（帝临回光为 self）不同，不能直接用锁定目标。
 */
function stackBeforeDelayedStrategy(
  ctx: CombatContext,
  caster: UnitState,
  skill: Skill,
  outputs: SkillOutput[],
  locked: UnitState[],
): void {
  for (const out of outputs) {
    if (!isStrategySettleOutput(out)) continue;
    let pool: UnitState[];
    if (out.kind === 'strategy_damage') {
      pool = locked;
    } else if (out.kind === 'inflict_status') {
      // 段级 targetSide 缺省 = 沿用战法整体锁定目标（与 executeSkillOutputs 的默认段一致）；
      // 只有带 targetSide 的段（帝临回光 targetMode:self、恐慌段 targetSide:enemy）才重选目标池。
      if (!out.targetSide) {
        pool = locked;
      } else {
        const enemyPool = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
        const allyPool = caster.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
        const base = out.targetSide === 'enemy' ? enemyPool : out.targetSide === 'ally' ? allyPool : [caster];
        const mode = resolveCombatTargetMode(out.targetMode, 'random_single');
        pool = skillTargets(
          ctx,
          caster,
          base.filter((u) => u.alive),
          skill.range,
          mode,
          out.groupCount,
        );
      }
    } else {
      continue;
    }
    for (const t of pool) {
      if (!t.alive) continue;
      triggerStackBuff(ctx, caster, t, 'strategy');
    }
  }
}

export function triggerDelayedOutputs(ctx: CombatContext, round: number): void {
  for (const l of ctx.lockedCommands) {
    const { skill } = l;
    if (skill.phase !== 'prep') continue;
    if (!skill.delayedOutput && !skill.delayedOutputs) continue;
    // 一类指挥施法者阵亡后效果仍存在（retainAfterDeath）或施法者存活
    const caster = ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === l.casterId);
    if (caster && !caster.alive && !skill.retainAfterDeath) continue;

    if (skill.delayedOutput && round === skill.delayedOutput.atRound) {
      if (l.storedDamage && l.storedDamage.length > 0) {
        // 用准备阶段冻结的基值打出，但**乘区在打出这一刻现算**（用户 2026-11-08 口径）。
        // 战报证据：曹操【大赏三军】【神兵天降】在准备阶段挂上，而【守城精兵】30% 减伤是第 3 回合
        // 才施加的，却也参与了该次白衣渡江结算 ⇒ 增减伤必须是实时口径，与西乡武功 delayedOutput
        // 实时路径（tests/xixiang_wugong.test.ts:179-182）一致。属性 / 兵力 / 伤害率仍按准备阶段冻结。
        // 注：持节镇西叠层已在准备阶段结算时触发一次（白衣=友军策略伤害），此处不重复叠层
        for (const d of l.storedDamage) {
          const target = ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === d.targetId);
          if (!target || !target.alive) continue;
          // 指挥免疫（象兵野性 / 藤甲突击）：一类指挥预存的伤害同样不生效 —— 可以选中、不打伤害，
          // 只留「效果消失」那一行（用户 2026-10-27 口径：凡是指挥类型的效果都对免疫目标无效）。
          const immune = isCommandImmuneTarget(ctx, target, skill.type, caster);
          const hit: DamageHitContext = { damageSource: 'skill', damageType: d.damageType, skillType: skill.type };
          // 受击减伤（健卒不殆 / 分险 thisHitReduce）：与实时增减伤同一求和池（加算）。
          // 指挥免疫目标整段不结算，不判钩子（避免白消耗次数/层数）。
          const pre = immune
            ? { reduce: 0, evasionBlocked: false }
            : triggerBeforeDamageHooks(ctx, target, caster, hit);
          // 施法者阵亡且非 retainAfterDeath 时上面已 continue；retainAfterDeath 的施法者仍可解析
          // （其增伤状态随之失效，等价乘区 1）。真的找不到施法者时退化为乘区 1、不写归因。
          let mult = 1;
          let mods: DamageModifiers | undefined;
          if (caster) {
            const { causedMult, takenMult } = damageBoosts(ctx, caster, target, hit);
            const reduce = sumReduce(ctx, target, hit, caster) + troopCounterReduceOf(caster, target) + pre.reduce;
            mult = buffMult(causedMult, takenMult, reduce);
            mods = collectDamageModifiers(ctx, caster, target, true, hit);
          }
          // 基段（base / main）乘乘区取整；troopBase 是兵力段，不吃增减伤
          const breakdown: DamageBreakdown = {
            troopBase: d.breakdown.troopBase,
            base: Math.round(d.breakdown.base * mult),
            main: Math.round(d.breakdown.main * mult),
          };
          const damage = breakdown.troopBase + breakdown.base + breakdown.main;
          if (immune) {
            reportCommandImmune(ctx, target, skill);
          } else if (!pre.evasionBlocked) {
            const actual = Math.min(Math.max(0, damage), target.troops);
            ctx.events.push({
              type: 'damage',
              sourceId: l.casterId,
              targetId: target.general.id,
              skillId: skill.id,
              skillName: skill.name,
              damageType: d.damageType,
              damage,
              breakdown,
              // 伤害率在准备阶段已冻结（含谋略缩放取整），物理段的基础系数随机也已进 breakdown.base
              damageRate: d.rate,
              modifiers: mods,
              delayedEffect: true,
              afterTroops: target.troops - actual,
            });
          }
          ctx.events.push({
            type: 'stored_effect_expired',
            unitId: target.general.id,
            sourceId: l.casterId,
            skillId: skill.id,
            skillName: skill.name,
            damageType: d.damageType,
          });
          // 传 mods：避锐 / 每回合首次减伤的消耗与归因必须和这次结算一致（否则 applyDamage 会二次乘算）
          if (!immune && !pre.evasionBlocked) applyDamage(ctx, target, damage, caster, d.damageType, 'skill', mods, hit);
        }
      } else if (caster) {
        // 非伤害类延迟输出（令明负榇：第 4 回合起进入分兵状态）→ 对锁定目标执行 output
        const aliveTargets = l.targets.filter((t) => t.alive);
        if (aliveTargets.length > 0) {
          // 谋略 DoT 在施加那一刻冻结伤害 ⇒ 叠层必须早于 executeSkillOutputs（帝临回光 R3 恐慌）
          stackBeforeDelayedStrategy(ctx, caster, skill, skill.delayedOutput!.output, aliveTargets);
          runAsPreparedCommand(ctx, () => executeSkillOutputs(ctx, caster, skill, aliveTargets, skill.delayedOutput!.output));
        }
      }
    }

    // 多次分段延迟施加（匠心不竭：第 1 回合恐慌 / 第 3 回合燃烧 / 第 5 回合妖术）
    if (skill.delayedOutputs && caster) {
      for (const entry of skill.delayedOutputs) {
        if (entry.atRound !== round) continue;
        const aliveTargets = l.targets.filter((t) => t.alive);
        if (aliveTargets.length > 0) {
          // 施加前叠层（匠心不竭 R1/R3/R5）：恐慌 / 燃烧 / 妖术同属「挂上即结算伤害」⇒ 本次挂载即吃层
          stackBeforeDelayedStrategy(ctx, caster, skill, entry.output, aliveTargets);
          runAsPreparedCommand(ctx, () => executeSkillOutputs(ctx, caster, skill, aliveTargets, entry.output));
        }
      }
    }
  }
}

/**
 * 延迟到指定回合开始的 output（当阳桥「使敌军群体 1 回合后陷入犹豫、2 回合后陷入怯战」；
 * 正始之变「敌军全体累计造成 15 次伤害后，下回合自身发动」）：到 `atRound` 的**回合开始**
 * （单位行动前）对尚存活的锁定目标结算；`targetIds` 为空则按登记的目标口径重选。
 */
export function triggerPendingRoundOutputs(ctx: CombatContext, round: number): void {
  const due = ctx.pendingRoundOutputs?.filter((p) => p.atRound === round) ?? [];
  if (due.length === 0) return;
  ctx.pendingRoundOutputs = ctx.pendingRoundOutputs!.filter((p) => p.atRound !== round);
  for (const p of due) {
    const caster = castUnit(ctx, p.casterId);
    const skill = resolveSkill(ctx, p.skillId);
    if (!caster || !caster.alive || !skill) continue;
    const all = ctx.myTeam.concat(ctx.enemyTeam);
    let targets: UnitState[];
    if (p.targetIds.length > 0) {
      targets = all.filter((u) => u.alive && p.targetIds.includes(u.general.id));
    } else {
      const side = p.targetSide ?? 'enemy';
      const source = (side === 'ally' ? all.filter((u) => u.side === caster.side) : all.filter((u) => u.side !== caster.side)).filter((u) => u.alive);
      const mode = p.targetMode ?? 'group';
      targets = mode === 'all' ? source : skillTargets(ctx, caster, source, skill.range, mode, p.groupCount ?? 2);
    }
    if (targets.length === 0) continue;
    executeSkillOutputs(ctx, caster, skill, targets, p.output);
  }
}

/**
 * 延迟回合 output 的登记（`BaseSkill.delayedRoundOutputs`）：最外层发动时按各段口径**锁定目标**
 * （用户 2026-09-21 口径：施法时按距离锁定，阵亡跳过），存入 `ctx.pendingRoundOutputs`。
 */
function scheduleDelayedRoundOutputs(ctx: CombatContext, caster: UnitState, skill: Skill): void {
  const entries = 'delayedRoundOutputs' in skill ? skill.delayedRoundOutputs : undefined;
  if (!entries || entries.length === 0) return;
  const allies = caster.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const enemies = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  ctx.pendingRoundOutputs ??= [];
  for (const e of entries) {
    const source = (e.targetSide === 'ally' ? allies : enemies).filter((u) => u.alive);
    if (source.length === 0) continue;
    const mode = e.targetMode ?? 'group';
    const targets =
      mode === 'all' ? source : skillTargets(ctx, caster, source, skill.range, mode, e.groupCount ?? 2);
    if (targets.length === 0) continue;
    ctx.pendingRoundOutputs.push({
      atRound: ctx.currentRound + e.afterRounds,
      casterId: caster.general.id,
      skillId: skill.id,
      targetIds: targets.map((t) => t.general.id),
      output: e.output,
    });
  }
}

/**
 * 首次伤害 / 首次普通攻击强制选靶（定军山）：受标单位下一次「主动战法伤害段」或「普通攻击」时，
 * 由标记施法者按 `chance`（走士气修正）判定——命中则改为选中指定站位的存活敌军（区别于 skillTargets，
 * 不按距离）；判定后标记消耗（无论成败）。无可选目标（该站位阵亡）时标记照常消耗、不改选靶。
 */
function consumePositionSnipe(
  ctx: CombatContext,
  unit: UnitState,
  kind: 'damage' | 'basic'
): UnitState | undefined {
  void kind;
  const snipes = ctx.positionSnipes?.filter((s) => s.unitId === unit.general.id) ?? [];
  if (snipes.length === 0) return undefined;
  ctx.positionSnipes = ctx.positionSnipes!.filter((s) => s.unitId !== unit.general.id);
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const s of snipes) {
    const caster = castUnit(ctx, s.casterId);
    const skill = resolveSkill(ctx, s.skillId);
    if (!caster || !caster.alive || !skill) continue;
    const rate = moraleTriggerRate(effectiveMorale(unit), s.chance);
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: unit.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(s.chance * 100),
      morale: effectiveMorale(unit),
    });
    if (!success) continue;
    const target = enemies.find((e) => e.alive && e.general.position === s.position);
    return target;
  }
  return undefined;
}

/** 二类指挥（奇兵拒北）：武将行动时判定。动态发动率：未生效+increment，生效重置为 base。施法者兵力为 0 后无法生效 */
export function triggerRoundCommandOnAct(ctx: CombatContext, unit: UnitState): void {  if (!unit.alive) return; // 二类指挥看实时数据，施法者兵力为 0 后无法生效
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const id of unit.general.commandSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'command' || skill.phase !== 'round') continue;
    if (skill.roundTrigger !== 'on_act') continue;
    if (skill.battleStartOnce) continue; // 战斗开始一次性（当敌制决），不参与每回合判定
    // 每 N 回合判定一次（难知如阴「每2回合」）：1 起算，第 1/3/5...回合生效
    if (skill.everyNRounds && ctx.currentRound % skill.everyNRounds !== 1) continue;
    // 只在列出的回合自身行动时判定（抚民励德「第 2、4、6 回合」）
    if (skill.actRounds && !skill.actRounds.includes(ctx.currentRound)) continue;

    // 行动叠层（奋疾先登）：行动时稳定叠层（无发动率判定、不锁目标），满层触发攻击
    if (skill.actLayer) {
      ctx.events.push({
        type: 'unit_act_start',
        unitId: unit.general.id,
        name: unit.general.name,
        position: unit.general.position,
        phase: 'command_skill',
      });
      executeActLayer(ctx, unit, skill);
      continue;
    }

    // 友军主动战法增益（尽言直谏）：行动时随机为 N 名其他友军加持（持续到其行动结束，无需锁定目标）
    if (skill.allySlotBoost) {
      ctx.events.push({
        type: 'unit_act_start',
        unitId: unit.general.id,
        name: unit.general.name,
        position: unit.general.position,
        phase: 'command_skill',
      });
      executeAllySlotBoost(ctx, unit, skill);
      continue;
    }

    // 查找/初始化锁定目标（二类：准备阶段锁定一次）
    // 目标选择（含 `targetModeByRound` 按回合切换：难知如阴第 1 回合「友军单体」、第 3/5/7 回合「友军全体」）
    const pickTargets = (): UnitState[] => {
      if (skill.targetMode === 'self') return [unit]; // 自我增益类（不动如山）：目标为施法者自身
      const side = skill.targetSide ?? 'enemy';
      // 暴走：二类指挥（行动时判定）的目标同样敌我不分 —— 用户 2026-10-18 二次口径，
      // 例：乐进【奋疾先登】被挂暴走后一次群体攻击会砍到队友。
      const basePool = hasStatus(unit, 'rampage')
        ? mixedPool(ctx, unit)
        : side === 'ally'
          ? allies
          : enemies;
      const pool = basePool.filter((u) => !(skill.excludeSelfTarget && u.general.id === unit.general.id));
      const mode =
        skill.targetModeByRound && skill.targetModeByRound.rounds.includes(ctx.currentRound)
          ? skill.targetModeByRound.mode
          : skill.targetMode;
      return skillTargets(ctx, unit, pool, skill.range, resolveCombatTargetMode(mode, 'all'), skill.groupCount);
    };
    let locked = ctx.lockedCommands.find((l) => l.skill.id === skill.id && l.casterId === unit.general.id);
    if (!locked) {
      const targets = pickTargets();
      if (targets.length === 0) continue;
      locked = { skill, casterId: unit.general.id, targets, currentRate: skill.dynamicTriggerRate?.base ?? skill.triggerRate };
      ctx.lockedCommands.push(locked);
    } else if (skill.retargetOnAct) {
      // 每次触发都重选目标（难知如阴：即时增益、目标数量随回合变化，无预备判定 → 无需锁定）
      const targets = pickTargets();
      if (targets.length === 0) continue;
      locked.targets = targets;
    }

    const currentRate = locked.currentRate;
    // 士气修正：最终发动率 = 动态发动率 × 士气系数，四舍五入取整到百分位，上限 100%
    const morale = effectiveMorale(unit);
    const rate = moraleTriggerRate(morale, currentRate);
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'unit_act_start',
      unitId: unit.general.id,
      name: unit.general.name,
      position: unit.general.position,
      phase: 'command_skill',
    });
    if (success) {
      locked.currentRate = skill.dynamicTriggerRate?.base ?? skill.triggerRate; // 生效重置
      ctx.events.push({
        type: 'skill_trigger',
        unitId: unit.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success: true,
        rate: Math.round(rate * 100),
        baseRate: Math.round(currentRate * 100),
        morale,
      });
      executeRoundCommand(ctx, unit, skill, locked.targets);
      executeOnActSegments(ctx, unit, skill);
    } else {
      // 未生效：发动率 +increment
      if (skill.dynamicTriggerRate) {
        locked.currentRate = Math.min(1, locked.currentRate + skill.dynamicTriggerRate.increment);
      }
      ctx.events.push({
        type: 'skill_trigger',
        unitId: unit.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success: false,
        rate: Math.round(rate * 100),
        baseRate: Math.round(currentRate * 100),
        morale,
      });
    }
  }
}

/**
 * 二类指挥·试图发动主动战法前（运筹决胜）：
 * 每次进入主动战法发动率判定前，按各输出 `chance` 独立判定（士气修正），
 * 再按输出自身的目标覆盖结算。准备完成释放、混乱/犹豫无法判定主动、施法者阵亡均不进入此函数。
 */
export function triggerBeforeActiveCommands(ctx: CombatContext, unit: UnitState): void {
  if (!unit.alive) return;
  for (const id of unit.general.commandSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'command' || skill.phase !== 'round') continue;
    if (skill.roundTrigger !== 'before_active') continue;

    ctx.events.push({
      type: 'unit_act_start',
      unitId: unit.general.id,
      name: unit.general.name,
      position: unit.general.position,
      phase: 'command_skill',
    });

    const morale = effectiveMorale(unit);
    const passed: SkillOutput[] = [];
    for (const out of skill.output) {
      const chance = 'chance' in out && out.chance != null ? out.chance : 1;
      const rate = moraleTriggerRate(morale, chance);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: unit.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(chance * 100),
        morale,
      });
      if (success) passed.push(out);
    }
    if (passed.length === 0) continue;
    ctx.events.push({
      type: 'skill_cast',
      unitId: unit.general.id,
      skillId: skill.id,
      skillName: skill.name,
    });
    executeSkillOutputs(ctx, unit, skill, [], passed);
  }
  // 友军监听试图发动主动（谋谟帷幄）：我军全体每次试图发动主动前，由 ally_before_active 指挥判定
  triggerAllyBeforeActiveCommands(ctx, unit);
}

/**
 * 二类指挥·友军监听试图发动主动（谋谟帷幄）：
* 我军全体（含施法者自己）每次试图发动主动战法前，场上存活的 `ally_before_active` 指挥按 triggerRate 判定一次，
* 命中则对敌军按 skill.output 结算；`oncePerRoundPerTarget` 实现「其每回合首次」，
* `extraByTroopRatio` 在**发动者**兵力满足阈值时追加一段独立判定（低于初始兵力 60% 额外策略攻击）。
* 施法者阵亡不触发（二类指挥看实时数据）。
*/
export function triggerAllyBeforeActiveCommands(ctx: CombatContext, actor: UnitState): void {
const team = actor.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
for (const caster of team) {
  if (!caster.alive) continue;
  for (const id of caster.general.commandSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'command' || skill.phase !== 'round') continue;
    if (skill.roundTrigger !== 'ally_before_active') continue;

    if (skill.oncePerRoundPerTarget) {
      ctx.beforeActiveOnceKeys ??= new Set();
      const onceKey = `${ctx.currentRound}:${skill.id}:${caster.general.id}:${actor.general.id}`;
      if (ctx.beforeActiveOnceKeys.has(onceKey)) continue;
      ctx.beforeActiveOnceKeys.add(onceKey);
    }

    const morale = effectiveMorale(caster);
    // 主段：逐 output 按各自 chance 独立判定（沿用 before_active 惯例；缺省必发）
    const passed: SkillOutput[] = [];
    for (const out of skill.output) {
      const chance = 'chance' in out && out.chance != null ? out.chance : 1;
      const rate = moraleTriggerRate(morale, chance);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        targetId: actor.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(chance * 100),
        morale,
      });
      if (success) passed.push(out);
    }
    if (passed.length > 0) {
      ctx.events.push({
        type: 'skill_cast',
        unitId: caster.general.id,
        skillId: skill.id,
        skillName: skill.name,
      });
      // 友军监听通例：伤害按触发者结算（actor），战报归属仍为携带者（caster）
      executeSkillOutputs(ctx, caster, skill, [], passed, false, actor);
    }

    // 发动者兵力阈值追加段（谋谟帷幄：「我军全体各自低于初始兵力 60% 时…额外发动一次策略攻击」）
    const extra = skill.extraByTroopRatio;
    if (!extra || !troopRatioMatches(actor, extra.cond)) continue;
    const exPassed: SkillOutput[] = [];
    for (const out of extra.output) {
      const chance = 'chance' in out && out.chance != null ? out.chance : 1;
      const rate = moraleTriggerRate(morale, chance);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        targetId: actor.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(chance * 100),
        morale,
      });
      if (success) exPassed.push(out);
    }
    if (exPassed.length === 0) continue;
    ctx.events.push({
      type: 'skill_cast',
      unitId: caster.general.id,
      skillId: skill.id,
      skillName: skill.name,
    });
    executeSkillOutputs(ctx, caster, skill, [], exPassed, false, actor);
  }
}
}

/**
 * 二级兵种专属特性：准备阶段授予**状态类**效果。
 *  - 重骑兵「重骑冲阵」：前 2 回合受到普通攻击时反击（伤害率 75%）——用 `counter` 状态，
 *    与其它同类型反击冲突（先施加者生效，同分兵；用户 2026-09-20 口径）；
 *  - 通用特性「散射」：首次普通攻击附带分兵 40% —— 用带 `charges:1` 的 `split` 状态。
 * 幂等：同一单位同一来源只授一次。返回是否授出（供测试）。
 */
export function grantSecondaryTroopStatuses(ctx: CombatContext, unit: UnitState): void {
  const g = unit.general;

  // 蛰伏：攻击与策略共用一次，首次实际扣兵后消耗。
  if (g.secondaryTroop === '白衣死士') {
    inflictStatus(ctx, unit,
      { type: 'damage_reduce', rate: HUGE_MODIFIER_RATE, duration: 999, charges: 1 },
      'passive', 'trait_zhefu', g.id);
  }

  // 重骑兵：前 2 回合反击（75%）——反击是状态类，走 inflictStatus 的冲突闸门
  if (g.secondaryTroop === '重骑兵') {
    inflictStatus(
      ctx,
      unit,
      { type: 'counter', rate: 75, duration: 2 },
      'passive',
      'trait_zhongqi_counter'
    );
  }
  if (g.secondaryTroop === '西凉铁骑') {
    inflictStatus(ctx, unit, { type: 'ignore_def', rate: 0.1, duration: 999 }, 'passive', 'trait_xiliang');
  }
  if (g.secondaryTroop === '大戟士' && ctx.defenderSide) {
    const defending = unit.side === ctx.defenderSide;
    inflictStatus(
      ctx,
      unit,
      defending
        ? { type: 'defense_buff', amount: 8, percent: true, duration: 999 }
        : { type: 'attack_buff', amount: 8, percent: true, duration: 999 },
      'passive',
      'trait_daji'
    );
  }

  // 散射（通用特性）：首次普攻附带分兵 40%
  if (g.secondaryTraits?.includes('散射') && !hasStatus(unit, 'split')) {
    inflictStatus(
      ctx,
      unit,
      { type: 'split', rate: 40, duration: 999, charges: 1 },
      'passive',
      'trait_sanshe_split'
    );
  }
}

/**
 * 二类指挥·友军行动监听（七步释嫌）：
 * 我军全体每次发动普攻、试图发动主动或追击时，存活施法者发动一次 skill.output
 * （随机敌军下一次造成伤害降低）；每累计 allyActEvery.count 次再执行追加 output（恢复）。
 * 施法者阵亡不触发（二类指挥看实时数据）。
 */
export function triggerAllyActCommands(ctx: CombatContext, actor: UnitState): void {
  const team = actor.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const caster of team) {
    if (!caster.alive) continue;
    for (const id of caster.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (skill?.type !== 'command' || skill.phase !== 'round') continue;
      if (skill.roundTrigger !== 'ally_act') continue;

      const morale = effectiveMorale(caster);
      const rate = moraleTriggerRate(morale, skill.triggerRate);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(skill.triggerRate * 100),
        morale,
      });
      if (!success) continue;

      ctx.events.push({
        type: 'skill_cast',
        unitId: caster.general.id,
        skillId: skill.id,
        skillName: skill.name,
      });
      executeSkillOutputs(ctx, caster, skill, [], skill.output, false, actor);

      ctx.allyActCounters = ctx.allyActCounters ?? new Map();
      const key = `${caster.general.id}:${skill.id}`;
      const n = (ctx.allyActCounters.get(key) ?? 0) + 1;
      ctx.allyActCounters.set(key, n);

      if (skill.allyActEvery && n % skill.allyActEvery.count === 0) {
        ctx.events.push({
          type: 'skill_cast',
          unitId: caster.general.id,
          skillId: skill.id,
          skillName: skill.name,
        });
        executeSkillOutputs(ctx, caster, skill, [], skill.allyActEvery.output, false, actor);
      }
    }
  }
}

/** 二类指挥·行动叠层（奋疾先登）：
 *  行动时获得 1 层增伤（perLayer%，作为 damage_boost 状态累加，可叠加）；
 *  再与场上所有存活单位（不含自己）速度对比：速度高于目标 → speedHigherChance 额外 +1 层，
 *  低于或等于目标 → speedLowerOrEqualChance 额外 +1 层；
 *  **每叠 1 层后立即检查**：层数 × perLayer 达到 cap（40% = 5 层）时，立即对距离 range 内敌军群体
 *  （targetMode）发动一次攻击（skill.output 的 physical_damage，攻击时增伤层仍生效），
 *  发动后层数清空（计数器归零 + 增伤状态移除），并使攻击目标速度属性降低 speedReduce
 *  （同战法重复施加数值累加 = 可叠加，持续到战斗结束），随后**继续**剩余速度对比判定——
 *  一轮行动中可能多次叠满触发多次攻击。 */
function executeActLayer(ctx: CombatContext, unit: UnitState, skill: CommandSkill): void {
  const cfg = skill.actLayer!;
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const key = `${unit.general.id}:${skill.id}`;
  ctx.actLayerCounters = ctx.actLayerCounters ?? new Map();
  let layers = ctx.actLayerCounters.get(key) ?? 0;

  ctx.events.push({
    type: 'skill_cast',
    unitId: unit.general.id,
    skillId: skill.id,
    skillName: skill.name,
  });

  // 触发攻击：对距离 range 内敌军群体发动攻击（当前层数增伤生效），随后清空层数 + 目标降速
  const triggerAttack = (): void => {
    const targets = skillTargets(ctx, unit, rampageAwarePool(ctx, unit, enemies), cfg.range, cfg.targetMode);
    if (targets.length > 0) {
      ctx.events.push({
        type: 'skill_target',
        unitId: unit.general.id,
        skillId: skill.id,
        targetIds: targets.map((t) => t.general.id),
      });
      // 攻击：skill.output 的 physical_damage（190%），层数增伤在攻击时仍生效
      executeSkillOutputs(ctx, unit, skill, targets);
      // 攻击目标速度属性降低（可叠加、持续到战斗结束）
      for (const t of targets) {
        if (!t.alive) continue;
        inflictStatus(
          ctx,
          t,
          { type: 'speed_buff', amount: -cfg.speedReduce, duration: 999, stack: true },
          skill.type,
          skill.id,
          unit.general.id
        );
      }
    }
    // 层数清空：计数器归零 + 移除本战法施加的增伤状态
    unit.statuses = unit.statuses.filter((s) => !(s.type === 'damage_boost' && s.sourceSkillId === skill.id));
    layers = 0;
  };

  // 叠 1 层后立即检查阈值：达到 cap 立即触发攻击并清空，随后继续判定
  const addLayerAndCheck = (): void => {
    layers += 1;
    // 每层 8% 造成侧增伤（官方「可叠加」，同战法重复施加数值累加）
    inflictStatus(
      ctx,
      unit,
      { type: 'damage_boost', rate: cfg.perLayer / 100, duration: 999, direction: 'caused', stack: true },
      skill.type,
      skill.id,
      unit.general.id
    );
    if (layers * cfg.perLayer >= cfg.cap) {
      triggerAttack();
    }
  };

  // 1. 行动时基础 1 层
  addLayerAndCheck();

  // 2. 与场上所有存活单位（不含自己）速度对比，逐单位按概率额外叠层（每次叠满立即触发）。
  //    生效几率受施法者士气修正（战报显示：当前生效几率 = 基础 × 士气系数，如 70% × 1.12 = 78%）
  const mySpeed = effectiveStat(unit, 'speed');
  const actMorale = effectiveMorale(unit);
  for (const t of [...allies, ...enemies]) {
    if (!t.alive || t === unit) continue;
    const tSpeed = effectiveStat(t, 'speed');
    const higher = mySpeed > tSpeed;
    const base = higher ? cfg.speedHigherChance : cfg.speedLowerOrEqualChance;
    const rate = moraleTriggerRate(actMorale, base);
    const ok = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: unit.general.id,
      targetId: t.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success: ok,
      rate: Math.round(rate * 100),
      baseRate: Math.round(base * 100),
      morale: actMorale,
    });
    if (ok) addLayerAndCheck();
  }

  // 3. 剩余层数（未达阈值部分）存入计数器，供下回合继续累计
  ctx.actLayerCounters.set(key, layers);
}

/** 二类指挥执行：奇兵拒北对锁定目标（敌军大营+中军）打伤害 + 借速度最高友军 */
function executeRoundCommand(ctx: CombatContext, unit: UnitState, skill: CommandSkill, targets: UnitState[]): void {
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  ctx.events.push({
    type: 'skill_target',
    unitId: unit.general.id,
    skillId: skill.id,
    targetIds: targets.map((t) => t.general.id),
  });
  ctx.events.push({
    type: 'skill_cast',
    unitId: unit.general.id,
    skillId: skill.id,
    skillName: skill.name,
  });
  for (const out of skill.output) {
    if (out.kind !== 'positional_physical_damage') {
      // 非伤害输出（不动如山：移除有害效果 + 增益状态）：走通用执行器，目标为锁定目标
      executeSkillOutputs(ctx, unit, skill, targets);
      return;
    }
    // 对指定位置的存活目标（大营/中军）；指挥免疫（象兵野性 / 藤甲突击）：不受指挥战法效果影响，直接从池中剔除
    const positioned = targets.filter((t) => {
      if (!(out.positions.includes(t.general.position) && t.alive)) return false;
      if (isCommandImmuneTarget(ctx, t, skill.type, unit)) {
        reportCommandImmune(ctx, t, skill);
        return false;
      }
      return true;
    });
    // 伤害源：施法者自己 或 速度最高的友军（不含自己）
    const source = out.source === 'self' ? unit : fastestAlly(allies, unit);
    if (!source) continue;
      // 伤害率：固定值 或 区间内每次随机
      const rate = Array.isArray(out.rate) ? ctx.rng.intInclusive(out.rate[0], out.rate[1]) : out.rate;
      let attacked = false;
      for (const raw of positioned) {
        if (!raw.alive) continue;
        const t = redirectPhysicalHit(ctx, raw);
        if (!t.alive) continue;
        attacked = true;
        // 常驻伤害前叠层（持节镇西）：伤害源叠攻击、受击者叠防御
        triggerStackBuff(ctx, source, t, 'physical');
        const hit: DamageHitContext = { damageSource: 'skill', damageType: 'physical', skillType: 'command', skillId: skill.id };
        // 规避（用户 2026-11-23 报障）：二类指挥的站位伤害**不是**天然无视规避的 —— 魏延【奇兵拒北】
        // 此前能穿透孙权【主战法规避】正是漏了这一行。本输出类型没有 `ignoresEvasion` 字段，一律判定；
        // 吕蒙【白衣渡江】的无视规避来自一类指挥 `delayedOutput` 预结算路径，不经过这里。
        if (consumeEvasion(ctx, t, source.general.id, hit)) continue;
        const atk = effectiveStat(source, 'attack');
        const def = physicalTargetDefense(source, t);
        const { causedMult, takenMult } = damageBoosts(ctx, source, t, hit);
        // 受击减伤（健卒不殆 / 分险 thisHitReduce）：并进同一求和池（加算），不另开乘区
        const pre = triggerBeforeDamageHooks(ctx, t, source, hit);
        if (pre.evasionBlocked) continue;
        const counterReduce = out.ignoresTroopCounter ? 0 : troopCounterReduceOf(source, t);
        const reduce = sumReduce(ctx, t, hit, source) + counterReduce + pre.reduce;
        const { damage, breakdown } = calcDamage(
          {
            damageType: 'physical',
            rate,
            attackerAttack: atk,
            attackerStrategy: source.general.strategy,
            attackerTroops: source.troops,
            targetDefense: def,
            targetStrategy: t.general.strategy,
            mult: buffMult(causedMult, takenMult, reduce),
          },
          ctx.rng
        );
        const capped = applyTroopCap(damage, t.troops);
      const mods = collectDamageModifiers(ctx, source, t, true, hit, { ignoresTroopCounter: out.ignoresTroopCounter });
      ctx.events.push({
        type: 'damage',
        sourceId: source.general.id,
        // 借速度最高友军攻击（奇兵拒北）：杀伤统计归属施法者（creditToId），而非实际打人者
        creditToId: source.general.id === unit.general.id ? undefined : unit.general.id,
        targetId: t.general.id,
        skillId: skill.id,
        skillName: skill.name,
        damageType: 'physical',
        damage: capped,
        breakdown,
        modifiers: mods,
      });
      applyDamage(ctx, t, capped, source, 'physical', 'skill', mods, hit);
    }
    if (attacked) consumeAttackCharges(ctx, source, { damageSource: 'skill', damageType: 'physical', skillType: 'command' });
  }
}

/** 一类指挥 delayedOutput 预先结算：按准备时兵力/属性算**乘区 = 1 的伤害基值**（无视规避）。
 *  生效属性走 effectiveStat（含准备阶段已叠的谋略增益层，如卫瓘持节镇西对吕蒙的叠加）。
 *
 *  ⚠️ 乘区不在这一步算（用户 2026-11-08 口径，旧注释「延迟结算不吃战法增减伤状态」已否决）：
 *  只冻结兵力 / 属性 / 伤害率 / 攻击基础系数随机，增减伤（含兵种克制）留到 atRound 打出那一刻现算，
 *  见 `triggerDelayedOutputs` 的 `storedDamage` 分支。 */
function computeStoredDamage(
  ctx: CombatContext,
  caster: UnitState,
  skill: CommandSkill,
  target: UnitState,
  outputs: SkillOutput[]
): { damageType: 'physical' | 'strategy'; rate: number; breakdown: DamageBreakdown } | null {
  for (const out of outputs) {
    if (out.kind !== 'strategy_damage' && out.kind !== 'physical_damage') continue;
    const damageType = out.kind === 'strategy_damage' ? 'strategy' : 'physical';
    let rate = Array.isArray(out.rate) ? ctx.rng.intInclusive(out.rate[0], out.rate[1]) : out.rate;
    const effStrategy = effectiveStat(caster, 'strategy');
    if (out.kind === 'strategy_damage' && out.strategyScaled && out.growthRate !== undefined) {
      rate = roundRate(scaledValue(out.rate, out.growthRate, effStrategy));
    }
    const { breakdown } = calcDamage(
      {
        damageType,
        rate,
        attackerAttack: caster.general.attack,
        attackerStrategy: effStrategy,
        attackerTroops: caster.troops,
        targetDefense: damageType === 'physical' ? physicalTargetDefense(caster, target) : target.general.defense,
        targetStrategy: target.general.strategy,
        // 乘区 = 1：增减伤与兵种克制都在打出那一刻（triggerDelayedOutputs）现算
        mult: 1,
      },
      ctx.rng
    );
    return { damageType, rate, breakdown };
  }
  return null;
}

/** 被动战法：按 timing 触发（round_start=每回合行动阶段；battle_start=战斗开始准备阶段一次） */
export function triggerPassiveSkills(
  ctx: CombatContext,
  unit: UnitState,
  timing: 'battle_start' | 'round_start' = 'round_start'
): void {
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const id of unit.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'passive' || skill.timing !== timing) continue;
    if (!passesCasterPosition(skill, unit)) continue; // 站位条件（同战法口径）
    // 层数型受伤减免（百战无怯）：战斗开始即满层 + 挂常驻减伤
    // （无 output / 无回合段 / 无受击段时只登记，不空跑 executeSkillWithTargets）
    if (skill.stacksReduceHeal) {
      initStacksReduce(ctx, unit, skill);
      if (skill.output.length === 0 && !skill.roundStartRepeat && !skill.onHurt) {
        ctx.events.push({
          type: 'skill_cast',
          unitId: unit.general.id,
          skillId: skill.id,
          skillName: skill.name,
        });
        continue;
      }
    }
    // 登记型被动（兵力阈值触发 / 每回合行动恢复）：无 output 时只登记，不空跑 executeSkillWithTargets
    if (
      skill.output.length === 0 &&
      !skill.roundStartRepeat &&
      !skill.onHurt &&
      (skill.troopThresholdBuff || skill.recoverEachRound || skill.onPursuitAttempt || skill.onActiveAttempt)
    ) {
      ctx.events.push({
        type: 'skill_cast',
        unitId: unit.general.id,
        skillId: skill.id,
        skillName: skill.name,
      });
      continue;
    }
    ctx.events.push({
      type: 'unit_act_start',
      unitId: unit.general.id,
      name: unit.general.name,
      position: unit.general.position,
      phase: 'passive_skill',
    });
    // 受击触发被动（同仇敌忾）：战斗开始只登记，output 留到受伤时结算。
    // 例外：受击配置自带 output（疮痍累身「每次受伤后叠属性」）时，战法 output 属「准备阶段」段
    // （两轨减伤 + 援护），必须照常结算，否则整段 battle_start 效果丢失。
    const hurtCfg = skill.onHurt ? (Array.isArray(skill.onHurt) ? skill.onHurt : [skill.onHurt]) : [];
    const onHurtOwnsOutput = hurtCfg.some((c) => (c.output?.length ?? 0) > 0);
    if (skill.onHurt && !onHurtOwnsOutput && !skill.prepOutput) {
      ctx.events.push({
        type: 'skill_cast',
        unitId: unit.general.id,
        skillId: skill.id,
        skillName: skill.name,
      });
      continue;
    }
    executeSkillWithTargets(ctx, unit, skill, enemies, allies, mixedPool(ctx, unit));
    if (skill.id === 'manwang_yuzhong') applyManwangTroopBranch(ctx, unit, skill, allies);
  }
}

/** 蛮兵 / 藤甲兵 / 象兵：蛮王御众把减伤分一半、援护拉到 4 回合。 */
const MANWANG_TROOPS = new Set(['蛮兵', '藤甲兵', '象兵']);

/**
 * 蛮王御众兵种分支：该友军享受孟获自身减伤的一半（15%、成长 0.05、受防御），持续 3 回合；
 * 对其援护延到 4 回合（protectId 覆盖，全体援护仍是 2 回合）。不含施法者自己。
 */
function applyManwangTroopBranch(ctx: CombatContext, unit: UnitState, skill: Skill, allies: UnitState[]): void {
  for (const ally of allies) {
    if (ally.general.id === unit.general.id) continue;
    const troop = ally.general.secondaryTroop;
    if (!troop || !MANWANG_TROOPS.has(troop)) continue;
    executeSkillOutputs(ctx, unit, skill, [ally], [
      {
        kind: 'inflict_status',
        status: { type: 'damage_reduce', rate: 0.15, growthRate: 0.05, duration: 3, defenseScaled: true, damageType: 'physical' },
      },
      {
        kind: 'inflict_status',
        status: { type: 'damage_reduce', rate: 0.15, growthRate: 0.05, duration: 3, defenseScaled: true, damageType: 'strategy' },
      },
    ]);
    executeSkillOutputs(ctx, unit, skill, [unit], [
      {
        kind: 'inflict_status',
        status: { type: 'cover', duration: 4, protectId: ally.general.id },
      },
    ]);
  }
}

/**
 * 「友军大营上次行动阶段造成伤害的目标」独立重复攻击（持刀从武，XP周仓）：
 * 携带者每回合行动阶段开始时按 `chance` **独立判定** `attempts` 次；每次从记忆池
 * （大营**上一次行动阶段**实际造成伤害的敌军）中独立随机抽 1 人，按**自身**攻击属性打出 `rate` 攻击；
 * 抽中目标**当前处于控制状态**（混乱/暴走/怯战/犹豫）时，本次伤害率再按「本次行动内对该**同一目标**
 * 已打出的次数」递增 `ratePerRepeatOnControl`。池为空则整段空转（官方未写兜底，推定）。
 * 每次判定发 `skill_trigger`（士气修正，同战法发动率口径）。
 */
export function triggerLastActStrike(ctx: CombatContext, unit: UnitState, skill: PassiveSkill): void {
  const cfg = skill.lastActStrike;
  if (!cfg) return;
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const source = allies.find((a) => a.alive && a.general.position === (cfg.allyPosition ?? '大营'));
  const remembered = source ? (ctx.lastActDamageTargets?.get(source.general.id) ?? []) : [];
  const pool = enemies.filter((e) => e.alive && remembered.includes(e.general.id));
  if (pool.length === 0) return;
  const morale = effectiveMorale(unit);
  const rate = moraleTriggerRate(morale, cfg.chance);
  // 本次行动内对同一目标的已打出次数（仅控制状态下用于递增伤害率）
  const hitsByTarget = new Map<string, number>();
  for (let i = 0; i < cfg.attempts; i++) {
    const alive = pool.filter((e) => e.alive);
    if (alive.length === 0) break;
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: unit.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(cfg.chance * 100),
      morale,
    });
    if (!success) continue;
    const target = alive[ctx.rng.int(alive.length)];
    const controlled = CONTROL_STATUS_TYPES.some((t) => hasStatus(target, t));
    const prior = hitsByTarget.get(target.general.id) ?? 0;
    hitsByTarget.set(target.general.id, prior + 1);
    const damageRate = cfg.rate + (controlled ? prior * cfg.ratePerRepeatOnControl : 0);
    executeSkillOutputs(ctx, unit, skill, [target], [{ kind: 'physical_damage', rate: damageRate }]);
  }
}

function casterName(ctx: CombatContext, casterId: string): string {  return ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === casterId)?.general.name ?? casterId;
}

function castUnit(ctx: CombatContext, casterId: string): UnitState | undefined {
  return ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === casterId);
}

/** 指挥战法施法者的生效士气（含 morale_boost，缺省 100，系数 1 不变） */
function casterMorale(ctx: CombatContext, casterId: string): number {
  const u = castUnit(ctx, casterId);
  return u ? effectiveMorale(u) : 100;
}

/** 速度最高的存活友军（奇兵拒北借行动；友军=同队其他武将，不含自己）。按生效速度（含速度增益）比较 */
function fastestAlly(allies: UnitState[], exclude?: UnitState): UnitState | undefined {
  const alive = allies.filter((a) => a.alive && a !== exclude);
  if (alive.length === 0) return undefined;
  return alive.reduce((best, cur) => (effectiveStat(cur, 'speed') > effectiveStat(best, 'speed') ? cur : best));
}

/**
 * 谋略最低的存活友军（不含施法者）。并列时速度更低优先，再比站位（前锋 > 中军 > 大营）。
 * 怀德畏威借出手：无存活友军时返回 undefined，调用方跳过该段攻击伤害。
 */
function lowestStrategyAlly(allies: UnitState[], exclude: UnitState): UnitState | undefined {
  const alive = allies.filter((a) => a.alive && a !== exclude);
  if (alive.length === 0) return undefined;
  return alive.reduce((best, cur) => {
    const cs = effectiveStat(cur, 'strategy');
    const bs = effectiveStat(best, 'strategy');
    if (cs !== bs) return cs < bs ? cur : best;
    const cspd = effectiveStat(cur, 'speed');
    const bspd = effectiveStat(best, 'speed');
    if (cspd !== bspd) return cspd < bspd ? cur : best;
    return POSITION_INDEX[cur.general.position] < POSITION_INDEX[best.general.position] ? cur : best;
  });
}

/**
 * 指定属性**最高**的存活友军（西陵克晋：我军当前攻击 / 谋略属性最高的武将）。
 * **含施法者自身**（官方：「也有可能施加给陆抗自己」）；并列时速度更高优先，再比站位（前锋 > 中军 > 大营）。
 * 无存活友军时返回 undefined，调用方跳过该段。
 */
function highestStatAlly(allies: UnitState[], stat: 'attack' | 'strategy'): UnitState | undefined {
  const alive = allies.filter((a) => a.alive);
  if (alive.length === 0) return undefined;
  return alive.reduce((best, cur) => {
    const cs = effectiveStat(cur, stat);
    const bs = effectiveStat(best, stat);
    if (cs !== bs) return cs > bs ? cur : best;
    const cspd = effectiveStat(cur, 'speed');
    const bspd = effectiveStat(best, 'speed');
    if (cspd !== bspd) return cspd > bspd ? cur : best;
    return POSITION_INDEX[cur.general.position] < POSITION_INDEX[best.general.position] ? cur : best;
  });
}

/**
 * 代打者结算后恢复（西陵克晋「并各自恢复一定兵力」）：**立即型急救**——按**代打者当前兵力**走恢复公式，
 * 不落状态、与任何恢复类战法不冲突；官方口径「恢复量与任何属性无关，仅由执行时自身兵力决定」。
 * 恢复值 = calcHealAmount(代打者当前兵力, rate)；heal 事件按仓库口径归属**施法者**（战报统计到陆抗·西陵克晋）。
 */
function healDamageSource(
  ctx: CombatContext,
  skill: Skill,
  caster: UnitState,
  source: UnitState,
  rate: number
): void {
  if (!source.alive || source.troops <= 0) return;
  // 围困：无法回复兵力
  if (hasStatus(source, 'siege')) {
    ctx.events.push({ type: 'siege_blocked', unitId: source.general.id, skillId: skill.id });
    return;
  }
  const amount = calcHealAmount(source.troops, rate);
  const before = source.troops;
  const healed = recoverTroops(ctx, source, amount);
  if (healed > 0) {
    ctx.events.push({
      type: 'heal',
      sourceId: caster.general.id,
      targetId: source.general.id,
      skillId: skill.id,
      skillName: skill.name,
      amount: healed,
      before,
      after: source.troops,
    });
  }
}

/**
 * 常驻伤害前叠层（持节镇西）：友军每次造成攻击伤害前 → 出手方叠攻击；造成策略伤害前 → 出手方叠谋略；
 * 受到伤害前 → 受击者叠防御。攻击/策略/DoT/诅咒/引燃均走此入口。
 * 只作用于持有者的友军（同侧，含持有者自身）。每层各自持续 1 回合（回合结束掉 1 层），至多 maxStacks 层；
 * 数值按持有者（卫瓘）自身对应属性缩放。
 */
function triggerStackBuff(
  ctx: CombatContext,
  actor: UnitState,
  target: UnitState,
  damageType: 'physical' | 'strategy'
): void {
  for (const eff of ctx.stackBuffs) {
    const caster = ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === eff.casterId);
    if (!caster) continue;
    // 一类指挥（持节镇西 retainAfterDeath）：卫瓘阵亡后效果仍存在，按当前面板属性缩放
    // 攻击伤害 → 施法者叠攻击；策略伤害 → 施法者叠谋略（只对持有者友军生效）
    if (actor.side === caster.side) {
      const cfg = damageType === 'physical' ? eff.config.onAttack : eff.config.onStrategy;
      if (cfg) {
        // 攻击 buff 按持有者攻击缩放；谋略 buff 按持有者谋略缩放
        const baseAttr = damageType === 'physical' ? caster.general.attack : caster.general.strategy;
        const amount = Math.round(cfg.perStack + cfg.growthRate * (baseAttr - 80));
        addStackLayer(ctx, actor, damageType === 'physical' ? 'attack_buff' : 'strategy_buff', amount, eff);
      }
    }
    // 两类伤害都 → 受击者叠防御（只对持有者友军生效）
    if (target.side === caster.side && eff.config.onDefense) {
      const amount = Math.round(eff.config.onDefense.perStack + eff.config.onDefense.growthRate * (caster.general.defense - 80));
      addStackLayer(ctx, target, 'defense_buff', amount, eff);
    }
  }
}

const ATTR_STAT_KIND = {
  attack_buff: 'attack',
  defense_buff: 'defense',
  strategy_buff: 'strategy',
  speed_buff: 'speed',
} as const;

const ATTR_STAT_LABEL = {
  attack_buff: '攻击属性',
  defense_buff: '防御属性',
  strategy_buff: '谋略属性',
  speed_buff: '速度属性',
} as const;

/**
 * 属性增减战报（官方口径）：
 *  - 百分比：【目标】的攻击属性降低了22%(30)(170) → 比率(变化点数)(变化后)
 *  - 点数：【目标】的谋略属性提高了32(182) → 增幅(变化后)
 */
export function formatAttrChangeDetail(
  target: UnitState,
  type: keyof typeof ATTR_STAT_LABEL,
  opts: { amount: number; percent?: boolean; before: number; after: number; srcPrefix?: string }
): string {
  const verb = opts.amount >= 0 ? '提高了' : '降低了';
  const label = ATTR_STAT_LABEL[type];
  const p = opts.srcPrefix ?? '';
  if (opts.percent) {
    const pct = Math.abs(opts.amount);
    const delta = Math.abs(opts.after - opts.before);
    return `${p}【${target.general.name}】的${label}${verb}${pct}%(${delta})(${opts.after})`;
  }
  return `${p}【${target.general.name}】的${label}${verb}${Math.abs(opts.amount)}(${opts.after})`;
}

/**
 * 叠 1 层属性 buff（持节镇西）：同来源同类型已达 maxStacks 则不再叠；否则 push 新层（每层各自 1 回合）。
 * 战报不按层数：先「执行来自」再接统一属性增减行「提高了增幅(增加后数值)」。
 */
function addStackLayer(
  ctx: CombatContext,
  unit: UnitState,
  type: 'attack_buff' | 'defense_buff' | 'strategy_buff',
  amount: number,
  eff: StackBuffEffect
): void {
  const maxStacks = (
    type === 'attack_buff' ? eff.config.onAttack
      : type === 'defense_buff' ? eff.config.onDefense
        : eff.config.onStrategy
  )!.maxStacks;
  const sameSource = unit.statuses.filter(
    (s) => s.type === type && s.sourceSkillId === eff.skillId
  );
  if (sameSource.length >= maxStacks) return;
  // 属性升降「之前」判定（举贤决机）：本路径**不经 `inflictStatus`**（同源同类型逐层独立 push，
  // 不走冲突/刷新逻辑），须在此补判一次「被成功施加属性升降效果前」——命中则先结算 output，再落层。
  // 持节镇西只会提高属性（sign='up' → 友军恢复）；已达上限时上面已 return（本次不落层）故不判定。
  triggerOnAttrChange(ctx, unit, amount >= 0 ? 'up' : 'down');
  const status: Status =
    type === 'attack_buff'
      ? { type: 'attack_buff', amount, remaining: 1, appliedRound: ctx.currentRound, sourceSkillType: 'command', sourceSkillId: eff.skillId }
      : type === 'defense_buff'
        ? { type: 'defense_buff', amount, remaining: 1, appliedRound: ctx.currentRound, sourceSkillType: 'command', sourceSkillId: eff.skillId }
        : { type: 'strategy_buff', amount, remaining: 1, appliedRound: ctx.currentRound, sourceSkillType: 'command', sourceSkillId: eff.skillId };
  const kind = ATTR_STAT_KIND[type];
  const before = effectiveStat(unit, kind);
  unit.statuses.push(status);
  const after = effectiveStat(unit, kind);
  const caster = casterName(ctx, eff.casterId);
  const skillName = resolveSkill(ctx, eff.skillId)?.name ?? eff.skillId;
  ctx.events.push({
    type: 'status_inflicted',
    unitId: unit.general.id,
    statusType: type,
    detail:
      `【${unit.general.name}】执行来自【${caster}】的【${skillName}】效果！\n` +
      formatAttrChangeDetail(unit, type, { amount, before, after }),
  });
}

// ─── DoT / 分兵 ───

/**
 * DoT 挂上时结算（滞后触发）：按挂上时的增减伤单一总和、施法者兵力、
 * 目标当前防御/谋略、减伤预先计算每次跳伤并冻结，之后每次行动触发直接打出冻结值。
 *  - 兵力按施法者（attacker）挂上时兵力计算（调研公式 calcStrategyDamage 用 attacker.troops）
 *  - 增减伤 = max(10%, 1 + Σ增伤 − Σ减伤)（挂上时冻结，挂上后变化不影响）
 */
function computeDotTickDamage(
  ctx: CombatContext,
  caster: UnitState,
  target: UnitState,
  dot: { rate: number; sourceStrategy?: number; sourceAttack?: number; sourceSkillId?: string; dotType?: DotType }
): DotStoredDamage {
  const skillType = dot.sourceSkillId ? resolveSkill(ctx, dot.sourceSkillId)?.type : undefined;
  // 动摇 = 物理 DoT（攻击 × 0.4 无随机 + 攻防差）；其余 DoT = 谋略 DoT（谋略 × 0.25 + 目标谋略减伤）
  const damageType: DamageType = dot.dotType === 'unrest' ? 'physical' : 'strategy';
  const hit: DamageHitContext = {
    damageSource: 'skill',
    damageType,
    ...(skillType ? { skillType } : {}),
    // 指定战法维（疲兵沮意「使其后续受到疲兵沮意的燃烧伤害提升」按 skillIds 过滤）
    ...(dot.sourceSkillId ? { skillId: dot.sourceSkillId } : {}),
    // DoT 类型维（全主诿异「被施加的燃烧/恐慌/妖术诅咒伤害提升」按此过滤）
    ...(dot.dotType ? { dotType: dot.dotType } : {}),
  };
  const { causedMult, takenMult } = damageBoosts(ctx, caster, target, hit);
  // 避锐（疲兵沮意）是**逐次受击消耗**的层数减伤：DoT 在挂上时把增减伤冻结成每次跳伤，
  // 若在这里并入避锐，会把「1 层」烘成「每一跳都减一次」。⇒ 冻结时排除避锐，
  // 跳伤时由 applyDamage 按旧口径单独结算（与本次改动前一致）。
  // ⚠️ 待战报验证（用户 2026-11-08）：若「挂状态即造成伤害」也包含消耗制减伤（避锐/疲兵沮意）的动支时点，
  // 此处应改为在施加时消耗一层；现无战报证据，保持现状不推断。
  const reduce =
    sumReduce(ctx, target, hit, caster, { excludeAvoidCharge: true }) + troopCounterReduceOf(caster, target);
  const { damage, breakdown } = calcDamage(
    {
      damageType,
      rate: dot.rate,
      attackerAttack: dot.sourceAttack ?? effectiveStat(caster, 'attack'),
      attackerStrategy: dot.sourceStrategy ?? effectiveStat(caster, 'strategy'),
      attackerTroops: caster.troops, // 挂上时施法者兵力
      targetDefense: effectiveStat(target, 'defense'),
      targetStrategy: effectiveStat(target, 'strategy'),
      mult: buffMult(causedMult, takenMult, reduce), // 挂上时增减伤合计（含兵种克制）
      isDot: true, // 兵力基础 ×1/3；谋略 DoT 谋略基础 ×0.25，物理 DoT 攻击基础固定 ×0.4（无随机）
    },
    ctx.rng
  );
  return {
    damage, // 已含挂上时减伤（单一总和内）
    breakdown,
    // 挂上时的增减伤归因（caused/taken/reduce，含兵种克制，战报「增减伤统计」用；不含逐次消耗的避锐）
    modifiers: collectDamageModifiers(ctx, caster, target, true, hit, { includeAvoid: false }),
  };
}

/**
 * 其徐如林〈诛杀〉对**谋略 DoT 跳伤**的钩子。
 *
 * 玩家报障（2026-10）：「谋略 dot 出伤害时却没有触发 xp 司马懿的诛杀效果」。
 * 根因：`triggerStrategyAdjacentBonus` 原本只有 `strategy_damage` 输出段一个调用点（行动内直伤），
 * DoT 走 `dealDotDamage` → `applyDamage` 这条完全独立的路径，光环看不到它。
 *
 * 口径（与官方「我军全体在正式回合后施加的策略伤害，在生效时会对目标相邻的敌军额外造成一次策略伤害」一致）：
 *   · **每一次**跳伤都是一次「策略伤害生效」→ 每次都溅射一次（DoT 持续 2 回合 = 2 次）；
 *   · 原伤害率取该 DoT 的 `rate`（施加时已含浮动与缩放，即真正打出去的那一档）；
 *   · 动摇 `unrest` 按**物理**伤害结算，不触发；
 *   · 施加者已阵亡或不可解析时跳过 —— 溅射是**新产生**的伤害，不能由死人再打（DoT 本身仍按冻结值走完）；
 *   · 溅射由 `triggerStrategyAdjacentBonus` 直接 push `damage` 事件，不经 `strategy_damage` 段、
 *     也不经 `dealDotDamage` ⇒ 不会递归回本钩子。
 */
function triggerStrategyAdjacentBonusOnDot(
  ctx: CombatContext,
  unit: UnitState,
  dot: Extract<Status, { type: 'sorcery' | 'burning' | 'panic' | 'unrest' | 'curse' | 'ignite' }>,
  src: UnitState | undefined,
  actual: number
): void {
  if (actual <= 0) return;
  if (dot.type === 'unrest') return;
  if (!src?.alive) return;
  triggerStrategyAdjacentBonus(ctx, src, unit, dot.rate);
}

/** 结算一次 DoT/诅咒/引燃伤害：先走持节镇西（策略伤害前叠谋略 / 受击前叠防御），再 push dot_tick 并扣兵。
 *  滞后触发：有挂上时冻结的 stored（引擎施加路径）时直接打出冻结伤害（仅按目标当前兵力截断）；
 *  否则（直接 inflictStatus 且施法者不可解析的单元测试）回退为触发时实时结算：
 *  冻结 rate + sourceStrategy，目标当前生效防御/谋略减免，mult=1 不吃增伤。 */
export function dealDotDamage(
  ctx: CombatContext,
  unit: UnitState,
  dot: Extract<Status, { type: 'sorcery' | 'burning' | 'panic' | 'unrest' | 'curse' | 'ignite' }>
): void {
  // 普攻触发动摇（威震逍遥）：仅该口径的动摇可被规避（张辽【追加】「动摇效果无视规避」→ 跳过判定）。
  // 既有「行动时跳伤」DoT 一律不经规避判定，保持零回归。
  if (dot.type === 'unrest' && dot.triggerOnBasic && !dot.ignoresEvasionOnTick) {
    if (consumeEvasion(ctx, unit, dot.sourceUnitId ?? '')) return;
  }
  const src = dot.sourceUnitId ? castUnit(ctx, dot.sourceUnitId) : undefined;
  // 动摇按物理伤害结算；其余 DoT 按策略伤害结算
  const damageType: DamageType = dot.type === 'unrest' ? 'physical' : 'strategy';
  // 本次 DoT 跳伤的判定上下文（计险远近：DoT 不算「攻击或策略攻击」，不吃也不占用每回合首次额度）
  const dotHit: DamageHitContext = {
    damageSource: 'skill',
    damageType,
    dotType: dot.type,
    ...(dot.sourceSkillId ? { skillId: dot.sourceSkillId } : {}),
  };
  // 策略 DoT：友军施法者叠谋略；物理 DoT（动摇）：友军施法者叠攻击；受击者两类都叠防御（持节镇西）
  // ⚠️ 只在**没有 stored** 的回退路径叠：有 stored 时这笔伤害已在施加那一刻叠过并冻结
  // （用户 2026-11-08 口径「挂状态即造成伤害」，见 inflictStatusCore 的 DoT 分支）。
  // 这里再叠一次就是每跳白叠一层 —— 既错位又会双叠。
  if (src && !dot.stored) {
    triggerStackBuff(ctx, src, unit, damageType);
  }
  if (dot.stored) {
    // 滞后触发：挂上时已结算（增伤/兵力/减伤冻结），仅按目标当前兵力截断
    const capped = applyTroopCap(dot.stored.damage, unit.troops);
    ctx.events.push({
      type: 'dot_tick',
      // sourceId = 伤害归属者（施法者）；施法者不可解析时才退回受击者自身。
      // `targetId` 恒为受击者 —— 与 damage / attack_hit 的口径一致（见 annotateAfterTroops）。
      sourceId: src?.general.id ?? unit.general.id,
      targetId: unit.general.id,
      dotType: dot.type,
      skillId: dot.sourceSkillId,
      casterId: dot.sourceUnitId ?? '',
      damage: capped,
      breakdown: dot.stored.breakdown,
      // 挂上时冻结的增减伤归因
      modifiers: dot.stored.modifiers,
    });
    applyDamage(ctx, unit, capped, src, damageType, 'skill', dot.stored.modifiers, dotHit);
    // 其徐如林〈诛杀〉：这一跳同样是一次「策略伤害生效」，对相邻敌军额外溅射
    triggerStrategyAdjacentBonusOnDot(ctx, unit, dot, src, capped);
    // 敌军每回合首次受到持续性伤害（衔命建功）
    triggerOnDotReceived(ctx, unit);
    // 宝物「燮理」：自身施加的燃烧每回合首次跳伤后，自身恢复一次兵力
    applyTreasureDotTickHeal(ctx, dot);
    applyDotTickExtras(ctx, unit, dot);
    return;
  }
  // 回退：实时结算（挂上时施法者不可解析、没有冻结上下文）。此刻若能解析到施法者，
  // 就按与「挂上时冻结」完全相同的口径结算（**施法者兵力** + 挂上时的增伤/减伤合计）；
  // 否则退回携带者自身的旧口径（直调 `inflictStatus` 且无 casterId 的单元测试路径）。
  const fb = src
    ? computeDotTickDamage(ctx, src, unit, {
        rate: dot.rate,
        ...(dot.type === 'unrest'
          ? { sourceAttack: dot.sourceAttack ?? effectiveStat(src, 'attack') }
          : { sourceStrategy: dot.sourceStrategy ?? effectiveStat(src, 'strategy') }),
        sourceSkillId: dot.sourceSkillId,
        dotType: dot.type,
      })
    : (() => {
        const atk = effectiveStat(unit, 'attack');
        const def = effectiveStat(unit, 'defense');
        const strat = effectiveStat(unit, 'strategy');
        const r = calcDamage(
          {
            damageType,
            rate: dot.rate,
            attackerAttack: atk,
            attackerStrategy: dot.type === 'unrest' ? 0 : dot.sourceStrategy,
            attackerTroops: unit.troops,
            targetDefense: def,
            targetStrategy: strat,
            mult: buffMult(1, 1, sumRates(unit.statuses, 'damage_reduce')), // 施法者不可解析：无增伤，仅受击方减伤
            isDot: true, // 兵力基础 ×1/3；谋略 DoT 谋略基础 ×0.25，物理 DoT 攻击基础固定 ×0.4
          },
          ctx.rng
        );
        return {
          damage: r.damage,
          breakdown: r.breakdown,
          modifiers: collectDamageModifiers(ctx, unit, unit, false),
        };
      })();
  const capped = applyTroopCap(fb.damage, unit.troops);
  const fbMods = fb.modifiers;
  ctx.events.push({
    type: 'dot_tick',
    // sourceId = 伤害归属者（施法者）；施法者不可解析时才退回受击者自身。
    // `targetId` 恒为受击者 —— 与 damage / attack_hit 的口径一致（见 annotateAfterTroops）。
    sourceId: src?.general.id ?? unit.general.id,
    targetId: unit.general.id,
    dotType: dot.type,
    skillId: dot.sourceSkillId,
    casterId: dot.sourceUnitId ?? '',
    damage: capped,
    breakdown: fb.breakdown,
    modifiers: fbMods,
  });
  applyDamage(ctx, unit, capped, src, damageType, 'skill', fbMods, dotHit);
  // 其徐如林〈诛杀〉：这一跳同样是一次「策略伤害生效」，对相邻敌军额外溅射
  triggerStrategyAdjacentBonusOnDot(ctx, unit, dot, src, capped);
  // 敌军每回合首次受到持续性伤害（衔命建功）
  triggerOnDotReceived(ctx, unit);
  // 宝物「燮理」：自身施加的燃烧每回合首次跳伤后，自身恢复一次兵力
  applyTreasureDotTickHeal(ctx, dot);
  applyDotTickExtras(ctx, unit, dot);
}

/**
 * DoT 跳伤公共收尾（汜水关【追加】关羽「动摇生效时将同时移除目标的有益效果」）：
 * 每次动摇生效（跳伤）后移除目标的有益效果，来源优先级取该 DoT 的施加战法类型。
 */
function applyDotTickExtras(
  ctx: CombatContext,
  unit: UnitState,
  dot: Extract<Status, { type: 'sorcery' | 'burning' | 'panic' | 'unrest' | 'curse' | 'ignite' }>
): void {
  // 普通持续伤害以实际结算为准。受击、降属性等条件触发的标记独立计次。
  if (isPeriodicDamage(dot)) {
    dot.remaining -= 1;
    if (dot.remaining <= 0) unit.statuses = unit.statuses.filter(s => s !== dot);
  }
  if (!('clearBuffsOnTick' in dot) || !dot.clearBuffsOnTick) return;
  const skillName = dot.sourceSkillId ? ctx.skills.get(dot.sourceSkillId)?.name : undefined;
  removeBeneficialStatuses(
    ctx,
    unit,
    SKILL_TYPE_PRIORITY[dot.sourceSkillType],
    skillName ? `【${skillName}】` : undefined
  );
}

/**
 * 宝物「燮理」（位至三公）：携带者**施加的燃烧/引燃**每回合首次造成伤害后，携带者恢复一次兵力
 * （恢复率 rate%，走 `calcHealAmount` + `recoverTroops` 统一入口）。
 */
function applyTreasureDotTickHeal(
  ctx: CombatContext,
  dot: Extract<Status, { type: 'sorcery' | 'burning' | 'panic' | 'unrest' | 'curse' | 'ignite' }>,
): void {
  const owner = dot.sourceUnitId ? castUnit(ctx, dot.sourceUnitId) : undefined;
  if (!owner?.alive) return;
  for (const s of owner.statuses) {
    if (s.type !== 'dot_tick_heal') continue;
    if (s.dotTypes && !s.dotTypes.includes(dot.type)) continue;
    ctx.dotTickHealKeys ??= new Set();
    const key = `${ctx.currentRound}:${owner.general.id}:${s.sourceSkillId}`;
    if (ctx.dotTickHealKeys.has(key)) continue;
    ctx.dotTickHealKeys.add(key);
    const before = owner.troops;
    const healed = recoverTroops(ctx, owner, calcHealAmount(owner.troops, s.rate), owner);
    if (healed > 0) {
      ctx.events.push({
        type: 'heal',
        sourceId: owner.general.id,
        targetId: owner.general.id,
        skillId: s.sourceSkillId,
        skillName: statusName('dot_tick_heal') ?? s.sourceSkillId,
        amount: healed,
        before,
        after: owner.troops,
      });
    }
  }
}

/** 休整每次恢复值：挂上时按施法者兵力/谋略冻结。无施法者时回退目标满兵 + 基础率。 */
function computeRestHealAmount(
  caster: UnitState | undefined,
  target: UnitState,
  create: Extract<CreateStatus, { type: 'rest' }>
): number {
  let rate = create.rate;
  if (create.strategyScaled !== false) {
    const strategy = caster ? effectiveStat(caster, 'strategy') : 80;
    rate = roundRate(scaledValue(create.rate, create.growthRate, strategy));
  }
  const troops = caster ? caster.troops : target.general.maxTroops;
  return calcHealAmount(troops, rate);
}

/** 休整结算：当前回合 ≥ startRound 时按冻结值恢复，然后 remaining -1。 */
function tickRests(ctx: CombatContext, unit: UnitState): void {
  const rests = unit.statuses.filter((s): s is Extract<Status, { type: 'rest' }> => s.type === 'rest');
  for (const s of rests) {
    if (!unit.alive) return;
    if (ctx.currentRound < s.startRound) continue;
    // 兵力阈值条件（巧音唤蝶休整「当目标兵力低于初始兵力 50% 时恢复」）：不满足则本次不跳恢复
    if (s.troopRatio && !troopRatioMatches(unit, s.troopRatio)) continue;
    if (hasStatus(unit, 'siege')) {
      ctx.events.push({ type: 'siege_blocked', unitId: unit.general.id, skillId: s.sourceSkillId });
    } else {
      const before = unit.troops;
      const healed = recoverTroops(ctx, unit, s.healAmount);
      if (healed > 0) {
        ctx.events.push({
          type: 'heal',
          sourceId: s.sourceUnitId ?? unit.general.id,
          targetId: unit.general.id,
          skillId: s.sourceSkillId,
          skillName: resolveSkill(ctx, s.sourceSkillId)?.name ?? s.sourceSkillId,
          amount: healed,
          before,
          after: unit.troops,
        });
      }
    }
    s.remaining -= 1;
    if (s.remaining <= 0) {
      unit.statuses = unit.statuses.filter((x) => x !== s);
      ctx.events.push({
        type: 'status_expired',
        unitId: unit.general.id,
        statusType: 'rest',
      });
    }
  }
}

function isPeriodicDamage(s: Status): boolean {
  return s.type === 'burning' || (s.type === 'sorcery' && !s.onHurt) ||
    (s.type === 'panic' && !s.triggerOnAttrDown) ||
    (s.type === 'unrest' && !s.triggerOnBasic && !s.onHurt);
}

/** 每次结算消耗一回合，未满足兵力条件则保留。 */
function tickDots(ctx: CombatContext, unit: UnitState): void {
  for (const s of unit.statuses) {
    if (!isPeriodicDamage(s) || !unit.statuses.includes(s)) continue;
    const dot = s as Extract<Status, { type: 'sorcery' | 'burning' | 'panic' | 'unrest' }>;
    // 兵力阈值条件（巧音唤蝶燃烧「当目标兵力高于初始兵力 50% 时受到一次策略伤害」）：不满足则本回合不跳伤
    if (dot.troopRatio && !troopRatioMatches(unit, dot.troopRatio)) continue;
    dealDotDamage(ctx, unit, dot);
    if (!unit.alive) return;
  }
}

/**
 * 兵力阈值判定（troopRatio）：当前兵力 / 初始兵力（maxTroops）× 100。
 * below = 兵力百分比**低于**此值才满足；above = **高于**才满足；两者同时给出须同时满足。
 */
export function troopRatioMatches(target: UnitState, cond: TroopRatioCond): boolean {
  const pct = (target.troops / target.general.maxTroops) * 100;
  if (cond.below != null && !(pct < cond.below)) return false;
  if (cond.above != null && !(pct > cond.above)) return false;
  return true;
}

/** 分兵攻击（**只由普通攻击触发**）：普攻命中后立即对目标同队的相邻存活单位造成比例攻击伤害（无视攻击距离）。
 *  调用点只有一个：`actUnit` 的普攻命中分支（追击战法判定之前）——追击/主动战法/DoT 均不触发分兵。
 *  伤害归属（用户 2026-09-26 口径）：`skillId` = 授予本次分兵的来源战法（三军齐出 / 长兵方阵 / 先声夺人 / 其徐如林…），
 *  `creditToId` = 该战法施法者 —— 统计里分兵伤害计入**该战法**的杀伤，而不是凭空丢失，
 *  也不算进普攻（普攻统计仍只含 attack_hit）。友军被挂分兵（长兵方阵）时施法者 ≠ 打出普攻的武将。 */
function executeSplitAttack(
  ctx: CombatContext,
  unit: UnitState,
  primaryTarget: UnitState,
  split: Extract<Status, { type: 'split' }>,
  allies: UnitState[],
  enemies: UnitState[]
): void {
  const splitRate = split.rate;
  // 分兵伤害统计归属：来源战法施法者（缺省 = 携带者自身，如三军齐出/先声夺人）
  const credit = split.sourceUnitId ? castUnit(ctx, split.sourceUnitId) : undefined;
  const creditToId = credit?.general.id ?? unit.general.id;
  // 溅射范围 = **受击目标（primaryTarget）同队**的相邻存活单位。
  // ⚠️ 必须比较「目标 vs 施法者」的阵营：原来写的是 `primaryTarget.side === 'my'`（拿固定阵营比），
  //    只有在施法者恰好在 'my' 侧时才等价 → 蓝方单位触发分兵时会去打**自己队友**（用户 2026-09-26 实战发现：
  //    同样两队交换红蓝后胜率不成互补，蓝方分兵自伤造成 +20pp 红方优势）。
  const targetTeam = primaryTarget.side === unit.side ? allies : enemies;
  const adj = adjacentUnits(primaryTarget, targetTeam);
  for (const adjRaw of adj) {
    if (!adjRaw.alive) continue;
    const adjTarget = redirectPhysicalHit(ctx, adjRaw);
    if (!adjTarget.alive) continue;
    // 常驻伤害前叠层
    triggerStackBuff(ctx, unit, adjTarget, 'physical');
    // 规避
    if (consumeEvasion(ctx, adjTarget, unit.general.id)) continue;
    const atk = effectiveStat(unit, 'attack');
    const def = physicalTargetDefense(unit, adjTarget);
    const hit: DamageHitContext = { damageSource: 'basic', damageType: 'physical', split: true };
    const { causedMult, takenMult } = damageBoosts(ctx, unit, adjTarget, hit);
    // 受击减伤（健卒不殆 / 分险 thisHitReduce）：并进同一求和池（加算），不另开乘区
    const pre = triggerBeforeDamageHooks(ctx, adjTarget, unit, hit);
    if (pre.evasionBlocked) continue;
    const reduce = sumReduce(ctx, adjTarget, hit, unit) + troopCounterReduceOf(unit, adjTarget) + pre.reduce;
    const { damage, breakdown } = calcDamage(
      {
        damageType: 'physical',
        rate: splitRate,
        attackerAttack: atk,
        attackerStrategy: unit.general.strategy,
        attackerTroops: unit.troops,
        targetDefense: def,
        targetStrategy: adjTarget.general.strategy,
        mult: buffMult(causedMult, takenMult, reduce),
      },
      ctx.rng
    );
    const capped = applyTroopCap(damage, adjTarget.troops);
    const splitMods = collectDamageModifiers(ctx, unit, adjTarget, true, hit);
    ctx.events.push({
      type: 'split_damage',
      sourceId: unit.general.id,
      targetId: adjTarget.general.id,
      damage: capped,
      breakdown,
      modifiers: splitMods,
      // 来源战法（统计计入该战法杀伤）+ 施法者归属（长兵方阵挂友军时 ≠ sourceId）
      skillId: split.sourceSkillId,
      creditToId,
    });
    applyDamage(ctx, adjTarget, capped, unit, 'physical', 'skill', splitMods, hit);
  }
}

// ─── 单武将行动 ───

/** 行动结束递减的状态类型：有 `remaining` 的计数器型。
 *  规避（按层数）、叠层待发 / 无视规避（消耗制）没有 remaining，已在标记阶段跳过。 */
type ActEndCountingStatus = Exclude<Status, { type: 'evasion' | 'pending_stacks' | 'ignore_evasion' | 'avoid_charge' }>;

/** 第 2 组「**下次行动前递减**」的状态：控制 / 围困 / 属性 / 增减伤 / 无视防御 / 连击 / 分兵。
 *  语义：duration N = 生效目标接下来 **N 次行动**；第 N 次生效行动结束后状态**仍在身**，
 *  直到「再下一次行动开始前」才移除 —— 即 remaining 减到 ≤0 时**只打「下次行动开始时移除」标记**
 *  （用 remaining ≤ 0 表达），本次行动照常生效，下一次行动开始时由 actUnit 清掉。
 *  普通持续伤害按实际结算次数递减，急救在携带者行动结束后递减。
 *  priority / counter 为行动开始前递减并即时移除。
 *  heal_boost（受到恢复效果提升）与属性/增减伤同组：数值型增益，行动开始前递减，duration 999 等同常驻。
 *  ignore_def（无视防御/谋略，击势 / 统军畏慎 / 奇正之势二段）同为数值型增益且官方写「持续 1 回合」，
 *  与 damage_boost 同寿：行动中给自己挂的 duration 1 **只覆盖本次行动**（旧实现落在「行动结束后递减」的
 *  兜底桶里，第 1 次递减发生在下次行动结束 → 会多留一次行动）。
 *
 *  连击（combo）/ 分兵（split）—— 用户口径 2026-09-30：同为**状态类**增益，且只作用于携带者自己的行动
 *  （连击 = 本次行动的普攻次数；分兵 = 本次行动的普攻溅射），因此与属性/增减伤同组。
 *  它们过去落在下面的「行动结束后递减」兜底桶，而该桶只在行动**开始**时收集状态
 *  （`markStatusesOnActStart` 早于指挥预备判定 `triggerPreparedEffectOnAct`）→ 由二类指挥 /
 *  被动 round_start / 一类指挥 roundRepeat 在**目标行动时**挂上的 duration 1 在本次行动结束不减，
 *  白多覆盖一次行动；再叠加同源刷新（remaining 取 max）就会溢出判定窗口 ——
 *  长兵方阵（前 3 回合每回合 75% 判定 + duration 3）因此实际覆盖到**第 5 回合**（用户报告）。
 *  归入本组后 duration 1 = 只覆盖携带者本次行动，下一次行动开始时（第 4 回合行动前）被清掉。
 *  次数型分兵（charges：鱼鳞 / 飒沓如星 / 散射）与次数型增减伤同为消耗制，由
 *  `isNextActTickStatus` 豁免、不按回合递减。 */
const NEXT_ACT_TICK_TYPES = [
  'hesitation', 'cowardice', 'confusion', 'rampage', 'siege',
  'attack_buff', 'defense_buff', 'strategy_buff', 'speed_buff',
  'damage_boost', 'damage_reduce', 'heal_boost', 'ignore_def',
  'combo', 'split',
] as const;
type NextActTickStatus = Extract<Status, { type: (typeof NEXT_ACT_TICK_TYPES)[number] }>;

/** 是否属于第 2 组类型（不看消耗制豁免） */
function isNextActTickType(type: StatusType): boolean {
  return (NEXT_ACT_TICK_TYPES as readonly string[]).includes(type);
}

/** 是否属于第 2 组（跳过项须与 markStatusesOnActStart 一致：次数型增减伤 / 次数型分兵是消耗制，不算） */
function isNextActTickStatus(s: Status): s is NextActTickStatus {
  if (!isNextActTickType(s.type)) return false;
  if (s.type === 'damage_boost' && 'charges' in s && s.charges != null) return false;
  // 次数型分兵（鱼鳞 / 飒沓如星 / 散射）：按普攻次数消耗，不按回合递减（同 damage_boost.charges）
  if (s.type === 'split' && 'charges' in s && s.charges != null) return false;
  return true;
}

/** 本回合结束清除（计险远近普攻增伤）：回合末 tickStatuses 移除，不按携带者行动递减。 */
function expiresAtRoundEnd(s: Status): boolean {
  return s.type === 'damage_boost' && s.untilRoundEnd === true;
}

/** 行动中施加的状态（appliedRound>0）按**递减时点**分三路（用户口径 2026-09-20，承接 8032010）：
 *  - **第 1 组 + 其余行动计数型**：携带者行动**结束**后递减、到 0 才移除 —— `duration N`
 *    = 目标接下来 **N 次行动**都生效，与双方出手先后无关（旧实现在行动开始前递减，
 *    目标已出手的时序会少生效 1 次）。标记函数只负责把这类状态收集进数组返回。
 *    本行动开始时仍在身上的都算「接下来 N 次行动」里的 1 次——所以**不**沿用旧的
 *    `appliedRound >= currentRound` 跳过：那个特例是为「行动开始前递减」服务的（会白挂），
 *    改成行动结束后递减后不再需要，留着反而会让「出手在前」的时序多生效 1 次。
 *  - **第 2 组**（`NEXT_ACT_TICK_TYPES`：控制 / 属性 / 增减伤 / 连击 / 分兵）：行动**开始**时先清掉上一轮
 *    到期项，再 `remaining -= 1`；减到 ≤0 只打标记、本次行动照常生效。
 *  - **窗口/时点型例外**（`priority` / `counter`）：仍走「行动开始前递减 + 即时移除」原逻辑——
 *    `priority` 的作用时点是回合初排序，改到行动结束后会被吃掉（实测 1→0）；`counter` 的窗口是
 *    「直到携带者下回合行动前」，窗口一开就到点。
 *  行动前施加（appliedRound=0）由回合末 tickStatuses 递减，不在此处理。 */
function markStatusesOnActStart(ctx: CombatContext, unit: UnitState): ActEndCountingStatus[] {
  const marked: ActEndCountingStatus[] = [];
  for (const s of [...unit.statuses]) {
    if (s.type === 'evasion') continue; // 规避按层数，不递减
    // 叠层待发（奉令护蜀）：只由「普攻打出 / 受到实际伤害」清空，不按回合递减
    if (s.type === 'pending_stacks') continue;
    // 下一次伤害无视规避（缚父临危）：消耗制，不按回合递减
    if (s.type === 'ignore_evasion') continue;
    // 控制效果 +1 目标（鸾凤和鸣）：消耗制，不按回合递减
    if (s.type === 'control_spread') continue;
    // 避锐（疲兵沮意）：层数只在受击时消耗，不按回合递减
    if (s.type === 'avoid_charge') continue;
    // 受击判定标记（举义诛暴）：次数只在受击时消耗，不按回合递减
    if (s.type === 'hurt_control') continue;
    // 次数型下一次攻击：不按回合递减，打出后由 consumeAttackCharges 移除
    if (s.type === 'damage_boost' && 'charges' in s && s.charges != null) continue;
    // 次数型分兵：不按回合递减，打出后由 consumeSplitCharges 移除
    if (s.type === 'split' && 'charges' in s && s.charges != null) continue;
    // 待下次行动再生效的暴走 / 怯战（青丘媚祸 / 张昭 竭忠尽智）：本行动开始时激活，
    // **并继续走下面的第 2 组递减**（激活当次生效，下一次行动开始前移除）
    if ((s.type === 'rampage' || s.type === 'cowardice') && s.pendingNextAct) {
      s.pendingNextAct = false;
      s.appliedRound = ctx.currentRound;
    }
    // 准备阶段的急救由回合末计时，金匮要略在受益者第 4 回合行动前移除。
    if (s.type === 'rest') continue; // 休整 remaining 只在跳恢复时递减
    if (isPeriodicDamage(s)) continue;
    if (s.appliedRound === 0) continue; // 行动前施加：回合末递减
    if (expiresAtRoundEnd(s)) continue; // 本回合结束清除：不跟携带者行动走
    // 窗口/时点型例外：保持旧的「行动开始前递减 + 即时移除」（同回合刚施加的仍不计数）
    if (s.type === 'priority' || s.type === 'counter') {
      if (s.appliedRound >= ctx.currentRound) continue;
      s.remaining -= 1;
      if (s.remaining <= 0) {
        unit.statuses = unit.statuses.filter((x) => x !== s);
        // 不 push status_expired（行动开始时静默失效，避免在行动事件流前插入状态过期事件干扰时序断言）
      }
      continue;
    }
    // 第 2 组（控制 / 属性 / 增减伤 / 连击 / 分兵）：本次行动开始前递减；减到 ≤0 只打标记，本次行动仍生效，
    // 下一次行动开始时由 actUnit 静默清掉。
    if (isNextActTickStatus(s)) {
      s.remaining -= 1;
      continue;
    }
    // 行动计数型（第 1 组 + 其余）：交给行动结束后的 tickStatusesOnActEnd 递减（保底先让本次行动生效）
    marked.push(s);
  }
  return marked;
}

/** 行动结束时结算：
 *  ① `markStatusesOnActStart` 标记的**第 1 组 + 其余行动计数型**状态：remaining -= 1，<=0 移除
 *     （状态即使 remaining 已到 0，也先把本次行动生效完再移除）。
 *  ② 本次行动**之内**（行动开始之后）才施加的第 2 组状态：本次行动已计入 1 次生效 → 这里补一次递减，
 *     使「之内施加的持续 1 回合」也只生效本次行动，下一次行动开始时被静默移除。
 *  静默移除（不 push `status_expired`），与行动开始前静默失效同口径，减少行动事件流噪音。 */
function tickStatusesOnActEnd(
  unit: UnitState,
  marked: ActEndCountingStatus[],
  statusesAtActStart: ReadonlySet<Status>
): void {
  for (const s of marked) {
    s.remaining -= 1;
    if (s.remaining <= 0) {
      unit.statuses = unit.statuses.filter((x) => x !== s);
    }
  }
  for (const s of [...unit.statuses]) {
    if (statusesAtActStart.has(s)) continue; // 行动开始时已在身：已在行动开始处递减过
    if (expiresAtRoundEnd(s)) continue;
    if (!isNextActTickStatus(s)) continue;
    // 待下次行动再生效的暴走 / 怯战：生效时点由 markStatusesOnActStart 的激活分支单独控制
    if ((s.type === 'rampage' || s.type === 'cowardice') && s.pendingNextAct) continue;
    s.remaining -= 1;
  }
}

/**
 * 行动收尾：清除「仅本次行动有效」的发动率提升（甚陷不惧 expireAfterOwnAct）→ 本次行动状态按
 * 「行动结束后递减」口径结算（第 1 组 + 其余行动计数型；行动之内才施加的第 2 组补递减）→
 * 标记已行动 → 发 unit_act_end。`actEndMarked` / `statusesAtActStart` 缺省时跳过状态递减
 * （行动开始前即阵亡的出口：本次行动未生效，无需递减）。
 */
function endUnitAct(
  ctx: CombatContext,
  unit: UnitState,
  actEndMarked?: ActEndCountingStatus[],
  statusesAtActStart?: ReadonlySet<Status>
): void {
  const expiring = unit.statuses.filter(
    (s) => (s.type === 'trigger_boost' || s.type === 'damage_boost') && s.expireAfterOwnAct
  );
  if (expiring.length > 0) {
    unit.statuses = unit.statuses.filter(
      (s) => !((s.type === 'trigger_boost' || s.type === 'damage_boost') && s.expireAfterOwnAct)
    );
    for (const s of expiring) {
      ctx.events.push({ type: 'status_expired', unitId: unit.general.id, statusType: s.type });
    }
  }
  if (actEndMarked && statusesAtActStart) tickStatusesOnActEnd(unit, actEndMarked, statusesAtActStart);
  // 「上次行动阶段造成伤害的目标」落账（持刀从武）：仅在本次调用确实为该单位的行动阶段时提交
  if (ctx.actingUnitId === unit.general.id) {
    ctx.lastActDamageTargets ??= new Map();
    ctx.lastActDamageTargets.set(unit.general.id, [...(ctx.actDamageTargets ?? [])]);
    ctx.actingUnitId = undefined;
    ctx.actDamageTargets = undefined;
  }
  unit.hasActedThisRound = true;
  ctx.events.push({ type: 'unit_act_end', unitId: unit.general.id });
}

// 神兵、避其和金匮要略在第 3 回合末计时归零，保留到各自目标第 4 回合行动前。
function expiresBeforeHolderAct(s: Status): boolean {
  return s.appliedRound === 0 && s.sourceSkillType === 'command' && (
    (s.type === 'damage_boost' && s.sourceSkillId === 'shenbing_tianjiang' && s.direction === 'taken') ||
    (s.type === 'damage_reduce' && s.sourceSkillId === 'biqi_fengmang') ||
    (s.sourceSkillId === 'jinkui_yaolue' && (s.type === 'damage_reduce' || s.type === 'first_aid'))
  );
}

export function actUnit(ctx: CombatContext, unit: UnitState): void {
  if (!unit.alive) return;
  // 击势覆盖凤仪亭等行动前攻击，两项效果都在本次被动判定之前解除。
  let expiredJishi: Set<Status> | undefined;
  unit.statuses = unit.statuses.filter(s => {
    if (!isNextActTickStatus(s) || s.appliedRound === 0 || s.remaining > 0) return true;
    if (s.sourceSkillId !== 'jishi') return false;
    (expiredJishi ??= new Set()).add(s);
    return true;
  });
  // 在行动前的延迟伤害、持续伤害、控制检查之前移除。即使本次无法行动，也按时到期。
  for (const s of unit.statuses) {
    if ('remaining' in s && s.remaining <= 0 && expiresBeforeHolderAct(s)) {
      unit.statuses = unit.statuses.filter(x => x !== s);
      ctx.events.push({ type: 'status_expired', unitId: unit.general.id, statusType: s.type });
    }
  }
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  // 行动阶段伤害目标记账（持刀从武「上次行动阶段造成伤害的目标」）：本次行动内打出的伤害累积到
  // actDamageTargets，行动结束时由 endUnitAct 落账到 lastActDamageTargets。
  ctx.actingUnitId = unit.general.id;
  ctx.actDamageTargets = [];

  // 延迟结算（道行险阻「目标下一次行动前」）：行动开始前由原施法者结算，可能致死 → 直接收尾
  triggerPendingStrikes(ctx, unit);
  // 宝物「穿影」：上回合攒满的攻击伤害计次 → 本次行动前补一次攻击
  triggerTreasureStrikes(ctx, unit);
  if (expiredJishi) unit.statuses = unit.statuses.filter(s => !expiredJishi!.has(s));
  // 宝物「虎啸」：行动时按当下面板重算本回合的追击发动率加成
  triggerTreasureActStart(ctx, unit);
  if (!unit.alive) {
    endUnitAct(ctx, unit); // 行动开始前阵亡：本次行动未生效，跳过状态递减
    return;
  }
  // 勠力同心「我方大营每次行动前」：只处理显式声明 atActorActStart 的配置；发动主动/追击后的触发仍在原钩子保留
  triggerDapingCastBuffOnActStart(ctx, unit);
  // 0. 行动中施加的状态：在这里先结算「下次行动前递减」类——
  //    第 2 组（控制/属性/增减伤/无视防御/连击/分兵）递减；窗口/时点型（priority/counter）即时移除；
  //    第 1 组 + 其余行动计数型只标记，待本次行动完全生效后再由 tickStatusesOnActEnd 递减（三出口统一调用）。
  //    statusesAtActStart：判断「本次行动之内才施加」的第 2 组状态（见 tickStatusesOnActEnd ②）。
  const statusesAtActStart = new Set(unit.statuses);
  const actEndMarked = markStatusesOnActStart(ctx, unit);
  // 忠克猛烈：施法者行动时清除其施加的受击追加攻击标记（窗口「直到施法者下回合行动前」）
  expireRetaliateOnCasterAct(ctx, unit);

  // 行动阶段判定顺序：被动 → 指挥（预备怯战 + 二类） → DoT → 主动 → 普攻（命中后立即结算分兵） → 追击
  // 混乱：无法发动主动战法 + 普攻；但被动/指挥/DoT仍正常判定

  // 0. 被动战法（武将行动阶段判定）：**按战法槽位顺序**逐槽结算（用户口径；与 web/teamEditor.ts 的
  //    「同类型内主战法先判定、装配战法按添加顺序」一致）——同优先级（同为被动）看战法顺序，
  //    先判定槽 1（主战法）的段，再判定槽 2 的段。
  //    例：孙策【主·霸王渡江】（槽 1·roundStartRepeat 三连击）先判定、【击势】（槽 2·round_start 挂增伤）后判定
  //    → 主战法吃不到击势的增伤/无视防御（击势只惠及同一行动内其后的普攻 / 主动 / 追击）。
  //    原实现是「全部 round_start 段 → 全部 roundStartRepeat 段」两趟循环，跨槽会错序（击势抢在主战法前）。
  //    每槽内顺序：① round_start 型 output —— battle_start 型（血溅黄砂/百战精兵等）已在准备阶段由
  //    triggerPassiveSkills 触发一次，此处跳过避免每回合重复叠加；② 该槽的 roundStartRepeat ——
  //    不在 battle_start 里跑（开战 output 只走一次）。
  for (const id of unit.general.passiveSkillIds) {
    const passive = resolveSkill(ctx, id);
    if (passive?.type !== 'passive') continue;
    // ① 行动阶段判定段（timing: 'round_start'），可带 startRound / endRound 回合窗口
    if (
      passive.timing === 'round_start' &&
      (passive.startRound == null || ctx.currentRound >= passive.startRound) &&
      (passive.endRound == null || ctx.currentRound <= passive.endRound)
    ) {
      ctx.events.push({
        type: 'unit_act_start',
        unitId: unit.general.id,
        name: unit.general.name,
        position: unit.general.position,
        phase: 'passive_skill',
      });
      // 持刀从武：专用钩子（记忆池独立重复攻击），不走通用 output 路径
      if (passive.lastActStrike) {
        triggerLastActStrike(ctx, unit, passive);
      } else {
        executeSkillWithTargets(ctx, unit, passive, enemies, allies, mixedPool(ctx, unit));
      }
    }
    // ② 每回合重复段（roundStartRepeat）
    const rs = passive.roundStartRepeat;
    if (!rs) continue;
    if (rs.startRound != null && ctx.currentRound < rs.startRound) continue;
    if (rs.endRound != null && ctx.currentRound > rs.endRound) continue;
    if (rs.oddRounds && ctx.currentRound % 2 === 0) continue;
    // 只在列出的回合执行（合众「每 2 回合」= 2/4/6/8；与一类指挥 roundStartRepeat 同口径）
    if (rs.rounds && !rs.rounds.includes(ctx.currentRound)) continue;
    // 攻击距离门槛（雪奋短兵「攻击距离小于等于 1 时…每回合自身行动时」）：未降到门槛内则整段不结算
    if (rs.requireAttackRangeAtMost != null && attackRangeOf(unit) > rs.requireAttackRangeAtMost) continue;
    executeSkillOutputs(ctx, unit, passive, [unit], rs.output);
  }

  // 0.6 被动「每回合行动时恢复 N 次」（胜敌益强）：按当前回合取次数
  triggerRecoverEachRound(ctx, unit);

  // 1. 指挥预备负面效果判定（战必/措手/白衣，目标行动时）
  triggerPreparedEffectOnAct(ctx, unit);

  // 2. 二类指挥判定（奇兵拒北，行动时）
  triggerRoundCommandOnAct(ctx, unit);
  // 2.1 一类指挥的「行动时分段」钩子（言出必克：一类减伤 + 每回合行动时判定）：与二类指挥共用实现
  triggerOnActSegmentsForPrepCommands(ctx, unit);

  // 2.5 休整：每回合行动时按挂上时冻结值恢复（指挥预备判定之后、DoT 之前）
  tickRests(ctx, unit);

  // 3. DoT 结算（妖术/燃烧/恐慌/动摇：行动时受到伤害）。先单独开行动组，避免跳伤/持节镇西叠层串进上一位武将的普攻组。
  const hasDot = unit.statuses.some(isPeriodicDamage);
  if (hasDot) {
    ctx.events.push({
      type: 'unit_act_start',
      unitId: unit.general.id,
      name: unit.general.name,
      position: unit.general.position,
      phase: 'dot_tick',
    });
  }
  tickDots(ctx, unit);
  if (!unit.alive) {
    endUnitAct(ctx, unit, actEndMarked, statusesAtActStart); // 阵亡出口：本次行动已生效，状态照常递减
    return;
  }

  // 混乱：禁主动战法 + 普攻 + 追击（但被动/指挥/DoT 已在上方判定完成）
  // 木桩（BattleConfig.inertSides → unit.inert）：走同一个出口——不还手，但 DoT / 「目标下次行动前」延迟伤害照常
  if (unit.inert || hasStatus(unit, 'confusion')) {
    ctx.events.push({
      type: 'no_attack_target',
      unitId: unit.general.id,
      name: unit.general.name,
      reason: unit.inert ? '木桩：不还手（不普攻 / 不发动战法）' : '混乱：无法行动',
    });
    endUnitAct(ctx, unit, actEndMarked, statusesAtActStart); // 状态照常递减
    return;
  }

  // 4. 怯战检查：怯战期间无法普攻（但可放主动战法）。
  //    待下次行动才生效的怯战（张昭 竭忠尽智「下一次行动时进入怯战」）本次行动不封普攻——
  //    其 pendingNextAct 由 markStatusesOnActStart 在下次行动开始时清掉后生效。
  //    宝物「艮止」用独立的 no_attack 状态表达「自身无法普通攻击（但谋略提高）」。
  //    ⚠️ 必须**在普攻那一刻**再判（`canNormalAttackNow()`），不能沿用行动开始时的快照：
  //    本行动内的主动战法可以解掉怯战（疾战 施放 → 免疫怯战把刚由战必挂上的怯战 purge 掉，
  //    2026-10-20 报障「免疫解除了还无法普攻」），快照会把已解除的控制继续当生效。
  const canNormalAttackNow = (): boolean =>
    !unit.statuses.some((s) => s.type === 'cowardice' && !s.pendingNextAct) &&
    !hasStatus(unit, 'no_attack');

  // 暴走：攻击与战法目标不分敌我（可打友军/敌军，不打自己）
  const rampage = hasStatus(unit, 'rampage');
  const combinedPool = [...allies, ...enemies].filter((t) => t.alive && t !== unit);
  const attackPool = rampage ? combinedPool : enemies;

  // 5+6. 主动战法阶段（准备槽**按战法**记录，可同时多段准备）：
  //  a) 先结算准备槽：left > 1 则 −1 继续准备；left === 1 则 prepare_end 并释放该战法。
  //  b) 再逐槽判定主动战法：本回合刚释放的战法与仍在准备中的战法跳过判定，其余照常判定。
  //     **进入准备不中断其他主动的判定**（用户 2026-09-22 口径）：
  //     双准备 = 第 1 回合判 A 成功（登记 A 的准备槽）/ B 失败 → 第 2 回合释放 A + 继续判 B。
  const canCastActive = !hasStatus(unit, 'hesitation');
  const releasedThisTurn = new Set<string>();
  for (const prep of [...unit.preparations]) {
    if (prep.left > 1) {
      prep.left -= 1; // 继续准备（本将仍可普攻、其余主动照常判定）
      continue;
    }
    // 准备完成：释放并移除该准备槽（本回合不再对该战法做发动率判定）
    unit.preparations = unit.preparations.filter((p) => p !== prep);
    releasedThisTurn.add(prep.skillId);
    const prepared = resolveSkill(ctx, prep.skillId);
    if (prepared) {
      ctx.events.push({
        type: 'prepare_end',
        unitId: unit.general.id,
        skillId: prepared.id,
        skillName: prepared.name,
        success: true,
      });
      executePreparedSkill(ctx, unit, prepared, enemies, attackPool);
    } else {
      ctx.events.push({
        type: 'prepare_end',
        unitId: unit.general.id,
        skillId: prep.skillId,
        skillName: prep.skillId,
        success: false,
        reason: '战法不存在',
      });
    }
  }
  if (canCastActive) {
    for (const id of unit.general.activeSkillIds) {
      const active = resolveSkill(ctx, id);
      if (!active) continue;
      // 本回合刚释放的战法、以及仍在准备中的战法：本回合不做发动率判定
      if (releasedThisTurn.has(id)) continue;
      if (unit.preparations.some((p) => p.skillId === id)) continue;
      // 运筹决胜等：判定该主动战法发动率之前先走二类指挥 before_active
      triggerBeforeActiveCommands(ctx, unit);
      if (!unit.alive) break;
      ctx.events.push({
        type: 'unit_act_start',
        unitId: unit.general.id,
        name: unit.general.name,
        position: unit.general.position,
        phase: 'active_skill',
      });
      triggerActiveSkill(ctx, unit, active, enemies, allies, attackPool);
    }
  }

  // 7+8+9. 普通攻击阶段（连击：至多两次普攻，非乘算；怯战无法普攻）。
  // 每次**普攻命中后立即**结算：① 分兵 → ② 追击战法判定（连击：普攻→分兵→追击→普攻→分兵→追击），
  // 而非全部普攻结束后统一判定。时序依赖追击的战法（烈火焚舟：第二刀引爆第一刀挂上的燃烧）依赖该穿插顺序。
  const doOneAttack = (): UnitState | null => {
    if (!unit.alive) return null;
    ctx.events.push({
      type: 'unit_act_start',
      unitId: unit.general.id,
      name: unit.general.name,
      position: unit.general.position,
      phase: 'normal_attack',
    });
    const hit = normalAttack(ctx, unit, attackPool, allies, canNormalAttackNow());
    if (hit && unit.alive) {
      // 分兵（普攻衍生伤害）：**只由普通攻击触发**，命中后随本次普攻立即对相邻敌军溅射（无视攻击距离）。
      // 必须在追击判定之前结算——原先放在两次普攻之后（追击之后）结算，会让分兵事件落进追击战法段
      // （战报看起来像「追击触发了分兵」），且追击打死普攻目标时分兵会被整段吞掉。
      const splitStatus = getStatus(unit, 'split');
      if (splitStatus && hit.alive) {
        executeSplitAttack(ctx, unit, hit, splitStatus, allies, enemies);
        // 次数型分兵（鱼鳞/飒沓）按普攻次数消耗；鹤翼等无 charges 的分兵不扣
        if ('charges' in splitStatus && splitStatus.charges != null) consumeSplitCharges(unit);
      }
      // 本次普攻命中后：逐追击槽判定（目标已死时追击对死目标判定，内部无目标则不生效）
      for (const id of unit.general.pursuitSkillIds) {
        if (!unit.alive) break;
        const pursuit = resolveSkill(ctx, id);
        if (!pursuit) continue;
        ctx.events.push({
          type: 'unit_act_start',
          unitId: unit.general.id,
          name: unit.general.name,
          position: unit.general.position,
          phase: 'pursuit_skill',
        });
        triggerPursuitSkill(ctx, unit, pursuit, hit, enemies);
      }
    }
    if (hit && unit.alive && unit.general.secondaryTroop === '解烦兵' && ctx.rng.chance(0.2)) {
      inflictStatus(ctx, hit, { type: 'siege', duration: 1 }, 'passive', 'trait_jiefan');
    }
    if (hit && unit.alive && unit.general.secondaryTroop === '虎豹骑') {
      ctx.troopOnce ??= new Set();
      const key = `${unit.general.id}:hubao`;
      if (!ctx.troopOnce.has(key)) {
        ctx.troopOnce.add(key);
        inflictStatus(ctx, hit, { type: 'confusion', duration: 1 }, 'passive', 'trait_hubao');
      }
    }
    return hit;
  };
  const comboCount = hasStatus(unit, 'combo') ? 2 : 1;
  const liannu = unit.general.secondaryTroop === '连弩兵' && (ctx.currentRound <= 1 || ctx.rng.chance(0.3));
  for (let i = 0; i < comboCount && unit.alive; i++) doOneAttack();
  if (liannu && unit.alive) doOneAttack();
  // 伏波扬砂（马腾）：普攻后每消耗 4 层【扬砂】追加一次普攻，可重复触发直到不足 4 层
  // （额外普攻同样是普攻 → 继续累计层数；上限 20 次防失控）
  for (let extra = 0; extra < YANGSHA_MAX_EXTRA_ATTACKS; extra++) {
    if (!unit.alive || !consumeStacksForExtraAttack(ctx, unit, canNormalAttackNow())) break;
    doOneAttack();
  }

  endUnitAct(ctx, unit, actEndMarked, statusesAtActStart); // 正常出口：状态在行动结束后递减
}

function resolveSkill(ctx: CombatContext, id: string): Skill | null {
  return ctx.skills.get(id) ?? null;
}

// ─── 状态辅助函数 ───

export function hasStatus(unit: UnitState, type: StatusType): boolean {
  return unit.statuses.some((s) => s.type === type);
}

/**
 * 条件减伤 `requireSelfStatus`（人公将军 / 宝物「安贞」等）：单个或**多个**状态，
 * 数组时**任一命中**即满足（宝物安贞：控制状态下受伤害降低 = 混乱/暴走/怯战/犹豫任一）。
 * 未设置 → 恒满足。
 */
export function hasRequiredSelfStatus(
  unit: UnitState,
  req: StatusType | StatusType[] | undefined,
): boolean {
  if (!req) return true;
  return Array.isArray(req) ? req.some((t) => hasStatus(unit, t)) : hasStatus(unit, req);
}

export function getStatus<T extends StatusType>(
  unit: UnitState,
  type: T
): Extract<Status, { type: T }> | undefined {
  return unit.statuses.find((s) => s.type === type) as Extract<Status, { type: T }> | undefined;
}

/**
 * 免疫优先于控制（用户 2026-10-19 报障：疾战 / 国士无双 获得免疫后仍被战必的怯战控住）。
 *
 * 口径（原话）：「免疫效果是免除自己受到的控制效果，这个优先级要在指挥等控制之上」——
 * 免疫不只是「拦截之后施加的控制」，**获得免疫的瞬间**也要把已被控住的、被本免疫覆盖的控制解除。
 * 报障现场 = 一类指挥 `roundRepeat`（战必断金）在**目标行动开始时**按 `lockedCommands` 顺序施加怯战，
 * 若凌统【国士无双】的洞察判定排在战必之后（施法者速度/站位决定），旧实现先落怯战、再挂洞察，
 * 洞察只拦「之后施加」→ 目标本轮仍被怯战；疾战同理（本回合先吃到战必，再获得免疫怯战）。
 *
 * 覆盖范围严格按免疫自身口径：洞察 = 混乱 / 怯战 / 暴走 / 犹豫 / 挑衅；免疫怯战 = 只怯战；
 * 宝物「坚毅」等 `control_immune` = 其 `types` 列出的控制。
 */
function purgeControlsCoveredByImmunity(
  ctx: CombatContext,
  target: UnitState,
  create: CreateStatus
): void {
  let covered: readonly StatusType[] | null = null;
  if (create.type === 'insight') covered = [...CONTROL_STATUS_TYPES, 'taunt'];
  else if (create.type === 'cowardice_immune') covered = ['cowardice'];
  else if (create.type === 'control_immune') covered = create.types;
  if (!covered || covered.length === 0) return;
  const removed = target.statuses.filter((s) => covered!.includes(s.type));
  if (removed.length === 0) return;
  target.statuses = target.statuses.filter((s) => !covered!.includes(s.type));
  for (const s of removed) {
    ctx.events.push({ type: 'status_expired', unitId: target.general.id, statusType: s.type });
  }
}

/** 施加状态（带冲突判定）：
 *  规则：先判战法类型（被动/指挥/主动/追击），再判非「伤害」标签是否冲突
 *  - 同一战法重复触发（同源重挂）：**数值型默认刷新**（数值替换、remaining 取 max，不累加）；
 *    仅带显式叠层标记的（`stack` / `stacks` / `chargesStack`）才累加（步步为营、谋议宏图、银龙冲阵…）；
 *    同类别的同名控制只保留先施加者，目标完成指定次数行动后，在再下一次行动前解除；规避（evasion）为**状态类互斥**——同源重复施加同样不生效（先施加者生效）
 *  - 同类型不同战法 → 冲突：控制/规避/概率规避先施加者生效、增益数值替换取较高（战必 vs 措手不及 / 避其锋芒 vs 共饮避世）
 *  - 不同类型 → 各自计数共存（战必指挥怯战 vs 玄武洰流主动怯战）
 */
function inflictStatusCore(
  ctx: CombatContext,
  target: UnitState,
  create: CreateStatus,
  sourceSkillType: SkillType,
  sourceSkillId: string,
  casterId?: string
): void {
  if ('duration' in create && Array.isArray(create.duration)) {
    const [a, b] = create.duration;
    create = { ...create, duration: ctx.rng.intInclusive(a, b) } as CreateStatus;
  }
  const type = create.type;

  // 免疫优先于控制：获得免疫时解除已被覆盖的「已生效」控制（战必 → 疾战 / 国士无双 的报障现场）
  purgeControlsCoveredByImmunity(ctx, target, create);

  // 审时定计①：敌方被施加**特殊负面效果**前 → 存活携带者按 rate 判定（命中则先结算 output）
  triggerSpecialDebuffBefore(ctx, target, type);
  // 抵御（审时定计② / 七擒七纵）对**一类指挥的预备 / 延迟判定**不生效（用户口径）：战必断金 / 措手不及 /
  // 白衣渡江的预备怯战、帝临回光延迟围困等在窗口内既不掷判定，也不消耗七擒七纵的 7 次计数。
  const resistAllowed = !ctx.resolvingPreparedCommand;
  // 审时定计②：我军被施加挑衅/围困/控制时 → 按 rate 抵御（命中则该次施加整段取消）
  if (resistAllowed && triggerDebuffResist(ctx, target, type)) return;

  // 宝物（用户口径 2026-09-21）+ 陈寿特性（2026-10-16）：**与任何来源都不冲突**，纯提升、可叠加
  // → 跳过后续全部冲突判定，直接入栈。反向同理：它们作为既有状态时也不参与 `sameType` 冲突
  // （见下方 sameType 里对 treasure/chenshou 来源的排除，2026-10-17 报障）。
  if (isTreasureSource(sourceSkillId) || isChenshouSource(sourceSkillId)) {
    pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
    return;
  }

  // 规避（层数式必挡）：**状态类互斥——先施加者生效**。
  // 不论来源战法类型（指挥/主动/被动/追击）、是否同一战法，只要目标身上已有规避，
  // 本次施加一律不生效（不刷新 remaining、不累加层数、不新增实例）。
  // 依据（客户端资源表机制字典静态解析）：「规避」登记为与**任意**战法冲突的效果（0/2 类只与同类型
  // 战法冲突、1 类不参与冲突判定，规避属第三类）；其「次数上限」字段在全部规避槽位恒为 0（= 次数不可
  // 追加），而写「可叠加」的机制该字段为 1~99。官方文案为「免疫接下来受到的 N 次伤害」= 次数，非层数。
  if (type === 'evasion') {
    // 母仪浮梦、九锡黄龙逐人检查剩余规避，铁壁营未用掉的次数也占用规避。
    // 其他战法保留设施豁免。逐条找，避免设施挡在前面时漏查后面的战法规避。
    const includeFacility = sourceSkillId === 'muyi_fumeng' || sourceSkillId === 'jiuxi_huanglong';
    const existing = target.statuses.find(
      (s) => s.type === 'evasion' && s.stacks > 0 && (includeFacility || !isFacilitySource(s.sourceSkillId))
    );
    if (existing?.type === 'evasion') {
      const from = isFacilitySource(existing.sourceSkillId) ? '铁壁营' : skillTypeName(existing.sourceSkillType) + '战法';
      ctx.events.push({
        type: 'status_conflict',
        unitId: target.general.id,
        statusType: type,
        sourceSkillType,
        detail: `规避冲突（已有${from}施加的规避 ${existing.stacks} 层），先施加者生效，未生效`,
      });
      return;
    }
  }

  // 指挥免疫：指挥战法施加的状态整段拦截 —— 象兵「野性」双向（我方指挥增益也吃不到）、
  // 藤甲突击 `commandImmune` 仅对敌方指挥生效（文案「不受敌方指挥战法的影响」）。
  if (sourceSkillType === 'command') {
    const from = casterId ? castUnit(ctx, casterId) : undefined;
    if (isCommandImmuneTarget(ctx, target, sourceSkillType, from)) {
      ctx.events.push({
        type: 'command_immune_blocked',
        unitId: target.general.id,
        skillId: sourceSkillId,
        statusType: type,
      });
      return;
    }
  }

  // 注：曾在此清理 remaining ≤ 0 的「僵尸」同名状态（防止同源重挂累加到已到期实例上）。
  // 新口径（同源默认刷新）下不再需要：刷新会把僵尸实例的 amount/rate 替换为本次值、
  // remaining 取 max，既不累加也不新增实例（怀橘遗亲每回合仍 −10）。
  // 属性升降「之前」判定（举贤决机）：属性状态成功施加**之前**（冲突判定之前）先判一次。
  // 「每种属性单独计算」= 攻击/防御/谋略/速度各是一个状态，这里每个状态各触发一次。
  if (type in ATTR_STAT_KIND && 'amount' in create) {
    const sign = create.amount >= 0 ? 'up' : 'down';
    if (sourceSkillId === 'huangtian_yuyin') {
      // 四项分别比较。冲突不续期，也不触发举贤决机或袭屯夺气。
      const prior = target.statuses.find(s => s.sourceSkillId === sourceSkillId && s.type === type);
      if (prior && 'amount' in prior && Math.sign(prior.amount) === Math.sign(create.amount) &&
          Math.abs(create.amount) <= Math.abs(prior.amount)) {
        ctx.events.push({
          type: 'status_conflict', unitId: target.general.id, statusType: type, sourceSkillType,
          detail: `【黄天余音】${ATTR_STAT_LABEL[type as keyof typeof ATTR_STAT_LABEL]}效果冲突，保留原有效果和时长`,
        });
        return;
      }
    }
    // 逐项判断下限。降至零的当次仍生效，已为零的属性不再施加下降或触发关联战法。
    if (sign === 'down' && effectiveStat(target, ATTR_STAT_KIND[type as keyof typeof ATTR_STAT_KIND]) === 0) return;
    triggerOnAttrChange(ctx, target, sign);
    // 袭屯夺气：被施加属性**下降**效果时跳一次逃兵（每种属性独立计数）——与举贤决机同点（推定）
    if (sign === 'down') triggerPanicOnAttrDown(ctx, target, type);
  }

  // 洞察：免疫控制类效果（混乱/怯战/暴走/犹豫）+ 挑衅（官方【洞察】原文「免疫混乱、犹豫、怯战、
  // 暴走和挑衅效果」；2026-09-21 典藏批次补入 taunt 拦截）
  if ((CONTROL_STATUS_TYPES.includes(type) || type === 'taunt') && hasStatus(target, 'insight')) {
    ctx.events.push({
      type: 'insight_blocked',
      unitId: target.general.id,
      statusType: type,
    });
    return;
  }

  // 免疫怯战（魏武之泽）：只挡怯战、不挡其他控制；同样在施加前判定，免疫状态在则不施加
  if (type === 'cowardice' && hasStatus(target, 'cowardice_immune')) {
    ctx.events.push({
      type: 'cowardice_immune_blocked',
      unitId: target.general.id,
      statusType: type,
    });
    return;
  }

  // 免疫控制（宝物「坚毅」：前 N 回合免疫混乱及暴走）：`types` 内的控制整段拦截
  if (CONTROL_STATUS_TYPES.includes(type)) {
    const immune = target.statuses.find(
      (s): s is Extract<Status, { type: 'control_immune' }> =>
        s.type === 'control_immune' && s.types.includes(type),
    );
    if (immune) {
      ctx.events.push({ type: 'control_immune_blocked', unitId: target.general.id, statusType: type });
      return;
    }
  }

  // 七擒七纵：我方单位**被施加控制效果**时计入共享抵挡计数（敌对来源、且未被洞察 / 免控拦截的才计；
  // 命中则整段抵御不落状态）
  if (resistAllowed && CONTROL_STATUS_TYPES.includes(type) && casterId) {
    const src = castUnit(ctx, casterId);
    if (src && src.side !== target.side && resolveInstanceGuard(ctx, target, 'control', type)) return;
  }

  // 控制时长 +1（宝物「惑言」/「慑心」）：施法者匹配的延时状态消耗 1 次，令本次控制 +1 回合
  if (CONTROL_STATUS_TYPES.includes(type) && casterId &&
      !target.statuses.some(s => s.type === type && s.sourceSkillType === sourceSkillType)) {
    const caster = castUnit(ctx, casterId);
    const extend = caster?.statuses.find(
      (s): s is Extract<Status, { type: 'control_extend' }> =>
        s.type === 'control_extend' &&
        s.charges > 0 &&
        (!s.mainSkillOnly || caster!.general.mainSkillId === sourceSkillId) &&
        (!s.skillTypes || s.skillTypes.includes(sourceSkillType)) &&
        // 宝物「观星」：只认指定控制种类（犹豫）
        (!s.onlyTypes || s.onlyTypes.includes(type)),
    );
    // 宝物「观星」：带几率的延时（缺省 1 = 必定生效），按施法者士气掷一次
    const extendHit =
      !!extend && (extend.chance == null || ctx.rng.chance(moraleTriggerRate(effectiveMorale(caster!), extend.chance)));
    if (caster && extend && extendHit && 'duration' in create && typeof create.duration === 'number') {
      create = { ...create, duration: create.duration + 1 } as CreateStatus;
      extend.charges -= 1;
      if (extend.charges <= 0) caster.statuses = caster.statuses.filter((s) => s !== extend);
    }
    // 宝物「阵舞」：女性携带者用主战法施加控制时，目标「受该控制期间受到的所有伤害提高」
    const amplify = caster?.statuses.find(
      (s): s is Extract<Status, { type: 'treasure_control_amplify' }> =>
        s.type === 'treasure_control_amplify' &&
        (!s.mainSkillOnly || caster!.general.mainSkillId === sourceSkillId),
    );
    if (caster && amplify && 'duration' in create && typeof create.duration === 'number') {
      pushStatus(
        ctx,
        target,
        { type: 'damage_boost', rate: amplify.rate, duration: create.duration, direction: 'taken' },
        amplify.sourceSkillType,
        amplify.sourceSkillId,
        caster.general.id,
      );
    }
  }

  // 持续型急救（皇裔流离/金匮要略）：同为指挥战法的持续型急救互斥——先施加者生效，后施加者被拒；
  // 不同战法类型（被动/主动/追击的急救）各自独立共存
  if (type === 'first_aid') {
    const existing = target.statuses.find((s) => s.type === 'first_aid');
    if (existing && existing.sourceSkillType === 'command' && sourceSkillType === 'command') {
      ctx.events.push({
        type: 'status_conflict',
        unitId: target.general.id,
        statusType: type,
        sourceSkillType,
        detail: `持续型急救冲突（已有${skillTypeName(existing.sourceSkillType)}战法${resolveSkill(ctx, existing.sourceSkillId)?.name ?? existing.sourceSkillId}施加的持续型急救），先施加者生效，未生效`,
      });
      return;
    }
    pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
    return;
  }

  // 休整：挂上时冻结每次恢复值。指挥与主动不同类型共存；同类型不同战法取 healAmount 较高替换。
  if (type === 'rest') {
    const restCreate = create as Extract<CreateStatus, { type: 'rest' }>;
    const caster = casterId ? castUnit(ctx, casterId) : undefined;
    const healAmount = computeRestHealAmount(caster, target, restCreate);
    const sameSource = target.statuses.find(
      (s): s is Extract<Status, { type: 'rest' }> =>
        s.type === 'rest' && s.sourceSkillType === sourceSkillType && s.sourceSkillId === sourceSkillId
    );
    if (sameSource) {
      sameSource.remaining = Math.max(sameSource.remaining, restCreate.duration);
      sameSource.healAmount = healAmount;
      sameSource.startRound = Math.min(sameSource.startRound, restCreate.startRound ?? 1);
      ctx.events.push({
        type: 'status_inflicted',
        unitId: target.general.id,
        statusType: 'rest',
        detail: `休整 刷新 每次恢复 ${healAmount}`,
      });
      return;
    }
    const sameType = target.statuses.find(
      (s): s is Extract<Status, { type: 'rest' }> =>
        s.type === 'rest' && s.sourceSkillType === sourceSkillType && s.sourceSkillId !== sourceSkillId
    );
    if (sameType) {
      if (healAmount > sameType.healAmount) {
        target.statuses = target.statuses.filter((s) => s !== sameType);
        pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
      } else {
        ctx.events.push({
          type: 'status_conflict',
          unitId: target.general.id,
          statusType: 'rest',
          sourceSkillType,
          detail: `休整冲突（已有${skillTypeName(sameType.sourceSkillType)}战法${resolveSkill(ctx, sameType.sourceSkillId)?.name ?? sameType.sourceSkillId}），取较高未替换`,
        });
      }
      return;
    }
    pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
    return;
  }

  // 受击追加攻击标记（忠克猛烈）：独立共存，不参与冲突判定
  if (type === 'retaliate') {
    pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
    return;
  }

  // 控制效果额外 +1 目标（鸾凤和鸣）：正面标记，独立共存、不参与冲突判定（同战法重复施加只刷新，不叠加）
  if (type === 'control_spread') {
    pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
    return;
  }

  // 避锐（疲兵沮意）：层数型吸收标记，不参与冲突判定；同战法重复施加 = 层数累加（每回合 +2）
  if (type === 'avoid_charge') {
    pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
    return;
  }

  // 策略伤害浮动（敛微穷极）：整场光环标记，不参与冲突判定；同战法重复施加只刷新
  if (type === 'strategy_flux') {
    pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
    return;
  }

  // 伤害分摊（言出必克 / 雅虑适时）：独立标记，不参与冲突判定；同战法重复施加叠加分摊次数
  if (type === 'damage_share') {
    pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
    return;
  }

  // DoT（妖术/燃烧/恐慌/动摇）+ 妖术诅咒（curse）+ 引燃标记（ignite）：各自独立共存，不参与冲突判定。
  // 挂上时结算（滞后触发）：施法者可解析时，按挂上时的增伤合计/施法者兵力/目标防御谋略/减伤
  // 预先计算每次跳伤并冻结（stored），之后触发直接打出；施法者不可解析时无 stored，
  // 由 dealDotDamage 回退为触发时实时结算
  const DOT_TYPES: StatusType[] = ['sorcery', 'burning', 'panic', 'unrest', 'curse', 'ignite'];
  if (DOT_TYPES.includes(type)) {
    const caster = casterId ? castUnit(ctx, casterId) : undefined;
    let stored: DotStoredDamage | undefined;
    let appliedCreate: CreateStatus = create;
    if (caster) {
      const dotCreate = create as Extract<CreateStatus, { type: 'sorcery' | 'burning' | 'panic' | 'unrest' | 'curse' | 'ignite' }>;
      // 持节镇西叠层：**挂状态即造成伤害**（用户 2026-11-08 口径）—— 持续伤害只是等条件触发兑现，
      // 所以施加这一刻就该先结算「造成伤害前」的叠层，再用叠层后的属性/增减伤冻结本次伤害。
      // 战报证据（黄盖【烈火焚舟】触发燃烧）：【持节镇西】使【黄盖】谋略提高 31.6 → 该次造成伤害共计提升 114%
      // → 最后才是「【曹操】的燃烧效果已施加」。旧实现在这里漏了叠层，冻结用的是叠层前谋略。
      // 动摇（unrest）是物理 DoT → 叠攻击；其余 DoT 一律谋略。
      triggerStackBuff(ctx, caster, target, dotCreate.type === 'unrest' ? 'physical' : 'strategy');
      // 谋略类 DoT 同样吃「策略伤害浮动」（用户 2026-10-24 报障：燃烧伤害率不随刘徽变化）；
      // 动摇是物理 DoT，不参与。DoT 在挂上时冻结，所以系数取施加当回合的档位。
      let dotRate = dotCreate.rate;
      if (dotCreate.type !== 'unrest') {
        const fluxHit = strategyFluxHit(ctx, caster);
        if (fluxHit) {
          dotRate = roundRate(dotRate * (fluxHit.factor / 100));
          appliedCreate = { ...dotCreate, rate: dotRate } as CreateStatus;
        }
      }
      stored = computeDotTickDamage(ctx, caster, target, {
        rate: dotRate,
        ...(dotCreate.type === 'unrest'
          ? { sourceAttack: dotCreate.sourceAttack ?? effectiveStat(caster, 'attack') }
          : { sourceStrategy: dotCreate.sourceStrategy ?? effectiveStat(caster, 'strategy') }),
        sourceSkillId,
        dotType: dotCreate.type,
      });
    }
    pushStatus(ctx, target, appliedCreate, sourceSkillType, sourceSkillId, casterId, stored);
    return;
  }

  // 受击判定标记（举义诛暴）：同战法重复施加 = **刷新剩余次数与参数**（每次发动重新给 N 次机会，
  // 不累加成 2N）；不同战法（不同 sourceSkillId）各自独立共存。不按回合递减，只由受击消耗。
  if (type === 'hurt_control') {
    const hcCreate = create as Extract<CreateStatus, { type: 'hurt_control' }>;
    const controlNames = hcCreate.controls.map(statusName).join('/');
    const existing = target.statuses.find(
      (s): s is Extract<Status, { type: 'hurt_control' }> =>
        s.type === 'hurt_control' && s.sourceSkillId === sourceSkillId
    );
    if (existing) {
      existing.charges = Math.max(existing.charges, hcCreate.charges);
      existing.rate = hcCreate.rate;
      existing.controls = [...hcCreate.controls];
      existing.controlDuration = hcCreate.duration;
      existing.sourceUnitId = casterId ?? existing.sourceUnitId;
      existing.appliedRound = ctx.currentRound;
      ctx.events.push({
        type: 'status_inflicted',
        unitId: target.general.id,
        statusType: type,
        detail: `受到下 ${existing.charges} 次伤害时，各有 ${Math.round(existing.rate * 100)}% 几率陷入${controlNames}状态之一，持续 ${existing.controlDuration} 回合`,
      });
      return;
    }
    pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
    return;
  }

  // 增减伤方向：damage_boost 按方向匹配（造成侧与受到侧各自独立，不互相冲突/累加）
  const boostDir = type === 'damage_boost' ? (create.type === 'damage_boost' ? (create.direction ?? 'taken') : undefined) : undefined;

  // 同一战法此前施加过的同名效果（damage_boost 需同方向且过滤维一致；
  // 方圆普攻减伤 vs 主动/追击增伤是两段独立效果，不得把 rate 累成 −0.032）
  const sameSource = target.statuses.find(
    (s) =>
      s.type !== 'first_aid' &&
      s.type !== 'rest' &&
      s.type === type &&
      s.sourceSkillType === sourceSkillType &&
      s.sourceSkillId === sourceSkillId &&
      (boostDir === undefined || !('direction' in s) || s.direction === boostDir) &&
      sameDamageBoostFilter(s, create)
  );
  // 同战法类型、不同战法施加的同名效果（damage_boost 需同方向）。
  // 增减伤 / 属性类必须找同号：跳过反号实例。否则 find 先命中方圆 −20% basic，
  // 大赏 +30% 被当成「正负相反、共存」，同号的 +16.8% 永远进不了取较高。
  const sameTypeUsesSign =
    type === 'damage_boost' ||
    type === 'morale_boost' || // 士气提高 / 降低：两个方向都不与任何效果冲突，由 effectiveMorale 逐实例相加（2026-10-18）
    type === 'attack_buff' || type === 'defense_buff' ||
    type === 'strategy_buff' || type === 'speed_buff';
  const incomingSign = sameTypeUsesSign ? conflictSign(statusValue(create)) : undefined;
  // 增减伤「分类键」（大类|小类）：分类不同的增伤/减伤是**不同效果**，各自共存进加算池，
  // 不得被判同类取较高吞掉（用户口径 2026-09-16：【攻击伤害提高】+【主动战法伤害提高】直接相加）。
  // 非增减伤一律 undefined → 不进这道闸门，属性类/控制类行为不变。
  const incomingClass = createClassKey(create);
  // 称号特殊效果（2026-12 桃园结义）与任何战法互不冲突：双向跳过「同类取较高」；
  // 同源叠层仍走 above 的 sameSource 分支。
  const sameType = isTitleSourceId(sourceSkillId) ? undefined : target.statuses.find(
    (s) =>
      s.type !== 'first_aid' &&
      s.type !== 'rest' &&
      s.type === type &&
      s.sourceSkillType === sourceSkillType &&
      s.sourceSkillId !== sourceSkillId &&
      !isTitleSourceId(s.sourceSkillId) &&
      // 宝物 / 陈寿特性「与任何来源都不冲突」是对称的：它们作为**既有方**时也不能被别的战法
      // 判成同类去「取较高」，否则宝物给的一条减伤会把战法叠层吞掉（2026-10-17 报障：
      // 鲁肃 济世 5% 减伤 → 同仇敌忾每层被判「减伤冲突，数值取较高 0.05」，层数永远叠不上去）。
      !isTreasureSource(s.sourceSkillId) &&
      !isChenshouSource(s.sourceSkillId) &&
      // 设施（四大营）与宝物/陈寿同口径：作为既有状态时不参与同类冲突。
      // 铁壁营与规避的冲突已在专用分支处理。
      !isFacilitySource(s.sourceSkillId) &&
      // 分类键同类才冲突；减伤侧「全域 ⊇ 攻击/谋略」按同类处理（见 classKeysConflict，用户 2026-11-24）
      (incomingClass === undefined || classKeysConflict(s, create)) &&
      (boostDir === undefined || !('direction' in s) || s.direction === boostDir) &&
      (incomingSign === undefined || conflictSign(statusValue(s)) === incomingSign)
  );
  // 不同战法类型施加的同名效果
  const diffType = target.statuses.find((s) => s.type !== 'first_aid' && s.type !== 'rest' && s.type === type && s.sourceSkillType !== sourceSkillType);

  if (sameSource) {
    // 更强的黄天余音覆盖旧效果，从本次施加开始独立计时。
    if (sourceSkillId === 'huangtian_yuyin' && type in ATTR_STAT_KIND) {
      target.statuses = target.statuses.filter(s => s !== sameSource);
      pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
      return;
    }
    // 凤仪亭只拒绝重复增伤。保留已有层数和到期时间，后续猛攻仍独立排入队列。
    if (type === 'damage_boost' && sourceSkillId === 'fengyiting') {
      ctx.events.push({
        type: 'status_conflict', unitId: target.general.id, statusType: type, sourceSkillType,
        detail: '【凤仪亭】增伤仍在生效，本次增伤冲突，层数和持续时间不变',
      });
      return;
    }
    // 概率规避（列营守险）：状态类，同源重挂同样冲突——不施加、不刷新（用户口径）。
    // 旧实现会落到下方「刷新 remaining、保留旧 charges」兜底分支，等于静默续命。
    if (type === 'evade_chance') {
      ctx.events.push({
        type: 'status_conflict',
        unitId: target.general.id,
        statusType: type,
        sourceSkillType,
        detail: '规避效果冲突（已有同来源的概率规避），先施加者生效，未生效',
      });
      return;
    }
    // 次数型下一次增减伤 / 待生效暴走 / 待生效怯战：已有则不刷新，避免叠加或永控
    if (type === 'damage_boost' && create.type === 'damage_boost' && create.charges != null && !create.chargesStack) return;
    if ((type === 'rampage' || type === 'cowardice') && create.type === type && create.pendingNextAct) return;
    /**
     * 控制类（混乱 / 暴走 / 怯战 / 犹豫）：包内 `replace_type = 3`「不叠加 · 先施加者生效」——
     * **同源重挂同样不生效**：不新增实例、不刷新 `remaining`、不顺延时长，只留一条可见战报。
     * 用户 2026-10-19 口径（原话）：「包内状态类不是不可叠加吗，也就是冲突无法生效」。
     * 旧实现走下方「默认刷新」兜底（`remaining = max(旧, 新)`），等于同战法每命中一次就续命：
     * 实测【双艳】20 局里 37.3% 的控制施加都是在续时长（79 新增 / 47 刷新），控制因此可长期锁人。
     * ⚠️ 待生效（`pendingNextAct`）的暴走/怯战在上一条已静默返回，不走这里。
     */
    // 驱虎吞狼重复施加围困时保留原期限，直伤与诛杀仍各自结算。
    if (CONTROL_STATUS_TYPES.includes(type) || (type === 'siege' && sourceSkillId === 'quhu_tunlang')) {
      ctx.events.push({
        type: 'status_conflict',
        unitId: target.general.id,
        statusType: type,
        sourceSkillType,
        detail: `${statusName(type)}已生效（先施加者生效，本次不生效）`,
      });
      return;
    }
    // 同战法同过滤维叠层达到 maxStacks 后不再加 rate（文德椒房 3 / 张昭 竭忠尽智 2）
    if (type === 'damage_boost' && create.type === 'damage_boost' && create.maxStacks != null) {
      const stacks = (sameSource as { stacks?: number }).stacks ?? 1;
      if (stacks >= create.maxStacks) return;
    }
    if (type === 'damage_reduce' && create.type === 'damage_reduce' && create.maxStacks != null) {
      const stacks = (sameSource as { stacks?: number }).stacks ?? 1;
      if (stacks >= create.maxStacks) return;
    }
    // （规避已在上方入口按「状态类互斥」拦截：同源重复施加同样不生效，故此处无 evasion 特例）
    // 显式叠层标记（官方文案写「可叠加」/「层数」，含 skill_range_buff 等数值型）→ 数值累加；其余默认刷新
    if (isExplicitStackCreate(create)) {
      if ('amount' in sameSource && 'amount' in create) {
        // 层数上限（兵贵神速「防御 +10，可叠加 8 次」）：已达上限不再累加
        const cap = (create as { maxStacks?: number }).maxStacks;
        if (cap != null && ((sameSource as { stacks?: number }).stacks ?? 1) >= cap) return;
        sameSource.amount += create.amount;
        if (cap != null) {
          (sameSource as { stacks?: number }).stacks = ((sameSource as { stacks?: number }).stacks ?? 1) + 1;
        }
        // 官方口径（疮痍累身截图）：同类属性增益重复施加 → 「【周泰】的攻击属性提高效果刷新了」
        if (type in ATTR_STAT_LABEL) {
          const label = ATTR_STAT_LABEL[type as keyof typeof ATTR_STAT_LABEL];
          ctx.events.push({
            type: 'status_changed',
            unitId: target.general.id,
            statusType: type,
            detail: `${label}${create.amount >= 0 ? '提高' : '降低'}效果刷新了`,
          });
        }
      } else if ('rate' in sameSource && 'rate' in create) {
        sameSource.rate += create.rate;
        // 叠层计数（银龙冲阵 / 张昭 竭忠尽智）：带上限的增减伤每层 +1
        if ((type === 'damage_boost' || type === 'damage_reduce') && 'stacks' in sameSource) {
          (sameSource as { stacks?: number }).stacks = (sameSource.stacks ?? 1) + ('stacks' in create ? (create.stacks ?? 1) : 1);
        }
      }
      if ('remaining' in sameSource) {
        sameSource.remaining = Math.max(sameSource.remaining, 'duration' in create ? remainingFromDuration(create.duration) : sameSource.remaining);
      }
      /**
       * 反击同战法重挂：刷新 appliedRound，并沿用本次 rate。
       * 否则第 2 回合 roundStartRepeat 只续 remaining，行动开始时 markStatusesOnActStart
       * 会把 appliedRound=1 当成「上回合施加」递减掉，本回合行动后反击失效。
       */
      if (sameSource.type === 'counter' && create.type === 'counter') {
        sameSource.appliedRound = ctx.currentRound;
        sameSource.rate = create.rate;
      }
      // 士气提高同战法累加需发战报（谋议宏图：8→16→32），否则回合前叠层无事件
      if (sameSource.type === 'morale_boost' && 'amount' in sameSource) {
        const durText = sameSource.remaining >= 999 ? '持续至战斗结束' : `持续 ${sameSource.remaining} 回合`;
        ctx.events.push({
          type: 'status_inflicted',
          unitId: target.general.id,
          statusType: 'morale_boost',
          detail: moraleChangeDetail(target, sameSource.amount, durText),
        });
      }
      if (sameSource.type === 'damage_boost' && create.type === 'damage_boost' && create.chargesStack && 'rate' in sameSource) {
        const pct = Math.round(Math.abs(sameSource.rate) * 100);
        const dirName = sameSource.direction === 'caused' ? '造成的' : '受到的';
        const verb = sameSource.rate < 0 && pct > 90 ? '大幅降低' : `${sameSource.rate >= 0 ? '提高' : '降低'} ${pct}%`;
        ctx.events.push({
          type: 'status_inflicted',
          unitId: target.general.id,
          statusType: 'damage_boost',
          detail: `下一次${dirName}伤害${verb}`,
        });
      }
      return;
    }

    // —— 默认刷新（同源重复施加同一数值型效果）——
    // 数值替换为本次的 amount / rate（不回加），remaining = max(旧, 新)（用户口径）。
    if ('amount' in sameSource && 'amount' in create) {
      sameSource.amount = create.amount;
      if ('percent' in sameSource || 'percent' in create) {
        (sameSource as { percent?: boolean }).percent = Boolean('percent' in create && create.percent);
      }
      // 属性刷新：发与首次施加同类型的事件（战报可见「降低了10（刷新）」，不新增状态实例）
      if (type in ATTR_STAT_LABEL) {
        const label = ATTR_STAT_LABEL[type as keyof typeof ATTR_STAT_LABEL];
        const pctText = 'percent' in create && create.percent ? '%' : '';
        ctx.events.push({
          type: 'status_inflicted',
          unitId: target.general.id,
          statusType: type,
          detail: `${label}${create.amount >= 0 ? '提高' : '降低'}了${Math.abs(create.amount)}${pctText}（刷新）`,
        });
      }
    } else if ('rate' in sameSource && 'rate' in create) {
      sameSource.rate = create.rate;
    }
    if ('remaining' in sameSource) {
      sameSource.remaining = Math.max(sameSource.remaining, 'duration' in create ? remainingFromDuration(create.duration) : sameSource.remaining);
    }
    // 衰减类状态（decayFifths / decayEighths）同源重挂 = 刷新：份数与满额率重置
    // （断首何怒「每回合行动时使自身受到的所有伤害降低 80%」——每回合回满额）
    refreshDecayCounters(sameSource, create);
    // 反击同战法重挂：刷新 appliedRound（原因同上；rate 已在上方替换）
    if (sameSource.type === 'counter' && create.type === 'counter') {
      sameSource.appliedRound = ctx.currentRound;
    }
    return;
  }

  // 士气增减（morale_boost，**两个方向都算**）：**不与任何效果冲突**——不同战法的士气提升/降低
  // 各自独立共存，由 `effectiveMorale` 逐实例相加。
  //   · 正值：用户 2026-09-22 口径（司马炎【谋议宏图】+8 与 司马徽【徽言龙凤】+10 同时生效）；
  //   · 负值：用户 2026-10-18 口径（原话）「士气降低/提高都是不和任何效果冲突的，可稳定触发不冲突」
  //     ——旧实现让负值走「同号取较高」，两条不同战法的士气降低互相顶掉（烈火焚舟引爆 −10 与本方
  //     其他士气削减并存时只剩一条），实测与口径不符。
  // 同源重挂仍在上方按刷新 / 显式叠层（谋议宏图 stack）处理 —— 官方未写「可叠加」的同源重复触发
  // 不累加（如烈火焚舟反复引爆，目标士气稳定 −10）。
  if (type === 'morale_boost' && create.type === 'morale_boost') {
    pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
    return;
  }

  if (sameType) {
    // ── 减伤「全域 ↔ 限定伤害类型」冲突：按**伤害类型维拆分**，不整条替换 ──
    // 用户 2026-11-24 口径（现场：于禁【当敌制决】「受到的所有伤害降低 50%」+【一夫当关】
    // 「受到的攻击伤害降低」在模拟器里叠成 100%）：官方「受到所有伤害降低」= 攻击伤害降低 +
    // 谋略伤害降低两条，故与限定类型的减伤在交集维上冲突、数值取较高（见 classKeysConflict）。
    // ⚠️ 不能退回「整条取较高替换」：那样被顶掉一侧的**另一维**减伤会一起消失
    // （全域 50% 被「受攻击伤害降低 95%」顶掉 → 策略伤害从此没有减伤）。
    if (
      sameType.type === 'damage_reduce' &&
      create.type === 'damage_reduce' &&
      (sameType.damageType === undefined) !== (create.damageType === undefined)
    ) {
      const limitedDim = (sameType.damageType ?? create.damageType)!;
      const otherDim = limitedDim === 'physical' ? 'strategy' : 'physical';
      const allRate = sameType.damageType === undefined ? sameType.rate : create.rate;
      const limitedRate = sameType.damageType === undefined ? create.rate : sameType.rate;
      const kept = Math.max(allRate, limitedRate);
      if (sameType.damageType === undefined) {
        // 既有 = 全域条：降为「另一维」保留其原值，交集维交给本次施加的限定条
        sameType.damageType = otherDim;
        pushStatus(ctx, target, { ...create, damageType: limitedDim, rate: kept }, sourceSkillType, sourceSkillId, casterId);
      } else {
        // 既有 = 限定条：交集维取较高，另补一条全域的「另一维」
        sameType.rate = kept;
        pushStatus(ctx, target, { ...create, damageType: otherDim, rate: allRate }, sourceSkillType, sourceSkillId, casterId);
      }
      ctx.events.push({
        type: 'status_conflict',
        unitId: target.general.id,
        statusType: 'damage_reduce',
        sourceSkillType,
        detail: `减伤冲突（「受到的所有伤害降低」按攻击/策略两维拆分，${damageKindText(limitedDim)}维取较高 ${Math.round(kept * 100)}%）`,
      });
      return;
    }

    // 同类型不同战法：冲突
    // 概率规避（列营守险）是状态类：不同来源同样先施加者生效、后施加者被拒（与同源冲突口径一致）
    // 反击 / 分兵（用户 2026-09-20 口径）：同为**状态类**效果——不同来源不可叠加，先施加者生效、后施加者被拒
    if (
      sameType.type === 'confusion' ||
      sameType.type === 'rampage' ||
      sameType.type === 'cowardice' ||
      sameType.type === 'hesitation' ||
      sameType.type === 'combo' ||
      sameType.type === 'evade_chance' ||
      sameType.type === 'counter' ||
      sameType.type === 'split'
    ) {
      // 控制 / 状态类：先施加者生效，后施加者被拒
      const detail = sameType.type === 'evade_chance'
        ? '规避效果冲突（已有效果），先施加者生效，未生效'
        : sameType.type === 'counter'
          ? '反击冲突（已有反击效果），先施加者生效，未生效'
          : sameType.type === 'split'
            ? '分兵冲突（已有分兵效果），先施加者生效，未生效'
            : `${statusName(sameType.type)}冲突（已有${skillTypeName(sameType.sourceSkillType)}战法施加的${statusName(sameType.type)}），未生效`;
      ctx.events.push({
        type: 'status_conflict',
        unitId: target.general.id,
        statusType: sameType.type,
        sourceSkillType,
        detail,
      });
      return;
    }
    // 增减伤（damage_boost）：**同分类键 + 同类型不同战法**才冲突、数值取较高替换（用户确认——大赏三军 30% 与
    // 奋疾先登叠层同为指挥增伤互相冲突替换，不叠加）。分类键（大类|小类，见 damageClassKey）不同 →
    // 两者在 sameType 查找阶段就已错过，走下方「不同类型各自共存」新增独立实例、进同一加算池。
    // 奋疾先登自身的层数计数与满层触发攻击
    // 独立于增伤状态冲突（actLayerCounters 战法级计数），层照叠、满 5 层照砍。
    // 银龙冲阵等带 stacks 上限的增减伤各自独立计数（施加方自行封顶）。
    // **正负号相反（增伤 vs 减伤，如无心恋战 -30% 与奋疾先登叠层 +32%）不冲突、各自共存**，
    // 由 buffMult 单一总和模型互相抵消（率土增伤减伤加算）——避免「增伤冲突」误报与减伤被替换吞掉。
    // 属性类（attack/defense/strategy/speed_buff）：按正负分桶——
    // 一减一增（如曹操魏武之世速度-15 与张辽其疾如风速度+41）互不冲突，各自共存；
    // 同号才冲突：数值替换取较高、持续取较长
    const isAttrBuff =
      sameType.type === 'attack_buff' || sameType.type === 'defense_buff' ||
      sameType.type === 'strategy_buff' || sameType.type === 'speed_buff';
    const isBoost = sameType.type === 'damage_boost';
    const isMorale = sameType.type === 'morale_boost';
    const incomingVal = statusValue(create);
    const curVal = statusValue(sameType);
    if ((isAttrBuff || isBoost || isMorale) && conflictSign(incomingVal) !== conflictSign(curVal)) {
      // 正负相反 → 不冲突，新增独立实例共存（增伤与减伤由 buffMult 单一总和模型互相抵消）
      pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
      return;
    }
    // 增益（或同号属性类）：数值替换取较高，持续取较长
    if (incomingVal > curVal) {
      if (sameType.type === 'attack_buff' || sameType.type === 'defense_buff' || sameType.type === 'strategy_buff' || sameType.type === 'speed_buff' || sameType.type === 'damage_reduce' || sameType.type === 'damage_boost' || sameType.type === 'heal_boost' || sameType.type === 'trigger_boost' || sameType.type === 'morale_boost' || sameType.type === 'ignore_def') {
        // 维度不同（点数 vs 百分比）无法直接比较时，后施加者替换
        const sameDim =
          ('amount' in sameType && 'amount' in create) &&
          ('percent' in sameType ? Boolean(sameType.percent) : false) ===
            ('percent' in create ? Boolean(create.percent) : false);
        if (sameDim) {
          if ('amount' in sameType && 'amount' in create) sameType.amount = create.amount;
          else if ('rate' in sameType && 'rate' in create) sameType.rate = create.rate;
        } else {
          // 异维替换：直接替换数值与模式
          if ('amount' in sameType && 'amount' in create) {
            sameType.amount = create.amount;
            (sameType as { percent?: boolean }).percent = Boolean('percent' in create && create.percent);
          } else if ('rate' in sameType && 'rate' in create) {
            sameType.rate = create.rate;
          }
        }
        if (create.type === 'trigger_boost' && sameType.type === 'trigger_boost') {
          sameType.skillTypes = create.skillTypes;
          sameType.additive = create.additive;
          // ⚠️ 过滤维必须「有则写、无则清」—— `sameType` 是**已存在的状态对象**，只在胜出时改字段，
          //    若新状态没带某过滤维而旧状态带过，旧值会残留到新状态上。后果：宝物「英勇 / 筹算 /
          //    熟虑 / 机敏」与「甚陷不惧」「侵掠如火」等发动率提升互相覆盖时，过滤维错配 →
          //    发动率词条静默失效（或反过来错误地全战法生效）。
          sameType.mainSkillOnly = create.mainSkillOnly;
          sameType.attackSkillsOnly = create.attackSkillsOnly;
          sameType.strategySkillsOnly = create.strategySkillsOnly;
          sameType.damageSkillsOnly = create.damageSkillsOnly;
          sameType.preparedOnly = create.preparedOnly;
          sameType.expireAfterOwnAct = create.expireAfterOwnAct;
          sameType.charges = create.charges;
        }
        // 增减伤过滤元数据随胜者走（与 trigger_boost.skillTypes 同理）：有则写入，缺省则清掉败者残留
        if (
          (create.type === 'damage_boost' && sameType.type === 'damage_boost') ||
          (create.type === 'damage_reduce' && sameType.type === 'damage_reduce')
        ) {
          applyDamageFilterFromWinner(sameType, create);
          // 衰减类状态（decayFifths / decayEighths）胜者重挂 = 刷新：份数与满额率重置
          refreshDecayCounters(sameType, create);
        }
        sameType.sourceSkillId = sourceSkillId;
        if (casterId) (sameType as { sourceUnitId?: string }).sourceUnitId = casterId;
      }
    }
    // （规避无 remaining / duration 字段，已在入口按状态类互斥拦截，不走到这里）
    if ('remaining' in sameType && 'duration' in create) {
      sameType.remaining = Math.max(sameType.remaining, remainingFromDuration(create.duration));
    }
    ctx.events.push({
      type: 'status_conflict',
      unitId: target.general.id,
      statusType: sameType.type,
      sourceSkillType,
      detail: `${statusName(sameType.type)}冲突，数值取较高 ${Math.max(incomingVal, curVal)}`,
    });
    return;
  }

  // 不同类型：各自计数共存（新增独立实例）
  pushStatus(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
}

/**
 * 特殊负面效果清单（审时定计）：挑衅 / 围困 / 控制四类（官方式列举口径，配合本法段二推定）
 * **+ 全部持续伤害类负面**（2026-10-26 用户报障后补）。
 *
 * 报障（用户原话）：「庞统 程昱组队时，庞统施加 dot 负面前没有正确施加程昱增伤，
 * 导致 dot 吃不到程昱审时定计的增伤」。
 * 根因不是顺序：`inflictStatusCore` 顶部就先跑本判定（`triggerSpecialDebuffBefore`），
 * 命中后 +30% taken 入栈，之后才轮到 DoT 冻结（`computeDotTickDamage` 读 `damageBoosts` 的
 * caused × taken 与 `sumReduce`）。漏的只是**清单**——恐慌 / 燃烧 / 妖术 / 妖术诅咒 / 引燃 /
 * 动摇都不在清单里，于是庞统【密谋定蜀】的两个 DoT（panic + curse）一次判定都不掷，
 * 冻结里永远缺这一层增伤；直伤段（strategy_damage）能吃到，才显得「只有 DoT 吃不到」。
 *
 * 口径：**持续伤害类负面属于「特殊负面效果」** —— 它们都是施加在敌方身上、且需要「施加前」这一拍
 * 就完成判定的负面（冻结型，晚了就补不回来）。动摇 `unrest`（张姬·将门虎女，物理逃兵）同样在列。
 * 数值型增益/减益（damage_reduce、属性 buff、evasion 等）仍不在清单。
 */
const SPECIAL_DEBUFF_TYPES: StatusType[] = [
  // 挑衅 / 围困 / 控制四类（混乱 / 暴走 / 怯战 / 犹豫）
  'taunt',
  'siege',
  'confusion',
  'rampage',
  'cowardice',
  'hesitation',
  // 持续伤害类负面：恐慌 / 燃烧 / 妖术 / 妖术诅咒 / 引燃 / 动摇
  'panic',
  'burning',
  'sorcery',
  'curse',
  'ignite',
  'unrest',
];

/**
 * 「敌方被施加特殊负面效果前」判定（审时定计，XP程昱）：目标为某存活携带者的**敌方**且本次状态属于
 * 特殊负面清单时，按 `rate` 判定（士气修正，逐次发 skill_trigger）；命中则对该目标结算 `output`。
 * `ctx.resolvingSpecialDebuff` 防递归（判定段自身挂负面时不回灌）。
 */
function triggerSpecialDebuffBefore(ctx: CombatContext, target: UnitState, statusType: StatusType): void {
  if (ctx.resolvingSpecialDebuff) return;
  if (!SPECIAL_DEBUFF_TYPES.includes(statusType)) return;
  // 目标的对侧 = 携带者所在侧（目标的敌方为我军）
  const casters = target.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const caster of casters) {
    if (!caster.alive) continue;
    for (const id of caster.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (skill?.type !== 'command' || !skill.specialDebuffBefore) continue;
      const morale = effectiveMorale(caster);
      const rate = moraleTriggerRate(morale, skill.specialDebuffBefore.rate);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        targetId: target.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(skill.specialDebuffBefore.rate * 100),
        morale,
      });
      if (!success) continue;
      ctx.resolvingSpecialDebuff = true;
      try {
        executeSkillOutputs(ctx, caster, skill, [target], skill.specialDebuffBefore.output);
      } finally {
        ctx.resolvingSpecialDebuff = false;
      }
    }
  }
}

/**
 * 「我军全体被施加挑衅/围困/控制效果时」抵御（审时定计，XP程昱）：目标为某存活携带者的**同侧**单位
 * 且本次状态在 `statuses` 清单内时，按 `rate` 判定（士气修正）；命中则该次施加**整段取消**并返回 true
 * （调用方直接 return，不落状态、不刷新、不叠加）。
 */
/**
 * 「我军群体受到的前 N 次伤害或控制效果，每次有 rate 几率规避 / 抵御，N 次结束后惩罚造成伤害最高者」
 * （七擒七纵）：我军**共享**一个计数，`kind:'damage'` = 受到伤害实例、`kind:'control'` = 将被施加控制。
 * 每次判定都消耗 1 次计数（无论成败）——官方「前 7 次…每次都有 50% 几率」，7 次结束后立即惩罚。
 * 返回 true = 本次整段化解（伤害 = 完全规避 / 控制 = 抵御不落状态）。
 */
function resolveInstanceGuard(
  ctx: CombatContext,
  victim: UnitState,
  kind: 'damage' | 'control',
  statusType?: StatusType
): boolean {
  const team = victim.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const caster of team) {
    if (!caster.alive) continue;
    for (const id of caster.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      const cfg = skill?.type === 'command' ? skill.instanceGuard : undefined;
      if (!skill || !cfg) continue;
      ctx.instanceGuards ??= new Map();
      const key = `${caster.general.id}:${skill.id}`;
      const state = ctx.instanceGuards.get(key) ?? { used: 0, fired: false };
      if (state.used >= cfg.count || state.fired) continue;
      const morale = effectiveMorale(caster);
      const rate = moraleTriggerRate(morale, cfg.rate);
      const success = ctx.rng.chance(rate);
      state.used += 1;
      if (state.used >= cfg.count) state.fired = true;
      ctx.instanceGuards.set(key, state);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        targetId: victim.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(cfg.rate * 100),
        morale,
      });
      if (success) {
        // 化解：伤害 = 完全规避（evasion_blocked）/ 控制 = 抵御不落状态（status_resisted）
        if (kind === 'control' && statusType) {
          ctx.events.push({ type: 'status_resisted', unitId: victim.general.id, skillId: skill.id, statusType });
        } else {
          ctx.events.push({
            type: 'evasion_blocked',
            unitId: victim.general.id,
            sourceId: '',
            remainingStacks: Math.max(0, cfg.count - state.used),
          });
        }
      }
      // 第 N 次计满 → 立即惩罚「造成伤害累计最高的敌方单体」
      if (state.fired) fireInstanceGuardPunish(ctx, caster, skill, cfg.punish);
      return success;
    }
  }
  return false;
}

/** 七擒七纵：对**造成伤害累计最高**的敌方单体结算惩罚 output（同战法距离内任意，不按距离筛选） */
function fireInstanceGuardPunish(
  ctx: CombatContext,
  caster: UnitState,
  skill: Skill,
  punish: SkillOutput[]
): void {
  const enemies = (caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam).filter((u) => u.alive);
  if (enemies.length === 0) return;
  const totals = ctx.damageDealtTotals ?? new Map<string, number>();
  const target = enemies.reduce((best, u) =>
    (totals.get(u.general.id) ?? 0) > (totals.get(best.general.id) ?? 0) ? u : best
  );
  executeSkillOutputs(ctx, caster, skill, [target], punish);
}

/**
 * 敌军全体累计造成 N 次伤害后置位（正始之变）：`applyDamage` 内按「伤害来源属于施法者对侧」计数；
 * 达到 `count` 后登记**下一回合开始**的 output（目标到点时重选）并开启 allyRecast 窗口。
 * 计数走 `ctx.enemyDamageCounters`（键 `${casterId}:${skillId}`），每场战斗只触发一次。
 */
function noteEnemyDamageThreshold(ctx: CombatContext, source?: UnitState): void {
  if (!source) return;
  for (const side of [ctx.myTeam, ctx.enemyTeam]) {
    for (const caster of side) {
      for (const id of caster.general.commandSkillIds) {
        const skill = resolveSkill(ctx, id);
        const cfg = skill?.type === 'command' ? skill.enemyDamageThreshold : undefined;
        if (!skill || !cfg) continue;
        // 「敌军全体」= 施法者对侧单位打出的伤害
        if (source.side === caster.side) continue;
        ctx.enemyDamageCounters ??= new Map();
        const key = `${caster.general.id}:${skill.id}`;
        const count = (ctx.enemyDamageCounters.get(key) ?? 0) + 1;
        if (count > cfg.count) continue;
        ctx.enemyDamageCounters.set(key, count);
        if (count < cfg.count || !caster.alive) continue;
        // 达标：下回合开始由施法者发动（目标到点时重选）
        ctx.pendingRoundOutputs ??= [];
        ctx.pendingRoundOutputs.push({
          atRound: ctx.currentRound + 1,
          casterId: caster.general.id,
          skillId: skill.id,
          targetIds: [],
          targetSide: cfg.targetSide ?? 'enemy',
          targetMode: cfg.targetMode ?? 'group',
          groupCount: 2,
          output: cfg.output,
        });
        ctx.skillRecastWindows ??= new Map();
        ctx.skillRecastWindows.set(key, ctx.currentRound + cfg.windowRounds);
      }
    }
  }
}

/**
 * 友军「再次发动」窗口判定（正始之变）：带 `enemyDamageThreshold` 的战法只在门槛达标后开启的窗口内生效
 * （未达标 = 不生效）；无门槛战法（赐剑长驱）整场生效。
 */
function recastWindowActive(
  ctx: CombatContext,
  caster: UnitState,
  skill: Extract<Skill, { type: 'command' }>
): boolean {
  if (!skill.enemyDamageThreshold) return true;
  const until = ctx.skillRecastWindows?.get(`${caster.general.id}:${skill.id}`);
  return until != null && ctx.currentRound <= until;
}

/**
 * 一类指挥「预备 / 延迟判定」窗口（用户口径）：窗口内执行的效果视为「一类指挥的预备控制 / 预备负面」，
 * 抵御（审时定计 `debuffResist` / 七擒七纵 `instanceGuard` 控制分支）对它**不生效**（不掷判定、不计次）。
 * 只包住 `executeSkillOutputs` 调用本身；try/finally 还原上一个值，可重入、嵌套安全。
 */
function runAsPreparedCommand<T>(ctx: CombatContext, fn: () => T): T {
  const prev = ctx.resolvingPreparedCommand;
  ctx.resolvingPreparedCommand = true;
  try {
    return fn();
  } finally {
    ctx.resolvingPreparedCommand = prev;
  }
}

function triggerDebuffResist(ctx: CombatContext, target: UnitState, statusType: StatusType): boolean {
  const team = target.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const caster of team) {
    if (!caster.alive) continue;
    for (const id of caster.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (skill?.type !== 'command' || !skill.debuffResist) continue;
      if (!skill.debuffResist.statuses.includes(statusType)) continue;
      const morale = effectiveMorale(caster);
      const rate = moraleTriggerRate(morale, skill.debuffResist.rate);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        targetId: target.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(skill.debuffResist.rate * 100),
        morale,
      });
      if (success) {
        ctx.events.push({
          type: 'status_resisted',
          unitId: target.general.id,
          skillId: skill.id,
          statusType,
        });
        return true;
      }
    }
  }
  return false;
}

/**
 * 施加状态入口（包装 `inflictStatusCore`）：状态落库后再跑「我军全体士气提升时」监听
 * （佐命晋武）——无论新建实例、同源刷新还是显式叠层，只要本次是**正士气提升**都算一次触发。
 */
export function inflictStatus(
  ctx: CombatContext,
  target: UnitState,
  create: CreateStatus,
  sourceSkillType: SkillType,
  sourceSkillId: string,
  casterId?: string
): void {
  inflictStatusCore(ctx, target, create, sourceSkillType, sourceSkillId, casterId);
  const amount = 'amount' in create ? (create as { amount?: number }).amount : undefined;
  if (create.type === 'morale_boost' && amount != null && amount > 0) {
    triggerOnMoraleRaise(ctx, target);
  }
}

/**
 * 同源 damage_boost 只有过滤维（来源 / 战法类型 / 伤害类型 / 有无 charges）一致才视为同一条、允许累加。
 * charges 只比「有/无」，不比具体次数。过滤维不同则视为独立效果（火兽冲锋常驻 vs 次数刀）。
 * 非 damage_boost 一律视为可累加。
 */
/** 伤害类型中文口径（疮痍累身按类型分轨的文案）：率土只有「攻击伤害 / 策略攻击伤害」两类 */
function damageKindText(t?: 'physical' | 'strategy'): string {
  if (t === 'physical') return '攻击伤害';
  if (t === 'strategy') return '策略攻击伤害';
  return '伤害';
}

/**
 * 增伤/减伤「分类键」（用户口径 2026-09-16）= `大类|小类`：
 *
 * - **大类**（伤害类型维）：`全域`（无限定，官方措辞「造成的伤害提高」）｜`攻击`（damageType physical）
 *   ｜`谋略`（damageType strategy）
 * - **小类**（战法来源维）：`普通`（damageSource basic，官方措辞「普通攻击伤害提高」）｜
 *   `主动` / `追击` / `指挥`（skillTypes，可多值，官方措辞「×战法伤害提高」）｜`无`
 *
 * 规则：**分类键不同 → 各自共存、进同一加算池**（buffMult 单一总和模型天然加算）；
 * 分类键相同 **且来源战法类型相同** → 冲突、数值取较高。全域是独立一类，
 * 与攻击/谋略大类、与四个小类都能叠加（血溅黄砂 +120% 全域 与 虎步关右 +70% 攻击 → +190%）。
 *
 * 依据：官方战法库措辞分布（造成的伤害提高 21 条 / 攻击伤害提高 5 / 策略伤害提高 1 /
 * 主动战法伤害提高 23 / 追击 8 / 指挥 1 / 普通攻击 10），分类必须照官方措辞切，不得合并。
 */
export function damageClassKey(s: {
  damageType?: 'physical' | 'strategy';
  damageSource?: 'basic' | 'skill';
  skillTypes?: SkillType[];
}): string {
  const major = s.damageType === 'physical' ? '攻击' : s.damageType === 'strategy' ? '谋略' : '全域';
  // 小类优先级：普攻（damageSource basic）> 具体战法类型（skillTypes，可多值）> 战法通类（只有 damageSource skill）
  // > 无限制。三种「来源维」互不混淆：全伤害提高 ≠ 战法伤害提高 ≠ 普通攻击伤害提高。
  const minor =
    s.damageSource === 'basic'
      ? '普通'
      : s.skillTypes && s.skillTypes.length > 0
        ? [...s.skillTypes].sort().map(skillTypeName).join('/')
        : s.damageSource === 'skill'
          ? '战法'
          : '无';
  return `${major}|${minor}`;
}

/** 状态实例的分类键；非增减伤返回 undefined（不参与分类判定）。 */
function statusClassKey(s: Status): string | undefined {
  if (s.type !== 'damage_boost' && s.type !== 'damage_reduce') return undefined;
  return damageClassKey(s);
}

/** 新施加效果的分类键；非增减伤返回 undefined。 */
function createClassKey(c: CreateStatus): string | undefined {
  if (c.type !== 'damage_boost' && c.type !== 'damage_reduce') return undefined;
  return damageClassKey(c);
}

/**
 * 增减伤两端是否**同类**（→ 走冲突、数值取较高）。缺省只有分类键完全相同才算同类
 * （用户 2026-09-16 口径：分类不同的增伤/减伤各自共存、进同一加算池）。
 *
 * **减伤例外（用户 2026-11-24 口径，勿改回）**：官方「受到**所有**伤害降低」这句在语义上是
 * 「受到的攻击伤害降低 + 受到的谋略伤害降低」两条，因此它（大类「全域」）与限定伤害类型的减伤
 * 在**小类相同时属于同一维**、应当冲突。现场 = 于禁【当敌制决】（全域 50%，指挥）与
 * 【一夫当关】（受攻击伤害降低，指挥）在模拟器里叠成 100%（`buffMult` 被压到下限）。
 * 增伤侧**不适用**（2026-09-16 口径：血溅黄砂 +120% 全域 与 虎步关右 +70% 攻击 → +190% 并存）。
 */
function classKeysConflict(existing: Status, incoming: CreateStatus): boolean {
  const a = statusClassKey(existing);
  const b = createClassKey(incoming);
  if (a === undefined || b === undefined) return false;
  if (a === b) return true;
  if (existing.type !== 'damage_reduce') return false;
  const cut = (k: string) => {
    const i = k.indexOf('|');
    return [k.slice(0, i), k.slice(i + 1)] as const;
  };
  const [aMajor, aMinor] = cut(a);
  const [bMajor, bMinor] = cut(b);
  // 小类（普通 / 主动 / 追击 / 指挥 …）不同 = 两条独立效果，不冲突
  if (aMinor !== bMinor) return false;
  // 大类相同的情形已由 a === b 命中，这里只剩「全域 ↔ 攻击/谋略」
  return aMajor === '全域' || bMajor === '全域';
}

function sameDamageBoostFilter(existing: Status, incoming: CreateStatus): boolean {
  // 增减伤的同源合并必须过滤维一致：疮痍累身「受攻击伤害减伤 / 受策略伤害减伤」是两条
  // 独立衰减轨，若被判同源会把 rate 累成 1.68；方圆「普攻减伤 vs 主动/追击增伤」同理。
  if (existing.type !== 'damage_boost' && existing.type !== 'damage_reduce') return true;
  if (incoming.type !== 'damage_boost' && incoming.type !== 'damage_reduce') return true;
  const norm = (types?: SkillType[]) => [...(types ?? [])].sort().join(',');
  const normDots = (types?: DotType[]) => [...(types ?? [])].sort().join(',');
  // 指定战法维（守静却敌）：不同战法过滤轨各自独立叠层，不判同源
  const normIds = (ids?: string[]) => [...(ids ?? [])].sort().join(',');
  // charges 仅 damage_boost 有（次数型下一次攻击）；damage_reduce 无此字段，用 in 安全探测
  const hasCharges = (s: Status | CreateStatus): boolean =>
    'charges' in s ? (s as { charges?: number }).charges != null : false;
  return (
    (existing.damageSource ?? undefined) === (incoming.damageSource ?? undefined) &&
    (existing.damageType ?? undefined) === (incoming.damageType ?? undefined) &&
    norm(existing.skillTypes) === norm(incoming.skillTypes) &&
    normDots(existing.dotTypes) === normDots('dotTypes' in incoming ? incoming.dotTypes : undefined) &&
    normIds('skillIds' in existing ? existing.skillIds : undefined) ===
      normIds('skillIds' in incoming ? incoming.skillIds : undefined) &&
    hasCharges(existing) === hasCharges(incoming) &&
    // 「仅进行攻击」维（缚父临危）：与全局增伤是两条独立轨，不判同源
    ('attackOnly' in existing ? Boolean(existing.attackOnly) : false) ===
      ('attackOnly' in incoming ? Boolean(incoming.attackOnly) : false) &&
    // 「仅非自身阵营目标」维（合纵连横）：与全域增伤是两条独立轨，不判同源
    ('targetFactionNotSelf' in existing ? Boolean(existing.targetFactionNotSelf) : false) ===
      ('targetFactionNotSelf' in incoming ? Boolean(incoming.targetFactionNotSelf) : false)
  );
}

/**
 * 同类型冲突「取较高替换」时，把胜者的伤害过滤字段写到存活实例。
 * 胜者有字段则写入；胜者缺省则 delete，避免败者过滤维残留导致错吃/错收窄。
 */
function applyDamageFilterFromWinner(
  surviving: { damageSource?: 'basic' | 'skill'; skillTypes?: SkillType[]; damageType?: 'physical' | 'strategy' },
  winner: { damageSource?: 'basic' | 'skill'; skillTypes?: SkillType[]; damageType?: 'physical' | 'strategy' },
): void {
  if ('damageSource' in winner && winner.damageSource != null) surviving.damageSource = winner.damageSource;
  else delete surviving.damageSource;
  if ('skillTypes' in winner && winner.skillTypes != null) surviving.skillTypes = winner.skillTypes;
  else delete surviving.skillTypes;
  if ('damageType' in winner && winner.damageType != null) surviving.damageType = winner.damageType;
  else delete surviving.damageType;
}

/**
 * 衰减类状态（`decayFifths` / `decayEighths`）重挂 = 刷新：份数与满额率一并重置。
 *
 * 官方文案**未写**「层数 / 可叠加」的衰减效果走「每次施加可刷新」语义——
 * 抚民励德 / 断首何怒「每回合行动时使自身受到的所有伤害降低 80%」：回合开始重挂即回满额，
 * 否则残留份数会把本次刷新打回（旧实现只替换 `rate`，`fifths` 仍停在上一回合的剩余值，
 * 显示 0.8 但下一次受击又按旧份数算回 0.48）。
 *
 * 一次性施加的既有衰减战法（疮痍累身 / 恃强淬锋 / 谋议宏图）不受影响。
 */
function refreshDecayCounters(same: Status, create: CreateStatus): void {
  if (
    (same.type === 'damage_boost' || same.type === 'damage_reduce') &&
    (create.type === 'damage_boost' || create.type === 'damage_reduce')
  ) {
    if (create.decayFifths) {
      same.fifths = create.decayFifths;
      same.fifthsBase = create.decayFifths;
      same.baseRate = create.rate;
    }
    if (create.decayEighths) {
      same.eighths = create.decayEighths;
      same.baseRate = create.rate;
    }
  }
  // 造成伤害按份衰减（抚民励德「每次施加可刷新」）：同源重挂 → 份数与满额数值一并重置
  const dealParts = 'decayOnDeal' in create ? create.decayOnDeal : undefined;
  // 每回合结束按份衰减（敛微穷极「每次施加可刷新」）：同源重挂 → 份数与满额率重置
  const roundParts = 'decayRoundParts' in create ? create.decayRoundParts : undefined;
  if (roundParts && (same.type === 'damage_boost' || same.type === 'damage_reduce') && (create.type === 'damage_boost' || create.type === 'damage_reduce')) {
    same.roundParts = roundParts;
    same.roundPartsBase = roundParts;
    same.baseRate = create.rate;
  }
  if (dealParts) {
    if (same.type === 'damage_reduce' && create.type === 'damage_reduce') {
      same.dealParts = dealParts;
      same.dealPartsBase = dealParts;
      same.baseRate = create.rate;
    } else if (
      (same.type === 'attack_buff' || same.type === 'defense_buff' || same.type === 'strategy_buff' || same.type === 'speed_buff') &&
      (create.type === 'attack_buff' || create.type === 'defense_buff' || create.type === 'strategy_buff' || create.type === 'speed_buff')
    ) {
      same.dealParts = dealParts;
      same.dealPartsBase = dealParts;
      same.baseAmount = create.amount;
    }
  }
}

/**
 * 冲突分桶用正负号：负 / 零 / 正 → -1 / 0 / 1。
 * sameType 找同号时跳过反号，让同号走取较高；反号仍走既有共存。
 */
function conflictSign(v: number): -1 | 0 | 1 {
  return v < 0 ? -1 : v > 0 ? 1 : 0;
}

/** 读取状态数值（规避取层数，攻击/防御/减伤取数值/比率） */
function statusValue(x: CreateStatus | Status): number {
  if (x.type === 'evasion') return x.stacks;
  return 'amount' in x ? x.amount : 'rate' in x ? x.rate : 0;
}

/**
 * 是否带**显式叠层标记**（同源重复施加才累加；否则走默认刷新，见 CreateStatus 顶部口径）。
 *  - 通用 `stack: true`：官方文案写「可叠加」/「层数」的属性类、减伤、士气、范围、增伤等；
 *  - `damage_boost` 既有层数语义：`stacks`（银龙冲阵 / 攻其不备 / 文德椒房 / 九伐中原 / 徽言龙凤 /
 *    恃强淬锋 / 七步释嫌）或 `chargesStack`（七步释嫌：带 charges 仍累加）。
 * `evasion` 的「层数式必挡」走入口的**状态类互斥**（先施加者生效），不依赖本函数。
 */
function isExplicitStackCreate(create: CreateStatus): boolean {
  if (create.type === 'damage_boost') {
    if (create.chargesStack) return true;
    if (create.stacks != null) return true;
  }
  return 'stack' in create && create.stack === true;
}

function pushStatus(
  ctx: CombatContext,
  target: UnitState,
  create: CreateStatus,
  sourceSkillType: SkillType,
  sourceSkillId: string,
  casterId?: string,
  stored?: DotStoredDamage
): void {
  const type = create.type;
  // 施加回合：准备阶段 currentRound=0 → 行动前施加；正式回合 → 行动中施加
  const appliedRound = ctx.currentRound;
  // 计数器型回合数：行动前施加（appliedRound=0）回合末递减（tickStatuses）；
  // 行动中施加（appliedRound>0）：第 2 组（控制/属性/增减伤/连击/分兵）在携带者下次行动开始时递减、
  // 再下一次行动开始时移除；其余（含 DoT/治愈）在携带者行动结束后递减（见 markStatusesOnActStart）。
  // remaining 统一为 duration（两种施加点都从 duration 开始数）；规避按层数无 remaining
  const remaining = type === 'evasion' ? 0 : remainingFromDuration('duration' in create ? create.duration : 0);
  if (type === 'evasion') {
    target.statuses.push({ type: 'evasion', stacks: create.stacks, appliedRound, sourceSkillType, sourceSkillId });
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `规避 +${create.stacks} 层`,
    });
    return;
  }
  if (type === 'hurt_control') {
    // 举义诛暴：受击判定标记（同战法刷新在 inflictStatusCore 里统一处理，这里只负责入栈）
    target.statuses.push({
      type: 'hurt_control',
      rate: create.rate,
      controls: [...create.controls],
      charges: create.charges,
      controlDuration: create.duration,
      remaining,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
      sourceUnitId: casterId,
    });
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `受到下 ${create.charges} 次伤害时，各有 ${Math.round(create.rate * 100)}% 几率陷入${create.controls.map(statusName).join('/')}状态之一，持续 ${create.duration} 回合`,
    });
    return;
  }
  if (type === 'ignore_evasion') {
    // 缚父临危：下一次造成伤害无视规避（消耗制；同战法重复施加只刷新，不叠加）
    // 宝物「识破」：前 N 回合内一直无视规避（throughRound 给定时不消耗）
    const throughRound = 'throughRound' in create ? create.throughRound : undefined;
    // 宝物「奋武」：仅在普通攻击增伤超过阈值的普攻上无视规避（不消耗）
    const boostOver = 'requireBasicBoostOver' in create ? create.requireBasicBoostOver : undefined;
    const dup = target.statuses.some(
      (s) => s.type === 'ignore_evasion' && s.sourceSkillId === sourceSkillId,
    );
    if (!dup) {
      target.statuses.push({
        type: 'ignore_evasion',
        appliedRound,
        sourceSkillType,
        sourceSkillId,
        sourceUnitId: casterId,
        ...(throughRound != null ? { throughRound } : {}),
        ...(boostOver != null ? { requireBasicBoostOver: boostOver } : {}),
      });
    }
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail:
        boostOver != null
          ? `普通攻击伤害提升超过 ${Math.round(boostOver * 100)}% 时无视规避`
          : throughRound != null
            ? `前 ${throughRound} 回合无视规避`
            : '下一次造成的伤害无视规避',
    });
    return;
  }
  if (type === 'control_spread') {
    // 控制效果 +1 目标（鸾凤和鸣）：消耗制；同战法重复施加只刷新，不叠加（不同战法各自独立共存）
    const dup = target.statuses.some((s) => s.type === 'control_spread' && s.sourceSkillId === sourceSkillId);
    if (!dup) {
      target.statuses.push({ type: 'control_spread', remaining, appliedRound, sourceSkillType, sourceSkillId, sourceUnitId: casterId });
    }
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: '下一次造成的控制效果额外对 1 个目标生效',
    });
    return;
  }
  if (type === 'avoid_charge') {
    // 避锐（疲兵沮意）：层数型吸收标记，不参与冲突判定；同战法重复施加 = **刷新**（层数设为 stacks，上限 maxStacks），
    // **不累加** —— 客户端效果机制表里避锐是「每回合开始时叠加 2 层 + 受击消耗 1 层」的消耗式层数，
    // 跨回合累积会让减伤变成常驻（用户 2026-10-16 拍板：每回合刷新为 2 层 + 上限封顶）
    const existing = target.statuses.find(
      (s): s is Extract<Status, { type: 'avoid_charge' }> => s.type === 'avoid_charge' && s.sourceSkillId === sourceSkillId
    );
    const cap = create.maxStacks ?? Number.POSITIVE_INFINITY;
    const refreshed = Math.min(create.stacks, cap);
    const stratRate = create.perStackRateStrategy ?? create.perStackRate;
    if (existing) {
      existing.stacks = refreshed;
      existing.perStackRate = create.perStackRate;
      existing.perStackRateStrategy = stratRate;
      if (create.maxStacks !== undefined) existing.maxStacks = create.maxStacks;
      existing.remaining = Math.max(existing.remaining, remaining);
      ctx.events.push({
        type: 'status_inflicted',
        unitId: target.general.id,
        statusType: type,
        detail: existing.stacks > 0
          ? `避锐刷新为 ${existing.stacks} 层（每层减伤 ${Math.round(existing.perStackRate * 100)}%）`
          : `避锐层数已耗尽（本次刷新为空）`,
      });
    } else {
      target.statuses.push({
        type: 'avoid_charge',
        stacks: refreshed,
        perStackRate: create.perStackRate,
        perStackRateStrategy: stratRate,
        ...(create.maxStacks !== undefined ? { maxStacks: create.maxStacks } : {}),
        remaining,
        appliedRound,
        sourceSkillType,
        sourceSkillId,
        sourceUnitId: casterId,
      });
      ctx.events.push({
        type: 'status_inflicted',
        unitId: target.general.id,
        statusType: type,
        detail: `避锐 +${refreshed} 层（每层减伤 ${Math.round(create.perStackRate * 100)}%）`,
      });
    }
    return;
  }
  if (type === 'strategy_flux') {
    // 策略伤害浮动（敛微穷极）：整场光环；同战法重复施加只刷新（逐档区间替换 + remaining 取 max）。
    // steps 已在施加点按施法者谋略缩放好（见 executeSkillOutputs 的 strategy_flux 分支）——此处只存结果。
    const steps = create.steps.map((s) => ({ low: s.low, high: s.high }));
    const existing = target.statuses.find(
      (s): s is Extract<Status, { type: 'strategy_flux' }> => s.type === 'strategy_flux' && s.sourceSkillId === sourceSkillId
    );
    if (existing) {
      existing.steps = steps;
      existing.remaining = Math.max(existing.remaining, remaining);
    } else {
      target.statuses.push({
        type: 'strategy_flux',
        steps,
        remaining,
        appliedRound,
        sourceSkillType,
        sourceSkillId,
        sourceUnitId: casterId,
      });
    }
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `策略伤害浮动 ${fmtFluxStep(steps[0])}（每回合收敛，第 ${steps.length} 回合起 ${fmtFluxStep(steps[steps.length - 1])}）`,
    });
    return;
  }
  if (type === 'damage_share') {
    // 伤害分摊（言出必克 / 雅虑适时）：同战法重复施加 = 分摊次数累加（每次激活 +charges）
    const existing = target.statuses.find(
      (s): s is Extract<Status, { type: 'damage_share' }> => s.type === 'damage_share' && s.sourceSkillId === sourceSkillId
    );
    if (existing) {
      if (create.charges != null || existing.charges != null) {
        existing.charges = (existing.charges ?? 0) + (create.charges ?? 0);
      }
      existing.rate = create.rate;
      existing.damageKind = create.damageKind;
      existing.scope = create.scope;
      existing.remaining = Math.max(existing.remaining, remaining);
      ctx.events.push({
        type: 'status_inflicted',
        unitId: target.general.id,
        statusType: type,
        detail: `分摊 ${Math.round(create.rate * 100)}%（剩余 ${existing.charges ?? '∞'} 次）`,
      });
    } else {
      target.statuses.push({
        type: 'damage_share',
        rate: create.rate,
        damageKind: create.damageKind,
        charges: create.charges,
        scope: create.scope,
        remaining,
        appliedRound,
        sourceSkillType,
        sourceSkillId,
        sourceUnitId: casterId,
      });
      ctx.events.push({
        type: 'status_inflicted',
        unitId: target.general.id,
        statusType: type,
        detail: `分摊 ${Math.round(create.rate * 100)}%${create.charges != null ? `（${create.charges} 次）` : ''}`,
      });
    }
    return;
  }
  if (type === 'evade_chance') {
    // 概率规避（列营守险）：受击时消耗 1 次机会并掷 rate，命中则完全免疫该次伤害（见 consumeEvasion）
    const push: Status = { type, remaining, appliedRound, sourceSkillType, sourceSkillId } as Status;
    (push as { rate: number }).rate = create.rate;
    (push as { charges: number }).charges = create.charges;
    if (casterId) (push as { sourceUnitId?: string }).sourceUnitId = casterId;
    target.statuses.push(push);
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `概率规避 ${Math.round(create.rate * 100)}% 共 ${create.charges} 次 ${create.duration >= 999 ? '持续至战斗结束' : `持续 ${create.duration} 回合`}`,
    });
    return;
  }
  if (type === 'retaliate') {
    // 受击追加攻击标记（忠克猛烈）：标记挂在**目标**身上，施法者在目标每次受攻击伤害后追加 1 次攻击
    const push: Status = {
      type: 'retaliate',
      rate: create.rate,
      maxTriggers: create.maxTriggers,
      triggers: 0,
      remaining,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
      sourceUnitId: casterId ?? '',
    };
    target.statuses.push(push);
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `每受到攻击伤害由施法者追加 1 次攻击（${create.rate}%，最多 ${create.maxTriggers} 次，直到施法者下回合行动前）`,
    });
    return;
  }
  if (type === 'range_buff') {    // 攻击距离提高（帝临回光「使自身攻击距离 +1」）：只放大普攻可达距离上限，
    // 由 target.ts attackRangeOf 求和，不影响战法有效距离（skill.range）
    const push: Status = { type, remaining, appliedRound, sourceSkillType, sourceSkillId } as Status;
    (push as { amount: number }).amount = create.amount;
    if (casterId) (push as { sourceUnitId?: string }).sourceUnitId = casterId;
    target.statuses.push(push);
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `攻击距离 ${create.amount >= 0 ? '+' : ''}${create.amount} ${create.duration >= 999 ? '持续至战斗结束' : `持续 ${create.duration} 回合`}`,
    });
    return;
  }
  if (type === 'skill_range_buff') {    // 战法有效距离提高（合纵连横「我军全体武将战法距离 +1」）：
    // 由 target.ts skillRangeOf 求和（skillTargets / unitsInSkillRange 均生效），不影响普攻可达距离
    const push: Status = { type, remaining, appliedRound, sourceSkillType, sourceSkillId } as Status;
    (push as { amount: number }).amount = create.amount;
    if (casterId) (push as { sourceUnitId?: string }).sourceUnitId = casterId;
    target.statuses.push(push);
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `战法距离 +${create.amount} ${create.duration >= 999 ? '持续至战斗结束' : `持续 ${create.duration} 回合`}`,
    });
    return;
  }
  if (type === 'attack_buff' || type === 'defense_buff' || type === 'strategy_buff' || type === 'speed_buff') {
    const kind = ATTR_STAT_KIND[type];
    const before = effectiveStat(target, kind);
    const push: Status = { type, remaining, appliedRound, sourceSkillType, sourceSkillId } as Status;
    (push as { amount: number }).amount = create.amount;
    if (create.percent) (push as { percent?: boolean }).percent = true;
    // 造成伤害衰减（抚民励德）：满额数值 + 份数（每次携带者造成伤害且实际扣兵后 −1 份）
    if (create.decayOnDeal) {
      (push as { baseAmount?: number }).baseAmount = create.amount;
      (push as { dealParts?: number }).dealParts = create.decayOnDeal;
      (push as { dealPartsBase?: number }).dealPartsBase = create.decayOnDeal;
    }
    if (casterId) (push as { sourceUnitId?: string }).sourceUnitId = casterId;
    target.statuses.push(push);
    const after = effectiveStat(target, kind);
    // 官方口径（见疮痍累身战报截图）：属性增减行前缀「【施法者】【战法名】的效果使」；
    // 取不到施法者/战法名时（直连 inflictStatus 的单测等）不加前缀，保持原格式
    const srcUnit = casterId ? castUnit(ctx, casterId) : undefined;
    const srcSkillName = ctx.skills.get(sourceSkillId)?.name;
    const srcPrefix = srcUnit && srcSkillName ? `【${srcUnit.general.name}】【${srcSkillName}】的效果使` : '';
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: formatAttrChangeDetail(target, type, {
        amount: create.amount,
        percent: create.percent,
        before,
        after,
        srcPrefix,
      }),
    });
    return;
  }
  if (type === 'damage_reduce' || type === 'damage_boost' || type === 'heal_boost' || type === 'trigger_boost' || type === 'morale_boost' || type === 'ignore_def') {
    const amount = 'amount' in create ? create.amount : create.rate;
    const push: Status = { type, remaining, appliedRound, sourceSkillType, sourceSkillId } as Status;
    if ('amount' in create) (push as { amount: number }).amount = create.amount;
    else (push as { rate: number }).rate = create.rate;
    // 增减伤方向（damage_boost 才有）：缺省 'taken'（受到侧）
    if (type === 'damage_boost') (push as { direction: 'caused' | 'taken' }).direction = create.direction ?? 'taken';
    if (type === 'damage_boost' && 'untilRoundEnd' in create && create.untilRoundEnd) {
      (push as { untilRoundEnd?: true }).untilRoundEnd = true;
    }
    // 叠层计数（带上限的增减伤，银龙冲阵最多 3 层 / 张昭 竭忠尽智减伤最多 2 层）：首层记 1，同战法累加时 +1
    if ((type === 'damage_boost' || type === 'damage_reduce') && 'stacks' in create) (push as { stacks?: number }).stacks = create.stacks ?? 1;
    // 叠层上限：damage_reduce / 属性类也纳入（拷贝 maxStacks；未显式给 stacks 初值时按「首层」初始化 stacks = 1，
    // 否则层计数不递增、同源守卫读到的永远是 1、封顶失效——破阵强袭同款坑）
    const createMaxStacks = (create as { maxStacks?: number }).maxStacks;
    if (createMaxStacks != null) {
      (push as { maxStacks?: number }).maxStacks = createMaxStacks;
      if ((push as { stacks?: number }).stacks == null) (push as { stacks?: number }).stacks = 1;
    }
    if (type === 'damage_boost' && 'charges' in create && create.charges != null) {
      // 次数可为 [min,max]：**施加时**均匀随机取一次（迟智难酬「受到下 1-2 次策略攻击的伤害大幅度降低」）
      const c = create.charges;
      (push as { charges?: number }).charges = Array.isArray(c) ? ctx.rng.intInclusive(c[0], c[1]) : c;
    }
    // 次数型减伤（磐阵善守「受到首次攻击 / 策略攻击的伤害大幅降低」）
    if (type === 'damage_reduce' && 'charges' in create && create.charges != null) {
      (push as { charges?: number }).charges = create.charges;
    }
    // 受击叠层（凤仪亭「自身攻击造成的伤害提高 20.0%，受到伤害后可额外叠加 3 次」）：
    // 冻结每层增量 perStack；受击 +1 层时 rate += perStack，达到 maxStacks 停止。
    if (type === 'damage_boost' && 'hurtStackPer' in create && create.hurtStackPer != null) {
      (push as { perStack?: number }).perStack = create.hurtStackPer;
      if ((push as { stacks?: number }).stacks == null) (push as { stacks?: number }).stacks = 1;
    }
    // 不可被移除（威震逍遥「以上效果无法被移除」）
    if (type === 'damage_boost' && 'undispellable' in create && create.undispellable) {
      (push as { undispellable?: boolean }).undispellable = true;
    }
    // 增减伤按本次伤害过滤（方圆/锋矢/白刃）：拷到 Status，缺省不过滤
    if ((type === 'damage_boost' || type === 'damage_reduce') && 'damageSource' in create && create.damageSource != null) {
      (push as { damageSource?: 'basic' | 'skill' }).damageSource = create.damageSource;
    }
    if ((type === 'damage_boost' || type === 'damage_reduce') && 'skillTypes' in create && create.skillTypes != null) {
      (push as { skillTypes?: SkillType[] }).skillTypes = create.skillTypes;
    }
    if (
      (type === 'damage_boost' || type === 'damage_reduce' || type === 'ignore_def') &&
      'damageType' in create &&
      create.damageType != null
    ) {
      (push as { damageType?: 'physical' | 'strategy' }).damageType = create.damageType;
    }
    // DoT 类型维过滤（全主诿异：只提升被施加的燃烧 / 恐慌 / 妖术诅咒）
    if (type === 'damage_boost' && 'dotTypes' in create && create.dotTypes != null) {
      (push as { dotTypes?: DotType[] }).dotTypes = create.dotTypes;
    }
    // 指定战法维过滤（守静却敌：只提升本战法自己的策略伤害）
    if (type === 'damage_boost' && 'skillIds' in create && create.skillIds != null) {
      (push as { skillIds?: string[] }).skillIds = create.skillIds;
    }
    // 条件减伤（人公将军）/ 条件增伤（宝物「迅猛」）：仅当携带者自身带该状态（可多值）时生效
    if ((type === 'damage_reduce' || type === 'damage_boost') && 'requireSelfStatus' in create && create.requireSelfStatus != null) {
      (push as { requireSelfStatus?: StatusType | StatusType[] }).requireSelfStatus = create.requireSelfStatus;
    }
    // 宝物「强固」/ 计险远近「每回合首次攻击或策略攻击」：每回合首次减伤标记（含伤害类型限定）
    if (type === 'damage_reduce' && 'firstHitPerRound' in create && create.firstHitPerRound) {
      (push as { firstHitPerRound?: true | 'attack' | 'strategy' }).firstHitPerRound = create.firstHitPerRound;
    }
    // 宝物「济世」：可**无限叠加**，但受到**下一次**伤害后全部清空（本次伤害已由 sumReduce 计入；用户 2026-10-17 口径）
    if (type === 'damage_reduce' && 'consumeOnHurt' in create && create.consumeOnHurt) {
      (push as { consumeOnHurt?: true }).consumeOnHurt = true;
    }
    // 排除持续性伤害（计险远近）：DoT 跳伤/引燃/引爆不算「攻击或策略攻击」，不吃本减伤
    if (type === 'damage_reduce' && 'excludeDot' in create && create.excludeDot) {
      (push as { excludeDot?: boolean }).excludeDot = true;
    }
    // 宝物「威势」：攻击方统率低于自身才生效
    if (type === 'damage_reduce' && 'enemyCostBelowSelf' in create && create.enemyCostBelowSelf) {
      (push as { enemyCostBelowSelf?: boolean }).enemyCostBelowSelf = true;
    }
    // 宝物「奇袭」：按距离逐点增伤
    if (type === 'damage_boost' && 'perDistance' in create && create.perDistance) {
      (push as { perDistance?: boolean }).perDistance = true;
    }
    // 宝物「击虚」：按目标状态种类数增伤
    if (type === 'damage_boost' && 'perTargetStatusCount' in create && create.perTargetStatusCount) {
      (push as { perTargetStatusCount?: boolean }).perTargetStatusCount = true;
    }
    // 仅「进行攻击」的增减伤（缚父临危「下两次**攻击**造成的伤害提升 30%」）：普攻 / 物理主动 / 追击
    if (type === 'damage_boost' && 'attackOnly' in create && create.attackOnly) {
      (push as { attackOnly?: boolean }).attackOnly = true;
    }
    // 仅对非自身阵营目标的增伤（合纵连横）：按携带者与受击者阵营比较，同阵营不生效
    if (type === 'damage_boost' && 'targetFactionNotSelf' in create && create.targetFactionNotSelf) {
      (push as { targetFactionNotSelf?: boolean }).targetFactionNotSelf = true;
    }
    // 谋议宏图减伤 / 虎豹督军增伤按 8/8 衰减：冻结满额率为 baseRate
    if ((type === 'damage_reduce' || type === 'damage_boost') && 'decayEighths' in create && create.decayEighths) {
      (push as { eighths?: number }).eighths = create.decayEighths;
      (push as { baseRate?: number }).baseRate = create.rate;
    }
    // 受击按份衰减（恃强淬锋增减伤 / 疮痍累身减伤）：冻结满额份数 fifthsBase 与满额 rate
    if ((type === 'damage_boost' || type === 'damage_reduce') && 'decayFifths' in create && create.decayFifths) {
      (push as { fifths?: number }).fifths = create.decayFifths;
      (push as { fifthsBase?: number }).fifthsBase = create.decayFifths;
      (push as { baseRate?: number }).baseRate = create.rate;
    }
    // 造成伤害按份衰减（抚民励德减伤轨）：满额 rate + 份数（携带者每次造成伤害且实际扣兵后 −1 份）
    if (type === 'damage_reduce' && 'decayOnDeal' in create && create.decayOnDeal) {
      (push as { dealParts?: number }).dealParts = create.decayOnDeal;
      (push as { dealPartsBase?: number }).dealPartsBase = create.decayOnDeal;
      (push as { baseRate?: number }).baseRate = create.rate;
    }
    // 每回合结束按份衰减（敛微穷极）：满额 rate + 份数
    if ((type === 'damage_boost' || type === 'damage_reduce') && 'decayRoundParts' in create && create.decayRoundParts) {
      (push as { roundParts?: number }).roundParts = create.decayRoundParts;
      (push as { roundPartsBase?: number }).roundPartsBase = create.decayRoundParts;
      (push as { baseRate?: number }).baseRate = create.rate;
    }
    // 增减伤/发动率类状态记录施法者（战报归因用）：神兵天降/大赏三军/减伤/奋疾先登降速等
    if (casterId) {
      (push as { sourceUnitId?: string }).sourceUnitId = casterId;
    }
    if (type === 'trigger_boost' && 'skillTypes' in create && create.skillTypes) {
      (push as { skillTypes?: SkillType[] }).skillTypes = create.skillTypes;
    }
    if (type === 'trigger_boost' && 'additive' in create && create.additive) {
      (push as { additive?: boolean }).additive = true;
    }
    // 攻击类过滤（侵掠如火：只提升攻击类主动战法发动率）
    if (type === 'trigger_boost' && 'attackSkillsOnly' in create && create.attackSkillsOnly) {
      (push as { attackSkillsOnly?: boolean }).attackSkillsOnly = true;
    }
    // 主战法 / 伤害类 / 仅本次行动 过滤（甚陷不惧）
    if (type === 'trigger_boost' && 'mainSkillOnly' in create && create.mainSkillOnly) {
      (push as { mainSkillOnly?: boolean }).mainSkillOnly = true;
    }
    if (type === 'trigger_boost' && 'damageSkillsOnly' in create && create.damageSkillsOnly) {
      (push as { damageSkillsOnly?: boolean }).damageSkillsOnly = true;
    }
    // 策略类（宝物「筹算」）/ 需准备（宝物「熟虑」）过滤
    if (type === 'trigger_boost' && 'strategySkillsOnly' in create && create.strategySkillsOnly) {
      (push as { strategySkillsOnly?: boolean }).strategySkillsOnly = true;
    }
    if (type === 'trigger_boost' && 'preparedOnly' in create && create.preparedOnly) {
      (push as { preparedOnly?: boolean }).preparedOnly = true;
    }
    // 次数型发动率提升（定军山：下 1 次攻击类主动/追击战法）
    if (type === 'trigger_boost' && 'charges' in create && create.charges != null) {
      (push as { charges?: number }).charges = create.charges;
    }
    // 指定战法槽维（尽言直谏：随机 2/3 个主动战法）
    if (type === 'trigger_boost' && 'skillIds' in create && create.skillIds != null) {
      (push as { skillIds?: string[] }).skillIds = create.skillIds;
    }
    if (
      (type === 'trigger_boost' || type === 'damage_boost') &&
      'expireAfterOwnAct' in create &&
      create.expireAfterOwnAct
    ) {
      (push as { expireAfterOwnAct?: boolean }).expireAfterOwnAct = true;
    }
    target.statuses.push(push);
    // 战报 detail：duration ≥ 999（战斗结束约定）→「持续至战斗结束」；
    // `expireAfterOwnAct`（甚陷不惧 / 治乱扶危 / 尽言直谏）实际是「携带者本次行动结束即清除」，
    // duration 999 只是占位 —— 若仍写「持续至战斗结束」会与机制矛盾，这里单独给文案。
    // damage_boost 用百分数 + 语义化（0.08 → 「造成的伤害提高8%」；attackOnly → 「造成的攻击伤害…」；≤ -90% → 「大幅降低」）
    const ownActExpire = 'expireAfterOwnAct' in create && create.expireAfterOwnAct === true;
    const durText = ownActExpire
      ? '至其本次行动结束'
      : create.duration >= 999
        ? '持续至战斗结束'
        : `持续 ${create.duration} 回合`;
    let detail: string;
    // 伤害类型限定词（照官方措辞切）：attackOnly →「攻击」、physical →「攻击」、
    // strategy →「策略攻击」、无限定 → 空。
    // 依据官方战法库措辞分布：造成的伤害提高 21 条 / 攻击伤害提高 5 / 策略伤害提高 1。
    const damageType = 'damageType' in create ? create.damageType : undefined;
    const majorWord =
      ('attackOnly' in create && create.attackOnly === true) || damageType === 'physical'
        ? '攻击'
        : damageType === 'strategy'
          ? '策略攻击'
          : '';
    if (type === 'damage_boost' && 'decayEighths' in create && create.decayEighths) {
      const pct = Math.round(Math.abs(create.rate) * 100);
      const dirName = (create.direction ?? 'taken') === 'caused' ? '造成的' : '受到的';
      detail = `${dirName}${majorWord}伤害${create.rate >= 0 ? '提高' : '降低'} ${pct}% 剩余 ${create.decayEighths}/8 ${durText}`;
    } else if (type === 'damage_boost' && 'decayFifths' in create && create.decayFifths) {
      const pct = Math.round(Math.abs(create.rate) * 100);
      const dirName = (create.direction ?? 'taken') === 'caused' ? '造成的' : '受到的';
      detail = `${dirName}${majorWord}伤害${create.rate >= 0 ? '提高' : '降低'} ${pct}% 剩余 ${create.decayFifths}/${create.decayFifths} ${durText}`;
    } else if (type === 'damage_boost') {
      const pct = Math.round(Math.abs(create.rate) * 100);
      const dirName = (create.direction ?? 'taken') === 'caused' ? '造成的' : '受到的';
      const verb = create.rate < 0 && pct > 90 ? '大幅降低' : `${create.rate >= 0 ? '提高' : '降低'} ${pct}%`;
      const once = 'charges' in create && create.charges ? '下一次' : '';
      detail = `${once}${dirName}${majorWord}伤害${verb} ${'charges' in create && create.charges ? '' : durText}`.trim();
    } else if (type === 'trigger_boost') {
      const pct = Math.round(create.rate * 100);
      const pursuitOnly =
        'skillTypes' in create &&
        create.skillTypes?.length === 1 &&
        create.skillTypes[0] === 'pursuit';
      const scope = pursuitOnly ? '追击战法发动率' : '发动率';
      const verb = 'additive' in create && create.additive ? '提高' : '提升';
      detail = `${scope}${verb} ${pct}% ${durText}`;
    } else if (type === 'damage_reduce' && 'decayFifths' in create && create.decayFifths) {
      // 疮痍累身：官方口径「【疮痍累身】使【周泰】受到攻击伤害降低84%」——
      // 受攻击 / 受策略两条独立轨，受击后各自按 1/12 递减（见 decayFifthsOnHit）
      const pct = Math.round(Math.abs(create.rate) * 100);
      const kind = damageKindText(create.damageType);
      const srcName = ctx.skills.get(sourceSkillId)?.name ?? sourceSkillId;
      detail = `【${srcName}】使【${target.general.name}】受到${kind}降低${pct}% ${durText}`;
    } else if (type === 'damage_reduce' && 'decayEighths' in create && create.decayEighths) {
      detail = `${statusName(type)} ${create.rate} 剩余 ${create.decayEighths}/8 ${durText}`;
    } else if (type === 'damage_reduce' && 'consumeOnHurt' in create && create.consumeOnHurt) {
      // 宝物「济世」：可无限叠加，但只覆盖「下一次」伤害 → 不写「持续至战斗结束」误导（用户 2026-10-17 口径）
      const pct = Math.round(Math.abs(create.rate) * 100);
      detail = `${statusName(type)} ${pct}%（可叠加，下一次受到伤害后失效）`;
    } else if (type === 'ignore_def') {
      const isStrategy = create.damageType === 'strategy';
      detail = `${isStrategy ? '无视谋略' : '无视防御'} ${Math.round(create.rate * 100)}% ${durText}`;
    } else if (type === 'damage_reduce' && Math.abs(create.rate) * 100 >= HUGE_MODIFIER_RATE * 100) {
      // 「大幅度降低」类（哨兵 HUGE_MODIFIER_RATE = 1000%：磐阵善守 / 西乡武功 / 息交2）：
      // 账面数字只是哨兵，战报照文案写成「大幅降低」；普通减伤（≤84%）仍走下方通用的「减伤 X」
      const kind = damageKindText(create.damageType);
      const once = 'charges' in create && create.charges ? '下一次' : '';
      detail = `${once}受到${kind}大幅降低 ${durText}`;
    } else if (type === 'heal_boost') {
      // 受到恢复效果提升（勇挚刚毅）：百分数化，不输出原始小数；rate<0 = 受到恢复效果降低
      const pct = Math.round(Math.abs(create.rate) * 100);
      detail = `受到恢复效果${create.rate >= 0 ? '提升' : '降低'} ${pct}% ${durText}`;
    } else if (type === 'morale_boost' && 'amount' in create) {
      // amount 为负 = 士气降低（心战为上）；括号内为结算后的生效士气
      detail = moraleChangeDetail(target, create.amount, durText);
    } else {
      detail = `${statusName(type)} ${amount}${'amount' in create && 'percent' in create && create.percent ? '%' : ''} ${durText}`;
    }
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail,
    });
    return;
  }
  if (type === 'sorcery' || type === 'burning' || type === 'panic' || type === 'unrest' || type === 'curse' || type === 'ignite') {
    const base = {
      type,
      remaining,
      rate: create.rate,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
      sourceUnitId: casterId ?? '',
    };
    // 动摇是物理 DoT：冻结挂上时攻击；其余 DoT 冻结挂上时谋略
    const status: Status = type === 'unrest'
      ? ({ ...base, sourceAttack: 'sourceAttack' in create ? (create.sourceAttack ?? 0) : 0 } as Status)
      : ({ ...base, sourceStrategy: 'sourceStrategy' in create ? create.sourceStrategy : 0 } as Status);
    // 挂上时结算（滞后触发）：冻结每次跳伤/拆解/增减伤归因
    if (stored) (status as { stored?: DotStoredDamage }).stored = stored;
    // 兵力阈值条件（巧音唤蝶燃烧）：跳伤时按携带者当前兵力判定
    if ('troopRatio' in create && create.troopRatio) {
      (status as { troopRatio?: TroopRatioCond }).troopRatio = create.troopRatio;
    }
    // 受击触发妖术（破凰「条件妖术」）：行动时不跳伤，改为携带者受击时触发，charges 次用尽即移除
    const hurtMark = create.type === 'sorcery' && create.onHurt === true ? create : undefined;
    if (hurtMark) {
      const mark = status as Extract<Status, { type: 'sorcery' }>;
      mark.onHurt = true;
      mark.charges = hurtMark.charges ?? 0;
    }
    // 普攻触发动摇（威震逍遥）：行动时不跳伤，改为携带者发动 / 受到普通攻击后跳伤，charges 次用尽即移除。
    // 同一条动摇另可带「跳伤无视规避」（张辽【追加】）与「跳伤移除目标有益效果」（关羽·汜水关【追加】）。
    const basicMark = create.type === 'unrest' && create.triggerOnBasic === true ? create : undefined;
    if (basicMark) {
      const mark = status as Extract<Status, { type: 'unrest' }>;
      mark.triggerOnBasic = true;
      mark.charges = basicMark.charges ?? 1;
      if (basicMark.ignoresEvasionOnTick) mark.ignoresEvasionOnTick = true;
      if (basicMark.clearBuffsOnTick) mark.clearBuffsOnTick = true;
      if (basicMark.undispellable) mark.undispellable = true;
    }
    // 汜水关【追加】（关羽）：动摇每次生效时移除目标有益效果（本条动摇与 triggerOnBasic 无关，二者独立）
    if (create.type === 'unrest' && create.clearBuffsOnTick) {
      (status as Extract<Status, { type: 'unrest' }>).clearBuffsOnTick = true;
    }
    // 受击触发动摇（将门虎女「受到攻击伤害时 80% 几率引发一次动摇效果」）：行动时不跳伤，
    // 改为携带者每次受到攻击伤害（物理非 DoT）时按 triggerRate 掷判定，命中立即跳一次逃兵。
    // 不消耗次数：官方未写「最多生效 N 次」，只受 duration 窗口约束。
    const hurtUnrest = create.type === 'unrest' && create.onHurt === true ? create : undefined;
    if (hurtUnrest) {
      const mark = status as Extract<Status, { type: 'unrest' }>;
      mark.onHurt = true;
      mark.triggerRate = hurtUnrest.triggerRate ?? 1;
    }
    if (create.type === 'unrest' && create.undispellable) {
      (status as Extract<Status, { type: 'unrest' }>).undispellable = true;
    }
    // 属性下降触发恐慌（袭屯夺气，官方原文为「恐慌」）：行动时不跳伤，改为携带者被施加属性下降时跳伤，每种属性各自计数
    if (create.type === 'panic' && create.triggerOnAttrDown) {
      const mark = status as Extract<Status, { type: 'panic' }>;
      mark.triggerOnAttrDown = true;
      mark.chargesPerAttr = create.chargesPerAttr ?? 4;
    }
    target.statuses.push(status);
    const durText = create.duration >= 999 ? '持续至战斗结束' : `持续 ${create.duration} 回合`;
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: hurtUnrest
        ? `${statusName(type)} ${Math.round(create.rate)}% 受击触发（攻击伤害 ${Math.round((hurtUnrest.triggerRate ?? 1) * 100)}% 几率）${durText}`
        : hurtMark
        ? `${statusName(type)} ${Math.round(create.rate)}% 受击触发 剩余 ${hurtMark.charges ?? 0} 次 ${durText}`
        : basicMark
          ? `${statusName(type)} ${Math.round(create.rate)}% 普攻触发 剩余 ${basicMark.charges ?? 1} 次 ${durText}`
          : `${statusName(type)} ${Math.round(create.rate)}% ${durText}`,
    });
    // 衔命建功只结算刚施加的这一份持续伤害。
    triggerExtraTickOnDotApply(ctx, target, status as Extract<Status, { type: DotType }>);
    return;
  }
  if (type === 'first_aid') {
    // 持续型急救（皇裔流离/金匮要略）：remaining = duration（缺省 Infinity = 整场战斗常驻）；
    // 触发率走战法级计数器；healTroops = 施法者挂上时兵力（缺省回退目标当前兵力）
    target.statuses.push({
      type: 'first_aid',
      remaining: 'duration' in create ? (create.duration ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY,
      healRate: 'healRate' in create ? create.healRate : 0,
      healGrowthRate: 'healGrowthRate' in create ? create.healGrowthRate : 0,
      triggerUpEvery: 'triggerUpEvery' in create ? create.triggerUpEvery : 0,
      triggerUpIncrement: 'triggerUpIncrement' in create ? create.triggerUpIncrement : 0,
      healTroops: 'healTroops' in create && create.healTroops ? create.healTroops : target.troops,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
      sourceUnitId: casterId ?? '',
    } as Status);
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `持续型急救 ${Math.round(create.healRate)}% 恢复率 ${'duration' in create && create.duration ? `持续 ${create.duration} 回合` : '持续至战斗结束'}`,
    });
    return;
  }
  if (type === 'rest') {
    const restCreate = create as Extract<CreateStatus, { type: 'rest' }>;
    const caster = casterId ? castUnit(ctx, casterId) : undefined;
    const healAmount = computeRestHealAmount(caster, target, restCreate);
    const startRound = restCreate.startRound ?? 1;
    const durText = restCreate.duration >= 999 ? '持续至战斗结束' : `持续 ${restCreate.duration} 回合`;
    const startText = startRound > 1 ? `第${startRound}回合起 ` : '';
    target.statuses.push({
      type: 'rest',
      remaining: restCreate.duration,
      healAmount,
      startRound,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
      sourceUnitId: casterId,
      ...(restCreate.troopRatio ? { troopRatio: restCreate.troopRatio } : {}),
    });
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `休整 ${startText}${durText} 每次恢复 ${healAmount}`,
    });
    return;
  }
  if (type === 'split') {
    const src = create as Extract<CreateStatus, { type: 'split' }>;
    const push: Extract<Status, { type: 'split' }> = {
      type: 'split',
      remaining: src.duration,
      rate: src.rate,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
    };
    if (src.charges != null) push.charges = src.charges;
    // 施法者归属（分兵伤害统计计入该战法的施法者；长兵方阵给友军挂分兵时 ≠ 携带者）
    if (casterId) push.sourceUnitId = casterId;
    target.statuses.push(push);
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `${statusName(type)} ${Math.round(src.rate)}% ${src.duration >= 999 ? '持续至战斗结束' : `持续 ${src.duration} 回合`}`,
    });
    return;
  }
  if (type === 'jump_prep') {
    target.statuses.push({
      type: 'jump_prep',
      remaining,
      rate: create.rate,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
      mainSkillOnly: create.mainSkillOnly,
      turns: create.turns,
    } as Status);
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `${statusName(type)} ${Math.round(create.rate * 100)}% ${create.duration >= 999 ? '持续至战斗结束' : `持续 ${create.duration} 回合`}`,
    });
    return;
  }
  if (type === 'rampage') {
    target.statuses.push({
      type: 'rampage',
      remaining: remaining ?? 1,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
      pendingNextAct: create.type === 'rampage' ? create.pendingNextAct : undefined,
    });
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: create.type === 'rampage' && create.pendingNextAct
        ? '暴走 下次行动时生效，持续到下回合行动前'
        : `暴走 ${create.duration} 回合`,
    });
    return;
  }
  if (type === 'cowardice' && create.type === 'cowardice' && create.pendingNextAct) {
    // 待生效怯战（张昭 竭忠尽智「以…下一次行动时进入怯战状态为代价」）：拷 pendingNextAct，
    // 由 markStatusesOnActStart 在携带者**下一次行动开始时**激活；无 pending 的普通怯战仍走
    // 下方通用分支（保持「怯战 N 回合」文案不变）。
    target.statuses.push({
      type: 'cowardice',
      remaining: remaining ?? 1,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
      pendingNextAct: true,
    });
    const durText = create.duration >= 999 ? '持续至战斗结束' : `持续 ${create.duration} 回合`;
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `下一次行动时进入怯战状态 ${durText}`,
    });
    return;
  }
  if (type === 'counter') {
    const counterCreate = create as Extract<CreateStatus, { type: 'counter' }>;
    target.statuses.push({
      type: 'counter',
      remaining: counterCreate.duration,
      rate: counterCreate.rate,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
      sourceUnitId: casterId,
    });
    const durText = counterCreate.duration >= 999 ? '持续至战斗结束' : `持续 ${counterCreate.duration} 回合`;
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `反击 伤害率${counterCreate.rate}% ${durText}`,
    });
    return;
  }
  if (type === 'taunt') {
    target.statuses.push({
      type: 'taunt',
      remaining,
      targetId: create.targetId,
      appliedRound,
      sourceSkillType,
      sourceSkillId,
    } as Status);
    ctx.events.push({
      type: 'status_inflicted',
      unitId: target.general.id,
      statusType: type,
      detail: `挑衅 ${create.duration >= 999 ? '持续至战斗结束' : `持续 ${create.duration} 回合`}`,
    });
    return;
  }
  // insight / siege / cover / 控制类：通用简化字段
  // （cover 额外带 protectId —— 援护单体「只为其抵挡普通攻击」；缺省 = 援护友军全体）
  target.statuses.push({
    type,
    remaining,
    appliedRound,
    sourceSkillType,
    sourceSkillId,
    ...(create.type === 'cover' && create.protectId ? { protectId: create.protectId } : {}),
    // 宝物「惑言」/「慑心」：控制延时状态（charges = 剩余可延时的控制次数）
    ...(create.type === 'control_extend'
      ? {
          charges: create.charges,
          ...(create.mainSkillOnly ? { mainSkillOnly: true } : {}),
          ...(create.skillTypes ? { skillTypes: create.skillTypes } : {}),
          ...(create.chance != null ? { chance: create.chance } : {}),
          ...(create.onlyTypes ? { onlyTypes: create.onlyTypes } : {}),
        }
      : {}),
    // 宝物「坚毅」：免疫的控制类型清单
    ...(create.type === 'control_immune' ? { types: create.types } : {}),
    // 宝物「不屈」/「破浪」：受击叠层（stacks 每回合结束清零，见 tickStatuses）
    ...(create.type === 'hurt_stack'
      ? { mode: create.mode, perStack: create.perStack, maxStacks: create.maxStacks, stacks: 0 }
      : {}),
    // 宝物「蓄锐」：普攻计数叠层（counter 累计普攻次数、stacks 累计已触发层数）
    ...(create.type === 'treasure_basic_count'
      ? { every: create.every, perStack: create.perStack, maxStacks: create.maxStacks, stacks: 0, counter: 0, ...(create.skillTypes ? { skillTypes: create.skillTypes } : {}) }
      : {}),
    // 宝物「选锋」：普攻后的一次性策略增伤
    ...(create.type === 'treasure_basic_next' ? { rate: create.rate } : {}),
    // 宝物「穿影」：攻击伤害计次（counter 累计次数，满 every 次排队一次追加攻击）
    ...(create.type === 'treasure_strike_count'
      ? { every: create.every, rate: create.rate, maxDistance: create.maxDistance, counter: 0 }
      : {}),
    // 宝物「仁心」/「矜节」/「济世」：恢复加成与恢复触发减伤
    ...(create.type === 'heal_out_boost' || create.type === 'heal_trigger_reduce' ? { rate: create.rate } : {}),
    // 宝物「鸠佑」/「归心」/「阵舞」
    ...(create.type === 'treasure_after_main'
      ? { perStack: create.perStack, maxStacks: create.maxStacks, stacks: 0 }
      : {}),
    ...(create.type === 'treasure_ally_active_heal' ? { every: create.every, rate: create.rate } : {}),
    ...(create.type === 'treasure_control_amplify'
      ? { rate: create.rate, ...(create.mainSkillOnly ? { mainSkillOnly: true } : {}) }
      : {}),
    ...(create.type === 'dot_tick_heal'
      ? { rate: create.rate, ...(create.dotTypes ? { dotTypes: create.dotTypes } : {}) }
      : {}),
    ...(create.type === 'treasure_prepare_skip'
      ? { atCast: create.atCast, ...(create.mainSkillOnly ? { mainSkillOnly: true } : {}) }
      : {}),
    // 宝物「不懈」：兵力越低恢复越高的档位参数
    ...(create.type === 'heal_low_troops'
      ? { perStep: create.perStep, ...(create.stepPct != null ? { stepPct: create.stepPct } : {}) }
      : {}),
  } as Status);
  ctx.events.push({
    type: 'status_inflicted',
    unitId: target.general.id,
    statusType: type,
    detail: `${isTreasureSource(sourceSkillId) ? `宝物【${treasureLabel(sourceSkillId)}】` : isChenshouSource(sourceSkillId) ? `陈寿特性【${chenshouLabel(sourceSkillId)}】` : ''}${statusName(type)} ${remaining} 回合`,
  });
}

/**
 * 回合结束的被动递减（雪奋短兵「每回合结束时使自身攻击距离 −1」）：
 * 携带 `rangeDecayPerRound` 的存活单位，若当前攻击距离 > min，则按 `perRound` 施加一条 `range_buff`
 * （负值、持续至战斗结束、同战法累加，由 `target.attackRangeOf` 求和生效）；到 `≤ min` 停止下降
 * （官方「攻击距离小于等于 1 时，不再触发攻击距离下降」）。由 `combat.runBattle` 回合末调用。
 */
export function triggerRangeDecayPassives(ctx: CombatContext): void {
  for (const unit of [...ctx.myTeam, ...ctx.enemyTeam]) {
    if (!unit.alive) continue;
    for (const id of unit.general.passiveSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (skill?.type !== 'passive' || !skill.rangeDecayPerRound) continue;
      if (attackRangeOf(unit) <= skill.rangeDecayPerRound.min) continue;
      inflictStatus(
        ctx,
        unit,
        { type: 'range_buff', amount: -skill.rangeDecayPerRound.perRound, duration: 999, stack: true },
        'passive',
        skill.id,
        unit.general.id
      );
    }
  }
}

/** 回合结束：只递减「行动前施加」（appliedRound=0，准备阶段）的计数器回合，到 0 移除。
 *  `untilRoundEnd` 的增伤在此直接移除（本回合结束，不跟携带者行动走）。
 *  行动中施加（appliedRound>0）的：第 1 组 + 其余行动计数型由携带者行动结束后的
 *  tickStatusesOnActEnd 递减；第 2 组（控制/属性/增减伤/连击/分兵）由行动开始时的 markStatusesOnActStart
 *  递减（到期项下次行动开始时移除）；窗口/时点型（priority/counter）也在行动开始时递减，均不在此处理。 */
export function tickStatuses(ctx: CombatContext, units: UnitState[]): void {
  for (const unit of units) {
    if (!unit.alive) continue;
    for (const s of [...unit.statuses]) {
      if (s.type === 'evasion') {
        if (s.stacks <= 0) {
          unit.statuses = unit.statuses.filter((x) => x !== s);
        }
        continue;
      }
      if (expiresAtRoundEnd(s)) {
        unit.statuses = unit.statuses.filter((x) => x !== s);
        ctx.events.push({ type: 'status_expired', unitId: unit.general.id, statusType: s.type });
        continue;
      }
      // 宝物「不屈」/「破浪」：受击叠层是「本回合」语义 -> **回合结束时清零**。
      // 用户 2026-10-23 口径：「每回合独立计算，第一回合受击 8 次叠 8 层，到大回合结束才清除，
      // 而非行动前移除」—— 本回合内受击叠出的层数活到回合结束（先手/后手同口径），
      // 下回合从 0 层重新累积。清零前发一条事件，战报能看出本回合实际吃到的层数。
      if (s.type === 'hurt_stack') {
        if (s.stacks > 0 && s.mode === 'boost') {
          ctx.events.push({
            type: 'status_changed',
            unitId: unit.general.id,
            statusType: 'hurt_stack',
            detail: `【破浪】本回合叠至 ${s.stacks} 层（造成伤害 +${Math.round(s.stacks * s.perStack * 100)}%），回合结束清除`,
          });
        }
        s.stacks = 0;
        continue;
      }
      if (s.appliedRound !== 0) continue; // 行动中施加：下次行动开始前递减
      if (s.type === 'pending_stacks') continue; // 叠层待发：不按回合递减（奉令护蜀）
      if (s.type === 'ignore_evasion') continue; // 无视规避：消耗制，不按回合递减（缚父临危）
      // 控制 +1 目标（鸾凤和鸣）：消耗制，不按回合递减
      if (s.type === 'control_spread') continue;
      // 受击判定标记（举义诛暴）：次数只在受击时消耗，不按回合递减
      if (s.type === 'hurt_control') continue;
      // 避锐（疲兵沮意）：层数只在受击时消耗，不按回合递减
      if (s.type === 'avoid_charge') continue;
      // 宝物「穿影」：攻击伤害计次常驻整场，不按回合递减
      if (s.type === 'treasure_strike_count') continue;
      if (s.type === 'rest') continue; // 休整 remaining 只在跳恢复时递减
      if (isPeriodicDamage(s)) continue;
      // 次数型分兵（准备阶段施加）：不按回合递减
      if (s.type === 'split' && 'charges' in s && s.charges != null) continue;
      // split/insight/siege/sorcery/burning/panic/unrest/first_aid 都按 remaining 递减
      // 无时限急救为 Infinity，金匮要略的减伤和急救都在各自携带者行动前移除。
      s.remaining -= 1;
      if (s.remaining <= 0) {
        if (expiresBeforeHolderAct(s)) continue;
        unit.statuses = unit.statuses.filter((x) => x !== s);
        ctx.events.push({
          type: 'status_expired',
          unitId: unit.general.id,
          statusType: s.type,
        });
      }
    }
  }
}

/**
 * 回合前准备阶段（谋议宏图 / 恃强淬锋）：`round_start` 之后、单位行动之前。
 * 1. 带 `eighths` 的减伤/增伤（谋议宏图 / 虎豹督军）衰减 1/8（≤0 则移除）；**不对 fifths 做回合衰减**
 *    ⚠️ 时点（用户口径 2026-09-17 / 2026-09-18）：**第 1 回合保持满额 8/8**，从第 2 回合开始每回合 −1/8（第 8 回合 1/8）。
 *    这两张战法为 `settleOnFirstRound`：效果本身第 1 回合才开始结算（准备阶段不挂），见第 1.5 步。
 * 2. 被动 `selfPhysBoost.onRoundStart` 给持有者叠 1 层造成攻击伤害提高
 * 3. 一类指挥 `roundStartRepeat` 对锁定目标再结算（士气叠层，同战法累加）
 */
export function tickRoundStartStatuses(ctx: CombatContext): void {
  const decayEighthsNow = ctx.currentRound !== 1; // 第 1 回合不衰减（保 8/8）
  const units = [...ctx.myTeam, ...ctx.enemyTeam];
  // 百战无怯：每回合开始失去 1 层并恢复（0 层不掉也不回血）——先于本回合任何伤害结算
  for (const u of units) loseStacksReduceOnEvent(ctx, u);
  // 玉玺结转（僭号天子）：第二回合起，每回合开始时对持有者结算「上一回合承担量 × 本回合承担比例」；
  // 本回合承担比例 = 50% 起、每回合 +10%，封顶 100%。账本结算后清零。
  for (const seal of ctx.sealLedgers ?? []) {
    // 第 1 回合不结算（本回合的承担量留给第 2 回合开始结转）——账本只在结算时清零
    if (ctx.currentRound < 2) continue;
    const carried = seal.carried;
    seal.carried = 0;
    if (carried <= 0) continue;
    const caster = castUnit(ctx, seal.casterId);
    if (!caster?.alive) continue;
    const ratio = Math.min(1, 0.5 + 0.1 * (ctx.currentRound - 2));
    const skill = resolveSkill(ctx, seal.skillId);
    const before = caster.troops;
    const ev: Extract<BattleEvent, { type: 'seal_settle' }> = {
      type: 'seal_settle',
      unitId: caster.general.id,
      skillId: seal.skillId,
      skillName: skill?.name ?? seal.skillId,
      carried,
      ratio,
      damage: Math.round(carried * ratio),
      afterTroops: before,
    };
    ctx.events.push(ev);
    ctx.sealResolving = true; // 玉玺 → 持有者的伤害不再被玉玺自己转移（防自循环）
    applyDamage(ctx, caster, ev.damage, undefined, 'strategy', 'skill');
    ctx.sealResolving = false;
    ev.damage = before - caster.troops;
    ev.afterTroops = caster.troops;
  }
  for (const unit of units) {
    if (!unit.alive || !decayEighthsNow) continue;
    // 策略伤害浮动逐档收敛（敛微穷极）：第 2 回合起每回合把「本回合档位区间」发一条 status_changed，
    // 战报状态行因此能看到区间从满区间收窄（第 1 回合的区间已在 status_inflicted 里写出）。
    for (const s of unit.statuses) {
      if (s.type !== 'strategy_flux') continue;
      ctx.events.push({
        type: 'status_changed',
        unitId: unit.general.id,
        statusType: s.type,
        detail: `策略伤害浮动区间收敛至 ${fmtFluxStep(fluxStepAt(s.steps, ctx.currentRound))}`,
      });
    }
    for (const s of [...unit.statuses]) {
      // 每回合结束按份衰减（敛微穷极 6）：−1 份，rate = baseRate × 剩余/初始
      if ((s.type === 'damage_boost' || s.type === 'damage_reduce') && s.roundParts !== undefined && s.baseRate !== undefined && s.roundPartsBase !== undefined) {
        s.roundParts -= 1;
        if (s.roundParts <= 0) {
          unit.statuses = unit.statuses.filter((x) => x !== s);
          ctx.events.push({ type: 'status_expired', unitId: unit.general.id, statusType: s.type });
          continue;
        }
        s.rate = s.baseRate * (s.roundParts / s.roundPartsBase);
        ctx.events.push({
          type: 'status_changed',
          unitId: unit.general.id,
          statusType: s.type,
          detail: `${s.rate >= 0 ? '造成的伤害提高' : '造成的伤害降低'} ${Math.round(Math.abs(s.rate) * 100)}% 剩余 ${s.roundParts}/${s.roundPartsBase} 回合`,
        });
        continue;
      }
      if ((s.type !== 'damage_reduce' && s.type !== 'damage_boost') || s.eighths === undefined || s.baseRate === undefined) continue;
      s.eighths -= 1;
      if (s.eighths <= 0) {
        unit.statuses = unit.statuses.filter((x) => x !== s);
        ctx.events.push({
          type: 'status_expired',
          unitId: unit.general.id,
          statusType: s.type,
        });
        continue;
      }
      s.rate = s.baseRate * (s.eighths / 8);
      const durText = s.remaining >= 999 ? '持续至战斗结束' : `持续 ${s.remaining} 回合`;
      const decayDetail =
        s.type === 'damage_boost'
          ? `${(s.direction ?? 'taken') === 'caused' ? '造成的' : '受到的'}伤害${s.rate >= 0 ? '提高' : '降低'} ${Math.round(Math.abs(s.rate) * 100)}% 剩余 ${s.eighths}/8 ${durText}`
          : `${statusName(s.type)} ${s.rate} 剩余 ${s.eighths}/8 ${durText}`;
      ctx.events.push({
        type: 'status_inflicted',
        unitId: unit.general.id,
        statusType: s.type,
        detail: decayDetail,
      });
    }
  }

  // 1.5 一类指挥·首回合开始结算（虎豹督军 / 谋议宏图，「战斗开始后首回合」口径）：
  // 准备阶段只释放+锁目标，这里才把 output 挂到锁定目标上——第 1 回合 8/8、士气只 +8（不叠加准备阶段那一次）。
  if (ctx.currentRound === 1) {
    for (const locked of ctx.lockedCommands) {
      const skill = locked.skill;
      if (skill.phase !== 'prep' || !skill.settleOnFirstRound) continue;
      const caster = castUnit(ctx, locked.casterId);
      if (!caster) continue;
      if (!caster.alive && !skill.retainAfterDeath) continue;
      const targets = locked.targets.filter((t) => t.alive);
      if (targets.length === 0) continue;
      executeSkillOutputs(ctx, caster, skill, targets);
    }
  }

  for (const unit of units) {
    if (!unit.alive) continue;
    for (const id of unit.general.passiveSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (skill?.type !== 'passive' || !skill.selfPhysBoost?.onRoundStart) continue;
      applySelfPhysBoost(ctx, unit, skill);
    }
  }

  runRoundStartRepeats(ctx, false);
}

/** 一类指挥 `roundStartRepeat` 的公共判定：施法者 / 目标存活、全队门槛、回合窗口。 */
function readyRoundStartRepeat(
  ctx: CombatContext,
  locked: LockedCommand
): { caster: UnitState; targets: UnitState[]; rs: NonNullable<CommandSkill['roundStartRepeat']> } | null {
  const skill = locked.skill;
  const rs = skill.roundStartRepeat;
  if (!rs) return null;
  // 全队累计伤害门槛（徽言龙凤）：未激活前整段不执行
  if (skill.teamDamageThreshold && !ctx.teamThresholdActive?.has(`${locked.casterId}:${skill.id}`)) {
    return null;
  }
  const caster = castUnit(ctx, locked.casterId);
  if (!caster) return null;
  if (!caster.alive && !skill.retainAfterDeath) return null;
  const targets = locked.targets.filter((t) => t.alive);
  if (targets.length === 0) return null;
  if (rs.startRound != null && ctx.currentRound < rs.startRound) return null;
  if (rs.endRound != null && ctx.currentRound > rs.endRound) return null;
  // 只在列出的回合执行（雅虑适时「第 3、5、7 回合开始时」）
  if (rs.rounds && !rs.rounds.includes(ctx.currentRound)) return null;
  if (rs.oddRounds && ctx.currentRound % 2 === 0) return null;
  return { caster, targets, rs };
}

/**
 * 一类指挥 `roundStartRepeat` 结算，按结算时点分两批：
 *  - `afterDelayed=false`：回合前准备阶段（`tickRoundStartStatuses`，单位行动前）；
 *  - `afterDelayed=true`：`triggerDelayedOutputs` 之后（`RoundStartRepeat.afterDelayedOutputs`）——
 *    酒池肉林段二「我军造成伤害大幅降低」若早于帝临回光的恐慌快照，会把 −99.99% 冻进 stored
 *    （整场只打 10%，用户 2026-10-19 报障）；延后结算仍覆盖第 3 回合的全部行动。
 */
function runRoundStartRepeats(ctx: CombatContext, afterDelayed: boolean): void {
  for (const locked of ctx.lockedCommands) {
    const ready = readyRoundStartRepeat(ctx, locked);
    if (!ready) continue;
    if ((ready.rs.afterDelayedOutputs === true) !== afterDelayed) continue;
    executeSkillOutputs(ctx, ready.caster, locked.skill, ready.targets, ready.rs.output);
  }
}

/** 延迟到 `triggerDelayedOutputs` 之后的一类指挥 `roundStartRepeat` 段（酒池肉林段二）。 */
export function triggerPostDelayedRoundStartCommands(ctx: CombatContext): void {
  runRoundStartRepeats(ctx, true);
}

/** 有害状态类型（removeDebuffs 全清 / 垒实迎击「只移除负面」共用同一口径） */
const DEBUFF_TYPES: StatusType[] = ['confusion', 'rampage', 'cowardice', 'hesitation', 'siege', 'sorcery', 'burning', 'panic', 'unrest', 'curse', 'ignite', 'taunt'];

/** 移除有益效果的来源优先级（用户 2026-09-19 口径）：被动 > 指挥 > 主动 = 追击 */
const SKILL_TYPE_PRIORITY: Record<SkillType, number> = { passive: 2, command: 1, active: 0, pursuit: 0 };

/**
 * 是否为**有益**状态（看破 / 索敌 / 驱逐 / 火积「移除其有益效果」的判定）：
 * - 属性类（攻击/防御/谋略/速度）与士气：按 `amount` 正负（>0 有益）；
 * - 增减伤 `damage_boost`：`caused` 正值 = 增伤、`taken` 负值 = 减伤（有益），反之为有害；
 * - 减伤 `damage_reduce`：`rate > 0` 有益；
 * - 恢复提高 `heal_boost`：`rate > 0` 有益（rate<0 = 受到恢复效果降低，有害）；
 * - 白名单：发动率提升 / 洞察 / 免疫怯战 / 规避（层数式与概率式）/ 连击 / 分兵 / 休整 / 急救 /
 *   援护 / 无视防御 / 攻击距离 / 先手 / 反击 / 受击标记 / 叠层待发 / 无视规避 / 控制扩散 / 准备跳过。
 * 控制 / DoT / 围困 / 挑衅等有害或中性一律 false。
 */
export function isBeneficialStatus(s: Status): boolean {
  switch (s.type) {
    case 'attack_buff':
    case 'defense_buff':
    case 'strategy_buff':
    case 'speed_buff':
    case 'morale_boost':
      return 'amount' in s && s.amount > 0;
    case 'damage_boost': {
      const dir = s.direction ?? 'taken';
      return dir === 'caused' ? s.rate > 0 : s.rate < 0;
    }
    case 'damage_reduce':
      return s.rate > 0;
    /** 受到恢复效果提升：rate>0 有益、rate<0（受到恢复效果降低）有害 */
    case 'heal_boost':
      return s.rate > 0;
    case 'trigger_boost':
    case 'insight':
    case 'cowardice_immune':
    case 'evasion':
    case 'evade_chance':
    case 'combo':
    case 'split':
    case 'first_aid':
    case 'rest':
    case 'cover':
    case 'ignore_def':
    case 'range_buff':
    case 'skill_range_buff':
    case 'priority':
    case 'repeat_strategy':
    case 'counter':
    case 'retaliate':
    case 'pending_stacks':
    case 'ignore_evasion':
    case 'avoid_charge':
    case 'strategy_flux':
    case 'damage_share':
    case 'control_spread':
    case 'jump_prep':
    // 宝物：控制延时 / 免疫控制 / 普攻不触发反击
    case 'control_extend':
    case 'control_immune':
    case 'no_retaliate':
    // 宝物：受击叠层 / 首次受击规避
    case 'hurt_stack':
    case 'hurt_evade_once':
    // 宝物：普攻命中后钩子（蓄锐 / 选锋 / 破障）
    case 'treasure_basic_count':
    case 'treasure_basic_next':
    case 'treasure_basic_purge':
    // 宝物：恢复加成 / 恢复触发减伤
    case 'heal_out_boost':
    case 'heal_trigger_reduce':
    // 宝物：主战法发动后钩子
    case 'treasure_after_main':
    case 'treasure_ally_active_heal':
    case 'treasure_control_amplify':
    // 宝物：DoT 跳伤后恢复
    case 'dot_tick_heal':
    // 宝物：第 N 次准备战法跳过准备
    case 'treasure_prepare_skip':
    // 宝物：禁普攻 / 兵力越低恢复越高
    case 'no_attack':
    case 'heal_low_troops':
    // 宝物：首次追击额外目标
    case 'treasure_extra_pursuit_target':
    // 宝物：首次普攻横扫 / 穿影计数
    case 'treasure_basic_sweep':
    case 'treasure_strike_count':
      return true;
    default:
      return false;
  }
}

/** 按施放战法移除可清除的有害状态。 */
export function removeDebuffs(ctx: CombatContext, targets: UnitState[], cleanseSkillId?: string): void {
  // 敛众定气无法解除藤甲兵受火伤引发的暴走，普通暴走仍可解除。
  const isRemovable = (s: Status) =>
    DEBUFF_TYPES.includes(s.type as StatusType) &&
    !('undispellable' in s && s.undispellable) &&
    !(cleanseSkillId === 'lianzhong_dingqi' && s.type === 'rampage' && s.sourceSkillId === 'trait_tengjia');
  for (const t of targets) {
    if (!t.alive) continue;
    const before = t.statuses.filter(isRemovable);
    for (const s of before) {
      ctx.events.push({
        type: 'status_expired',
        unitId: t.general.id,
        statusType: s.type,
      });
    }
    t.statuses = t.statuses.filter((s) => !isRemovable(s));
  }
}

/**
 * 移除目标身上的**有益**状态（看破 / 索敌 / 驱逐 / 火积「移除其有益效果」；
 * 汜水关【追加】关羽「动摇生效时将同时移除目标的有益效果」复用同一入口）：
 * ① 只移除**有益**状态（`isBeneficialStatus`，不会误删打在敌人身上的减益）；
 * ② 来源优先级过滤（用户 2026-09-19 口径：被动 > 指挥 > 主动 = 追击）——施法战法只能移除
 *    「来源战法类型优先级 ≤ 自身」的有益状态；
 * ③ 带 `undispellable`（威震逍遥「以上效果无法被移除」）的状态跳过。
 */
export function removeBeneficialStatuses(
  ctx: CombatContext,
  target: UnitState,
  selfPrio: number,
  /** 战报 detail 前缀（如【汜水关】）；缺省 = 通用文案 */
  sourceLabel?: string
): void {
  if (!target.alive) return;
  const isRemovable = (s: Status) =>
    isBeneficialStatus(s) &&
    !('undispellable' in s && s.undispellable) &&
    SKILL_TYPE_PRIORITY[s.sourceSkillType] <= selfPrio;
  const removed = target.statuses.filter(isRemovable);
  if (removed.length === 0) return;
  for (const s of removed) {
    ctx.events.push({ type: 'status_expired', unitId: target.general.id, statusType: s.type });
  }
  target.statuses = target.statuses.filter((s) => !isRemovable(s));
  ctx.events.push({
    type: 'status_changed',
    unitId: target.general.id,
    statusType: removed[0].type,
    detail: sourceLabel ? `${sourceLabel}移除 ${removed.length} 个有益效果` : `移除 ${removed.length} 个有益效果`,
  });
}

/**
 * 规避判定（所有伤害结算点的统一入口）：
 * ① 层数式 `evasion`：消耗 1 层，必定免疫该次伤害。
 * ② 概率式 `evade_chance`（列营守险「受到下 N 次伤害时有 X% 几率进入规避状态，免疫该次伤害」）：
 *    每次受击消耗 1 次机会并掷 X%——命中则完全免疫该次伤害，未命中照常结算（机会同样消耗）。
 * stacks / charges <= 0 视为无效（不挡、不发 evasion_blocked），减到 0 时立刻移除，
 * 避免同回合后续伤害白嫖残留层。
 */
export function consumeEvasion(
  ctx: CombatContext,
  target: UnitState,
  sourceId: string,
  hit?: DamageHitContext
): boolean {
  // 缚父临危：攻击方带「下一次造成的伤害无视规避」标记时，跳过规避判定并消耗该标记
  // （覆盖任意伤害类型；所有伤害路径统一经本入口，故只此一处接线）
  const attacker = sourceId ? castUnit(ctx, sourceId) : undefined;
  const ignore = attacker?.statuses.find(
    (s): s is Extract<Status, { type: 'ignore_evasion' }> =>
      s.type === 'ignore_evasion' &&
      // 宝物「识破」：限定前 N 回合（不消耗）；缺省 = 消耗制（缚父临危，见下）
      (s.throughRound == null || ctx.currentRound <= s.throughRound) &&
      // 宝物「奋武」：只在**普通攻击**且造成侧增伤 > 阈值时生效（不消耗）
      (s.requireBasicBoostOver == null ||
        (hit?.damageSource === 'basic' &&
          damageBoosts(ctx, attacker!, target, hit).causedMult - 1 > s.requireBasicBoostOver))
  );
  if (attacker && ignore) {
    // throughRound 型（识破）/ 条件型（奋武）不消耗，仅在窗口/条件内生效
    if (ignore.throughRound == null && ignore.requireBasicBoostOver == null) {
      attacker.statuses = attacker.statuses.filter((s) => s !== ignore);
      ctx.events.push({ type: 'status_expired', unitId: attacker.general.id, statusType: 'ignore_evasion' });
    }
    return false;
  }
  const ev = getStatus(target, 'evasion');
  if (ev && ev.stacks > 0) {
    ev.stacks -= 1;
    if (ev.stacks <= 0) {
      target.statuses = target.statuses.filter((s) => s !== ev);
    }
    ctx.events.push({
      type: 'evasion_blocked',
      unitId: target.general.id,
      sourceId,
      remainingStacks: ev.stacks,
    });
    return true;
  }
  const ec = getStatus(target, 'evade_chance');
  if (ec && ec.charges > 0) {
    ec.charges -= 1;
    const evaded = ctx.rng.chance(ec.rate);
    if (ec.charges <= 0) {
      target.statuses = target.statuses.filter((s) => s !== ec);
    }
    if (evaded) {
      ctx.events.push({
        type: 'evasion_blocked',
        unitId: target.general.id,
        sourceId,
        remainingStacks: ec.charges,
      });
      return true;
    }
  }
  return false;
}

/** 黑山长弓「趋利」：面板最高属性 +10、最低 −20（同值两边都吃）。 */
function heishanFlat(g: { secondaryTroop?: string; attack: number; defense: number; strategy: number; speed: number }, kind: 'attack' | 'defense' | 'strategy' | 'speed'): number {
  if (g.secondaryTroop !== '黑山长弓') return 0;
  const panel = { attack: g.attack, defense: g.defense, strategy: g.strategy, speed: g.speed };
  const hi = Math.max(panel.attack, panel.defense, panel.strategy, panel.speed);
  const lo = Math.min(panel.attack, panel.defense, panel.strategy, panel.speed);
  return (panel[kind] === hi ? 10 : 0) + (panel[kind] === lo ? -20 : 0);
}

/** 生效属性：面板基础值 + 部队加成点数 + 战法点数增减（攻击/防御/谋略/速度）+ 百分比增减。
 *  百分比按「当前生效属性（含部队加成与点数增减后）」结算：eff = base + formation + flat，再 + round(eff × Σpercent/100)。
 *  正负独立：攻击增益(+)与攻击降低(-)互不抵消，各自相加。
 *  `ignoreExpired`：只给出手顺序/回合重排用——第 2 组状态在行动开始时递减到 0 后，
 *  按包内语义要等到再下一次行动才移除；排序发生在移除之前，不能让 remaining=0 的旧速度继续影响出手。 */
export function effectiveStat(
  unit: UnitState,
  kind: 'attack' | 'defense' | 'strategy' | 'speed',
  opts?: { ignoreExpired?: boolean }
): number {
  const g = unit.general;
  const base = kind === 'attack' ? g.attack : kind === 'defense' ? g.defense : kind === 'strategy' ? g.strategy : g.speed;
  const formation = unit.formationBonus?.[kind] ?? 0;
  // 兵种特性点数加成（利刃：每个非主动战法 +22 攻击；地利：按站位加四维）
  const traitFlat = traitStatBonus(g, kind);
  // 二级兵种永久属性（死士 攻/防/谋 +18、轻骑兵 速度 +15）
  const troopFlat = statModOf(g.secondaryTroop, kind) + heishanFlat(g, kind);
  const buffs = unit.statuses.filter((s) => {
    if (opts?.ignoreExpired && 'remaining' in s && typeof s.remaining === 'number' && s.remaining <= 0) {
      return false;
    }
    return kind === 'attack' ? s.type === 'attack_buff'
      : kind === 'defense' ? s.type === 'defense_buff'
        : kind === 'strategy' ? s.type === 'strategy_buff'
          : s.type === 'speed_buff';
  });
  const flat = formation + traitFlat + troopFlat + buffs.reduce((acc, s) => acc + (('amount' in s && !('percent' in s && s.percent) ? s.amount : 0) as number), 0);
  const troopPct = (g.secondaryTroop ? SECONDARY_TROOPS[g.secondaryTroop].statPct ?? 0 : 0)
    + (g.secondaryTroop === '白波轻骑' && kind === 'speed' ? g.commandSkillIds.length * 10 : 0);
  const pct = troopPct + buffs.reduce((acc, s) => acc + (('amount' in s && 'percent' in s && s.percent ? s.amount : 0) as number), 0);
  const eff = Math.max(0, base + flat);
  if (pct === 0) return eff;
  // 四舍五入按绝对值（-31.5 → -32，与「降低 32 点」直觉一致）
  const bonus = Math.round(Math.abs((eff * pct) / 100)) * Math.sign(pct);
  return Math.max(0, eff + bonus);
}

/**
 * 攻击伤害用的目标防御：先生效属性，再按攻击方 ignore_def 比例折减。
 * 攻防差 = 攻击 − 目标防御 × (1 − 无视比例)。
 */
function physicalTargetDefense(attacker: UnitState, target: UnitState, ignoresDefense = false): number {
  if (ignoresDefense) return 0; // 忠克猛烈：本战法造成的伤害无视目标防御属性
  // 只吃「物理轨」无视防御（damageType 缺省 = physical；strategy 轨留给策略伤害用的目标谋略折减）
  const ignore = sumRates(
    attacker.statuses.filter(
      (s): s is Extract<Status, { type: 'ignore_def' }> => s.type === 'ignore_def' && (s.damageType ?? 'physical') === 'physical'
    ),
    'ignore_def'
  );
  return applyIgnoreDef(effectiveStat(target, 'defense'), ignore);
}

/** 策略伤害结算用的目标谋略：按攻击方「策略轨」ignore_def 比例折减（统军畏慎「无视敌方 60% 谋略属性」）。 */
function strategyTargetStrategy(attacker: UnitState | undefined, target: UnitState): number {
  const base = target.general.strategy;
  if (!attacker) return base;
  const ignore = sumRates(
    attacker.statuses.filter(
      (s): s is Extract<Status, { type: 'ignore_def' }> => s.type === 'ignore_def' && s.damageType === 'strategy'
    ),
    'ignore_def'
  );
  return applyIgnoreDef(base, ignore);
}

/**
 * 生效士气 = 面板士气 + 所有 morale_boost 点数之和。
 * 不改写 `general.morale`（避免污染 BattleConfig 原对象）。
 */
export function effectiveMorale(unit: UnitState): number {
  const base = unit.general.morale ?? 100;
  const bonus = unit.statuses
    .filter((s): s is Extract<Status, { type: 'morale_boost' }> => s.type === 'morale_boost')
    .reduce((sum, s) => sum + s.amount, 0);
  return base + bonus;
}

/**
 * 士气变化战报：`士气 +16（116）` / `士气 −10（90）`。
 * 括号内 = 本次结算后的生效士气（面板士气 + 全部 morale_boost 点数之和）。
 */
function moraleChangeDetail(target: UnitState, amount: number, durText: string): string {
  const sign = amount >= 0 ? '+' : '−';
  return `士气 ${sign}${Math.abs(amount)}（${effectiveMorale(target)}） ${durText}`;
}

/**
 * 本次伤害上下文：增减伤按来源 / 战法类型 / 伤害类型过滤。
 * 缺省字段 = 该维不限制。
 */
export type DamageHitContext = {
  damageSource?: 'basic' | 'skill';
  damageType?: DamageType;
  skillType?: SkillType;
  /** 本次伤害来源战法 id：供 `skillIds` 过滤维使用（守静却敌只提升自身伤害） */
  skillId?: string;
  /** DoT 类型（仅 DoT 挂上时结算携带）：供 `dotTypes` 过滤维使用（全主诿异） */
  dotType?: DotType;
  /** 分兵溅射伤害（普攻衍生）：不算「进行攻击」（侵掠如火概率增伤不吃分兵） */
  split?: boolean;
  /** 其徐如林的诛杀独立结算，排除原攻击上的藤甲突击降伤。 */
  adjacentStrike?: boolean;
  /** 本次伤害按「进行攻击」口径计入（乘间击隙 240% 群体攻击）：供 `attackOnly` 增伤判定 */
  attack?: boolean;
  /**
   * `before_damage` 受击钩子（健卒不殆 / 分险的 `thisHitReduce`）已在**结算点**跑过
   * （见 `triggerBeforeDamageHooks`），`applyDamage` 不再重复触发。
   *
   * 为什么要提前：`thisHitReduce` 属减伤，用户 2026-11-23 口径「应与其它类型增减伤**合计相加**」，
   * 必须进 `buffMult(caused, taken, reduce)` 的同一个求和池 —— 该池只在 `calcDamage` 之前可用，
   * 而 `applyDamage` 收到的是已算好的伤害值，只能整体乘 `(1 − reduce)`（独立乘区）。
   */
  hurtHooksResolved?: boolean;
};

/**
 * 增减伤/减伤是否计入本次伤害。hit 缺省或某维缺省 = 该维不限制。
 */
export function statusMatchesHit(
  s: { sourceSkillId?: string; damageSource?: 'basic' | 'skill'; skillTypes?: SkillType[]; damageType?: 'physical' | 'strategy'; dotTypes?: DotType[]; skillIds?: string[]; attackOnly?: boolean; excludeDot?: boolean },
  hit?: DamageHitContext
): boolean {
  if (!hit) return true;
  // 同一次群攻逐目标结算，全部结束才扣一次。中途插入的诛杀不继承降伤。
  if (hit.adjacentStrike && s.sourceSkillId === 'tengjia_tuji') return false;
  // 仅「进行攻击」（缚父临危）：普攻 / 物理主动 / 追击，不含分兵溅射、反击、指挥代打与 DoT
  if (s.attackOnly && !isAttackHitForProc(hit)) return false;
  // 排除持续性伤害（计险远近「首次**攻击或策略攻击**」：DoT 跳伤/引燃/引爆不算攻击，不吃本减伤）
  if (s.excludeDot && hit.dotType != null) return false;
  if (s.damageSource && hit.damageSource && s.damageSource !== hit.damageSource) return false;
  if (s.damageType && hit.damageType && s.damageType !== hit.damageType) return false;
  if (s.dotTypes && s.dotTypes.length > 0) {
    if (!hit.dotType || !s.dotTypes.includes(hit.dotType)) return false;
  }
  // 指定战法维（守静却敌）：hit 未带 skillId（普攻/分兵/反击等）时视为不匹配
  if (s.skillIds && s.skillIds.length > 0) {
    if (!hit.skillId || !s.skillIds.includes(hit.skillId)) return false;
  }
  if (s.skillTypes && s.skillTypes.length > 0) {
    if (!hit.skillType || !s.skillTypes.includes(hit.skillType)) return false;
  }
  return true;
}

/** 受击方减伤合计；hit 过滤后仍走 formulas.sumRates，不改其签名。
 *  条件减伤（人公将军）：`requireSelfStatus` 未满足时本减伤不生效（按**携带者当前**状态实时判定）。 */
function traitCtx(
  ctx: CombatContext | undefined,
  source: UnitState | undefined,
  target: UnitState | undefined,
  hit?: DamageHitContext
): TraitCombatContext | null {
  if (!source || !target) return null;
  const has = (t: 'confusion' | 'rampage' | 'cowardice' | 'hesitation') =>
    target.statuses.some((s) => s.type === t);
  // 挫锐比较全队存活敌军，包括射程外的武将。每个伤害目标结算前重新取值。
  let highestEnemyTroops: number | undefined;
  if (ctx && source.side !== target.side && target.alive && source.general.secondaryTraits?.includes('挫锐')) {
    const enemies = source.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
    for (const enemy of enemies) {
      if (enemy.alive && enemy.troops > (highestEnemyTroops ?? 0)) highestEnemyTroops = enemy.troops;
    }
  }
  return {
    attackerTraits: source.general.secondaryTraits,
    attackerTroop: source.general.secondaryTroop,
    targetTraits: target.general.secondaryTraits,
    targetTroop: target.general.secondaryTroop,
    targetHasStatus: has,
    targetHasActed: target.hasActedThisRound === true,
    targetTroops: target.troops,
    highestEnemyTroops,
    round: ctx?.currentRound ?? 1,
    targetPosition: target.general.position,
    distance: distanceBetween(ctx as CombatContext, source, target),
    attackerIsDefender: ctx?.defenderSide != null && source.side === ctx.defenderSide,
    targetIsDefender: ctx?.defenderSide != null && target.side === ctx.defenderSide,
    damageType: hit?.damageType,
    skillType: hit?.skillType,
    isPursuit: hit?.skillType === 'pursuit',
    isBurning: hit?.dotType === 'burning' || hit?.dotType === 'ignite',
    isDot: hit?.dotType != null,
    isBasicOrPursuit: hit?.damageSource === 'basic' || hit?.skillType === 'pursuit',
    isActiveSkill: hit?.skillType === 'active',
    lightCavalryAttackLeft: lightCavalryAttackLeft(source, ctx, hit),
  };
}

function traitMods(
  ctx: CombatContext | undefined,
  source: UnitState | undefined,
  target: UnitState | undefined,
  hit?: DamageHitContext
): { caused: number; takeBoost: number; reduce: number } {
  const c = traitCtx(ctx, source, target, hit);
  if (!c) return { caused: 0, takeBoost: 0, reduce: 0 };
  try {
    return traitCombatModifiers(c);
  } catch {
    // distanceBetween 需要完整 ctx（单元测试直接构造的 ctx 可能缺 team 字段）：回退为零修正
    return { caused: 0, takeBoost: 0, reduce: 0 };
  }
}

/**
 * 避锐（疲兵沮意）：受击前**可消耗的那一层**对应的减伤档位（只读；层数消耗统一在 `applyDamage` 扣兵前处理）。
 * 攻击伤害取 `perStackRate`、策略伤害取 `perStackRateStrategy`（缺省回退攻击档）。
 * 口径（用户 2026-10-17）：避锐是「受到攻击/策略伤害降低」（包内 tb_cfg_skill_detail 21726401/02 =
 * effect 522 / 524），属**增减伤字段**（`buffMult` 单一总和池），不是独立乘区。
 */
export function avoidChargeRateOf(target: UnitState, hit?: DamageHitContext): number {
  const s = target.statuses.find(
    (x): x is Extract<Status, { type: 'avoid_charge' }> => x.type === 'avoid_charge' && x.stacks > 0
  );
  if (!s) return 0;
  return (hit?.damageType === 'strategy' ? s.perStackRateStrategy : undefined) ?? s.perStackRate;
}

export function sumReduce(
  ctx: CombatContext,
  target: UnitState,
  hit?: DamageHitContext,
  source?: UnitState,
  /** `excludeAvoidCharge`: 不把避锐层算进本次减伤（DoT 挂上时冻结 / 反击嵌套结算等场景） */
  opts?: { excludeAvoidCharge?: boolean }
): number {
  const list = target.statuses.filter(
    (s) =>
      s.type === 'damage_reduce' &&
      statusMatchesHit(s, hit) &&
      (!('requireSelfStatus' in s) || !s.requireSelfStatus || hasRequiredSelfStatus(target, s.requireSelfStatus)) &&
      // 宝物「强固」/ 计险远近「每回合首次攻击或策略攻击」：本回合该类型尚未生效过才计入
      ((!('firstHitPerRound' in s) || !s.firstHitPerRound) ||
        (firstHitReduceMatches(s, hit) &&
          !ctx.firstHitReduceKeys?.has(
            `${ctx.currentRound}:${target.general.id}:${s.sourceSkillId}:${firstHitReduceKind(s, hit)}`
          ))) &&
      // 宝物「威势」：仅当伤害来源（当前行动者）的初始统率低于携带者时生效
      (!('enemyCostBelowSelf' in s && s.enemyCostBelowSelf) || isLowerCostAttacker(ctx, target))
  );
  return (
    sumRates(list, 'damage_reduce') +
    pendingStacksReduceOf(target) +
    hurtStackReduceOf(target) +
    traitMods(ctx, source, target, hit).reduce +
    // 避锐（疲兵沮意）：消耗制层数减伤，进同一增减伤总和池（攻击/策略分档）
    (opts?.excludeAvoidCharge ? 0 : avoidChargeRateOf(target, hit))
  );
}

/** 宝物「威势」：当前伤害来源（`ctx.actingUnitId`）的**初始统率**是否低于携带者 */
function isLowerCostAttacker(ctx: CombatContext, target: UnitState): boolean {
  const attacker = ctx.actingUnitId ? castUnit(ctx, ctx.actingUnitId) : undefined;
  if (!attacker || attacker === target) return false;
  return attacker.general.cost < target.general.cost;
}

/**
 * 宝物「强固」/ 计险远近「每回合首次攻击或策略攻击」：本次实际扣兵后标记「本回合已用」
 * （applyDamage 扣兵后调用）。
 *
 * **必须按该状态自己的过滤维判定**：只有**本次伤害真的吃到了这条减伤**才消耗每回合额度 ——
 * 否则「普攻命中」会把只对策略攻击生效的额度顶掉（计险远近前锋段会被普攻白吃），
 * DoT 跳伤同理（`excludeDot`）。判定只依赖 `damageType` / `dotType`（`applyDamage` 拿得到），
 * 与 `sumReduce` 的过滤维（`firstHitReduceMatches` + `excludeDot`）保持一致，故两侧不会漂移。
 */
export function markFirstHitReduceUsed(
  ctx: CombatContext,
  target: UnitState,
  hit?: DamageHitContext
): void {
  for (const s of target.statuses) {
    if (s.type !== 'damage_reduce' || !s.firstHitPerRound) continue;
    // 判定维只依赖 hit.damageType / hit.dotType（applyDamage 拿得到），故与 sumReduce 口径不会漂移；
    // 「不认的战法类型」不做排除——每回合首次减伤本就不按战法类型筛（skillType 在 applyDamage 处不可得）。
    if (!firstHitReduceMatches(s, hit)) continue;
    if (s.excludeDot && hit?.dotType != null) continue;
    ctx.firstHitReduceKeys ??= new Set();
    ctx.firstHitReduceKeys.add(
      `${ctx.currentRound}:${target.general.id}:${s.sourceSkillId}:${firstHitReduceKind(s, hit)}`
    );
  }
}

/**
 * 「每回合首次」减伤的**判定维**（去重键尾段，进 key 才能各记一次）：
 * - 缺省（`true`，宝物「强固」）：全部伤害共用一个键 —— 本回合第一次实际扣兵即用掉；
 * - `'attack'` / `'strategy'`（计险远近）：只对**攻击 / 策略攻击**伤害生效，且**两类各记一次**
 *   （先吃到一次策略攻击不会顶掉本回合剩余的攻击伤害减伤，反之亦然）。
 * 判定维取自本次伤害类型（`DamageHitContext.damageType`）：官方「每回合受到的首次**攻击**或
 * **策略攻击**伤害」= 物理 / 策略两类，两类各限一次。
 */
function firstHitReduceKind(
  s: { firstHitPerRound?: true | 'attack' | 'strategy' },
  hit?: DamageHitContext
): string {
  if (s.firstHitPerRound !== 'attack' && s.firstHitPerRound !== 'strategy') return 'any';
  return hit?.damageType === 'strategy' ? 'strategy' : 'attack';
}

/**
 * 本状态本次是否吃「每回合首次」减伤：按 `firstHitPerRound` 与该次伤害**类型**过滤 ——
 * 普攻（`damageType` 缺省为物理）也算攻击伤害，故只在显式给 `'strategy'` 时排除物理伤害。
 */
function firstHitReduceMatches(
  s: { firstHitPerRound?: true | 'attack' | 'strategy' },
  hit?: DamageHitContext
): boolean {
  const kind = s.firstHitPerRound;
  if (kind !== 'attack' && kind !== 'strategy') return true;
  const damageType = hit?.damageType ?? 'physical';
  return kind === 'attack' ? damageType === 'physical' : damageType === 'strategy';
}

/** 宝物「不屈」：受击叠层式减伤（值 = stacks × perStack；stacks 由受击钩子累加、**回合结束**清零） */
function hurtStackReduceOf(target: UnitState): number {
  return target.statuses
    .filter((s): s is Extract<Status, { type: 'hurt_stack' }> => s.type === 'hurt_stack' && s.mode === 'reduce')
    .reduce((a, s) => a + s.stacks * s.perStack, 0);
}

/** 宝物「破浪」：受击叠层式增伤（同上，进造成侧增伤池） */
function hurtStackBoostOf(source: UnitState): number {
  return source.statuses
    .filter((s): s is Extract<Status, { type: 'hurt_stack' }> => s.type === 'hurt_stack' && s.mode === 'boost')
    .reduce((a, s) => a + s.stacks * s.perStack, 0);
}

/** 宝物·受击钩子（不屈 / 破浪 叠层，避险 首次受击触发规避）；实际扣兵 > 0 后调用，无宝物时零开销 */
export function updateTreasureOnHurt(ctx: CombatContext, target: UnitState): void {
  for (const s of [...target.statuses]) {
    if (s.type === 'hurt_stack') {
      if (s.stacks < s.maxStacks) s.stacks += 1;
    } else if (s.type === 'hurt_evade_once') {
      target.statuses.push({
        type: 'evasion',
        stacks: 1,
        appliedRound: ctx.currentRound,
        sourceSkillType: s.sourceSkillType,
        sourceSkillId: s.sourceSkillId,
      });
      target.statuses = target.statuses.filter((x) => x !== s);
      ctx.events.push({ type: 'treasure_evade_triggered', unitId: target.general.id, skillId: s.sourceSkillId });
    }
  }
}

/**
 * 增减伤倍率（神兵天降/大赏三军/血溅黄砂）：伤害方的「造成伤害提高」与受击方的「受到伤害提高」，
 * 分别由各自 statuses 上对应方向（caused/taken）的 damage_boost 状态数值相加，无效果时为 1。
 * 造成侧增伤（血溅黄砂等）不会放大自身受到的伤害。
 * 消费方：buffMult 按「单一总和」模型把两侧增伤与受击方减伤（damage_reduce）求和后 clamp 下限 10%。
 * @param hit 本次伤害上下文；缺省不过滤（旧调用保持原行为）
 */
/** 「进行攻击」判定（侵掠如火口径）：普通攻击 / 物理主动战法 / 追击战法；
 *  不含分兵溅射（split）、反击、指挥代打（skillType:'command'）与 DoT。 */
function isAttackHitForProc(hit?: DamageHitContext): boolean {
  if (!hit || hit.damageType !== 'physical' || hit.dotType || hit.split) return false;
  if (hit.damageSource === 'basic') return true;
  // 显式标记为攻击的指挥伤害（乘间击隙「对敌军群体发动 1 次攻击」）
  if (hit.attack === true) return true;
  return hit.skillType === 'active' || hit.skillType === 'pursuit';
}

/** 进行攻击时概率增伤（侵掠如火）：按施法者被动 `attackProcBoost` 逐条掷一次，命中累加 rate。
 *  官方未写受士气影响（非战法发动率，属效果几率）→ 按固定概率判定，不走 moraleTriggerRate。 */
function attackProcBoostOf(ctx: CombatContext, source: UnitState, hit?: DamageHitContext): number {
  if (!isAttackHitForProc(hit)) return 0;
  let boost = 0;
  for (const id of source.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'passive') continue;
    const cfg = skill.attackProcBoost;
    if (!cfg) continue;
    if (ctx.rng.chance(cfg.chance)) boost += cfg.rate;
  }
  return boost;
}

function damageBoosts(
  ctx: CombatContext,
  source: UnitState,
  target: UnitState,
  hit?: DamageHitContext
): { causedMult: number; takenMult: number } {
  // 阵营条件（合纵连横「对非自身阵营的武将造成攻击与策略伤害提升 10%」）：
  // 状态挂在攻击者身上，按**携带者阵营 vs 受击者阵营**判定；同阵营则该增伤不生效。
  const factionOk = (s: { targetFactionNotSelf?: boolean }) =>
    !s.targetFactionNotSelf || source.general.faction !== target.general.faction;
  // 条件增减伤（宝物「迅猛」：处于连击状态时普攻增伤）——按**携带者当前**状态实时判定
  const selfReqOk = (holder: UnitState, s: { requireSelfStatus?: StatusType | StatusType[] }) =>
    hasRequiredSelfStatus(holder, s.requireSelfStatus);
  const causedBoost = sumRates(
    source.statuses.filter(
      (s) =>
        s.type === 'damage_boost' &&
        !s.perDistance &&
        !s.perTargetStatusCount &&
        !s.requireLowestTroopsTarget &&
        statusMatchesHit(s, hit) &&
        factionOk(s) &&
        selfReqOk(source, s)
    ),
    'damage_boost',
    'caused'
  );
  // 宝物「击虚」：目标身上每存在一种持续性伤害/控制 → 增伤 rate × 种类数（上限 5）
  const targetStatusKinds = new Set(
    target.statuses
      .filter((s) => DOT_OR_CONTROL_TYPES.includes(s.type))
      .map((s) => s.type),
  ).size;
  const perStatusCountBoost = source.statuses
    .filter(
      (s): s is Extract<Status, { type: 'damage_boost' }> =>
        s.type === 'damage_boost' &&
        !!s.perTargetStatusCount &&
        (s.direction ?? 'taken') === 'caused' &&
        statusMatchesHit(s, hit),
    )
    .reduce((a, s) => a + s.rate * Math.min(5, targetStatusKinds), 0);
  // 宝物「奇袭」：与目标距离每提高 1 点增伤（rate × 距离，逐点线性）
  const perDistanceBoost = source.statuses
    .filter(
      (s): s is Extract<Status, { type: 'damage_boost' }> =>
        s.type === 'damage_boost' &&
        !!s.perDistance &&
        (s.direction ?? 'taken') === 'caused' &&
        statusMatchesHit(s, hit),
    )
    .reduce((a, s) => a + s.rate * distanceBetween(ctx, source, target), 0);
  // 宝物「逐胜」：仅当受击目标为「敌军存活单位中当前兵力最低」者才增伤（条件命中即 +rate，不按点数缩放）
  const lowestTroopBoost = source.statuses
    .filter(
      (s): s is Extract<Status, { type: 'damage_boost' }> =>
        s.type === 'damage_boost' &&
        !!s.requireLowestTroopsTarget &&
        (s.direction ?? 'taken') === 'caused' &&
        statusMatchesHit(s, hit) &&
        factionOk(s) &&
        selfReqOk(source, s),
    )
    .reduce((a, s) => a + (isLowestTroopsFoe(ctx, source, target) ? s.rate : 0), 0);
  const takenBoost = sumRates(
    target.statuses.filter(
      (s) => s.type === 'damage_boost' && statusMatchesHit(s, hit) && selfReqOk(target, s)
    ),
    'damage_boost',
    'taken'
  );
  // 被动概率增伤（侵掠如火）：命中则并入造成侧合计（数值体现在伤害本身，不进战报增减伤明细）
  // 叠层待发·下次普攻增伤（奉令护蜀）：同属「进行攻击」的一次性造成侧增伤
  // 通用特性/二级兵种专属特性（列阵/齐射/弩兵/破甲…）：与上述可叠加、不受冲突规则约束
  const traits = traitMods(ctx, source, target, hit);
  return {
    causedMult: 1 + causedBoost + perDistanceBoost + perStatusCountBoost + lowestTroopBoost + attackProcBoostOf(ctx, source, hit) + pendingStacksBoostOf(source, hit) + hurtStackBoostOf(source) + traits.caused,
    takenMult: 1 + takenBoost + traits.takeBoost,
  };
}

/**
 * 收集单次伤害的增减伤来源（战报「增减伤统计」归因用）：
 *  造成侧（大赏三军：攻击方自身造成伤害提高）→ caused；
 *  受到侧（神兵天降：受击方受到伤害提高）→ taken；
 *  减伤（步步为营等受击方 damage_reduce + 兵种克制）→ reduce。
 *  includeBoosts=false：DoT 实时回退路径（挂上时结算不可用的单元测试场景）
 *  不携带增减伤提升（mult=1），只带减伤来源；引擎路径的 DoT 在挂上时结算，
 *  增伤/减伤来源均已在 computeDotTickDamage 冻结。
 * @param hit 本次伤害上下文；缺省不过滤
 * @param opts.ignoresTroopCounter 为 true 时不写入 troop_counter 减伤来源
 * @param opts.includeAvoid 为 false 时不写入避锐（疲兵沮意）归因（DoT 挂上时冻结：避锐逐次消耗，不能烘进冻结值）
 */
function collectDamageModifiers(
  ctx: CombatContext,
  source: UnitState,
  target: UnitState,
  includeBoosts = true,
  hit?: DamageHitContext,
  opts?: { ignoresTroopCounter?: boolean; includeAvoid?: boolean }
): DamageModifiers {
  const toSrc = (s: Extract<Status, { sourceUnitId?: string }>, dir: DamageModifierSource['direction']): DamageModifierSource => ({
    unitId: s.sourceUnitId || (dir === 'caused' ? source.general.id : target.general.id),
    skillId: s.sourceSkillId,
    skillName: s.sourceSkillId === 'trait_zhefu' ? '白衣死士·蛰伏' : resolveSkill(ctx, s.sourceSkillId)?.name ?? s.sourceSkillId,
    rate: 'rate' in s ? s.rate : 0,
    direction: dir,
    ...(('attackOnly' in s && s.attackOnly === true) ? { attackOnly: true as const } : {}),
  });
  const caused = includeBoosts
    ? source.statuses
        .filter((s): s is Extract<Status, { type: 'damage_boost' }> => s.type === 'damage_boost' && s.direction === 'caused' && statusMatchesHit(s, hit))
        .map((s) => toSrc(s, 'caused'))
    : [];
  const taken = includeBoosts
    ? target.statuses
        .filter((s): s is Extract<Status, { type: 'damage_boost' }> => s.type === 'damage_boost' && s.direction === 'taken' && statusMatchesHit(s, hit))
        .map((s) => toSrc(s, 'taken'))
    : [];
  const reduce = target.statuses
    .filter(
      (s): s is Extract<Status, { type: 'damage_reduce' }> =>
        s.type === 'damage_reduce' &&
        statusMatchesHit(s, hit) &&
        (!s.requireSelfStatus || hasRequiredSelfStatus(target, s.requireSelfStatus))
    )
    .map((s) => toSrc(s, 'reduce'));
  // 奉令护蜀「叠层待发」：增伤段只对**普通攻击**（不含分兵）生效、减伤段对任何伤害生效，
  // 两段独立计数（各按「每层 × 剩余层数」入池，见 `damageBoosts` / `sumReduce`）——这里补归因，
  // 让战报能看出「本次普攻吃了几层增伤 / 本次伤害吃了几层减伤」。
  if (includeBoosts && hit?.damageSource === 'basic' && !hit.split) {
    for (const s of source.statuses) {
      if (s.type !== 'pending_stacks' || s.boostStacks <= 0) continue;
      caused.push({
        unitId: s.sourceUnitId || source.general.id,
        skillId: s.sourceSkillId,
        skillName: resolveSkill(ctx, s.sourceSkillId)?.name ?? s.sourceSkillId,
        rate: s.perLayerBoost * s.boostStacks,
        direction: 'caused',
      });
    }
  }
  for (const s of target.statuses) {
    if (s.type !== 'pending_stacks' || s.reduceStacks <= 0) continue;
    reduce.push({
      unitId: s.sourceUnitId || target.general.id,
      skillId: s.sourceSkillId,
      skillName: resolveSkill(ctx, s.sourceSkillId)?.name ?? s.sourceSkillId,
      rate: s.perLayerReduce * s.reduceStacks,
      direction: 'reduce',
    });
  }
  const cr = troopCounterReduceOf(source, target, hit?.damageType ?? 'physical');
  if (cr !== 0 && !opts?.ignoresTroopCounter) {
    reduce.push({
      unitId: target.general.id,
      skillId: 'troop_counter',
      skillName: '兵种克制',
      rate: cr,
      direction: 'reduce',
    });
  }
  // 兵种特性（专属 + 通用）：与战法效果不冲突、可叠加（官方 Q&A 第 14 条）。
  // 造成侧单列、受击侧并入 reduce/taken；负 rate 表示该次伤害提高（如长枪兵对骑 +30%）。
  const tm = traitMods(ctx, source, target, hit);
  if (includeBoosts && tm.caused !== 0) {
    caused.push({
      unitId: source.general.id,
      skillId: 'troop_trait',
      skillName: '兵种特性',
      rate: tm.caused,
      direction: 'caused',
    });
  }
  if (includeBoosts && tm.takeBoost !== 0) {
    taken.push({
      unitId: target.general.id,
      skillId: 'troop_trait',
      skillName: '兵种特性',
      rate: tm.takeBoost,
      direction: 'taken',
    });
  }
  if (tm.reduce !== 0) {
    reduce.push({
      unitId: target.general.id,
      skillId: 'troop_trait',
      skillName: '兵种特性',
      rate: tm.reduce,
      direction: 'reduce',
    });
  }
  // 避锐（疲兵沮意）：消耗制层数减伤，已由 `sumReduce` 并入增减伤总和池 → 这里补归因，
  // 并打上 `avoidUnitId` 让 applyDamage 只消耗层数、不再二次乘算（用户 2026-10-17 口径）。
  let avoidUnitId: string | undefined;
  if (includeBoosts && opts?.includeAvoid !== false) {
    const avoid = target.statuses.find(
      (s): s is Extract<Status, { type: 'avoid_charge' }> => s.type === 'avoid_charge' && s.stacks > 0
    );
    const avoidRate = avoidChargeRateOf(target, hit);
    if (avoid && avoidRate !== 0) {
      reduce.push({
        unitId: avoid.sourceUnitId ?? target.general.id,
        skillId: avoid.sourceSkillId,
        skillName: '避锐',
        rate: avoidRate,
        direction: 'reduce',
      });
      avoidUnitId = target.general.id;
    }
  }
  return avoidUnitId ? { caused, taken, reduce, avoidUnitId } : { caused, taken, reduce };
}

function statusName(type: StatusType): string {
  switch (type) {
    case 'confusion': return '混乱';
    case 'rampage': return '暴走';
    case 'cowardice': return '怯战';
    case 'hesitation': return '犹豫';
    case 'evasion': return '规避';
    case 'evade_chance': return '概率规避';
    case 'hurt_control': return '受击判定';
    case 'combo': return '连击';
    case 'attack_buff': return '攻击增益';
    case 'defense_buff': return '防御增益';
    case 'strategy_buff': return '谋略增益';
    case 'speed_buff': return '速度增益';
    case 'damage_reduce': return '减伤';
    case 'heal_boost': return '恢复提升';
    case 'damage_boost': return '增伤';
    case 'trigger_boost': return '发动率提升';
    case 'insight': return '洞察';
    case 'cowardice_immune': return '免疫怯战';
    case 'control_extend': return '控制延时';
    case 'control_immune': return '免疫控制';
    case 'no_retaliate': return '不触发反击';
    case 'hurt_stack': return '受击叠层';
    case 'hurt_evade_once': return '首次受击规避';
    case 'treasure_basic_count': return '普攻计数叠层';
    case 'treasure_basic_next': return '下次策略增伤';
    case 'treasure_basic_purge': return '普攻移除增益';
    case 'heal_out_boost': return '恢复效果提高';
    case 'heal_trigger_reduce': return '恢复触发减伤';
    case 'treasure_after_main': return '主战法后增伤';
    case 'treasure_ally_active_heal': return '全体主动计数恢复';
    case 'treasure_control_amplify': return '控制目标易伤';
    case 'dot_tick_heal': return 'DoT 跳伤恢复';
    case 'treasure_prepare_skip': return '第 N 次跳过准备';
    case 'no_attack': return '无法普通攻击';
    case 'heal_low_troops': return '兵力越低恢复越高';
    case 'treasure_extra_pursuit_target': return '首次追击额外目标';
    case 'treasure_basic_sweep': return '首次普攻横扫';
    case 'treasure_strike_count': return '攻击伤害计次';
    case 'siege': return '围困';
    case 'sorcery': return '妖术';
    case 'burning': return '燃烧';
    case 'panic': return '恐慌';
    case 'unrest': return '动摇';
    case 'curse': return '妖术诅咒';
    case 'ignite': return '引燃';
    case 'split': return '分兵';
    case 'jump_prep': return '跳过准备';
    case 'taunt': return '挑衅';
    case 'counter': return '反击';
    case 'cover': return '援護';
    case 'priority': return '先手';
    case 'repeat_strategy': return '未雨绸缪';
    case 'first_aid': return '持续型急救';
    case 'rest': return '休整';
    case 'morale_boost': return '士气提高';
    case 'ignore_def': return '无视防御';
    case 'retaliate': return '受击追加攻击';
    case 'pending_stacks': return '叠层待发';
    case 'avoid_charge': return '避锐';
    case 'strategy_flux': return '策略伤害浮动';
    case 'damage_share': return '伤害分摊';
    case 'ignore_evasion': return '无视规避';
    case 'control_spread': return '控制效果 +1 目标';
    case 'range_buff': return '攻击距离';
    case 'skill_range_buff': return '战法距离';
  }
}

function skillTypeName(type: SkillType): string {
  switch (type) {
    case 'passive': return '被动';
    case 'command': return '指挥';
    case 'active': return '主动';
    case 'pursuit': return '追击';
  }
}

// ─── 战法执行 ───

/**
 * 承担友军攻击伤害（舍身卫主）：前 N 回合、承担者位于指定站位时，
 * 将本次攻击伤害的结算目标改为承担者（防御/规避/兵力/受击均视其为受击者）。
 */
function redirectPhysicalHit(ctx: CombatContext, original: UnitState): UnitState {
  const team = original.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const u of team) {
    if (!u.alive) continue;
    for (const id of u.general.passiveSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (skill?.type !== 'passive' || !skill.redirectAllyPhysical) continue;
      const cfg = skill.redirectAllyPhysical;
      if (ctx.currentRound < 1 || ctx.currentRound > cfg.rounds) continue;
      if (!cfg.positions.includes(u.general.position)) continue;
      return u;
    }
  }
  return original;
}

/**
 * 次数型「下一次攻击」：一次 physical/strategy/positional 输出或一次普攻消耗 1 次（不按目标数）。
 * 只扣 caused（青丘 / 全军突击），taken 由受击路径消耗。
 * `hit` 过滤不匹配的 charges（虎步关右 physical 不被策略消耗）；无 hit 时不过滤（兼容青丘等无过滤 charges）。
 */
/** 轻骑兵「轻骑冲阵」前 4 次攻击上限（用户 2026-09-20 口径） */
const LIGHT_CAVALRY_ATTACK_LIMIT = 4;

/**
 * 轻骑兵「战斗开始后前 4 次攻击造成伤害 +18%」——
 * 是否仍在次数内（**读**计数，不消耗；消耗在 `consumeAttackCharges` 内统一 +1）。
 * 非轻骑兵 / 非「进行攻击」/ 次数用尽 → false。
 */
function lightCavalryAttackLeft(
  attacker: UnitState,
  ctx: CombatContext | undefined,
  hit?: DamageHitContext
): boolean {
  if (attacker.general.secondaryTroop !== '轻骑兵') return false;
  if (!isAttackHitForProc(hit)) return false;
  const used = ctx?.lightCavalryAttacks?.get(attacker.general.id) ?? 0;
  return used < LIGHT_CAVALRY_ATTACK_LIMIT;
}

/** 记录一次「进行攻击」（轻骑兵计数器）；只在真正打出攻击时调用。
 *  轻骑兵「前 4 次攻击」：普攻 / 物理主动 / 追击都算，分兵溅射不算（isAttackHitForProc 口径）。 */
function countLightCavalryAttack(ctx: CombatContext, attacker: UnitState, hit?: DamageHitContext): void {
  if (attacker.general.secondaryTroop !== '轻骑兵') return;
  if (!isAttackHitForProc(hit)) return;
  ctx.lightCavalryAttacks ??= new Map();
  const used = ctx.lightCavalryAttacks.get(attacker.general.id) ?? 0;
  ctx.lightCavalryAttacks.set(attacker.general.id, used + 1);
}

/**
 * 追击战法「已发动」即消耗「下一次追击增伤」类次数状态（势无虚动）。
 *
 * 官方 200949：「战斗中，自身每次试图发动追击战法时，使下一次造成伤害无视规避，且下一次发动追击战法
 * 造成的伤害提升40.0%，伤害提升效果最多可叠加3次」——消耗点是**下一次追击战法发动**（仓库 2026-09-19
 * 用户确认的「消耗制」，下次追击打出即整条消耗）。
 *
 * 2026-10-18 用户报障（黄盖 100% 发动 烈火焚舟）：「释放以后势无虚动的 buff 没有正确清除，反而叠加两次」。
 * 根因：`consumeAttackCharges` 只挂在 `executeSkillOutputs` 的**伤害分支**上，而烈火焚舟的 output 只有
 * `inflict_status`（挂燃烧，无直接伤害）→ 伤害分支永不执行 → 层数只涨不清（第 2 次判定就显示「提高 80%」，
 * 挂上的燃烧也随之按 2 层放大）。
 * 现口径：成功发动后兜底扣一次；本次已在伤害分支扣过（charges 已变小 / 状态已移除）的不再重复扣。
 */
function snapshotPursuitBoostCharges(unit: UnitState): Map<Status, number> {
  const snap = new Map<Status, number>();
  for (const s of unit.statuses) {
    if (s.type !== 'damage_boost' || s.charges == null) continue;
    if (s.direction === 'taken') continue;
    if (s.skillTypes && !s.skillTypes.includes('pursuit')) continue;
    snap.set(s, s.charges);
  }
  return snap;
}

function consumePursuitBoostOnCast(unit: UnitState, snap: Map<Status, number>): void {
  for (const [s, charges] of snap) {
    if (s.type !== 'damage_boost' || s.charges == null) continue;
    if (!unit.statuses.includes(s)) continue; // 已被伤害分支整条消耗
    if (s.charges !== charges) continue; // 伤害分支已扣过一次
    s.charges -= 1;
    if (s.charges <= 0) unit.statuses = unit.statuses.filter((x) => x !== s);
  }
}

function consumeAttackCharges(ctx: CombatContext, attacker: UnitState, hit?: DamageHitContext): void {
  countLightCavalryAttack(ctx, attacker, hit);
  for (const s of [...attacker.statuses]) {
    if (s.type !== 'damage_boost' || s.charges == null) continue;
    if (s.direction === 'taken') continue;
    if (!statusMatchesHit(s, hit)) continue;
    s.charges -= 1;
    if (s.charges <= 0) attacker.statuses = attacker.statuses.filter((x) => x !== s);
  }
}

/**
 * 受击次数型 taken charges（文伐：下一次受到策略攻击）：
 * 本次伤害已计入该层（damageBoosts 在 applyDamage 之前算完），扣兵后再 −1，到 0 移除。
 * 攻击受击不匹配 strategy taken，不消耗。
 */
function consumeTakenCharges(target: UnitState, hit: DamageHitContext): void {
  for (const s of [...target.statuses]) {
    if (s.type !== 'damage_boost' || s.direction !== 'taken' || s.charges == null) continue;
    if (!statusMatchesHit(s, hit)) continue;
    s.charges -= 1;
    if (s.charges <= 0) target.statuses = target.statuses.filter((x) => x !== s);
  }
  // 次数型减伤（磐阵善守「受到首次攻击/策略攻击的伤害大幅降低」）：匹配伤害扣兵后 −1
  for (const s of [...target.statuses]) {
    if (s.type !== 'damage_reduce' || s.charges == null) continue;
    if (!statusMatchesHit(s, hit)) continue;
    s.charges -= 1;
    if (s.charges <= 0) target.statuses = target.statuses.filter((x) => x !== s);
  }
}

/**
 * 造成伤害按份衰减（抚民励德「武将每次造成伤害时，自身该效果降低 1/4」）：
 * 携带者每次**实际造成伤害**（扣兵 > 0）后，其身上带 `dealParts` 的状态 −1 份——
 * 属性类 `amount = baseAmount × 剩余 / 初始`、减伤 `rate = baseRate × 剩余 / 初始`；归 0 移除。
 * 口径（推定）：与既有受击衰减（decayFifths）对称，按**每次伤害事件**记 1 份（多目标战法逐目标各计 1 次）。
 */
function decayOnDealStatuses(ctx: CombatContext, source: UnitState): void {
  for (const s of [...source.statuses]) {
    if (!('dealParts' in s) || s.dealParts === undefined || s.dealPartsBase === undefined || s.dealPartsBase <= 0) continue;
    const parts = s.dealParts;
    const base = s.dealPartsBase;
    const next = parts - 1;
    if (next <= 0) {
      source.statuses = source.statuses.filter((x) => x !== s);
      ctx.events.push({ type: 'status_expired', unitId: source.general.id, statusType: s.type });
      continue;
    }
    s.dealParts = next;
    if ('rate' in s && s.baseRate !== undefined) {
      s.rate = s.baseRate * (next / base);
    } else if ('amount' in s && s.baseAmount !== undefined) {
      s.amount = Math.round(s.baseAmount * (next / base));
    }
    ctx.events.push({
      type: 'status_changed',
      unitId: source.general.id,
      statusType: s.type,
      detail: `${statusName(s.type)}衰减（剩余 ${next}/${base}）`,
    });
  }
}

/**
 * 受击叠层（凤仪亭「自身攻击造成的伤害提高 20.0%，受到伤害后可额外叠加 3 次，持续 2 回合」）：
 * 携带者每受到 1 次**实际扣兵**伤害后，其带 `perStack`（`hurtStackPer` 冻结值）的 damage_boost
 * +1 层：`stacks` +1、`rate` += perStack，达到 `maxStacks` 停止。凤仪亭的追加层保留至增伤到期。
 */
function hurtStackBoostStatuses(ctx: CombatContext, target: UnitState): void {
  for (const s of [...target.statuses]) {
    if (s.type !== 'damage_boost' || s.perStack == null) continue;
    const max = s.maxStacks ?? 1;
    const stacks = s.stacks ?? 1;
    if (stacks >= max) continue;
    s.stacks = stacks + 1;
    s.rate += s.perStack;
    const dirName = s.direction === 'caused' ? '造成的' : '受到的';
    ctx.events.push({
      type: 'status_changed',
      unitId: target.general.id,
      statusType: 'damage_boost',
      detail: `${dirName}伤害提高至 ${Math.round(s.rate * 100)}%（${s.stacks} 层）`,
    });
  }
}

/**
 * 受击按份衰减（恃强淬锋 / 疮痍累身）：受匹配伤害且实际扣兵后 fifths −1；
 * rate = baseRate × fifths / fifthsBase；fifths ≤ 0 则移除。
 * damage_boost（恃强淬锋，增减伤）与 damage_reduce（疮痍累身，减伤，按 damageType 分轨）通用。
 */
function decayFifthsOnHit(ctx: CombatContext, target: UnitState, hit: DamageHitContext): void {
  for (const s of [...target.statuses]) {
    if (
      (s.type !== 'damage_boost' && s.type !== 'damage_reduce') ||
      s.fifths === undefined ||
      s.baseRate === undefined ||
      s.fifthsBase === undefined
    ) {
      continue;
    }
    if (!statusMatchesHit(s, hit)) continue;
    s.fifths -= 1;
    if (s.fifths <= 0) {
      target.statuses = target.statuses.filter((x) => x !== s);
      ctx.events.push({ type: 'status_expired', unitId: target.general.id, statusType: s.type });
      continue;
    }
    s.rate = s.baseRate * (s.fifths / s.fifthsBase);
    // 战报（官方口径，疮痍累身）：先「受到攻击伤害降低效果下降了」，再给递减后的新值。
    // 仅减伤轨推送（damage_boost 的恃强淬锋保持原事件流，零回归）。
    if (s.type === 'damage_reduce') {
      const kind = damageKindText(s.damageType);
      ctx.events.push({
        type: 'status_changed',
        unitId: target.general.id,
        statusType: s.type,
        detail: `受到${kind}降低效果下降了`,
      });
      const pct = Math.round(Math.abs(s.rate) * 100);
      const srcName = ctx.skills.get(s.sourceSkillId)?.name ?? s.sourceSkillId;
      ctx.events.push({
        type: 'status_changed',
        unitId: target.general.id,
        statusType: s.type,
        detail: `【${srcName}】使【${target.general.name}】受到${kind}降低${pct}%`,
      });
    }
  }
}

/**
 * 恃强淬锋：给持有者叠 1 层造成攻击伤害提高（sameSource 累加，maxStacks 封顶）。
 */
function applySelfPhysBoost(ctx: CombatContext, unit: UnitState, skill: Extract<Skill, { type: 'passive' }>): void {
  const cfg = skill.selfPhysBoost;
  if (!cfg) return;
  inflictStatus(
    ctx,
    unit,
    {
      type: 'damage_boost',
      rate: cfg.perStack,
      duration: cfg.duration,
      direction: 'caused',
      damageType: 'physical',
      stacks: 1,
      maxStacks: cfg.maxStacks,
      attackScaled: cfg.attackScaled,
      ...(cfg.growthRate !== undefined ? { growthRate: cfg.growthRate } : {}),
    },
    skill.type,
    skill.id,
    unit.general.id
  );
}

/** 次数型分兵：每次分兵攻击消耗 1 次，charges 耗尽则移除（鱼鳞/飒沓如星） */
function consumeSplitCharges(unit: UnitState): void {
  for (const s of [...unit.statuses]) {
    if (s.type !== 'split' || !('charges' in s) || s.charges == null) continue;
    s.charges -= 1;
    if (s.charges <= 0) unit.statuses = unit.statuses.filter((x) => x !== s);
  }
}

/**
 * 伤害段连锁：当前概率 `p = chance`；`p > 0` 时按施法者士气判定，成功则去掉 chain 后以 `random_single` 再打同一段，然后 `p -= decay`。
 * 递归调用已剥离 chain，不会无限递归；decay ≤ 0 时只追加一段后停止。
 */
function executeDamageChain(
  ctx: CombatContext,
  caster: UnitState,
  skill: Skill,
  targets: UnitState[],
  out: Extract<SkillOutput, { kind: 'physical_damage' } | { kind: 'strategy_damage' }>
): void {
  if (!out.chain) return;
  let p = out.chain.chance;
  while (p > 0) {
    const morale = effectiveMorale(caster);
    const rate = moraleTriggerRate(morale, p);
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: caster.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(p * 100),
      morale,
    });
    if (!success) break;
    const { chain: _omit, ...rest } = out;
    // sameTarget（乘胜追击「对攻击目标再次发动攻击」）：沿用本段目标池；缺省按战法距离随机单体
    const next: SkillOutput = out.chain.sameTarget
      ? { ...rest, chain: undefined }
      : { ...rest, chain: undefined, targetMode: 'random_single' };
    executeSkillOutputs(ctx, caster, skill, targets, [next]);
    p -= out.chain.decay;
    if (out.chain.decay <= 0) break;
  }
}

/**
 * 战法链（连环计）：最外层发动时依次把**其他已注册战法**的 output 当作本战法效果执行
 * （官方「每个战法的效果与原战法在同等级下效果相同」→ 直接用注册表里该战法的 output，事件归属该战法）。
 * 每步条件在**该步执行时**求值：前一步可能降主目标谋略（伐谋）或给主目标挂暴走（迷阵命中主目标），
 * 从而影响后一步（迷阵 / 落雷）是否结算——顺序不可预先求值。
 *
 * `rewrite` 由未雨绸缪传入（见 `RecastRewrite`）：本次是「再发动」（factor 0.5）或「本次发动但吃机制 161」
 * （factor 1）时，被引用战法的输出要跟着改写 —— 否则这类**伤害全在子战法里**的战法再发动一次等于空转。
 */
function runChainSkills(
  ctx: CombatContext,
  caster: UnitState,
  skill: Skill,
  targets: UnitState[],
  rewrite?: RecastRewrite
): void {
  const chain = 'chainSkills' in skill ? skill.chainSkills : undefined;
  if (!chain || chain.length === 0) return;
  const enemies = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  const primary = targets[0]; // 本战法主目标 = 连环计目标
  for (const step of chain) {
    if (step.requireTargetStrategyBelowSelf) {
      if (!primary || !primary.alive) continue;
      if (effectiveStat(primary, 'strategy') >= effectiveStat(caster, 'strategy')) continue;
    }
    if (step.requireTargetStatus) {
      if (!primary || !primary.alive || !hasStatus(primary, step.requireTargetStatus)) continue;
    }
    const ref = resolveSkill(ctx, step.skillId);
    if (!ref) continue;
    const pool: UnitState[] =
      step.targetMode === 'random_single'
        ? skillTargets(ctx, caster, rampageAwarePool(ctx, caster, enemies), ref.range ?? skill.range, 'random_single')
        : primary
          ? [primary]
          : [];
    if (pool.length === 0) continue;
    // 归属父战法（连环计）+ 子战法名标 `subSkill`（详情战报显示「连环计·落雷」）：
    // 否则子战法的伤害记在落雷 / 迷阵自己的统计行上，战报里【连环计】那一格永远是「杀伤 0」。
    ctx.events.push({
      type: 'skill_target',
      unitId: caster.general.id,
      skillId: skill.id,
      targetIds: pool.map((t) => t.general.id),
      subSkill: ref.name,
    });
    ctx.events.push({
      type: 'skill_cast',
      unitId: caster.general.id,
      skillId: skill.id,
      skillName: skill.name,
      ...(rewrite ? { recastBy: RECAST_SOURCE, recastRate: rewrite.factor } : {}),
      subSkill: ref.name,
    });
    // 被引用战法按父战法归属执行（只改 id/name；选敌距离与数值一仍其旧），
    // 结算窗口内的事件再打子战法标签（伤害 / 分兵 / DoT / 恢复 / 状态）
    const evStart = ctx.events.length;
    executeSkillOutputs(
      ctx,
      caster,
      asSubSkillOf(skill, ref),
      pool,
      rewrite ? scaleRecastOutputs(ref.output, rewrite.factor, rewrite.ignore) : ref.output,
      false
    );
    labelSubSkillEvents(ctx, evStart, skill, ref.name);
    if (!caster.alive) break;
  }
}

/**
 * 随机战法组（河内世泽「随机发动落雷、迷阵、溃堤、夹攻中的一种，并再次随机发动伐谋、雀伏、火辎、
 * 毒泉中的一种」）：最外层发动时，**每组**各随机取 1 个已注册主动战法，依次执行其 `output`。
 *  - 选敌距离统一取本战法 `range`（官方「发动的战法有效距离为 4」）；
 *  - 目标按**被引用战法自身**的 targetSide / targetMode / groupCount（「每个战法的效果与原战法在
 *    同等级下效果相同」）；
 *  - 准备段被跳过（只执行 output，官方「跳过准备回合」）；
 *  - 事件 / 战报归属**被引用战法**（skill_target + skill_cast，同 chainSkills 口径）。
 *
 * `rewrite`（未雨绸缪）：同 `runChainSkills` —— 河内世泽的伤害 100% 在被随机到的子战法里，
 * 再发动时若不下钻改写，等于只重播那段司马懿追加效果（用户报障「子技能造成谋略伤害不触发」）。
 */
function runChainSkillPickGroups(
  ctx: CombatContext,
  caster: UnitState,
  skill: Skill,
  rewrite?: RecastRewrite
): void {
  const groups = 'chainSkillPickGroups' in skill ? skill.chainSkillPickGroups : undefined;
  if (!groups || groups.length === 0) return;
  const allies = caster.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const enemies = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const group of groups) {
    const refs = group.skillIds
      .map((id) => resolveSkill(ctx, id))
      .filter((s): s is Extract<Skill, { type: 'active' }> => !!s && s.type === 'active');
    if (refs.length === 0) continue;
    const ref = refs[ctx.rng.int(refs.length)];
    if (!ref) continue;
    const source = ('targetSide' in ref && ref.targetSide === 'ally' ? allies : enemies).filter((u) => u.alive);
    const pool =
      ref.targetMode === 'self'
        ? [caster]
        : skillTargets(ctx, caster, source, skill.range, ref.targetMode, ref.groupCount ?? 2);
    if (pool.length === 0) continue;
    // 归属父战法（河内世泽）+ 子战法名标 `subSkill`：同 runChainSkills 口径
    ctx.events.push({
      type: 'skill_target',
      unitId: caster.general.id,
      skillId: skill.id,
      targetIds: pool.map((t) => t.general.id),
      subSkill: ref.name,
    });
    ctx.events.push({
      type: 'skill_cast',
      unitId: caster.general.id,
      skillId: skill.id,
      skillName: skill.name,
      ...(rewrite ? { recastBy: RECAST_SOURCE, recastRate: rewrite.factor } : {}),
      subSkill: ref.name,
    });
    // 战法觉醒（15 级口径）：当**本战法**被登记为觉醒时，由本链发动的战法按觉醒倍率结算。
    // 倍率沿用率土等级斜率：15 级 = 0.5 + 0.5×14/9，相对满级（10 级 = 1.0）⇒ ≈ 1.27778。
    const awakenMult = ctx.awakenedSkillIds?.includes(skill.id) ? 0.5 + 0.5 * (14 / 9) : 1;
    const chainOuts =
      awakenMult === 1
        ? ref.output
        : ref.output.map((o) => {
            let next = o;
            // 直接伤害段：数值在段级 rate
            if ('rate' in next && typeof next.rate === 'number') {
              next = { ...next, rate: next.rate * awakenMult };
            }
            // DoT / 状态类段（火辎 / 毒泉）：真实数值在 status.rate，同样按觉醒倍率放大
            const st = 'status' in next ? (next.status as { rate?: number } | undefined) : undefined;
            if (st && typeof st.rate === 'number') {
              next = { ...next, status: { ...st, rate: st.rate * awakenMult } } as typeof o;
            }
            return next;
          });
    const chainScaled = rewrite ? scaleRecastOutputs(chainOuts, rewrite.factor, rewrite.ignore) : chainOuts;
    // 按父战法归属执行（只改 id/name），窗口内事件打子战法标签：否则落雷 / 火辎 / 毒泉的伤害与
    // DoT 跳伤都记在子战法自己的统计行上，【河内世泽】一格永远是「杀伤 0」（用户 2026-10-23 报障）。
    const evStart = ctx.events.length;
    executeSkillOutputs(ctx, caster, asSubSkillOf(skill, ref), pool, chainScaled, true);
    labelSubSkillEvents(ctx, evStart, skill, ref.name);
    if (!caster.alive) break;
  }
}

/**
 * 随机复制发动（奇门遁甲）：最外层发动时收集**除施法者自身外**敌我全体存活单位的主动战法
 * （`activeSkillIds` 去重，仅注册表里 `type === 'active'` 者，含准备型主动），用 `ctx.rng` 随机取 1 个，
 * 直接执行其 `output`（**跳过准备段与发动率判定**）——事件/战报归属**被复制战法**
 * （skill_target + skill_cast，同 runChainSkills 口径）；无候选则空转（不抛错、不发事件）。
 * 目标池按**被复制战法自身**的 `targetMode` / `targetSide`（缺省 enemy）/ `range ?? skill.range` /
 * `groupCount` 用 `skillTargets` 现算；`targetMode === 'self'` 时固定为施法者自身；空池则不发事件。
 * `targets` 仅为与 runChainSkills 调用点同签名保留（复制哪一战法不知道会命中谁，无法沿用本战法目标池）。
 */
function runCopyRandomActive(ctx: CombatContext, caster: UnitState, skill: Skill, targets: UnitState[]): void {
  void targets;
  if (!('copyRandomActive' in skill) || !skill.copyRandomActive) return;
  const seen = new Set<string>();
  const candidates: Extract<Skill, { type: 'active' }>[] = [];
  for (const unit of [...ctx.myTeam, ...ctx.enemyTeam]) {
    if (!unit.alive || unit.general.id === caster.general.id) continue;
    for (const id of unit.general.activeSkillIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const ref = resolveSkill(ctx, id);
      if (ref && ref.type === 'active') candidates.push(ref);
    }
  }
  if (candidates.length === 0) return;
  const ref = candidates[ctx.rng.int(candidates.length)];
  if (!ref) return;
  const allies = caster.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const enemies = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  let pool: UnitState[];
  if (ref.targetMode === 'self') {
    pool = [caster];
  } else {
    const source = ref.targetSide === 'ally' ? allies : enemies;
    pool = skillTargets(ctx, caster, source, ref.range ?? skill.range, ref.targetMode, ref.groupCount ?? 2);
  }
  if (pool.length === 0) return;
  ctx.events.push({
    type: 'skill_target',
    unitId: caster.general.id,
    skillId: ref.id,
    targetIds: pool.map((t) => t.general.id),
  });
  ctx.events.push({
    type: 'skill_cast',
    unitId: caster.general.id,
    skillId: ref.id,
    skillName: ref.name,
  });
  executeSkillOutputs(ctx, caster, ref, pool, ref.output, false);
}

/** 【扬砂】额外普攻单次行动上限（安全阀：层数可在额外普攻中继续累计） */
const YANGSHA_MAX_EXTRA_ATTACKS = 20;

/**
 * 一类指挥的「行动时分段」入口（言出必克「一类减伤 + 每回合行动时判定」）：
 * 与二类指挥共用 `executeOnActSegments`（窗口 / 几率 / once 语义一致），但只处理 `phase:'prep'` 的指挥，
 * 且不经二类指挥的锁定与动态发动率逻辑。
 */
function triggerOnActSegmentsForPrepCommands(ctx: CombatContext, unit: UnitState): void {
  if (!unit.alive) return;
  for (const id of unit.general.commandSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'command' || skill.phase !== 'prep' || !skill.onActSegments) continue;
    executeOnActSegments(ctx, unit, skill);
  }
}

/**
 * 二类指挥·行动时分段（辞后定朝）：携带者行动时（主段之后）按窗口逐段执行。
 * 每段按 `rate`（缺省必发）经士气修正掷一次，命中则结算 `output`（目标池由段内 targetSide /
 * targetMode / targetPick / requireGender 覆盖，缺省沿用锁定目标）；`once: true` 整场只执行一次。
 */
function executeOnActSegments(ctx: CombatContext, unit: UnitState, skill: CommandSkill): void {
  const segments = skill.onActSegments;
  if (!segments || segments.length === 0) return;
  for (const [index, seg] of segments.entries()) {
    if (seg.startRound != null && ctx.currentRound < seg.startRound) continue;
    if (seg.endRound != null && ctx.currentRound > seg.endRound) continue;
    const onceKey = `${skill.id}:${unit.general.id}:${index}`;
    if (seg.once) {
      ctx.onActSegmentFired ??= new Set<string>();
      if (ctx.onActSegmentFired.has(onceKey)) continue;
    }
    const base = seg.rate ?? 1;
    const morale = effectiveMorale(unit);
    const rate = moraleTriggerRate(morale, base);
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: unit.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(base * 100),
      morale,
    });
    if (!success) continue;
    if (seg.once) ctx.onActSegmentFired!.add(onceKey);
    executeSkillOutputs(ctx, unit, skill, [unit], seg.output);
  }
}

/**
 * 攻心 + 士气降低（心战为上）：我军每次**对敌军造成伤害**后（实际扣兵 > 0）——
 * ① 使伤害目标士气 −`moraleReduce`（`morale_boost` 负值状态、整场常驻、同战法累加；
 *    显式 `stack: true` 叠层标记——用户 2026-09-19 确认可叠加，全仓唯一例外特例），
 *    全队累计最多 `maxTriggers` 次（`ctx.healOnDamageTriggers`）；
 * ② 本次为**攻击伤害**（physical）时，造成伤害者按 `healRate`%（受施法者谋略缩放）恢复兵力，
 *    恢复量 = 本次实际扣兵 × 恢复率；heal 事件归属战法施法者（战报统计口径）。
 */
function triggerHealOnDamageCommands(
  ctx: CombatContext,
  source: UnitState,
  target: UnitState,
  damage: number,
  damageType?: DamageType
): void {
  if (damage <= 0 || source.side === target.side) return; // 只算对敌军的伤害（暴走打自己人不算）
  const team = source.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const holder of team) {
    if (!holder.alive) continue;
    for (const id of holder.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      const cfg = skill?.type === 'command' ? skill.healOnDamage : undefined;
      if (!cfg) continue;
      // 生效窗口：第 N 回合起（酒池肉林「第 4 回合开始」）/ 只对携带者本人的伤害（「使自身造成攻击伤害时」）
      if (cfg.startRound != null && ctx.currentRound < cfg.startRound) continue;
      if (cfg.selfOnly && source.general.id !== holder.general.id) continue;
      // ① 士气降低：全队累计上限内逐次施加（施加模板带 stack: true → 显式叠层、同源累加）
      //    官方未写「可叠加」；用户 2026-09-19 确认可叠加（9 次 → −45），故显式标注而非特判保留
      if (cfg.moraleReduce && cfg.moraleReduce > 0) {
        ctx.healOnDamageTriggers ??= new Map<string, number>();
        const key = `${holder.general.id}:${skill!.id}`;
        const used = ctx.healOnDamageTriggers.get(key) ?? 0;
        if (used < (cfg.maxTriggers ?? Number.POSITIVE_INFINITY)) {
          ctx.healOnDamageTriggers.set(key, used + 1);
          inflictStatus(
            ctx,
            target,
            { type: 'morale_boost', amount: -cfg.moraleReduce, duration: 999, stack: true },
            skill!.type,
            skill!.id,
            holder.general.id
          );
        }
      }
      // ② 攻心：仅攻击伤害（普攻 / 物理主动 / 追击 / 分兵 / 反击等 physical 路径）
      if (damageType === 'physical') {
        const rate =
          roundRate(scaledValue(cfg.healRate, cfg.growthRate ?? 0, effectiveStat(holder, 'strategy'))) / 100;
        const want = Math.round(damage * rate);
        if (want > 0) {
          const before = source.troops;
          const healed = recoverTroops(ctx, source, want);
          if (healed > 0) {
            ctx.events.push({
              type: 'heal',
              sourceId: holder.general.id,
              targetId: source.general.id,
              skillId: skill!.id,
              skillName: skill!.name,
              amount: healed,
              before,
              after: source.troops,
            });
          }
        }
      }
    }
  }
}

/**
 * 【扬砂】层数累计（伏波扬砂）：我军（含携带者）每次普攻命中后，把该次伤害的**增减伤净幅度**
 * （百分点，`buffMult(...) − 1` ×100，含兵种克制减伤）累入计数器；每满 `threshold` 扣阈值 +1 层，
 * 层数达到 `maxStacks` 后不再累计（官方「最多叠加 20 层」）。
 * 计数走 `ctx.stacksConsumeCounters`（整场累计不重置；施法者阵亡后不再累计）。
 */
function accumulateStacksConsume(ctx: CombatContext, attacker: UnitState, points: number): void {
  if (!Number.isFinite(points) || points === 0) return;
  const team = attacker.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const holder of team) {
    if (!holder.alive) continue;
    for (const id of holder.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      const cfg = skill?.type === 'command' ? skill.stacksConsume : undefined;
      if (!cfg) continue;
      ctx.stacksConsumeCounters ??= new Map<string, { acc: number; stacks: number }>();
      const key = `${holder.general.id}:${skill!.id}`;
      const state = ctx.stacksConsumeCounters.get(key) ?? { acc: 0, stacks: 0 };
      if (state.stacks < cfg.maxStacks) {
        state.acc += points;
        while (state.acc >= cfg.threshold && state.stacks < cfg.maxStacks) {
          state.acc -= cfg.threshold;
          state.stacks += 1;
        }
      }
      ctx.stacksConsumeCounters.set(key, state);
    }
  }
}

/**
 * 【扬砂】消耗换额外普攻（伏波扬砂）：携带者普攻后每 `consumePerAttack` 层换 1 次额外普攻。
 * 层数足够且可普攻（非怯战）时扣层并返回 true，调用方追加一次普攻（可重复触发至不足 4 层）。
 */
function consumeStacksForExtraAttack(ctx: CombatContext, unit: UnitState, canNormalAttack: boolean): boolean {
  if (!canNormalAttack || !unit.alive) return false;
  for (const id of unit.general.commandSkillIds) {
    const skill = resolveSkill(ctx, id);
    const cfg = skill?.type === 'command' ? skill.stacksConsume : undefined;
    if (!cfg) continue;
    const state = ctx.stacksConsumeCounters?.get(`${unit.general.id}:${skill!.id}`);
    if (!state || state.stacks < cfg.consumePerAttack) continue;
    state.stacks -= cfg.consumePerAttack;
    return true;
  }
  return false;
}

/**
 * 【避锐治气】受击「增减伤净幅度」累计：受击者每受到 1 次伤害（实际扣兵 > 0），把该次伤害的
 * 增减伤净幅度（百分点，`buffMult(...) − 1` ×100，与伏波扬砂 `stacksConsume` 同口径）累入其
 * **独立**计数器；每满 `threshold`（50）扣阈值，按 `chance`（走士气）判定一次，命中则该次由
 * **受击者自身**（行动者）结算 `output`（`target:'self'` 恢复自身 + 敌军随机单体造成伤害 −10%）。
 * 计数走 `ctx.takenMagnitudeCounters`（键 `${victimId}:${casterId}:${skillId}`，整场累计不重置）。
 * 口径：以「实际扣兵 > 0」为准（规避 / 免疫整次未扣兵不累计，与伏波扬砂「命中后」同）；
 * 只统计**本战法锁定的我军目标**。
 */
function noteTakenMagnitude(ctx: CombatContext, victim: UnitState, mods: DamageModifiers): void {
  if (!victim.alive) return;
  const sumOf = (arr: DamageModifierSource[]): number => arr.reduce((a, s) => a + s.rate, 0);
  const mult = buffMult(1 + sumOf(mods.caused), 1 + sumOf(mods.taken), sumOf(mods.reduce));
  const points = (mult - 1) * 100;
  if (!Number.isFinite(points) || points === 0) return;
  const team = victim.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const holder of team) {
    if (!holder.alive) continue;
    for (const id of holder.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (!skill || skill.type !== 'command' || !skill.takenMagnitudeTrigger) continue;
      const cfg = skill.takenMagnitudeTrigger;
      if (ctx.currentRound > cfg.endRound) continue;
      const locked = ctx.lockedCommands.find((l) => l.skill.id === skill.id && l.casterId === holder.general.id);
      if (!locked || !locked.targets.includes(victim)) continue;
      ctx.takenMagnitudeCounters ??= new Map();
      const key = `${victim.general.id}:${holder.general.id}:${skill.id}`;
      const state = ctx.takenMagnitudeCounters.get(key) ?? { acc: 0 };
      state.acc += points;
      ctx.takenMagnitudeCounters.set(key, state);
      while (state.acc >= cfg.threshold && victim.alive) {
        state.acc -= cfg.threshold;
        const morale = effectiveMorale(holder);
        const rate = moraleTriggerRate(morale, cfg.chance);
        const success = ctx.rng.chance(rate);
        ctx.events.push({
          type: 'skill_trigger',
          unitId: holder.general.id,
          skillId: skill.id,
          skillName: skill.name,
          targetId: victim.general.id,
          success,
          rate: Math.round(rate * 100),
          baseRate: Math.round(cfg.chance * 100),
          morale,
        });
        if (!success) continue;
        // 以受击者为行动者结算：恢复自身（target:'self'）、并对敌方随机单体施加降伤
        executeSkillOutputs(ctx, victim, skill, [victim], cfg.output);
      }
    }
  }
}

/**
 * 玉玺账本（僭号天子）：取受击者一侧、持有者存活的账本（我方全体受击都走这一份；持有者阵亡则不再转移）。
 */
function findSealLedger(
  ctx: CombatContext,
  target: UnitState
): { skillId: string; casterId: string; carried: number } | undefined {
  return ctx.sealLedgers?.find((l) => {
    const holder = castUnit(ctx, l.casterId);
    return holder?.alive === true && holder.side === target.side;
  });
}

/**
 * 「控制效果 +1 目标」的额外目标（鸾凤和鸣）：施法者**距离内**、未在本段目标池内的随机 1 个存活敌军。
 * 无可用目标时返回 undefined —— 此时标记保留到下一次控制（不白消耗）。
 * 导出供机制契约测试（tests/control_spread.test.ts）直接断言「优先取未受该控制的敌军」。
 */
export function pickExtraControlTarget(
  ctx: CombatContext,
  caster: UnitState,
  range: number,
  hitIds: string[],
  preferType?: StatusType
): UnitState | undefined {
  const enemies = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  const candidates = enemies.filter(
    (e) => e.alive && !hitIds.includes(e.general.id) && distanceBetween(ctx, caster, e) <= range
  );
  if (candidates.length === 0) return undefined;
  /**
   * 优先选「当前还没有该控制」的敌军（2026-10-18 用户报障后加）：
   * 「额外对一个目标生效」要在战报里看得见 —— 若随机到的额外目标本来就处于该控制，
   * 同源重挂只是刷新、不发事件，玩家看到的就是「状态被消耗却什么都没发生」。
   * 全部候选都已被该控制时退回全体候选（仍按官方口径额外施加一次，走刷新）。
   */
  const fresh = preferType ? candidates.filter((e) => !hasStatus(e, preferType)) : candidates;
  const pool = fresh.length > 0 ? fresh : candidates;
  return pool[ctx.rng.int(pool.length)];
}

/** 消耗「控制效果 +1 目标」标记（鸾凤和鸣）：打出控制后移除并记 status_expired */
function consumeControlSpread(ctx: CombatContext, holder: UnitState, status: Status): void {
  holder.statuses = holder.statuses.filter((s) => s !== status);
  ctx.events.push({
    type: 'status_expired',
    unitId: holder.general.id,
    statusType: 'control_spread',
  });
}

/**
 * 段级「每次发动后伤害率递增」探测（自擅江表：只有「此策略攻击」段递增；计数仍按整次发动 +1）：
 * 递归穿透 chance_group / random_pick / morale_branch 等元输出。
 */
function hasRatePerCastSegment(outputs: SkillOutput[] | undefined): boolean {
  if (!outputs) return false;
  for (const o of outputs) {
    if (o.kind === 'random_pick') {
      if (o.options.some((opts) => hasRatePerCastSegment(opts))) return true;
      continue;
    }
    if (o.kind === 'chance_group') {
      if (hasRatePerCastSegment(o.outputs)) return true;
      continue;
    }
    if (o.kind === 'morale_branch') {
      if (hasRatePerCastSegment(o.high) || hasRatePerCastSegment(o.low)) return true;
      continue;
    }
    if ('ratePerCast' in o && o.ratePerCast != null) return true;
  }
  return false;
}

/**
 * 每次发动后伤害率递增（及锋而试「每次发动后伤害率增加 40.0%」）：
 * 本次结算的加算值 = `skill.damageRatePerCast` × **此前**发动次数。
 * 计数在 `executeSkillWithTargets` 结算完成后 +1，故这里读到的是「此前发动次数」；不封顶、整场累计。
 */
function damageRatePerCastBonus(
  ctx: CombatContext,
  caster: UnitState,
  skill: Skill,
  /** 段级覆盖（自擅江表：只有「此策略攻击」段递增，友军伤害段不涨） */
  stepOverride?: number
): number {
  const step = stepOverride ?? skill.damageRatePerCast;
  if (step == null) return 0;
  const prior = ctx.skillCastCounters?.get(`${caster.general.id}:${skill.id}`) ?? 0;
  return step * prior;
}

/**
 * 普通攻击**命中并实际结算后**的钩子（疾风迅雷「普攻命中目标后 40% 几率使其混乱」）：
 * 仅**攻击者自身**携带的战法触发（用户 2026-09-19 确认）；被规避（未命中）时不触发。
 * 按 `onBasicHit.rate` 经士气修正掷一次（几率类一律吃士气加成），命中则对该普攻目标执行 output。
 */
function triggerBasicHitHooks(ctx: CombatContext, attacker: UnitState, hitTarget: UnitState): void {
  if (!attacker.alive || !hitTarget.alive) return;
  const morale = effectiveMorale(attacker);
  for (const id of [...attacker.general.commandSkillIds, ...attacker.general.passiveSkillIds]) {
    const skill = resolveSkill(ctx, id);
    const cfg = skill?.onBasicHit;
    if (!skill || !cfg) continue;
    if (!passesCasterPosition(skill, attacker)) continue;
    if (cfg.startRound != null && ctx.currentRound < cfg.startRound) continue;
    const rate = moraleTriggerRate(morale, cfg.rate);
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: attacker.general.id,
      targetId: hitTarget.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(cfg.rate * 100),
      morale,
    });
    if (!success) continue;
    executeSkillOutputs(ctx, attacker, skill, [hitTarget], cfg.output);
  }

  // 我军全体「普攻命中后」钩子（合纵连横「对非自身阵营的武将普通攻击后有 40% 几率使目标陷入围困」）：
  // 与上面的 `onBasicHit` 不同——作用单位是**被注册的任意友军**（准备阶段逐单位登记），不是战法携带者本人
  for (const eff of ctx.basicHitProcs ?? []) {
    if (eff.unitId !== attacker.general.id) continue;
    if (eff.targetFactionNotSelf && attacker.general.faction === hitTarget.general.faction) continue;
    const skill = resolveSkill(ctx, eff.skillId);
    if (!skill) continue;
    const effRate = moraleTriggerRate(morale, eff.rate);
    const hitProc = ctx.rng.chance(effRate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: attacker.general.id,
      targetId: hitTarget.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success: hitProc,
      rate: Math.round(effRate * 100),
      baseRate: Math.round(eff.rate * 100),
      morale,
    });
    if (!hitProc) continue;
    // 结算来源 = 战法携带者（战报归因），属性/兵力读取 = 实际普攻者（监听类通例）
    const owner = castUnit(ctx, eff.casterId) ?? attacker;
    executeSkillOutputs(ctx, owner, skill, [hitTarget], eff.output, false, attacker);
  }

  // 宝物·普攻命中后（蓄锐 / 选锋 / 破障）：无宝物时零开销
  applyTreasureBasicHit(ctx, attacker, hitTarget);
}

/**
 * 宝物·普攻命中后钩子：
 *  - `treasure_basic_count`（蓄锐）：每 every 次普攻 → 叠 1 层「造成追击战法伤害提高」（同源 stack 合并）
 *  - `treasure_basic_next`（选锋）：每次普攻后 → 挂一条一次性「下一次策略伤害提高」（charges=1）
 *  - `treasure_basic_purge`（破障）：每次普攻后 → 移除目标由主动/追击战法带来的 1 种**增益**
 */
export function applyTreasureBasicHit(ctx: CombatContext, attacker: UnitState, target: UnitState): void {
  for (const s of [...attacker.statuses]) {
    if (s.type === 'treasure_basic_count') {
      s.counter += 1;
      if (s.counter % s.every !== 0 || s.stacks >= s.maxStacks) continue;
      s.stacks += 1;
      inflictStatus(
        ctx,
        attacker,
        {
          type: 'damage_boost',
          rate: s.perStack,
          duration: 999,
          direction: 'caused',
          stack: true,
          ...(s.skillTypes ? { skillTypes: s.skillTypes } : {}),
        },
        s.sourceSkillType,
        s.sourceSkillId,
        attacker.general.id,
      );
    } else if (s.type === 'treasure_basic_next') {
      inflictStatus(
        ctx,
        attacker,
        { type: 'damage_boost', rate: s.rate, duration: 999, direction: 'caused', damageType: 'strategy', charges: 1 },
        s.sourceSkillType,
        s.sourceSkillId,
        attacker.general.id,
      );
    } else if (s.type === 'treasure_basic_purge') {
      const idx = target.statuses.findIndex(
        (t) => isBeneficialStatus(t) && (t.sourceSkillType === 'active' || t.sourceSkillType === 'pursuit'),
      );
      if (idx < 0) continue;
      const removed = target.statuses[idx];
      target.statuses = target.statuses.filter((_, i) => i !== idx);
      ctx.events.push({
        type: 'status_changed',
        unitId: target.general.id,
        statusType: removed.type,
        detail: '宝物【破障】移除 1 种由主动/追击战法带来的增益',
      });
    }
  }
}

/** 百战无怯 / 层数型受伤减免：只吃被动战法定义 */
type StacksReducePassive = Extract<Skill, { type: 'passive' }>;

/**
 * 层数型受伤减免（百战无怯）·初始化：战斗开始即 maxStacks 层，挂一个 `damage_reduce`
 * （rate = perStack × 层数，整场常驻）；同一「战法 × 携带者」只初始化一次。
 */
function initStacksReduce(ctx: CombatContext, unit: UnitState, skill: StacksReducePassive): void {
  const cfg = skill.stacksReduceHeal;
  if (!cfg) return;
  ctx.stacksReduceCounters ??= new Map();
  const key = `${unit.general.id}:${skill.id}`;
  if (ctx.stacksReduceCounters.has(key)) return;
  ctx.stacksReduceCounters.set(key, cfg.maxStacks);
  inflictStatus(
    ctx,
    unit,
    { type: 'damage_reduce', rate: cfg.perStack * cfg.maxStacks, duration: 999 },
    skill.type,
    skill.id,
    unit.general.id
  );
}

/**
 * 层数变化（+delta，自动封顶 / 不低于 0）：返回**实际变化量**（正 = 加层，负 = 掉层，0 = 无变化），
 * 并同步刷新 `damage_reduce` 的 rate（= perStack × 当前层数）。
 */
function changeStacksReduce(ctx: CombatContext, unit: UnitState, skill: StacksReducePassive, delta: number): number {
  const cfg = skill.stacksReduceHeal;
  if (!cfg || !unit.alive) return 0;
  ctx.stacksReduceCounters ??= new Map();
  const key = `${unit.general.id}:${skill.id}`;
  const cur = ctx.stacksReduceCounters.get(key) ?? 0;
  const next = Math.max(0, Math.min(cfg.maxStacks, cur + delta));
  if (next === cur) return 0;
  ctx.stacksReduceCounters.set(key, next);
  const st = unit.statuses.find((s) => s.type === 'damage_reduce' && s.sourceSkillId === skill.id);
  if (st && st.type === 'damage_reduce') st.rate = cfg.perStack * next;
  return next - cur;
}

/** 百战无怯·掉层回血：每次实际掉 1 层按 healRate%（受携带者谋略缩放）恢复自身 */
function healOnStacksReduceLost(ctx: CombatContext, unit: UnitState, skill: StacksReducePassive): void {
  const cfg = skill.stacksReduceHeal;
  if (!cfg) return;
  if (hasStatus(unit, 'siege')) {
    ctx.events.push({ type: 'siege_blocked', unitId: unit.general.id, skillId: skill.id });
    return;
  }
  const rate = roundRate(scaledValue(cfg.healRate, cfg.healGrowthRate, effectiveStat(unit, 'strategy')));
  const amount = calcHealAmount(unit.troops, rate);
  const before = unit.troops;
  const healed = recoverTroops(ctx, unit, amount);
  if (healed > 0) {
    ctx.events.push({
      type: 'heal',
      sourceId: unit.general.id,
      targetId: unit.general.id,
      skillId: skill.id,
      skillName: skill.name,
      amount: healed,
      before,
      after: unit.troops,
    });
  }
}

/** 百战无怯·每回合开始 / 受击后：掉 1 层并回血（0 层不掉也不回血） */
function loseStacksReduceOnEvent(ctx: CombatContext, unit: UnitState): void {
  if (!unit.alive) return;
  for (const id of unit.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'passive' || !skill.stacksReduceHeal) continue;
    if (!passesCasterPosition(skill, unit)) continue;
    const lost = changeStacksReduce(ctx, unit, skill, -1);
    if (lost < 0) healOnStacksReduceLost(ctx, unit, skill);
  }
}

/** 百战无怯·造成伤害后 +1 层（封顶 maxStacks） */
function gainStacksReduceOnDeal(ctx: CombatContext, source?: UnitState): void {
  if (!source?.alive) return;
  for (const id of source.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'passive' || !skill.stacksReduceHeal) continue;
    if (!passesCasterPosition(skill, source)) continue;
    changeStacksReduce(ctx, source, skill, +1);
  }
}

/**
 * 「发动需要准备的主战法时」钩子（谋定后动）：**进入准备**时对携带者执行 output（用户确认时点）。
 */
function triggerPrepareStartHooks(ctx: CombatContext, unit: UnitState, castSkill: Skill): void {
  if (!unit.alive) return;
  for (const id of unit.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    const cfg = skill?.onPrepareStart;
    if (!skill || !cfg) continue;
    if (!passesCasterPosition(skill, unit)) continue;
    if (cfg.mainSkillOnly && castSkill.id !== unit.general.mainSkillId) continue;
    if (cfg.rate != null) {
      const morale = effectiveMorale(unit);
      const rate = moraleTriggerRate(morale, cfg.rate);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: unit.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(cfg.rate * 100),
        morale,
      });
      if (!success) continue;
    }
    executeSkillOutputs(ctx, unit, skill, [unit], cfg.output);
    if (!unit.alive) return;
  }
}

/**
 * 勠力同心 2026-12 调整：「我方大营每次行动前」给指定站位友军叠层。
 * 只在行动者仍存活时调用，沿用与发动后触发相同的配置和同源叠层规则。
 */
function triggerDapingCastBuffOnActStart(ctx: CombatContext, actor: UnitState): void {
  if (!actor.alive) return;
  const allies = actor.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const holder of allies) {
    if (!holder.alive) continue;
    for (const id of holder.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      const cfg = skill?.dapingCastBuff;
      if (!skill || !cfg?.atActorActStart || !cfg.actorPositions.includes(actor.general.position)) continue;
      for (const t of allies) {
        if (!t.alive || !cfg.targetPositions.includes(t.general.position)) continue;
        inflictStatus(ctx, t, cfg.status, skill.type, skill.id, holder.general.id);
      }
    }
  }
}

/**
 * 「成功发动主动 / 追击战法后」钩子（乘间击隙 / 勠力同心 / 胜兵求战）：
 * - `afterMainActiveStacks`：携带者**主动主战法**发动后同源叠层，满层触发一次 `triggerOutput` 并清空状态；
 *   ⚠️ 层数计数走 `ctx.mainActiveCastCounters`（独立于增伤状态，冲突被拒也照样叠层 / 出伤）；
 * - `dapingCastBuff`：**大营**发动主动/追击后，给指定站位友军（前锋/中军）同源叠层；
 * - `allyActiveCastStack`：任意**友军**（率土口径：不含自己）成功发动**主动**战法后，给携带者自身同源叠层。
 * `castSkill` 为本次实际发动（释放）的战法（准备战法在释放时算发动）。
 */
function triggerCastKindHooks(
  ctx: CombatContext,
  actor: UnitState,
  kind: 'active' | 'pursuit',
  castSkill?: Skill
): void {
  if (!actor.alive) return;
  // ① 乘间击隙
  for (const id of actor.general.commandSkillIds) {
    const skill = resolveSkill(ctx, id);
    const cfg = skill?.afterMainActiveStacks;
    if (!skill || !cfg) continue;
    if (kind !== 'active') continue;
    if (!castSkill || castSkill.id !== actor.general.mainSkillId) continue;
    /**
     * 叠层次数用**独立计数器**（`ctx.mainActiveCastCounters`，同 奋疾先登 actLayerCounters 口径），
     * 不读增伤状态的 `stacks`（用户 2026-10-19 报障）：乘间击隙是**指挥**战法，其 15% 攻击增伤
     * 会与同属指挥的增伤（始计 20% 等）判「数值取较高」而被拒；旧实现拿状态 stacks 当计数，
     * 冲突后永远读到 0 → 整场既不叠层也不出伤。现在「增伤状态尽力施加（可被冲突吃掉）」与
     * 「层照叠、满 3 层照出伤」解耦；被动 / 主动型增伤本来就不与指挥增伤冲突（冲突域按战法类型划分）。
     */
    ctx.mainActiveCastCounters ??= new Map();
    const key = `${actor.general.id}:${skill.id}`;
    const casts = (ctx.mainActiveCastCounters.get(key) ?? 0) + 1;
    // 本次发动对应的增伤层：同源叠层（可能因指挥增伤冲突被判定不生效，不影响计数）
    inflictStatus(ctx, actor, cfg.status, skill.type, skill.id, actor.general.id);
    if (casts >= cfg.maxStacks) {
      // 满层：先按当前增伤打出一次群体攻击（目标由段内 targetMode 重选），随后清空增伤与计数
      // 战报可见性（用户 2026-10-20 报障 3）：满层这一次是真实「发动」，必须打出 skill_cast，
      // 否则详细战报里只有一串无归属的伤害行，翻不到「乘间击隙满 3 层发动一次攻击」这一步。
      ctx.events.push({
        type: 'skill_cast',
        unitId: actor.general.id,
        skillId: skill.id,
        skillName: skill.name,
      });
      executeSkillOutputs(ctx, actor, skill, [actor], cfg.triggerOutput);
      actor.statuses = actor.statuses.filter(
        (s) => !(s.type === 'damage_boost' && s.sourceSkillId === skill.id)
      );
      ctx.events.push({ type: 'status_expired', unitId: actor.general.id, statusType: 'damage_boost' });
      ctx.mainActiveCastCounters.set(key, 0);
      continue;
    }
    ctx.mainActiveCastCounters.set(key, casts);
  }
  // ② 勠力同心（大营发动 → 前锋/中军叠层）+ 胜兵求战（任意友军主动 → 自身叠层）
  const allies = actor.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const holder of allies) {
    if (!holder.alive) continue;
    for (const id of holder.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (!skill) continue;
      const cfg = skill.dapingCastBuff;
      if (cfg && cfg.actorPositions.includes(actor.general.position)) {
        for (const t of allies) {
          if (!t.alive || !cfg.targetPositions.includes(t.general.position)) continue;
          inflictStatus(ctx, t, cfg.status, skill.type, skill.id, holder.general.id);
        }
      }
      // 「任意友军发动主动战法后」= **不含自己**（率土口径，用户 2026-10-30 原话：
      // 「目标为两个队友，我军群体才是我方三选二，友军是不包括自己的」）。
      // `holder === actor` 是携带者自己发动主动战法 —— 不叠层（旧实现「含自己」让自身每次主动都白吃 1 层）。
      if (kind === 'active' && skill.allyActiveCastStack && holder !== actor) {
        inflictStatus(ctx, holder, skill.allyActiveCastStack.status, skill.type, skill.id, holder.general.id);
      }
      const allyCast = skill.type === 'command' ? skill.afterAllyCast : undefined;
      if (allyCast && allyCast.kinds.includes(kind)) {
        if (allyCast.startRound == null || ctx.currentRound >= allyCast.startRound) {
          executeSkillOutputs(ctx, holder, skill, [actor], allyCast.output);
        }
      }
    }
  }
}

/**
 * 「敌军行动后」监听（卞夫人【俭仪蹈和】`afterEnemyAct`）：
 * 施法者**锁定的敌军**每成功发动主动战法 / 打出普通攻击后，由存活施法者按 `chance` 判定一次
 * （走士气修正），命中则使**该敌军自身**随机陷入 `statuses` 中的 1 种。
 * 与 `afterAllyCast` 方向相反：监听者位于发动者的**敌方**阵容。
 */
export function triggerAfterEnemyActWatch(ctx: CombatContext, actor: UnitState, kind: 'active' | 'basic'): void {
  const opposing = actor.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const holder of opposing) {
    if (!holder.alive) continue;
    for (const id of holder.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      const cfg = skill?.type === 'command' ? skill.afterEnemyAct : undefined;
      if (!skill || !cfg) continue;
      if (!cfg.kinds.includes(kind)) continue;
      if (cfg.startRound != null && ctx.currentRound < cfg.startRound) continue;
      if (cfg.endRound != null && ctx.currentRound > cfg.endRound) continue;
      // 只监听本战法锁定的目标（一类指挥准备阶段登记的 targets；无登记时不做限制）
      const locked = ctx.lockedCommands.find((l) => l.skill.id === skill.id && l.casterId === holder.general.id);
      if (locked && !locked.targets.includes(actor)) continue;
      const morale = effectiveMorale(holder);
      const rate = moraleTriggerRate(morale, cfg.chance);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: holder.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(cfg.chance * 100),
        morale,
        targetId: actor.general.id,
      });
      if (!success) continue;
      const pick = cfg.statuses[ctx.rng.int(cfg.statuses.length)];
      inflictStatus(ctx, actor, pick, skill.type, skill.id, holder.general.id);
      if (!actor.alive) return;
    }
  }
}

/**
 * 一类指挥整段发动率（百家靖边·镇静）。一次判定，命中后本次锁定目标全部结算。
 * @param ctx 战斗上下文
 * @param unit 携带者
 * @param skill 指挥战法
 * @param base 基础发动率 0~1
 */
function rollCastChance(ctx: CombatContext, unit: UnitState, skill: Skill, base: number): boolean {
  const morale = effectiveMorale(unit);
  const rate = moraleTriggerRate(morale, base);
  const success = ctx.rng.chance(rate);
  ctx.events.push({
    type: 'skill_trigger',
    unitId: unit.general.id,
    skillId: skill.id,
    skillName: skill.name,
    success,
    rate: Math.round(rate * 100),
    baseRate: Math.round(base * 100),
    morale,
  });
  return success;
}

/**
 * 「目标下一次行动前」延迟结算（道行险阻）：目标行动开始前，由原施法者对其结算排入的 output
 * （目标或施法者已阵亡则跳过；结算后条目消耗）。
 */
function triggerPendingStrikes(ctx: CombatContext, unit: UnitState): void {
  const list = ctx.pendingStrikes?.filter((p) => p.targetId === unit.general.id) ?? [];
  if (list.length === 0) return;
  ctx.pendingStrikes = ctx.pendingStrikes!.filter((p) => p.targetId !== unit.general.id);
  for (const p of list) {
    if (!unit.alive) return;
    const caster = castUnit(ctx, p.casterId);
    const skill = resolveSkill(ctx, p.skillId);
    if (!caster || !caster.alive || !skill) continue;
    executeSkillOutputs(ctx, caster, skill, [unit], p.output);
  }
}

/**
 * 宝物「虎啸」（山君 1126 三阶）："行动时，主战法每为自身提供 30.0% 的攻击伤害提升，
 * 本回合追击战法发动率提升 1.0%"。
 * 包内依据：40012901 `eff 122 calc_pos 311 rounds 10` → 41012901 `eff 131 const 1 effparam -1000004（追击）
 * precondition 7030（攻击伤害提升）rounds 1`；`add_count_max 0` = 不叠层 → 每回合行动时按当时合计重算，
 * 只覆盖当回合（duration 1，本回合末由 tickStatuses 收走）。
 * 声明在 action.ts 而非 treasure.ts：treasure.ts 已 import 本文件的 inflictStatus，反向 import 会成环。
 */
function triggerTreasureActStart(ctx: CombatContext, unit: UnitState): void {
  const loadout = unit.general.treasure;
  if (!loadout) return;
  const treasure = TREASURES_BY_ID[loadout.treasureId];
  const effect = treasure?.effects.find((e) => e.name === '虎啸');
  if (!effect) return;
  const value = treasureEffectValue(effect, loadout.level ?? TREASURE_LEVEL_DEFAULT);
  // 「主战法每为自身提供…」：只统计本将**主战法**挂上的攻击伤害提升（damageType 缺省 = 攻击/策略都吃，
  // 这里按「攻击伤害」口径只认 physical 与未限定者）
  const total = unit.statuses.reduce((acc, st) => {
    if (st.type !== 'damage_boost') return acc;
    if ((st.direction ?? 'taken') !== 'caused') return acc;
    if (st.sourceSkillId !== unit.general.mainSkillId) return acc;
    if (st.damageType && st.damageType !== 'physical') return acc;
    return acc + st.rate;
  }, 0);
  const steps = Math.floor(total / 0.3 + 1e-9);
  if (steps <= 0) return;
  inflictStatus(
    ctx,
    unit,
    { type: 'trigger_boost', rate: (steps * value) / 100, duration: 1, skillTypes: ['pursuit'] },
    'passive',
    `${TREASURE_SOURCE_PREFIX}${loadout.treasureId}:${effect.slot}`,
    unit.general.id
  );
  ctx.events.push({
    type: 'status_changed',
    unitId: unit.general.id,
    statusType: 'trigger_boost',
    detail: `【虎啸】攻击伤害提升合计 ${Math.round(total * 100)}% → 本回合追击战法发动率 +${steps * value}%`,
  });
}

/**
 * 宝物「穿影」计次：携带者每造成 `every` 次攻击伤害（实际扣兵 > 0 的物理伤害，DoT 逃兵除外），
 * 就向 `ctx.treasureStrikes` 入队一次，等其**下次行动开始前**补一次攻击。
 * 计数器常驻整场：不按回合递减（两个 tick 函数都显式跳过 `treasure_strike_count`）。
 */
function countTreasureStrikeMark(ctx: CombatContext, source: UnitState): void {
  for (const s of source.statuses) {
    if (s.type !== 'treasure_strike_count') continue;
    s.counter += 1;
    if (s.counter % s.every !== 0) continue;
    ctx.treasureStrikes ??= [];
    ctx.treasureStrikes.push({ holderId: source.general.id, rate: s.rate, maxDistance: s.maxDistance });
    ctx.events.push({
      type: 'skill_trigger',
      unitId: source.general.id,
      skillId: s.sourceSkillId,
      skillName: '穿影',
      success: true,
      rate: s.rate,
      baseRate: s.rate,
    });
  }
}

/**
 * 宝物「穿影」结算：在该武将行动开始前，对 `maxDistance` 距离内的敌军随机单体打出一次 `rate%` 攻击
 * （按结算时双方生效属性/增减伤实时计算，与「伤害率」类输出同口径）。
 */
/** 导出仅为回归测试可单独驱动（生产路径由 `actUnit` 调用） */
export function triggerTreasureStrikes(ctx: CombatContext, unit: UnitState): void {
  const list = ctx.treasureStrikes?.filter((p) => p.holderId === unit.general.id) ?? [];
  if (list.length === 0) return;
  ctx.treasureStrikes = ctx.treasureStrikes!.filter((p) => p.holderId !== unit.general.id);
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const p of list) {
    if (!unit.alive) return;
    const inRange = enemies.filter((e) => e.alive && distanceBetween(ctx, unit, e) <= p.maxDistance);
    if (inRange.length === 0) continue;
    const target = inRange[ctx.rng.int(inRange.length)];
    const hit: DamageHitContext = { damageSource: 'skill', damageType: 'physical', skillType: 'passive' };
    if (consumeEvasion(ctx, target, unit.general.id, hit)) continue;
    const { causedMult, takenMult } = damageBoosts(ctx, unit, target, hit);
    // 受击减伤（健卒不殆 / 分险 thisHitReduce）：并进同一求和池（加算），不另开乘区
    const pre = triggerBeforeDamageHooks(ctx, target, unit, hit);
    if (pre.evasionBlocked) continue;
    const reduce = sumReduce(ctx, target, hit, unit) + pre.reduce;
    const { damage, breakdown } = calcDamage(
      {
        damageType: 'physical',
        rate: p.rate,
        attackerAttack: effectiveStat(unit, 'attack'),
        attackerStrategy: unit.general.strategy,
        attackerTroops: unit.troops,
        targetDefense: physicalTargetDefense(unit, target),
        targetStrategy: target.general.strategy,
        mult: buffMult(causedMult, takenMult, reduce),
      },
      ctx.rng
    );
    const capped = applyTroopCap(damage, unit.troops);
    const mods = collectDamageModifiers(ctx, unit, target, true, hit);
    ctx.events.push({
      type: 'damage',
      sourceId: unit.general.id,
      targetId: target.general.id,
      skillId: 'treasure_chuanying',
      skillName: '穿影',
      damageType: 'physical',
      damage: capped,
      breakdown,
      modifiers: mods,
    });
    applyDamage(ctx, target, capped, unit, 'physical', 'skill', mods, hit);
  }
}

/**
 * 「造成伤害后再受一次策略伤害」标记结算（翕处还张）：持有者**下一次造成伤害**（实际扣兵 > 0）时，
 * 先摘掉其全部标记（防递归），再由原施法者对其打出一次策略伤害（按**触发时**双方生效属性/增减伤实时计算）。
 */
function triggerDealPunish(ctx: CombatContext, source: UnitState): void {
  const marks = ctx.dealPunishMarks?.filter((m) => m.holderId === source.general.id) ?? [];
  if (marks.length === 0 || !source.alive) return;
  ctx.dealPunishMarks = ctx.dealPunishMarks!.filter((m) => m.holderId !== source.general.id);
  for (const m of marks) {
    if (!source.alive) break;
    const caster = castUnit(ctx, m.casterId);
    const skill = resolveSkill(ctx, m.skillId);
    if (!caster || !caster.alive || !skill) continue;
    const hit: DamageHitContext = { damageSource: 'skill', damageType: 'strategy', skillType: skill.type, skillId: skill.id };
    const { causedMult, takenMult } = damageBoosts(ctx, caster, source, hit);
    // 受击减伤（健卒不殆 / 分险 thisHitReduce）：并进同一求和池（加算），不另开乘区
    const pre = triggerBeforeDamageHooks(ctx, source, caster, hit);
    const reduce = sumReduce(ctx, source, hit, caster) + troopCounterReduceOf(caster, source) + pre.reduce;
    const { damage, breakdown } = calcDamage(
      {
        damageType: 'strategy',
        rate: m.rate,
        attackerAttack: effectiveStat(caster, 'attack'),
        attackerStrategy: effectiveStat(caster, 'strategy'),
        attackerTroops: caster.troops,
        targetDefense: effectiveStat(source, 'defense'),
        targetStrategy: effectiveStat(source, 'strategy'),
        mult: buffMult(causedMult, takenMult, reduce),
      },
      ctx.rng
    );
    const capped = applyTroopCap(damage, source.troops);
    const dpMods = collectDamageModifiers(ctx, caster, source, true, hit);
    ctx.events.push({
      type: 'damage',
      sourceId: caster.general.id,
      targetId: source.general.id,
      skillId: skill.id,
      skillName: skill.name,
      damageType: 'strategy',
      damage: capped,
      breakdown,
      modifiers: dpMods,
    });
    applyDamage(ctx, source, capped, caster, 'strategy', 'skill', dpMods, hit);
  }
}

/**
 * 「每回合自身首次造成伤害后」钩子（以直报怨）：按「回合 × 战法 × 施法者」去重，
 * 命中则对**本次伤害目标**执行 output（每次实际扣兵 > 0 计一次）。
 */
function triggerDealFirstPerRound(ctx: CombatContext, source: UnitState, target: UnitState): void {
  if (!source.alive || !target.alive) return;
  for (const id of [...source.general.commandSkillIds, ...source.general.passiveSkillIds]) {
    const skill = resolveSkill(ctx, id);
    if (!skill?.dealFirstPerRound) continue;
    if (!passesCasterPosition(skill, source)) continue;
    ctx.dealFirstKeys ??= new Set();
    const key = `${ctx.currentRound}:${skill.id}:${source.general.id}`;
    if (ctx.dealFirstKeys.has(key)) continue;
    ctx.dealFirstKeys.add(key);
    executeSkillOutputs(ctx, source, skill, [target], skill.dealFirstPerRound.output);
  }
}

/**
 * 直调 `inflictStatus` 路径的 status 也要按属性缩放。
 *
 * `executeSkillOutputs` 会在结算前统一做缩放；但少数机制（如 `allyDealStack`）直接把
 * status 定义交给 `inflictStatus`，绕过了那条通道 ⇒ 带 `growthRate` 的段不会生效。
 * 这里补上同一套口径：
 *   - rate 走 `roundRate(scaledValue(rate * 100, growthRate, attr)) / 100`（与 executeSkillOutputs
 *     的小数 rate 分支同口径；百分比数值口径的段由调用方保证量纲）
 *   - 点数类 amount → 四舍五入（同 executeSkillOutputs 的 attr 分支）
 * 缩放标记沿用既有约定：必须显式给 `strategyScaled` / `attackScaled` / … 之一才缩放。
 */
function scaleDirectStatus(create: CreateStatus, caster: UnitState): CreateStatus {
  const c = create as unknown as Record<string, unknown>;
  if (c.growthRate === undefined) return create;
  if (!c.attackScaled && !c.defenseScaled && !c.speedScaled && !c.strategyScaled) return create;
  const attrKind: 'attack' | 'defense' | 'speed' | 'strategy' = c.attackScaled
    ? 'attack'
    : c.defenseScaled
      ? 'defense'
      : c.speedScaled
        ? 'speed'
        : 'strategy';
  const attr = effectiveStat(caster, attrKind);
  const growth = c.growthRate as number;
  if (typeof c.rate === 'number') {
    return {
      ...create,
      rate: roundRate(scaledValue(c.rate * 100, growth, attr)) / 100,
    } as unknown as CreateStatus;
  }
  if (typeof c.amount === 'number') {
    const scaled = scaledValue(Math.abs(c.amount), growth, attr);
    return { ...create, amount: Math.round(scaled) * Math.sign(c.amount) } as unknown as CreateStatus;
  }
  return create;
}

/** 数组取元素、非数组取自身（须走类型参数才分发，直接对联合别名做条件类型不会分发） */
type DealStackElem<T> = T extends Array<infer E> ? E : T;

/** `allyDealStack` 单条轨的配置（数组元素；单条写法时即本身） */
type DealStackTrack = DealStackElem<NonNullable<Skill['allyDealStack']>>;

/**
 * 载体身上的这条状态是否就是某条 `allyDealStack` 轨的「跟踪状态」：
 * 同 `type` + 同 `direction`（缺省按 `caused`）+ 同 `damageType`（都缺省视为相同）。
 * ⚠️ 不能只按 `sourceSkillId` 回溯：同一战法可能**同时在两侧**挂状态——知己知彼我军侧挂
 * `caused` 增伤跟踪、敌军侧挂 `taken` 增伤（官方「使其受到该类型伤害提升」），
 * 若不比对身份，敌军身上那份 taken 状态会触发我军侧的 caused 轨，让**敌方自己**叠出
 * 「造成的伤害提高」（2026-10-18 用户报障：「目标选取对方是使敌方受到伤害提高，不是给敌方增伤」）。
 */
function isDealStackTrack(s: Status, track: CreateStatus): boolean {
  if (s.type !== track.type) return false;
  const read = (v: unknown, key: 'direction' | 'damageType'): string | undefined =>
    (v as Record<string, unknown>)[key] as string | undefined;
  if ((read(s, 'direction') ?? 'caused') !== (read(track, 'direction') ?? 'caused')) return false;
  return read(s, 'damageType') === read(track, 'damageType');
}

/**
 * 友军「造成匹配伤害后叠层」（久战熟谋 / 反间 / 知己知彼）：持有者每次造成匹配伤害（实际扣兵 > 0）后，
 * 把「挂在其身上、来源战法带 `allyDealStack`」的状态**同源再施加一次**（叠层与上限由状态自身 `maxStacks` 控制）。
 * 注意：状态挂在**友军**身上，而战法由指挥携带者持有——故按「持有者身上的状态 → 来源战法」回溯，
 * 而不是查持有者自己的 commandSkillIds。归属沿用原施法者（`sourceUnitId`）。
 * ⚠️ 但只认「**该条轨的跟踪状态**」本身（`isDealStackTrack`）：同一战法可能同时在两侧挂状态
 * （知己知彼：我军侧 caused 增伤跟踪 + 敌军侧 taken 增伤），只按 `sourceSkillId` 回溯会让敌军的
 * taken 状态触发**我军侧 caused 轨**——敌方自己打出伤害后白叠「造成伤害提高」（2026-10-18 用户报障）。
 *
 * 载体（轨作用在谁身上）有两条来源，按 `${战法}#${轨序}` 统一去重、同一轨每次伤害只结算一次：
 *   ① **已挂跟踪状态**（`initialLayers` 缺省 1）：准备阶段就挂在载体身上，按状态回溯来源战法（反间 / 悬权而动）；
 *   ② **初始 0 层轨**（`initialLayers: 0`，知己知彼 / 久战熟谋）：准备阶段不挂任何状态，
 *      按 `ctx.lockedCommands` 反查「该战法锁定的目标是否含本载体」，判定命中才叠**第 1 层**。
 *      一旦首层挂上，后续每次伤害都由 ① 接管（`seen` 让 ② 自动让位），不会双叠。
 */
function triggerAllyDealStack(ctx: CombatContext, source: UnitState, damageType?: DamageType): void {
  if (!source.alive) return;
  // 键 = `战法:轨序`：同一战法的多条轨各自独立判定，但同一条轨在载体身上的多份状态只算一次
  const seen = new Set<string>();
  const tracks: Array<{ skill: Skill; cfg: DealStackTrack; casterId?: string }> = [];

  // ① 状态驱动：载体身上已有的跟踪状态 → 来源战法
  for (const s of [...source.statuses]) {
    const skill = resolveSkill(ctx, s.sourceSkillId);
    const raw = skill?.allyDealStack;
    if (!skill || !raw) continue;
    const cfgs = Array.isArray(raw) ? raw : [raw];
    const casterId = 'sourceUnitId' in s ? s.sourceUnitId : undefined;
    for (const [idx, cfg] of cfgs.entries()) {
      // 只认该条轨的跟踪状态（type + direction + damageType）；战法在两侧各挂一套状态时不串轨
      if (!isDealStackTrack(s, cfg.initialStatus ?? cfg.status)) continue;
      const key = `${skill.id}#${idx}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tracks.push({ skill, cfg, casterId });
    }
  }

  // ② 初始 0 层轨：准备阶段没挂状态（`initialLayers: 0`），按一类指挥的锁定目标反查载体
  for (const l of ctx.lockedCommands) {
    const skill = l.skill;
    const raw = skill.allyDealStack;
    if (!raw) continue;
    if (!l.targets.includes(source)) continue;
    const cfgs = Array.isArray(raw) ? raw : [raw];
    for (const [idx, cfg] of cfgs.entries()) {
      if ((cfg.initialLayers ?? 1) !== 0) continue;
      const key = `${skill.id}#${idx}`;
      // 首层已叠过 → 载体身上已有跟踪状态、已由 ① 认领，这里让位（否则每击双叠）
      if (seen.has(key)) continue;
      seen.add(key);
      tracks.push({ skill, cfg, casterId: l.casterId });
    }
  }

  for (const { skill, cfg, casterId } of tracks) {
    if (!source.alive) return;
    if (cfg.damageType && cfg.damageType !== damageType) continue;
    // 窗口 / 士气门槛（悬权而动「战斗前 2 回合」「士气低于 160 时」）
    if (cfg.endRound != null && ctx.currentRound > cfg.endRound) continue;
    if (cfg.requireMoraleBelow != null && effectiveMorale(source) >= cfg.requireMoraleBelow) continue;
    if (cfg.rate != null) {
      // 按几率叠层（反间 / 知己知彼）：走**原施法者**士气修正，逐次发 skill_trigger
      const caster = casterId ? castUnit(ctx, casterId) : undefined;
      const morale = caster ? effectiveMorale(caster) : 100;
      const rate = moraleTriggerRate(morale, cfg.rate);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: casterId ?? source.general.id,
        targetId: source.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(cfg.rate * 100),
        morale,
      });
      if (!success) continue;
    }
    // 双方都带久战熟谋时，各自从本队施法者锁定的目标取值。
    const prepared = skill.id === 'jiuzhan_shumou'
      ? ctx.lockedCommands.find(l => l.skill.id === skill.id && l.casterId === casterId && l.targets.includes(source))?.preparedDealStack
      : undefined;
    const scaleOwner = casterId ? castUnit(ctx, casterId) : undefined;
    inflictStatus(ctx, source, prepared ?? scaleDirectStatus(cfg.status, scaleOwner ?? source), skill.type, skill.id, casterId);
  }
}

/**
 * 「试图发动追击战法时」钩子（势无虚动 / 众谋不懈）：按携带者（被动 + 指挥）逐个执行 `output`，
 * 目标池缺省 = 本次追击的攻击目标（段内 `target:'self'` 可落回自身）。
 */
function triggerPursuitAttemptHooks(ctx: CombatContext, unit: UnitState, hitTarget: UnitState): void {
  if (!unit.alive) return;
  for (const id of [...unit.general.passiveSkillIds, ...unit.general.commandSkillIds]) {
    const skill = resolveSkill(ctx, id);
    if (!skill || !passesCasterPosition(skill, unit)) continue;
    const cfg = skill.onPursuitAttempt;
    if (cfg) {
      executeSkillOutputs(ctx, unit, skill, [hitTarget], cfg.output);
      if (!unit.alive) return;
    }
    // 「每试图发动 N 次主动或追击战法后」（兵者诡道）：主动 / 追击共用一个计数
    if (skill.attemptEvery) {
      triggerAttemptEveryHook(ctx, unit, skill);
      if (!unit.alive) return;
    }
  }
}

/**
 * 「每试图发动 N 次主动或追击战法后」计数（兵者诡道）：携带者每次**试图发动**主动或追击战法
 * （进入发动率判定前，无论结果）累计 1 次，达到 `every` 的整数倍时结算 `output`（等价于每满 `every` 次触发一次）。
 * 主动 / 追击共用 `ctx.skillAttemptCounters`（键 `${casterId}:${skillId}`，整场累计不重置）。
 */
function triggerAttemptEveryHook(ctx: CombatContext, unit: UnitState, skill: Skill): void {
  const cfg = skill.attemptEvery;
  if (!cfg) return;
  ctx.skillAttemptCounters ??= new Map();
  const key = `${unit.general.id}:${skill.id}`;
  const count = (ctx.skillAttemptCounters.get(key) ?? 0) + 1;
  ctx.skillAttemptCounters.set(key, count);
  if (count % cfg.every !== 0) return;
  executeSkillOutputs(ctx, unit, skill, [unit], cfg.output);
}

/**
 * 「每次**试图发动主动战法**时」钩子（令无空悬）：进入主动战法发动率判定前（无论判定结果）
 * 对携带者（被动，缺省目标池 = 自身）执行 `output`。与 `triggerPursuitAttemptHooks` 对称；
 * 准备完成释放 / 混乱 / 犹豫不会走到本钩子（`triggerActiveSkill` 只在「试图发动」时被调用）。
 */
function triggerActiveAttemptHooks(ctx: CombatContext, unit: UnitState): void {
  if (!unit.alive) return;
  for (const id of [...unit.general.passiveSkillIds, ...unit.general.commandSkillIds]) {
    const skill = resolveSkill(ctx, id);
    if (!skill || !passesCasterPosition(skill, unit)) continue;
    const cfg = skill.onActiveAttempt;
    if (cfg) {
      executeSkillOutputs(ctx, unit, skill, [unit], cfg.output);
      if (!unit.alive) return;
    }
    // 「每试图发动 N 次主动或追击战法后」（兵者诡道）：主动 / 追击共用一个计数
    if (skill.attemptEvery) {
      triggerAttemptEveryHook(ctx, unit, skill);
      if (!unit.alive) return;
    }
  }
  // 友军「1 回合内首次试图发动主动战法时」待发标记（奇正之势）：由被标记的友军本次试图发动时消耗
  consumeAllyActiveMarks(ctx, unit);
}

/**
 * 奇正之势：登记「攻击最高友军（不含施法者自身）首次试图发动主动战法时」待发标记。
 * 同一「战法 × 施法者」只保留最新一份（重复发动覆盖，避免多份标记叠加）。
 */
function registerAllyActiveAttemptMark(ctx: CombatContext, caster: UnitState, skill: Skill): void {
  const cfg = skill.allyActiveAttemptStrike;
  if (!cfg) return;
  const allies = (caster.side === 'my' ? ctx.myTeam : ctx.enemyTeam).filter(
    (u) => u.alive && u.general.id !== caster.general.id
  );
  if (allies.length === 0) return;
  const target = allies.reduce((best, u) =>
    effectiveStat(u, 'attack') > effectiveStat(best, 'attack') ? u : best
  );
  ctx.allyActiveMarks ??= [];
  ctx.allyActiveMarks = ctx.allyActiveMarks.filter((m) => !(m.skillId === skill.id && m.casterId === caster.general.id));
  ctx.allyActiveMarks.push({
    unitId: target.general.id,
    casterId: caster.general.id,
    skillId: skill.id,
    output: cfg.output,
  });
}

/** 奇正之势：被标记友军试图发动主动战法时消耗标记，并以**该友军**为行动者结算其 output */
function consumeAllyActiveMarks(ctx: CombatContext, unit: UnitState): void {
  const marks = ctx.allyActiveMarks?.filter((m) => m.unitId === unit.general.id);
  if (!marks || marks.length === 0) return;
  ctx.allyActiveMarks = ctx.allyActiveMarks!.filter((m) => m.unitId !== unit.general.id);
  for (const m of marks) {
    const skill = resolveSkill(ctx, m.skillId);
    if (!skill) continue;
    executeSkillOutputs(ctx, unit, skill, [unit], m.output);
    if (!unit.alive) return;
  }
}

/**
 * 兵力阈值首次跨越触发（甚陷不惧）：持有者受击实际扣兵后逐档检查，
 * 命中未触发过的档位（`ctx.troopThresholdKeys` 去重）则对持有者自身结算 output。
 * 同一次结算跨越多档时只结算一次（同源发动率提升不叠加）。
 */
function triggerTroopThresholdBuff(ctx: CombatContext, target: UnitState): void {
  if (!target.alive) return;
  for (const id of target.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'passive' || !skill.troopThresholdBuff) continue;
    if (!passesCasterPosition(skill, target)) continue;
    const cfg = skill.troopThresholdBuff;
    const pct = (target.troops / target.general.maxTroops) * 100;
    ctx.troopThresholdKeys ??= new Set();
    let fired = false;
    for (const t of cfg.thresholds) {
      if (!(pct < t)) continue;
      const key = `${skill.id}:${target.general.id}:${t}`;
      if (ctx.troopThresholdKeys.has(key)) continue;
      ctx.troopThresholdKeys.add(key);
      fired = true;
    }
    if (!fired) continue;
    // 同源发动率提升已在身上 → 该**段**不再重复施加（甚陷不惧「多档同时跨越只算一次」）；
    // 其余段照常结算（登锋陷阵：每档都要新增 1 层规避，只挡 trigger_boost 段）。
    const hasSameBoost = target.statuses.some((s) => s.type === 'trigger_boost' && s.sourceSkillId === skill.id);
    const output = hasSameBoost
      ? cfg.output.filter(
          (o) => !(o.kind === 'inflict_status' && !Array.isArray(o.status) && o.status.type === 'trigger_boost')
        )
      : cfg.output;
    if (output.length === 0) continue;
    executeSkillOutputs(ctx, target, skill, [target], output);
  }
}

/**
 * 一类指挥·每回合开始前按几率判定（锦车持节）：命中执行 `roundStartChance.output`（段级可重选目标），
 * 登记本回合已触发（`ctx.roundStartChanceFired`，供回合末 `roundEndOutput` 结算）；未命中不发任何状态。
 * 由 combat.ts 回合开始时调用（`triggerImperialDecrees` 之后、单位行动之前）。
 */
export function triggerRoundStartChance(ctx: CombatContext): void {
  for (const l of ctx.lockedCommands) {
    const skill = l.skill;
    const cfg = skill.type === 'command' ? skill.roundStartChance : undefined;
    if (!skill || !cfg) continue;
    const caster = ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === l.casterId);
    if (!caster) continue;
    if (!caster.alive && !skill.retainAfterDeath) continue;
    const morale = effectiveMorale(caster);
    const base =
      cfg.strategyScaled && cfg.growthRate !== undefined
        ? roundRate(scaledValue(cfg.chance, cfg.growthRate, effectiveStat(caster, 'strategy')))
        : cfg.chance;
    const rate = moraleTriggerRate(morale, Math.min(1, base / 100));
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: caster.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(Math.min(1, base / 100) * 100),
      morale,
    });
    if (!success) continue;
    ctx.roundStartChanceFired ??= new Set();
    ctx.roundStartChanceFired.add(`${ctx.currentRound}:${skill.id}`);
    executeSkillOutputs(ctx, caster, skill, l.targets, cfg.output);
  }
}

/**
 * 回合结束：对本回合开始时判定**已触发**的 `roundStartChance` 执行 `roundEndOutput`
 * （锦车持节「以上效果触发后，在回合结束时额外恢复我军兵力最低单体一定兵力」）。
 * 由 combat.ts 回合结束时调用（状态 tick 之前）。
 */
export function triggerRoundEndChanceOutputs(ctx: CombatContext): void {
  if (!ctx.roundStartChanceFired || ctx.roundStartChanceFired.size === 0) return;
  for (const l of ctx.lockedCommands) {
    const skill = l.skill;
    const cfg = skill.type === 'command' ? skill.roundStartChance : undefined;
    if (!skill || !cfg?.roundEndOutput) continue;
    if (!ctx.roundStartChanceFired.has(`${ctx.currentRound}:${skill.id}`)) continue;
    const caster = ctx.myTeam.concat(ctx.enemyTeam).find((u) => u.general.id === l.casterId);
    if (!caster) continue;
    if (!caster.alive && !skill.retainAfterDeath) continue;
    executeSkillOutputs(ctx, caster, skill, l.targets, cfg.roundEndOutput);
  }
}

/**
 * 尽言直谏·友军主动战法**槽**增益（二类指挥，携带者行动时）：
 * 在**其他存活友军的主动战法槽池**里随机抽 `baseCount`（上一窗口有发动 → `firedCount`）个**槽位**
 * （官方「随机令友方群体 2 个主动战法」= 2 个主动战法**槽**，不是 2 名友军；同一单位的多槽各自独立，
 * 也可能被同时抽中），每个被抽中的槽位挂「主动战法发动率 +`triggerRate`」与「主动战法造成伤害 +`damageRate`」
 * （`skillIds:[该槽位战法]` 精确到槽 + `expireAfterOwnAct`：**目标本次行动结束时清除**——用户 2026-09-20 口径）；
 * 同一单位命中多个槽位时合并成**一个**状态（`skillIds` 数组，避免同源刷新互相顶掉）。
 * 记录本窗口监视名单（`ctx.allySlotBoostWatch`，按 (单位, 战法) 槽位）并清空「已发动」标记（供下回合数量升级）。
 */
function executeAllySlotBoost(ctx: CombatContext, caster: UnitState, skill: Extract<Skill, { type: 'command' }>): void {
  const cfg = skill.allySlotBoost;
  if (!cfg) return;
  const count = ctx.allySlotBoostFired ? cfg.firedCount : cfg.baseCount;
  // 暴走：增益类（尽言直谏「随机令友方群体 N 个主动战法发动率提高」）选取目标同样敌我不分
  // —— 用户 2026-10-18 二次口径：凡需选取目标的事件都走敌我不分。
  const mates = (hasStatus(caster, 'rampage')
    ? mixedPool(ctx, caster)
    : caster.side === 'my'
      ? ctx.myTeam
      : ctx.enemyTeam
  ).filter((u) => u.alive && u.general.id !== caster.general.id);
  // 战法槽池：每名友军的主动战法槽（主战法 + 装配主动，id 去重）
  const slotPool: Array<{ unit: UnitState; skillId: string }> = [];
  for (const u of mates) {
    for (const id of new Set(u.general.activeSkillIds)) slotPool.push({ unit: u, skillId: id });
  }
  const picked: Array<{ unit: UnitState; skillId: string }> = [];
  while (picked.length < count && slotPool.length > 0) {
    picked.push(slotPool.splice(ctx.rng.int(slotPool.length), 1)[0]);
  }
  ctx.allySlotBoostWatch = undefined;
  ctx.allySlotBoostFired = false;
  if (picked.length === 0) return;
  // 按单位聚合：同单位的多槽合并成一个状态（skillIds 数组）
  const byUnit = new Map<string, { unit: UnitState; skillIds: string[] }>();
  for (const p of picked) {
    const key = p.unit.general.id;
    const cur = byUnit.get(key) ?? { unit: p.unit, skillIds: [] };
    if (!cur.skillIds.includes(p.skillId)) cur.skillIds.push(p.skillId);
    byUnit.set(key, cur);
  }
  const names = picked.map((p) => `${p.unit.general.name}·${ctx.skills.get(p.skillId)?.name ?? p.skillId}`);
  ctx.events.push({
    type: 'status_changed',
    unitId: caster.general.id,
    statusType: 'trigger_boost',
    detail: `【${skill.name}】随机令 ${picked.length} 个主动战法（${names.join('、')}）发动率提升 ${Math.round(cfg.triggerRate * 100)}% 且造成的伤害增加 ${Math.round(cfg.damageRate * 100)}%（持续到其行动结束）`,
  });
  for (const { unit, skillIds } of byUnit.values()) {
    executeSkillOutputs(ctx, caster, skill, [unit], [
      {
        kind: 'inflict_status',
        status: { type: 'trigger_boost', rate: cfg.triggerRate, duration: 999, skillTypes: ['active'], skillIds, expireAfterOwnAct: true },
      },
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: cfg.damageRate,
          duration: 999,
          direction: 'caused',
          skillTypes: ['active'],
          skillIds,
          expireAfterOwnAct: true,
        },
      },
    ]);
  }
  ctx.allySlotBoostWatch = {
    skillId: skill.id,
    casterId: caster.general.id,
    slots: picked.map((p) => ({ unitId: p.unit.general.id, skillId: p.skillId })),
  };
}

/** 尽言直谏·窗口监视：被加持的**槽位**成功发动 → 标记（下回合数量升级为 firedCount） */
function triggerAllySlotBoostWatch(ctx: CombatContext, actor: UnitState, firedSkillId: string): void {
  const w = ctx.allySlotBoostWatch;
  if (!w || ctx.allySlotBoostFired) return;
  if (w.slots.some((s) => s.unitId === actor.general.id && s.skillId === firedSkillId)) ctx.allySlotBoostFired = true;
}

/**
 * 友军兵力阈值首次跨越·指挥版（鏖兵卫主「当自身位于中军及前锋时，大营兵力首次低于初始兵力的
 * 90%、70%、50% 时，自身必定援护友军群体 1 回合，且自身下 2 次受到的伤害大幅度降低」）：
 * 受击者（实际扣兵）若为某指挥战法 `allyTroopThreshold.watchPosition` 站位，则遍历**同侧**携带者，
 * 逐档检查未触发过的阈值（`ctx.allyTroopThresholdKeys` 去重）→ 由携带者对自己结算 output。
 * 同一次结算跨越多档只结算 1 次（不重复援护/叠加次数），与被动版 `triggerTroopThresholdBuff` 同口径。
 */
function triggerAllyTroopThreshold(ctx: CombatContext, watched: UnitState): void {
  if (!watched.alive) return;
  const mates = watched.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const holder of mates) {
    if (!holder.alive) continue;
    for (const id of holder.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      const cfg = skill?.type === 'command' ? skill.allyTroopThreshold : undefined;
      if (!skill || !cfg) continue;
      if (cfg.watchPosition !== watched.general.position) continue;
      if (cfg.casterPositions && !cfg.casterPositions.includes(holder.general.position)) continue;
      if (!passesCasterPosition(skill, holder)) continue;
      const pct = (watched.troops / watched.general.maxTroops) * 100;
      ctx.allyTroopThresholdKeys ??= new Set();
      let fired = false;
      for (const t of cfg.thresholds) {
        if (!(pct < t)) continue;
        const key = `${skill.id}:${holder.general.id}:${t}`;
        if (ctx.allyTroopThresholdKeys.has(key)) continue;
        ctx.allyTroopThresholdKeys.add(key);
        fired = true;
      }
      if (!fired) continue;
      ctx.events.push({
        type: 'status_changed',
        unitId: holder.general.id,
        statusType: 'cover',
        detail: `【${skill.name}】${watched.general.position}兵力首次跌破阈值 → 援护友军并降低自身受到的伤害`,
      });
      executeSkillOutputs(ctx, holder, skill, [holder], cfg.output);
    }
  }
}

/**
 * 被动「每回合自身行动时恢复 N 次」（胜敌益强）：按当前回合取 `tiers` 中 `startRound ≤ 回合` 的最后一项，
 * 逐次按恢复公式结算（围困拦截；恢复率受防御缩放，未确认成长率时按基值）。
 */
function triggerRecoverEachRound(ctx: CombatContext, unit: UnitState): void {
  if (!unit.alive) return;
  for (const id of unit.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'passive' || !skill.recoverEachRound) continue;
    if (!passesCasterPosition(skill, unit)) continue;
    const cfg = skill.recoverEachRound;
    let times = 0;
    for (const tier of cfg.tiers) {
      if (ctx.currentRound >= tier.startRound) times = tier.times;
    }
    if (times <= 0) continue;
    if (hasStatus(unit, 'siege')) {
      ctx.events.push({ type: 'siege_blocked', unitId: unit.general.id, skillId: skill.id });
      continue;
    }
    const rate = roundRate(
      scaledValue(cfg.rate, cfg.growthRate, cfg.defenseScaled ? effectiveStat(unit, 'defense') : 80)
    );
    for (let i = 0; i < times; i++) {
      if (!unit.alive) break;
      const before = unit.troops;
      const healed = recoverTroops(ctx, unit, calcHealAmount(unit.troops, rate));
      if (healed > 0) {
        ctx.events.push({
          type: 'heal',
          sourceId: unit.general.id,
          targetId: unit.general.id,
          skillId: skill.id,
          skillName: skill.name,
          amount: healed,
          before,
          after: unit.troops,
        });
      }
    }
  }
}

/**
 * 象兵「野性」：不受任何指挥战法产生的效果影响（用户 2026-09-20 口径）。
 * 敌我双方一视同仁 —— 敌方指挥的伤害/控制吃不到，我方指挥的增益也吃不到。
 * @param skillType 战法类型；仅 `command` 生效
 */
export function elephantImmuneToCommand(skillType: SkillType, target: UnitState): boolean {
  return skillType === 'command' && target.general.secondaryTroop === '象兵';
}

/** 过滤掉受指挥免疫（象兵）的目标：用于指挥战法的选目标阶段 */
function filterCommandTargets(targets: UnitState[], skillType: SkillType): UnitState[] {
  if (skillType !== 'command') return targets;
  return targets.filter((t) => !elephantImmuneToCommand(skillType, t));
}

function executeSkillOutputs(
  ctx: CombatContext,
  caster: UnitState,
  skill: Skill,
  targets: UnitState[],
  outputs?: SkillOutput[],
  /** 重复施加奖励防自递归（诸葛锦囊：追加结算 repeatBonus.output 时置 true） */
  skipRepeat = false,
  /**
   * 结算属性来源（监听类通例）：友军行动触发的战法（ally_act / ally_before_active），
   * 伤害按**触发者**的谋略/攻击/兵力与增减伤结算，而战报归属（unitId）仍是战法携带者。
   * 缺省 = caster（既有调用全部零回归）；after_first_active / afterActive 的触发者本就是携带者，无需传。
   * 注意：skipRepeat 占第 6 位，本参数为第 7 位——监听类调用点须写 `..., false, actor`。
   */
  statSource?: UnitState,
  /**
   * 未雨绸缪的改写口径（第 8 位，只有**最外层**发动/再发动会传）：
   * 本战法自己把伤害委派给子战法时（`chainSkillPickGroups` 河内世泽 / `chainSkills` 连环计），
   * 子战法那几段也要跟着 ×factor 并挂机制 161。`undefined` = 常规发动，既有行为零变化。
   * ⚠️ 本函数内部的递归调用**一律不传**（防重复缩放 / 重复执行战法链）。
   */
  rewrite?: RecastRewrite
): void {
  // 指挥免疫（象兵「野性」双向 / 藤甲突击「不受敌方指挥战法影响」）：指挥战法产生的任何效果都对它无效。
  // 注意：targets 允许为空数组（监听类战法自行选目标，如七步释嫌），故这里**不能**因空数组提前 return。
  // `immuneReported` 供本次结算内去重（入口 + 输出池重选 + 逐段伤害都会各判一次，战报只记一条）。
  const immuneReported = new Set<string>();
  targets = filterCommandImmuneTargets(ctx, caster, skill, targets, immuneReported);
  // 重复施加奖励（诸葛锦囊「若发动时目标已有诸葛锦囊效果，则额外恢复目标一定兵力」）：
  // 发动时逐目标判定——目标身上已带本战法施加的状态则追加结算 repeatBonus.output。
  // skipRepeat 防自递归；在入口处按「每次发动」结算一次，不随 output 段数重复。
  if (!skipRepeat && skill.repeatBonus && skill.repeatBonus.output.length > 0) {
    for (const t of targets) {
      if (!t.alive) continue;
      if (!t.statuses.some((st) => st.sourceSkillId === skill.id)) continue;
      executeSkillOutputs(ctx, caster, skill, [t], skill.repeatBonus.output, true);
    }
  }
  const list = outputs ?? skill.output;
  // 战法链（连环计）：仅最外层发动执行（nested 调用都带显式 outputs 且不传 rewrite，故不会递归触发）
  if (!outputs || rewrite) runChainSkills(ctx, caster, skill, targets, rewrite);
  // 随机战法组（河内世泽）：同样仅最外层执行
  if (!outputs || rewrite) runChainSkillPickGroups(ctx, caster, skill, rewrite);
  // 延迟到后续回合开始的 output（当阳桥 / 正始之变）：仅最外层登记
  if (!outputs) scheduleDelayedRoundOutputs(ctx, caster, skill);
  // 随机复制发动（奇门遁甲）：同样仅最外层执行；显式 outputs 传入被复制战法 → 其自身 chain/copy 不递归
  if (!outputs) runCopyRandomActive(ctx, caster, skill, targets);
  // 奇正之势：登记「攻击最高友军首次试图发动主动战法时」待发标记（仅最外层发动）
  if (!outputs) registerAllyActiveAttemptMark(ctx, caster, skill);
  /** 属性/兵力/增减伤的读取来源；缺省与施法者同体（旧口径） */
  const statU = statSource ?? caster;
  /** 上两段伤害输出的实际目标，供 onlyIfOverlapPrevious（怀德畏威重合混乱）取交集 */
  let prevDamageTargetIds: string[] = [];
  let lastDamageTargetIds: string[] = [];
  const rememberDamageTargets = (ids: string[]) => {
    prevDamageTargetIds = lastDamageTargetIds;
    lastDamageTargetIds = ids;
  };
  for (const out of list) {
    // 策略伤害的「多次发动」（千机谋变「对敌军单体发动 4~6 次策略攻击，每次攻击目标独立判定」）：
    // 物理伤害在下方主循环内自带 hitI 循环；策略伤害走**独立目标循环**、外层没有 repeats，
    // 故在此按次递归结算（skipRepeat=true 防自递归），每次按段级 targetMode 独立重选目标。
    if (out.kind === 'strategy_damage' && out.repeats != null) {
      const times = Array.isArray(out.repeats)
        ? ctx.rng.intInclusive(out.repeats[0], out.repeats[1])
        : out.repeats;
      const enemies = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
      const single = { ...out, repeats: undefined } as SkillOutput;
      for (let i = 0; i < times; i++) {
        const tgt = out.targetMode
          ? skillTargets(ctx, caster, rampageAwarePool(ctx, caster, enemies), skill.range, out.targetMode, (out as { groupCount?: number }).groupCount)
          : targets;
        if (tgt.length === 0) break;
        executeSkillOutputs(ctx, caster, skill, tgt, [single], true, statSource);
      }
      continue;
    }
    if (out.kind === 'physical_damage') {
      if (out.startRound != null && ctx.currentRound < out.startRound) continue;
      if (out.endRound != null && ctx.currentRound > out.endRound) continue;
    }
    if (out.kind === 'conditional') {
      // 典藏战法【追加】段：条件命中才把 outputs 当作本战法输出继续结算（同一 targets / statSource）。
      // skipRepeat=true：外层已按「每次发动」结算过 repeatBonus，内层不再重复。
      if (outputConditionMatches(ctx, caster, out.require, out.unless)) {
        executeSkillOutputs(ctx, caster, skill, targets, out.outputs, true, statSource);
      }
      continue;
    }
    if (out.kind === 'random_pick') {
      const picked = out.byTargetCount
        ? [out.options[targets.length >= 3 ? 1 : 0]]
        : ctx.rng.pickN(out.options, out.count);
      executeSkillOutputs(ctx, caster, skill, targets, picked.flat());
      continue;
    }
    if (out.kind === 'combo_tag') {
      // 子战法段（光武中兴）：按子战法自己的距离/目标数选池 → 结算其效果 → 计入本回合集合；
      // 集齐 `roundCombo.keys` 后结算奖励段并清空集合。
      let subTargets = targets;
      if (out.targetSide) {
        const foes = (caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam).filter((u) => u.alive);
        const friends = (caster.side === 'my' ? ctx.myTeam : ctx.enemyTeam).filter((u) => u.alive);
        const base = out.targetSide === 'enemy' ? foes : out.targetSide === 'ally' ? friends : [caster];
        subTargets = skillTargets(
          ctx,
          caster,
          base,
          skill.range,
          out.targetMode ?? 'random_single',
          out.groupCount
        );
      }
      // 子战法名标注：本段结算期间产生的伤害 / 状态事件统统打上 `subSkill`，
      // 战报才能区分落雷 / 落石 / 绝水遏敌（否则三者在战报里都显示成「光武中兴」）。
      const evStart = ctx.events.length;
      executeSkillOutputs(ctx, caster, skill, subTargets, out.outputs);
      if (out.label) {
        for (let i = evStart; i < ctx.events.length; i++) {
          const ev = ctx.events[i] as { type: string; skillId?: string; subSkill?: string; detail?: string };
          if (ev.subSkill) continue;
          if (ev.type === 'damage' && ev.skillId !== skill.id) continue;
          if (ev.type !== 'damage' && ev.type !== 'status_inflicted') continue;
          ev.subSkill = out.label;
          // 状态文案里把「光武中兴」换成「光武中兴·落石」，文本战报与网页战报同款可读
          if (ev.type === 'status_inflicted' && typeof ev.detail === 'string') {
            ev.detail = ev.detail.split(`【${skill.name}】`).join(`【${skill.name}·${out.label}】`);
          }
        }
      }
      const combo = skill.roundCombo;
      if (!combo || combo.keys.length === 0) continue;
      ctx.roundComboKeys ??= new Map();
      const comboKey = `${caster.general.id}:${skill.id}`;
      let state = ctx.roundComboKeys.get(comboKey);
      if (!state || state.round !== ctx.currentRound) {
        state = { round: ctx.currentRound, keys: new Set<string>() };
        ctx.roundComboKeys.set(comboKey, state);
      }
      state.keys.add(out.key);
      if (!combo.keys.every((k) => state.keys.has(k))) continue;
      // 集齐：结算奖励段（敌军全体士气降低），清空本回合集合以便下回合重新累计
      ctx.roundComboKeys.delete(comboKey);
      const foes = (caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam).filter((u) => u.alive);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success: true,
        rate: 100,
        baseRate: 100,
        morale: effectiveMorale(caster),
      });
      executeSkillOutputs(ctx, caster, skill, foes, combo.outputs, true);
      continue;
    }
    if (out.kind === 'chance_group') {
      const morale = effectiveMorale(caster);
      // 按造成伤害次数递增发动率（霸王渡江：40% + 3%/层，最多 5 层）
      const boostCfg = skill.chanceBoostPerDamage;
      const stacks = boostCfg
        ? Math.min(boostCfg.maxStacks, ctx.skillDamageCounters?.get(`${caster.general.id}:${skill.id}`) ?? 0)
        : 0;
      const baseChance = boostCfg ? out.chance + boostCfg.increment * stacks : out.chance;
      const rate = moraleTriggerRate(morale, Math.min(1, baseChance));
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(Math.min(1, baseChance) * 100),
        morale,
      });
      if (success) executeSkillOutputs(ctx, caster, skill, targets, out.outputs);
      continue;
    }
    // 独立发动率（被动/主动/追击/指挥；击势 65%、举抑臧否 60%、望风而降 50%、乘胜追击首次连锁 60%、
    // 指挥 roundStartRepeat chance）：士气修正后判定，失败则跳过该段
    // before_active 指挥（运筹决胜）已在 triggerBeforeActiveCommands 逐段判定，此处不再重复
    // recipient 代打改在每人上 roll，不走整段一次判定（先声夺人等非代打仍走此处）
    // 输出未显式给 chance 时，可退回战法级「随回合递增几率」（将门有将：30% 起、每回合 +10%、封顶 100%）
    const explicitChance = 'chance' in out && out.chance != null ? out.chance : null;
    // 段级「随回合递增/递减几率」覆盖（统军畏慎：两段各自 80%−10%/回合 与 30%+10%/回合）；
    // 缺省退回战法级 roundRampingChance（将门有将）。下限 0、上限 100%（递减段到 0 后恒不发动）。
    const segRamp = 'roundRampingChance' in out ? out.roundRampingChance : undefined;
    const rampCfg = segRamp ?? skill.roundRampingChance;
    const outChance =
      explicitChance ??
      (rampCfg ? Math.max(0, Math.min(1, rampCfg.base + rampCfg.increment * (ctx.currentRound - 1))) : null);
    if (
      (skill.type === 'passive' ||
        skill.type === 'active' ||
        skill.type === 'pursuit' ||
        (skill.type === 'command' && skill.roundTrigger !== 'before_active')) &&
      outChance != null &&
      !(out.kind === 'physical_damage' && out.attacker === 'recipient')
    ) {
      const morale = effectiveMorale(caster);
      const rate = moraleTriggerRate(morale, outChance);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(outChance * 100),
        morale,
      });
      if (!success) continue;
    }
    // 单输出目标池：target:'self' → 施法者；targetMode 覆盖 → 按战法距离重新选敌/友军目标
    const enemies = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
    const allies = caster.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
    const outTarget = out.kind === 'positional_physical_damage' || out.kind === 'morale_branch' || out.kind === 'detonate_sorcery_marks' || out.kind === 'grant_cover' || out.kind === 'mark_deal_punish' || out.kind === 'mark_position_snipe' || out.kind === 'schedule_strike' ? undefined : out.target;
    const outMode =
      out.kind === 'physical_damage' || out.kind === 'strategy_damage' ? out.targetMode : undefined;
    const outIgnoreRange =
      (out.kind === 'physical_damage' || out.kind === 'strategy_damage') && 'ignoreRange' in out && out.ignoreRange;
    const outExplicitRange =
      (out.kind === 'physical_damage' || out.kind === 'strategy_damage') && 'range' in out && out.range != null
        ? out.range
        : undefined;
    const outRange = outIgnoreRange ? Number.POSITIVE_INFINITY : (outExplicitRange ?? skill.range);
    // 属性吸取（黄天余音）/ 分流治疗（合流、三军之众、利兵谋胜）/ 段级阵营伤害（自擅江表：友军段 + 敌军段）：
    // inflict_status / heal / physical_damage / strategy_damage 可带 targetSide/targetMode 单输出目标池覆盖
    const isDamageOut = out.kind === 'physical_damage' || out.kind === 'strategy_damage';
    const outSide =
      out.kind === 'inflict_status' || out.kind === 'heal' || out.kind === 'mark_position_snipe' || isDamageOut
        ? out.targetSide
        : undefined;
    const outSideMode =
      out.kind === 'inflict_status' || out.kind === 'heal' || out.kind === 'mark_position_snipe'
        ? out.targetMode
        : undefined;
    // 伤害段的「段级阵营」用伤害段自己的 range/targetMode（outRange / outMode）
    const sideRange = isDamageOut ? outRange : skill.range;
    const sideMode = outSideMode ?? (isDamageOut ? outMode : undefined) ?? 'random_single';
    const allyPool =
      (out.kind === 'heal' || out.kind === 'inflict_status') && out.excludeSelf
        ? allies.filter((u) => u.general.id !== caster.general.id)
        : allies;
    // 性别预过滤（美人计「随机使敌军单体**男武将**…」/ 辞后定朝）：
    // 必须在**随机选人之前**剔除，否则会先随机到不符性别者、再被过滤掉而整段落空
    const genderPre =
      out.kind === 'inflict_status' && out.requireGender
        ? (u: UnitState) => u.general.gender === out.requireGender
        : undefined;
    const enemyPickPool = genderPre ? enemies.filter(genderPre) : enemies;
    const allyPickPool = genderPre ? allyPool.filter(genderPre) : allyPool;
    // 暴走：**任何**目标池（敌方段 / 友军段 / 默认段）都并入敌我全体（不含自己）——
    // 用户 2026-10-18 二次口径：治疗、增益、二类指挥一经暴走同样敌我不分。
    const rampageMixedPool = hasStatus(caster, 'rampage') ? mixedPool(ctx, caster) : undefined;
    const rampagePickPool =
      rampageMixedPool && genderPre ? rampageMixedPool.filter(genderPre) : rampageMixedPool;
    let pool =
      outTarget === 'self'
        ? [caster]
        : outSide === 'self'
          ? [caster]
          : outSide === 'enemy'
            ? skillTargets(
                ctx,
                caster,
                rampagePickPool ?? enemyPickPool,
                sideRange,
                sideMode,
                'groupCount' in out ? out.groupCount : undefined
              )
            : outSide === 'ally'
              ? skillTargets(
                  ctx,
                  caster,
                  rampagePickPool ?? allyPickPool,
                  sideRange,
                  sideMode,
                  'groupCount' in out ? out.groupCount : undefined
                )
              : outMode
                ? skillTargets(ctx, caster, rampageMixedPool ?? enemies, outRange, outMode, 'groupCount' in out ? out.groupCount : undefined)
                : targets;
    // 伤害段选敌覆盖（兼弱攻昧：有效距离内生效防御/谋略最低者；四世三公走代打路径自理）
    // 注：代打路径（attacker:'recipient'）稍后会把自己的池重置为战法目标，不受此处影响。
    if ((out.kind === 'physical_damage' || out.kind === 'strategy_damage') && out.targetPick) {
      pool = pickEnemyByDamageTargetPick(ctx, caster, enemies, outRange, out.targetPick);
    }
    // 站位定向伤害段（万军取首「对敌方大营」）：直接锁定该站位的存活敌军，不按 targetMode 重选
    if ((out.kind === 'physical_damage' || out.kind === 'strategy_damage') && out.positions && out.positions.length > 0) {
      pool = enemies.filter((u) => u.alive && out.positions!.includes(u.general.position));
    }
    // 指挥免疫：输出段若按 targetSide / targetMode 重选了目标池（绕过入口 targets 过滤），
    // 这里再统一剔一次 —— 象兵 / 藤甲突击都不吃任何指挥效果（伤害 / 状态 / 恢复 / 增益一视同仁）。
    pool = filterCommandImmuneTargets(ctx, caster, skill, pool, immuneReported);
    // 恢复段选人覆盖（知人待士「我军兵力最低单体恢复一定兵力」）：按**当前兵力**取最低的存活友军
    // （含施法者自身；与 inflict_status.targetPick 的池无关，直接锁定 1 人）
    if (out.kind === 'heal' && out.targetPick === 'lowest_troops_ally') {
      const alive = (rampagePickPool ?? allyPickPool).filter((u) => u.alive);
      pool = alive.length ? [alive.reduce((best, u) => (u.troops < best.troops ? u : best))] : [];
    }
    // 兵力阈值条件（段级 troopRatio）：不满足的目标从本段目标池剔除
    // （巧音唤蝶「兵力低于初始 50% 时恢复 82%」/ 持玺兴兵「兵力低于初始 50% 才恢复」）
    if ('troopRatio' in out && out.troopRatio) {
      const cond = out.troopRatio;
      pool = pool.filter((t) => troopRatioMatches(t, cond));
    }
    // 「谋略低于自身」的目标过滤（潜谋远计：对谋略低于自身的敌军全体）——按生效谋略逐目标比较
    if (out.kind === 'strategy_damage' && out.requireTargetStrategyBelowSelf) {
      const selfStrategy = effectiveStat(caster, 'strategy');
      pool = pool.filter((t) => effectiveStat(t, 'strategy') < selfStrategy);
    }
    // 性别过滤（辞后定朝：男性 / 女性武将各自一段）——无性别数据的单位不匹配任何一段
    if (out.kind === 'inflict_status' && out.requireGender) {
      pool = pool.filter((u) => u.general.gender === out.requireGender);
    }
    // 站位过滤（美人计：仅大营获得「造成的所有伤害提升 14%」）
    if (out.kind === 'inflict_status' && out.requirePositions) {
      pool = pool.filter((u) => out.requirePositions!.includes(u.general.position));
    }
    // 逐目标状态门槛（九变之利：控制分支 / 持续性伤害分支 / 否则分支）——
    // 三条段各自过滤同一批锁定目标，于是每个目标只会吃到与其当前状态相符的那一条
    if (out.kind === 'inflict_status' && out.requireTargetStatuses && out.requireTargetStatuses.length > 0) {
      const need = out.requireTargetStatuses;
      pool = pool.filter((u) => u.statuses.some((st) => need.includes(st.type)));
    }
    if (out.kind === 'inflict_status' && out.unlessTargetStatuses && out.unlessTargetStatuses.length > 0) {
      const ban = out.unlessTargetStatuses;
      pool = pool.filter((u) => !u.statuses.some((st) => ban.includes(st.type)));
    }
    // 阵营过滤（合纵连横「对非自身阵营的武将普通攻击后…使目标陷入围困」）：同阵营目标不结算本段。
    // 「自身」取**实际行动者**（监听类调用传 statSource = 触发者，缺省与 caster 同体）
    if (out.kind === 'inflict_status' && out.targetFactionNotSelf) {
      pool = pool.filter((u) => u.general.faction !== statU.general.faction);
    }
    // 怀德畏威：混乱只打「友军随机单体攻击 ∩ 自身群体策略」重合目标，不再按战法整体目标重选
    if (out.kind === 'inflict_status' && out.onlyIfOverlapPrevious) {
      const overlap = new Set(lastDamageTargetIds.filter((id) => prevDamageTargetIds.includes(id)));
      pool = ctx.myTeam.concat(ctx.enemyTeam).filter((u) => u.alive && overlap.has(u.general.id));
    }
    // 地公将军：整段开关——上一段伤害的命中目标中存在妖术（sorcery）/ 妖术诅咒（curse）才结算本段
    if (
      out.kind === 'inflict_status' &&
      out.requireAnyPrevDamageTargetStatus &&
      out.requireAnyPrevDamageTargetStatus.length > 0
    ) {
      const prevTargets = ctx.myTeam
        .concat(ctx.enemyTeam)
        .filter((u) => u.alive && lastDamageTargetIds.includes(u.general.id));
      const hit = prevTargets.some((u) =>
        u.statuses.some((st) => out.requireAnyPrevDamageTargetStatus!.includes(st.type))
      );
      if (!hit) continue;
    }
    // 状态段的目标选取覆盖（缚父临危 / 举抑臧否）：
    // ① 按武将名匹配「吕布」等；② 我军某属性最高单体（含施法者自身）；③ 敌军某属性最低单体（无视距离）
    // 定军山：受标者 = 我军攻击属性最高单体（含施法者自身）
    if (out.kind === 'mark_position_snipe' && out.targetPick === 'highest_attack_ally') {
      const best = highestStatAlly(allies, 'attack');
      pool = best ? [best] : [];
    }
    if (out.kind === 'inflict_status' && out.targetPick) {
      const pick = out.targetPick;
      if (pick === 'ally_named') {
        pool = allies.filter((u) => u.alive && u.general.name === out.targetPickName);
      } else if (pick === 'highest_attack_ally') {
        const best = highestStatAlly(allies, 'attack'); // 含施法者自身（「自身及友军攻击属性最高的单体」）
        pool = best ? [best] : [];
      } else if (pick === 'highest_troops_enemy') {
        // 始计「敌方兵力最多单体」：按**当前兵力**比较，无视距离
        const alive = enemies.filter((u) => u.alive);
        pool = alive.length ? [alive.reduce((best, u) => (u.troops > best.troops ? u : best))] : [];
      } else if (pick === 'lowest_troops_ally') {
        // 磐阵善守「我军兵力最低的武将」：按**当前兵力**比较，含施法者自身（heal 同款口径）
        const alive = allies.filter((u) => u.alive);
        pool = alive.length ? [alive.reduce((low, u) => (u.troops < low.troops ? u : low))] : [];
      } else if (pick === 'highest_morale_ally') {
        // 悬权而动「友军士气最高单体」：按**当前生效士气**比较，含施法者自身（仓库 ally 池口径，推定）
        const alive = allies.filter((u) => u.alive);
        pool = alive.length
          ? [alive.reduce((best, u) => (effectiveMorale(u) > effectiveMorale(best) ? u : best))]
          : [];
      } else {
        const [, mode, stat, side] = /^(highest|lowest)_(attack|defense|strategy)_(ally|enemy)$/.exec(pick) ?? [];
        if (mode && stat && side) {
          pool = pickStatUnit(
            (side === 'ally' ? allies : enemies).filter((u) => u.alive),
            stat as 'attack' | 'defense' | 'strategy',
            mode === 'highest' ? 'highest' : 'lowest'
          );
        }
      }
    }
    // 攻击距离外（雪奋短兵）：池 = 存活敌军中距离 > 施法者当前攻击距离者，覆盖本段其他选靶
    if (out.kind === 'inflict_status' && out.targetOutsideAttackRange) {
      const range = attackRangeOf(caster);
      pool = enemies.filter((e) => e.alive && distanceBetween(ctx, caster, e) > range);
    }
    // 三军夺帅 / 地公将军：本段状态打在**上一段伤害**的同一批命中目标上（不按本段 targetMode 重选）
    if (out.kind === 'inflict_status' && out.sameTargetsAsLastDamage) {
      pool = ctx.myTeam
        .concat(ctx.enemyTeam)
        .filter((u) => u.alive && lastDamageTargetIds.includes(u.general.id));
    }
    if (out.kind === 'inflict_status' && out.positions && out.positions.length > 0) {
      // 阵营池：缺省敌军（落首箭混乱打大营）；targetSide:'ally' 时改按友军站位筛（怀橘遗亲：大营 / 前锋中军）
      const sidePool =
        out.targetSide === 'ally'
          ? caster.side === 'my'
            ? ctx.myTeam
            : ctx.enemyTeam
          : out.targetSide === 'self'
            ? [caster]
            : caster.side === 'my'
              ? ctx.enemyTeam
              : ctx.myTeam;
      let positioned = sidePool.filter((u) => u.alive && out.positions!.includes(u.general.position));
      // 「除自己外」的池（怀橘遗亲：自身单列，友军单体不含自己）
      if (out.excludeSelf) positioned = positioned.filter((u) => u.general.id !== caster.general.id);
      // 站位筛选后仍须遵守本段目标模式：单体（含随机）只取 1 个
      // （怀橘遗亲「我军除大营外友军单体」= 随机 1 名前锋/中军）
      if ((out.targetMode === 'single' || out.targetMode === 'random_single') && positioned.length > 1) {
        const idx = out.targetMode === 'random_single' ? ctx.rng.int(positioned.length) : 0;
        pool = [positioned[idx]];
      } else {
        pool = positioned;
      }
    }
    // recipient 代打：忽略 targetMode 从敌军重建的池，用锁定/战法目标（友军）再滤兵种
    // （physical_damage：怀德畏威 / 四世三公；strategy_damage：守静却敌「使我军全体各造成一次策略伤害」）
    if (
      (out.kind === 'physical_damage' || out.kind === 'strategy_damage') &&
      out.attacker === 'recipient'
    ) {
      // 徽言龙凤「友军全体」不含施法者自身：代打池按段级 excludeSelf 过滤。
      pool = out.excludeSelf
        ? targets.filter((u) => u.general.id !== caster.general.id)
        : targets;
    }
    // 施法者站位条件（疮痍累身：仅「位于前锋及中军时」才援护友军全体）：
    // 与该段是否结算绑定，不满足则整段跳过（减伤段无此字段，故不受限）
    if (
      out.kind === 'inflict_status' &&
      out.casterPositions &&
      out.casterPositions.length > 0 &&
      !out.casterPositions.includes(caster.general.position)
    ) {
      continue;
    }
    if ('troopTypes' in out && out.troopTypes && out.troopTypes.length > 0) {
      // 按**有效兵系**过滤：二级兵种转换后取该二级兵种的兵系（蛮兵 → 步兵系；用户 2026-09-22）
      pool = pool.filter((u) => out.troopTypes!.includes(effectiveTroopLine(u.general)));
    }
    // 段级按阵营过滤锁定目标（率尔方雅）：不经重选池，直接取**本战法整体目标**中同侧/对侧/自身者，
    // 使「同一批敌我混合目标」按阵营分派不同段（先混合抽 3 个 → 友军段增伤+代打、敌军段随机控制）
    if ('lockedSide' in out && out.lockedSide) {
      const side = out.lockedSide;
      pool = pool.filter((u) => {
        if (!u.alive) return false;
        if (side === 'self') return u.general.id === caster.general.id;
        const sameSide = u.side === caster.side;
        return side === 'ally' ? sameSide : !sameSide;
      });
    }
    switch (out.kind) {
      case 'detonate_sorcery_marks': {
        // 破凰：引爆敌军全体身上由本战法施加的「受击触发妖术」剩余次数
        // （剩余 N 次 → 连打 N 次挂上时冻结的妖术伤害，随后移除该状态；无存量则空转）
        for (const foe of enemies) {
          if (!foe.alive) continue;
          const marks = foe.statuses.filter(
            (s): s is Extract<Status, { type: 'sorcery' }> =>
              s.type === 'sorcery' && s.onHurt === true && s.sourceSkillId === skill.id
          );
          if (marks.length === 0) continue;
          // 先移除标记再逐次结算（结算伤害走 applyDamage 不会再触发本标记）
          foe.statuses = foe.statuses.filter(
            (s) => !(s.type === 'sorcery' && s.onHurt === true && s.sourceSkillId === skill.id)
          );
          for (const mark of marks) {
            for (let k = 0; k < (mark.charges ?? 0); k++) {
              if (!foe.alive) break;
              dealDotDamage(ctx, foe, mark);
            }
          }
        }
        break;
      }
      case 'mark_position_snipe': {
        // 定军山：给本段目标池（我军攻击属性最高单体）注册「首次伤害 / 首次普攻 40% 选中敌军大营」标记
        ctx.positionSnipes ??= [];
        for (const t of pool) {
          if (!t.alive) continue;
          ctx.positionSnipes = ctx.positionSnipes.filter((s) => s.unitId !== t.general.id);
          ctx.positionSnipes.push({
            unitId: t.general.id,
            casterId: caster.general.id,
            skillId: skill.id,
            position: out.position,
            chance: out.snipeChance,
          });
        }
        break;
      }
      case 'physical_damage': {
        if (out.attacker === 'recipient') {
          const atkRange = out.range ?? skill.range;
          const selectedIds: string[] = [];
          // 代打者挑选：highest_attack = 只由我军攻击属性最高者出手（四世三公「额外…」段）
          const riders =
            out.attackerPick === 'highest_attack'
              ? (() => {
                  const alive = pool.filter((u) => u.alive);
                  if (alive.length === 0) return [] as UnitState[];
                  return [
                    alive.reduce((best, u) =>
                      effectiveStat(u, 'attack') > effectiveStat(best, 'attack') ? u : best
                    ),
                  ];
                })()
              : pool;
          for (const rider of riders) {
            if (!rider.alive) continue;
            if (out.chance != null) {
              const morale = effectiveMorale(caster);
              const rate = moraleTriggerRate(morale, out.chance);
              const success = ctx.rng.chance(rate);
              ctx.events.push({
                type: 'skill_trigger',
                unitId: caster.general.id,
                skillId: skill.id,
                skillName: skill.name,
                success,
                rate: Math.round(rate * 100),
                baseRate: Math.round(out.chance * 100),
                morale,
                targetId: rider.general.id,
              });
              if (!success) continue;
            }
            // 选敌覆盖：lowest_defense = 直接取存活敌军中防御最低者（无视距离；四世三公「对敌军防御最低单体」段）
            const foes =
              out.targetPick === 'lowest_defense'
                ? (() => {
                    const alive = enemies.filter((e) => e.alive);
                    if (alive.length === 0) return [] as UnitState[];
                    return [
                      alive.reduce((best, u) =>
                        effectiveStat(u, 'defense') < effectiveStat(best, 'defense') ? u : best
                      ),
                    ];
                  })()
                : skillTargets(ctx, rider, enemies, atkRange, resolveCombatTargetMode(out.targetMode, 'random_single'), out.groupCount);
            let riderAttacked = false;
            for (const raw of foes) {
              if (!raw.alive) continue;
              const t = redirectPhysicalHit(ctx, raw);
              if (!t.alive) continue;
              // 指挥免疫（象兵野性 / 藤甲突击）：代打段同为指挥战法效果，整段跳过
              if (isCommandImmuneTarget(ctx, t, skill.type, caster)) {
                reportCommandImmune(ctx, t, skill, immuneReported);
                continue;
              }
              riderAttacked = true;
              selectedIds.push(t.general.id);
              // 代打伤害按代打者属性孰高定轨（徽言龙凤「由攻击或谋略属性中较高的属性决定」）：
              // 生效攻击 > 生效谋略 → 攻击伤害（attackRate），否则策略伤害（strategyRate）
              const byHigher = out.recipientDamageByHigherStat;
              const useStrategy = byHigher
                ? effectiveStat(rider, 'strategy') >= effectiveStat(rider, 'attack')
                : false;
              const damageType: DamageType = useStrategy ? 'strategy' : 'physical';
              triggerStackBuff(ctx, rider, t, damageType);
              if (!out.ignoresEvasion && consumeEvasion(ctx, t, rider.general.id)) continue;
              const atk = effectiveStat(rider, 'attack');
              const def = useStrategy ? t.general.defense : physicalTargetDefense(rider, t);
              const hit: DamageHitContext = { damageSource: 'skill', damageType, skillType: skill.type, skillId: skill.id };
              const { causedMult, takenMult } = damageBoosts(ctx, rider, t, hit);
              // 受击减伤（健卒不殆 / 分险 thisHitReduce）：并进同一求和池（加算），不另开乘区
              const pre = triggerBeforeDamageHooks(ctx, t, rider, hit);
              if (pre.evasionBlocked) continue;
              const counterReduce = out.ignoresTroopCounter ? 0 : troopCounterReduceOf(rider, t);
              const reduce = sumReduce(ctx, t, hit, rider) + counterReduce + pre.reduce;
              const rate = byHigher
                ? useStrategy
                  ? byHigher.strategyGrowthRate !== undefined
                    ? roundRate(
                        scaledValue(byHigher.strategyRate, byHigher.strategyGrowthRate, effectiveStat(rider, 'strategy'))
                      )
                    : byHigher.strategyRate
                  : byHigher.attackRate
                : Array.isArray(out.rate)
                  ? ctx.rng.intInclusive(out.rate[0], out.rate[1])
                  : out.rate;
              const { damage, breakdown } = calcDamage(
                {
                  damageType,
                  rate,
                  attackerAttack: atk,
                  attackerStrategy: effectiveStat(rider, 'strategy'),
                  attackerTroops: rider.troops,
                  targetDefense: def,
                  targetStrategy: t.general.strategy,
                  mult: buffMult(causedMult, takenMult, reduce),
                },
                ctx.rng
              );
              const capped = applyTroopCap(damage, t.troops);
              const rideMods = collectDamageModifiers(ctx, rider, t, true, hit, { ignoresTroopCounter: out.ignoresTroopCounter });
              ctx.events.push({
                type: 'damage',
                sourceId: rider.general.id,
                targetId: t.general.id,
                skillId: skill.id,
                skillName: skill.name,
                damageType,
                damage: capped,
                breakdown,
                modifiers: rideMods,
              });
              applyDamage(ctx, t, capped, rider, damageType, 'skill', rideMods, hit);
            }
            if (riderAttacked) consumeAttackCharges(ctx, rider, { damageSource: 'skill', damageType: 'physical', skillType: skill.type });
          }
          rememberDamageTargets(selectedIds);
          executeDamageChain(ctx, caster, skill, targets, out);
          break;
        }
        const allyPick =
          out.attacker === 'highest_attack_ally' && out.attackerExcludeSelf
            ? allies.filter((a) => a.general.id !== caster.general.id)
            : allies;
        const source =
          out.attacker === 'lowest_strategy_ally'
            ? lowestStrategyAlly(allies, caster)
            : out.attacker === 'highest_attack_ally'
              ? highestStatAlly(allyPick, 'attack')
              : caster;
        if (!source) {
          rememberDamageTargets([]);
          break;
        }
        let attacked = false;
        const selectedIds: string[] = [];
        // 天子诏令：主动战法本回合首次伤害强制选中点名目标（无视距离）；代打段（recipient）在上面分支内
        // 单独结算并 break，故此处只需判战法类型（不会消耗代打者的首击判定）
        if (skill.type === 'active') {
          const decreeT = decreeForceTarget(ctx, caster);
          const snipeT = consumePositionSnipe(ctx, caster, 'damage');
          const forcedT = decreeT ?? snipeT;
          if (forcedT) pool = [forcedT];
        }
        const times = Array.isArray(out.repeats)
          ? ctx.rng.intInclusive(out.repeats[0], out.repeats[1])
          : (out.repeats ?? 1);
        for (let hitI = 0; hitI < times; hitI++) {
          const hitPool =
            hitI === 0
              ? pool
              : out.targetMode
                ? skillTargets(
                    ctx,
                    caster,
                    enemies,
                    out.ignoreRange ? Number.POSITIVE_INFINITY : skill.range,
                    out.targetMode,
                    out.groupCount
                  )
                : pool;
          for (const raw of hitPool) {
            if (!raw.alive) continue;
            const t = redirectPhysicalHit(ctx, raw);
            if (!t.alive) continue;
            // 指挥免疫（象兵野性 / 藤甲突击）：指挥战法伤害段对其整段跳过
            if (isCommandImmuneTarget(ctx, t, skill.type, caster)) {
              reportCommandImmune(ctx, t, skill, immuneReported);
              continue;
            }
            attacked = true;
            selectedIds.push(t.general.id);
            // 常驻伤害前叠层（持节镇西）：伤害源叠攻击、受击者叠防御
            triggerStackBuff(ctx, source, t, 'physical');
            // 规避：默认免疫一次伤害；ignoresEvasion 时无视；ignoresEvasionFirstRepeat 仅第 1 次无视（华雄）
            const ignoreEv =
              out.ignoresEvasion === true || (out.ignoresEvasionFirstRepeat === true && hitI === 0);
            if (!ignoreEv && consumeEvasion(ctx, t, source.general.id)) continue;
            const atk = effectiveStat(source, 'attack');
            const def = physicalTargetDefense(source, t, out.ignoresDefense === true);
            const hit: DamageHitContext = {
              damageSource: 'skill',
              damageType: 'physical',
              skillType: skill.type,
              skillId: skill.id,
              ...(out.asAttack ? { attack: true as const } : {}),
            };
            const { causedMult, takenMult } = damageBoosts(ctx, source, t, hit);
            // 受击减伤（健卒不殆 / 分险 thisHitReduce）：并进同一求和池（加算），不另开乘区
            const pre = triggerBeforeDamageHooks(ctx, t, source, hit);
            if (pre.evasionBlocked) continue;
            const counterReduce = out.ignoresTroopCounter ? 0 : troopCounterReduceOf(source, t);
            const reduce = sumReduce(ctx, t, hit, source) + counterReduce + pre.reduce;
            // 每次发动后伤害率递增（及锋而试）：加在输出段 rate 上（不封顶、整场累计）
            // 每次 repeats 逐次递增伤害率（银龙孤胆）：第 i 次（i 从 0 起）额外 +i×ratePerRepeat 个百分点
            // 自身兵力比例替换伤害率（亡命一搏）：低于初始 25% → 460%
            const baseRate =
              out.rateBySelfTroopRatio && troopRatioMatches(source, out.rateBySelfTroopRatio.cond)
                ? out.rateBySelfTroopRatio.rate
                : out.rate;
            const rate =
              (Array.isArray(baseRate) ? ctx.rng.intInclusive(baseRate[0], baseRate[1]) : baseRate) +
              damageRatePerCastBonus(ctx, caster, skill, 'ratePerCast' in out ? out.ratePerCast : undefined) +
              hitI * (out.ratePerRepeat ?? 0);
            const { damage, breakdown } = calcDamage(
              {
                damageType: 'physical',
                rate,
                attackerAttack: atk,
                attackerStrategy: source.general.strategy,
                attackerTroops: source.troops,
                targetDefense: def,
                targetStrategy: t.general.strategy,
                mult: buffMult(causedMult, takenMult, reduce),
              },
              ctx.rng
            );
            const capped = applyTroopCap(damage, t.troops);
            const physMods = collectDamageModifiers(ctx, source, t, true, hit, { ignoresTroopCounter: out.ignoresTroopCounter });
            ctx.events.push({
              type: 'damage',
              sourceId: source.general.id,
              // 借谋略最低友军攻击（怀德畏威）：杀伤统计归属施法者
              creditToId: source.general.id === caster.general.id ? undefined : caster.general.id,
              targetId: t.general.id,
              skillId: skill.id,
              skillName: skill.name,
              damageType: 'physical',
              damage: capped,
              breakdown,
              modifiers: physMods,
            });
            applyDamage(ctx, t, capped, source, 'physical', 'skill', physMods, hit);
            // 按造成伤害次数递增发动率（霸王渡江）：本战法每造成 1 次伤害计 1 层（上限 maxStacks）
            if (skill.chanceBoostPerDamage && capped > 0) {
              ctx.skillDamageCounters ??= new Map();
              const key = `${source.general.id}:${skill.id}`;
              const used = ctx.skillDamageCounters.get(key) ?? 0;
              if (used < skill.chanceBoostPerDamage.maxStacks) {
                ctx.skillDamageCounters.set(key, used + 1);
              }
            }
            // 首次攻击标记（辕门射戟）：对本次攻击目标施加「造成攻击伤害降低」debuff（damage_boost caused 负值，
            // buffMult 10% 伤害下限 → 强制目标造成伤害降为 min 10%），持续 duration 回合；第二次攻击独立选目标不受影响
            if (out.markCausedReduce && t.alive) {
              inflictStatus(
                ctx,
                t,
                {
                  type: 'damage_boost',
                  // 远端 PR #1：辕门射戟的减伤只作用于物理伤害
                  damageType: 'physical',
                  rate: out.markCausedReduce.rate,
                  duration: out.markCausedReduce.duration,
                  direction: 'caused',
                  // 包内 532「攻击伤害降低」：官方「进行攻击的伤害」→ 与闪击同口径，只压攻击类伤害
                  ...(out.markCausedReduce.attackOnly ? { attackOnly: true as const } : {}),
                },
                skill.type,
                skill.id,
                caster.general.id
              );
            }
            // 受击增伤标记（银龙冲阵：首次攻击的目标受到伤害提高）：
            // 受施法者攻击属性缩放（20% 基础，每点攻击 +0.1%），持续至战斗结束，最多叠加 3 层
            if (out.markTakenBoost && t.alive) {
              const scaled = roundRate(
                scaledValue(out.markTakenBoost.rate, out.markTakenBoost.growthRate, effectiveStat(caster, 'attack'))
              );
              const layerRate = scaled / 100;
              const existing = t.statuses.find(
                (s): s is Extract<Status, { type: 'damage_boost' }> =>
                  s.type === 'damage_boost' && s.direction === 'taken' && s.sourceSkillId === skill.id
              );
              if (existing && (existing.stacks ?? 1) >= out.markTakenBoost.maxStacks) {
                // 已达叠加上限：不再施加
              } else {
                inflictStatus(
                  ctx,
                  t,
                  { type: 'damage_boost', rate: layerRate, duration: out.markTakenBoost.duration, direction: 'taken', stacks: 1 },
                  skill.type,
                  skill.id,
                  caster.general.id
                );
              }
            }
          }
        }
        rememberDamageTargets(selectedIds);
        if (attacked) consumeAttackCharges(ctx, source, { damageSource: 'skill', damageType: 'physical', skillType: skill.type, attack: out.asAttack });
        // 西陵克晋：代打者结算后按自身当前兵力恢复（每次发动一段恢复一次，不随目标数叠加）
        if (attacked && out.healSource) healDamageSource(ctx, skill, caster, source, out.healSource.rate);
        executeDamageChain(ctx, caster, skill, targets, out);
        break;
      }
      case 'strategy_damage': {
        const selectedIds: string[] = [];
        // 天子诏令：主动战法本回合首次伤害强制选中点名目标（无视距离）
        if (skill.type === 'active' && out.attacker !== 'recipient') {
          const decreeT = decreeForceTarget(ctx, caster);
          const snipeT = consumePositionSnipe(ctx, caster, 'damage');
          const forcedT = decreeT ?? snipeT;
          if (forcedT) pool = [forcedT];
        }
        // 代打者（西陵克晋）：我军当前谋略属性最高者出手；缺省 = statU（既有口径零回归）
        const stratRider =
          out.attacker === 'highest_strategy_ally' ? highestStatAlly(allies, 'strategy') : undefined;
        if (out.attacker === 'highest_strategy_ally' && !stratRider) {
          rememberDamageTargets([]);
          break;
        }
        // recipient 代打（守静却敌「使我军全体对随机敌军单体造成一次策略伤害」）：池 = 本战法锁定友军，
        // 每名友军各按**自身**属性/增减伤出手一次、目标逐人独立重选（不耗行动、不受混乱）。
        const riders: Array<UnitState | undefined> =
          out.attacker === 'recipient' ? pool.filter((u) => u.alive) : [stratRider];
        if (out.attacker === 'recipient' && riders.length === 0) {
          rememberDamageTargets([]);
          break;
        }
        for (const rider of riders) {
          const stratSrc = rider ?? statU;
          const stratActor = rider ?? caster;
          // recipient：逐人按自身距离重选敌军单体（覆盖外层池）；其余路径沿用外层池
          const foePool =
            rider && out.targetMode
              ? skillTargets(
                  ctx,
                  rider,
                  enemies,
                  outRange,
                  resolveCombatTargetMode(out.targetMode, 'random_single'),
                  out.groupCount
                )
              : pool;
          let attemptedStrategy = false;
          for (const t of foePool) {
            if (!t.alive) continue;
            // 指挥免疫（象兵野性 / 藤甲突击）：指挥战法的伤害段对该目标整段跳过
            if (isCommandImmuneTarget(ctx, t, skill.type, caster)) {
              reportCommandImmune(ctx, t, skill, immuneReported);
              continue;
            }
            if (out.requireStatuses?.length && !out.requireStatuses.some((st) => hasStatus(t, st))) continue;
            attemptedStrategy = true;
            selectedIds.push(t.general.id);
            // 常驻伤害前叠层（持节镇西）：施法者叠谋略、受击者叠防御
            triggerStackBuff(ctx, stratSrc, t, 'strategy');
            // 规避：默认免疫一次伤害；ignoresEvasion 时无视
            if (!out.ignoresEvasion && consumeEvasion(ctx, t, stratSrc.general.id)) continue;
            // 叠层后再读生效谋略（与攻击伤害先叠攻击再读 effectiveStat 对齐；
            // 群体逐目标叠层，每段伤害吃到截至本目标的全部层）
            const effStrategy = effectiveStat(stratSrc, 'strategy');
            // 每次发动后伤害率递增（及锋而试）：先加算再走受谋略缩放
            let rate = out.rate + damageRatePerCastBonus(ctx, caster, skill, 'ratePerCast' in out ? out.ratePerCast : undefined);
            if (out.strategyScaled && out.growthRate !== undefined) {
              rate = roundRate(scaledValue(rate, out.growthRate, effStrategy));
            }
            // 策略伤害浮动（敛微穷极）：率 × 本回合档位区间内均匀随机系数（6 档表，见 skill 数据注释）
            const fluxHit = strategyFluxHit(ctx, stratSrc);
            if (fluxHit) rate = rate * (fluxHit.factor / 100);
            const hit: DamageHitContext = {
              damageSource: 'skill',
              damageType: 'strategy',
              skillType: skill.type,
              skillId: skill.id,
              // 火积「立即受到燃烧伤害」：按燃烧公式结算，并以 dotType 参与「受到燃烧伤害提升」等过滤
              ...(out.dotFormula ? { dotType: 'burning' as DotType } : {}),
            };
            const { causedMult, takenMult } = damageBoosts(ctx, stratSrc, t, hit);
            // 受击减伤（健卒不殆 / 分险 thisHitReduce）：并进同一求和池（加算），不另开乘区
            const pre = triggerBeforeDamageHooks(ctx, t, stratSrc, hit);
            if (pre.evasionBlocked) continue;
            const reduce = sumReduce(ctx, t, hit, stratSrc) + troopCounterReduceOf(stratSrc, t) + pre.reduce;
            // 无视敌方属性（机制 161）：未雨绸缪「该战法造成的伤害无视目标 30% 的谋略属性（受谋略属性影响）」
            const ignoreRaw = 'ignoreStrategyPct' in out ? out.ignoreStrategyPct : undefined;
            const ignoreGrow = 'ignoreStrategyGrowthRate' in out ? out.ignoreStrategyGrowthRate : undefined;
            const ignorePct =
              ignoreRaw != null
                ? (ignoreGrow != null
                    ? roundRate(scaledValue(ignoreRaw, ignoreGrow, effStrategy)) / 100
                    : ignoreRaw / 100)
                : 0;
            const { damage, breakdown } = calcDamage(
              {
                damageType: 'strategy',
                rate,
                attackerAttack: stratSrc.general.attack,
                attackerStrategy: effStrategy,
                attackerTroops: stratSrc.troops,
                targetDefense: t.general.defense,
                targetStrategy: strategyTargetStrategy(stratSrc, t) * (1 - ignorePct),
                mult: buffMult(causedMult, takenMult, reduce),
                isDot: out.dotFormula === true,
              },
              ctx.rng
            );
            const capped = applyTroopCap(damage, t.troops);
            const stratMods = collectDamageModifiers(ctx, stratSrc, t, true, hit);
            ctx.events.push({
              type: 'damage',
              sourceId: stratActor.general.id,
              // 代打（西陵克晋 / 守静却敌）：杀伤统计归属施法者
              creditToId: stratActor.general.id === caster.general.id ? undefined : caster.general.id,
              targetId: t.general.id,
              skillId: skill.id,
              skillName: skill.name,
              damageType: 'strategy',
              damage: capped,
              breakdown,
              modifiers: stratMods,
              // 本次实际生效伤害率（%）：战报详情用它显示「伤害率 X%」，可核对浮动是否生效
              damageRate: round1(rate),
              ...(fluxHit ? { rateFlux: fluxHit } : {}),
              // 机制 161「无视敌方属性」（未雨绸缪再次发动）：战报要能看见「无视目标 X% 谋略属性」
              ...(ignorePct > 0
                ? { ignoreStrategy: { pct: Math.round(ignorePct * 100), skillId: 'weiyu_choumou', skillName: '未雨绸缪' } }
                : {}),
            });
            applyDamage(ctx, t, capped, stratActor, 'strategy', 'skill', stratMods, hit);
            // 其徐如林：本侧施加的策略伤害生效后，对目标同侧相邻敌军额外造成一次策略伤害（原伤害率 × 比例）
            // 代打段（recipient / highest_strategy_ally）由**实际出手的那名友军**口径结算
            // （否则溅射会错用施法者的兵力/谋略/增减伤；非代打路径仍传 caster，零回归）
            if (capped > 0) triggerStrategyAdjacentBonus(ctx, out.attacker ? stratActor : caster, t, rate);
          }
          // 最后一名目标被击败时也要消耗本次攻击，避免下一次物理攻击再次减伤。
          if (attemptedStrategy) consumeAttackCharges(ctx, stratActor, { damageSource: 'skill', damageType: 'strategy', skillType: skill.type });
        }
        rememberDamageTargets(selectedIds);
        // 西陵克晋：代打者结算后按自身当前兵力恢复（每次发动一段恢复一次，不随目标数叠加）
        if (selectedIds.length > 0 && out.healSource) {
          healDamageSource(ctx, skill, caster, riders[0] ?? caster, out.healSource.rate);
        }
        executeDamageChain(ctx, caster, skill, targets, out);
        break;
      }
      case 'heal': {
        let rate = out.rate;
        if (out.strategyScaled) {
          const scaled = scaledValue(out.rate, out.growthRate, caster.general.strategy);
          rate = roundRate(scaled);
        } else if (out.defenseScaled) {
          // 胜敌益强「恢复率受防御属性影响」
          rate = roundRate(scaledValue(out.rate, out.growthRate, effectiveStat(caster, 'defense')));
        }
        for (const t of pool) {
          if (!t.alive) continue;
          // 围困：无法回复兵力
          if (hasStatus(t, 'siege')) {
            ctx.events.push({
              type: 'siege_blocked',
              unitId: t.general.id,
              skillId: skill.id,
            });
            continue;
          }
          // 恢复值 = floor(round(300×施法者兵力/(3500+施法者兵力)) × 恢复率/100 × (1+恢复提高))（十面埋伏《率土秘卷一》公式）
          // 施法者兵力 = 主动恢复结算时的当前兵力；恢复提高效果（博浪抖擞/锻造仁心）未建模按 1
          const amount = calcHealAmount(caster.troops, rate);
          const before = t.troops;
          // 伤兵机制：恢复只能从伤兵池扣除（死亡兵力不可恢复）
          const healed = recoverTroops(ctx, t, amount, caster);
          if (healed > 0) {
            ctx.events.push({
              type: 'heal',
              sourceId: caster.general.id,
              targetId: t.general.id,
              skillId: skill.id,
              skillName: skill.name,
              amount: healed,
              before,
              after: t.troops,
            });
          }
          // 恢复的同时对**同一目标**追加状态（知人待士「并使其受到所有伤害减少 15%」）：
          // 在本目标恢复结算之后按同一 `t` 施加，不重选池（不受恢复改变兵力排序影响）。
          if (out.attachStatus) {
            inflictStatus(ctx, t, out.attachStatus, skill.type, skill.id, caster.general.id);
          }
          // 「每当本战法造成恢复效果时」额外触发（光武中兴：30% + 0.1%/点谋略 → 额外随机发动 1 个子战法）。
          // 只在**实际恢复 > 0** 时判定；几率按施法者谋略缩放后走士气修正。
          if (out.onHealCast && healed > 0) {
            const cfg = out.onHealCast;
            const base =
              cfg.growthRate != null
                ? cfg.chance + cfg.growthRate * Math.max(0, caster.general.strategy - 80)
                : cfg.chance;
            const clipped = Math.min(1, Math.max(0, base));
            const morale = effectiveMorale(caster);
            const castRate = moraleTriggerRate(morale, clipped);
            const cast = ctx.rng.chance(castRate);
            ctx.events.push({
              type: 'skill_trigger',
              unitId: caster.general.id,
              targetId: t.general.id,
              skillId: skill.id,
              skillName: skill.name,
              success: cast,
              rate: Math.round(castRate * 100),
              baseRate: Math.round(clipped * 100),
              morale,
            });
            if (cast) executeSkillOutputs(ctx, caster, skill, targets, cfg.outputs, true);
          }
        }
        break;
      }
      case 'grant_first_aid': {
        // 持续型急救（皇裔流离/金匮要略）：友军受击时按几率触发恢复。
        // 恢复率受施法者谋略缩放（roundRate(scaledValue(...))）；触发率战法级共享计数（每 every 次 +increment）；
        // 恢复值按施法者「挂上时兵力」冻结（十面埋伏：状态类恢复的变量取自状态被施加那一刻）
        const healRate = roundRate(scaledValue(out.healRate, out.healGrowthRate, effectiveStat(caster, 'strategy')));
        const every = out.triggerUp?.every ?? 0;
        const increment = out.triggerUp?.increment ?? 0;
        // 战法级计数器：全队共享触发率与总生效次数（懒初始化）
        ctx.firstAidCounters ??= [];
        let counter = ctx.firstAidCounters.find((c) => c.skillId === skill.id && c.casterId === caster.general.id);
        if (!counter) {
          counter = { skillId: skill.id, casterId: caster.general.id, rate: out.rate, triggerCount: 0 };
          ctx.firstAidCounters.push(counter);
        }
        for (const t of pool) {
          if (!t.alive) continue;
          inflictStatus(
            ctx,
            t,
            {
              type: 'first_aid',
              healRate,
              healGrowthRate: out.healGrowthRate,
              triggerUpEvery: every,
              triggerUpIncrement: increment,
              duration: out.duration,
              healTroops: caster.troops, // 施法者挂上时兵力（恢复值计算用，冻结）
            },
            skill.type,
            skill.id,
            caster.general.id
          );
        }
        break;
      }
      case 'inflict_status': {
        // 控制效果 +1 目标（鸾凤和鸣）：携带者本段实际打出控制（混乱/犹豫/暴走/怯战）后，
        // 额外对 1 个敌军目标生效；只在「额外目标真被新挂上该控制」时消耗标记
        // （未打出控制 / 没有额外目标 / 额外目标本就处于该控制 → 标记保留到下一次控制）
        const controlSpread = getStatus(caster, 'control_spread');
        let spreadCreate: CreateStatus | undefined;
        const hitIds: string[] = [];
        for (const t of pool) {
          if (!t.alive) continue;
          hitIds.push(t.general.id);
          // 状态数组：缺省每个目标随机 1 个（奇佐鬼谋）；applyAll 则全部施加（黄天余音四维）
          const creates: CreateStatus[] = Array.isArray(out.status)
            ? (out.applyAll ? out.status : [out.status[ctx.rng.int(out.status.length)]])
            : [out.status];
          // 按目标「攻击 vs 谋略」孰高二选一（统军畏慎）：逐目标用**生效属性**比较
          if (out.byHigherStatStatus) {
            const cfg2 = out.byHigherStatStatus;
            const useAttack = effectiveStat(t, 'attack') > effectiveStat(t, 'strategy');
            creates.length = 0;
            creates.push(useAttack ? cfg2.attack : cfg2.strategy);
          }
          for (const create of creates) {
          if (!t.alive) break;
          if (controlSpread && !spreadCreate && CONTROL_STATUS_TYPES.includes(create.type)) spreadCreate = create;
          // DoT/诅咒/引燃 类型：预缩放 rate + 冻结 caster 属性（动摇冻结攻击，其余冻结谋略）
          if (create.type === 'sorcery' || create.type === 'burning' || create.type === 'panic' || create.type === 'unrest' || create.type === 'curse' || create.type === 'ignite') {
            const effStrategy = effectiveStat(caster, 'strategy');
            const effAttack = effectiveStat(caster, 'attack');
            // 引爆判定（烈火焚舟 / 汜水关）：目标已存在「本战法」施加的同类 DoT →
            // 立即结算剩余 DoT 伤害（剩余回合数 × 每次伤害）并移除该 DoT，
            // 再对目标及其相邻单位施加更高倍率、更短持续的同类 DoT（其他战法的 DoT 不引爆）
            if (out.detonate) {
              const existing = t.statuses.find(
                (s): s is Extract<Status, { type: 'sorcery' | 'burning' | 'panic' | 'unrest' }> =>
                  s.type === create.type && s.sourceSkillId === skill.id
              );
              if (existing) {
                // 剩余回合数 × 每次伤害：2 回合燃烧 → 结算 2 次、1 回合 → 结算 1 次
                const ticks = existing.remaining;
                for (let k = 0; k < ticks; k++) {
                  dealDotDamage(ctx, t, existing);
                  if (!t.alive) break;
                }
                t.statuses = t.statuses.filter((s) => s !== existing);
                // 引爆后：目标及其相邻单位陷入更高倍率、短持续同类 DoT（烈火焚舟：270% 持续 1 回合）
                const newRate = create.type === 'unrest'
                  ? out.detonate.rate
                  : roundRate(scaledValue(out.detonate.rate, out.detonate.growthRate ?? create.growthRate ?? 0, effStrategy));
                const burnCreate = {
                  ...create,
                  rate: newRate,
                  duration: out.detonate.duration,
                  ...(create.type === 'unrest' ? { sourceAttack: effAttack } : { sourceStrategy: effStrategy }),
                } as unknown as CreateStatus;
                if (t.alive) {
                  inflictStatus(ctx, t, burnCreate, skill.type, skill.id, caster.general.id);
                }
                if (out.detonate.adjacent) {
                  const team = t.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
                  for (const adj of adjacentUnits(t, team)) {
                    if (!adj.alive) continue;
                    inflictStatus(ctx, adj, burnCreate, skill.type, skill.id, caster.general.id);
                  }
                }
                // 引爆同时降士气（官方 200251：「并使其和相邻的敌军士气降低 10.0」）：
                // 范围 = 目标 + 同上相邻单位；官方未写可叠加 → 同源重复引爆按仓库口径刷新
                if (out.detonate.moraleDrop) {
                  const moraleCreate: CreateStatus = { type: 'morale_boost', amount: -out.detonate.moraleDrop, duration: 999 };
                  const moraleHit: UnitState[] = t.alive ? [t] : [];
                  if (out.detonate.adjacent) {
                    const team = t.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
                    for (const adj of adjacentUnits(t, team)) if (adj.alive) moraleHit.push(adj);
                  }
                  for (const u of moraleHit) {
                    inflictStatus(ctx, u, moraleCreate, skill.type, skill.id, caster.general.id);
                  }
                }
                continue;
              }
            }
            // 普通 DoT 施加：预缩放 rate + 冻结施法者属性（动摇：攻击；其余：谋略）
            const scaled = create.type === 'unrest'
              ? create.rate
              : roundRate(scaledValue(create.rate, create.growthRate, effStrategy));
            // casterId：DoT 伤害统计归属施法者
            inflictStatus(ctx, t, {
              ...create,
              rate: scaled,
              ...(create.type === 'unrest' ? { sourceAttack: effAttack } : { sourceStrategy: effStrategy }),
            } as unknown as CreateStatus, skill.type, skill.id, caster.general.id);
          } else if (create.type === 'taunt') {
            // 挑衅：强制目标普攻施法者，targetId 填施法者 id
            inflictStatus(ctx, t, { ...create, targetId: caster.general.id }, skill.type, skill.id);
          } else if (create.type === 'damage_reduce' && create.strategyScaled && create.growthRate !== undefined) {
            // 减伤受谋略影响（金匮要略 20.4% 成长 0.13/点）：百分比按 1% 粒度八舍九入后转小数
            const scaled = roundRate(scaledValue(create.rate * 100, create.growthRate, effectiveStat(caster, 'strategy'))) / 100;
            inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
          } else if (create.type === 'damage_reduce' && create.defenseScaled && create.growthRate !== undefined) {
            /** 减伤受防御影响（蛮王御众 30%，成长率未确认 → 缺省走下方 else 用基值）：公式同受谋略，属性换生效防御 */
            const scaled = roundRate(scaledValue(create.rate * 100, create.growthRate, effectiveStat(caster, 'defense'))) / 100;
            inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
          } else if (create.type === 'avoid_charge' && create.strategyScaled && create.growthRate !== undefined) {
            /**
             * 避锐每层减伤受谋略影响（疲兵沮意）：施加时按施法者谋略缩放并冻结（同 damage_reduce 写法）。
             * 攻击档 / 策略档分别缩放（客户端是两个独立机制位：受攻击伤害降低 / 受策略攻击伤害降低）
             */
            const scaled = roundRate(scaledValue(create.perStackRate * 100, create.growthRate, effectiveStat(caster, 'strategy'))) / 100;
            const scaledStrategy =
              create.perStackRateStrategy !== undefined
                ? roundRate(scaledValue(create.perStackRateStrategy * 100, create.growthRate, effectiveStat(caster, 'strategy'))) / 100
                : scaled;
            inflictStatus(ctx, t, { ...create, perStackRate: scaled, perStackRateStrategy: scaledStrategy }, skill.type, skill.id, caster.general.id);
          } else if (create.type === 'heal_boost' && create.strategyScaled && create.growthRate !== undefined) {
            /** 恢复提高受谋略影响（守静却敌）：百分比按 1% 粒度八舍九入后转小数（同 damage_reduce 写法） */
            const scaled = roundRate(scaledValue(create.rate * 100, create.growthRate, effectiveStat(caster, 'strategy'))) / 100;
            inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
          } else if (create.type === 'heal_boost' && create.defenseScaled && create.growthRate !== undefined) {
            /** 恢复提高受防御影响（勇挚刚毅 5%，成长率未确认 → 缺省走下方 else 用基值）：公式同受谋略，属性换生效防御 */
            const scaled = roundRate(scaledValue(create.rate * 100, create.growthRate, effectiveStat(caster, 'defense'))) / 100;
            inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
          } else if (create.type === 'damage_boost' && create.strategyScaled && create.growthRate !== undefined) {
            // 增减伤受谋略影响（密谋定蜀 +5% / 母仪浮梦 -40%，成长 0.15/点）：
            // 按绝对值缩放再恢复符号，使负向减伤随谋略增强（-40% 谋略 180 → -55%）
            const sign = Math.sign(create.rate) || 1;
            const scaled =
              (roundRate(scaledValue(Math.abs(create.rate) * 100, create.growthRate, effectiveStat(caster, 'strategy'))) /
                100) *
              sign;
            inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
          } else if ((create.type === 'damage_boost' || create.type === 'damage_reduce') && create.defenseScaled && create.growthRate !== undefined) {
            /** 增减伤/减伤受防御影响（当敌制决 +8% / 一夫当关 −50%）：公式同受谋略，属性换生效防御 */
            const sign = Math.sign(create.rate) || 1;
            const scaled =
              (roundRate(scaledValue(Math.abs(create.rate) * 100, create.growthRate, effectiveStat(caster, 'defense'))) /
                100) *
              sign;
            inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
          } else if ((create.type === 'damage_boost' || create.type === 'damage_reduce') && create.speedScaled) {
            /** 增减伤/减伤受速度影响（攻其不备 11.6% + 成长 0.02/点、退避 18% 受速度）；growthRate 缺省时不缩放、用基值 */
            if (create.growthRate !== undefined) {
              const sign = Math.sign(create.rate) || 1;
              const scaled =
                (roundRate(scaledValue(Math.abs(create.rate) * 100, create.growthRate, effectiveStat(caster, 'speed'))) /
                  100) *
                sign;
              inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
            } else {
              inflictStatus(ctx, t, create, skill.type, skill.id, caster.general.id);
            }
          } else if (
            (create.type === 'damage_boost' || create.type === 'damage_reduce') &&
            create.attackScaled
          ) {
            /** 增减伤受攻击影响（万箭 −50%、恃强 −30%）；growthRate 缺省时不缩放、用基值 */
            if (create.growthRate !== undefined) {
              const sign = Math.sign(create.rate) || 1;
              const scaled =
                (roundRate(scaledValue(Math.abs(create.rate) * 100, create.growthRate, effectiveStat(caster, 'attack'))) /
                  100) *
                sign;
              inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
            } else {
              inflictStatus(ctx, t, create, skill.type, skill.id, caster.general.id);
            }
          } else if (create.type === 'split' && create.strategyScaled && create.growthRate !== undefined) {
            const scaled = roundRate(scaledValue(create.rate, create.growthRate, effectiveStat(caster, 'strategy')));
            inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
          } else if (create.type === 'split' && create.speedScaled && create.growthRate !== undefined) {
            /** 分兵伤害率受速度影响（令明负榇「分兵伤害率 50.0%（受速度属性影响）」，包内 20083701 const 36 + intel 35
             *  ⇒ 值@80 = 50%、成长 0.175/点）：与受谋略同类，施加时按施法者生效速度冻结进 rate */
            const scaled = roundRate(scaledValue(create.rate, create.growthRate, effectiveStat(caster, 'speed')));
            inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
          } else if (create.type === 'jump_prep' && create.speedScaled && create.growthRate !== undefined) {
            /** 跳过准备几率受速度影响（难知如阴「60.0% 的几率（受速度属性影响）」，包内子战法 21082803
             *  const 48 + intel 30 ⇒ 值@80 = 60%、成长 0.15/点）：rate 是 0~1 概率，按 1% 粒度八舍九入后转回小数 */
            const scaled =
              Math.min(1, roundRate(scaledValue(create.rate * 100, create.growthRate, effectiveStat(caster, 'speed'))) / 100);
            inflictStatus(ctx, t, { ...create, rate: scaled }, skill.type, skill.id, caster.general.id);
          } else if (create.type === 'strategy_flux') {
            /**
             * 策略伤害浮动逐档受谋略（敛微穷极，包内机制 82「伤害率波动上限」/ 83「下限」）：
             * 每档端点 = `scaledValue(该档值, 该档成长率, 施法者生效谋略)`，保留 1 位小数
             * （官方文案 150.0 / 142.6 / 128.8 就是一位小数）。缩放结果冻结进 Status ——
             * 「持续到战斗结束」，施法者阵亡、后续属性变化都不再改档位（同减伤/增伤受谋略的冻结口径）。
             */
            const fluxStrategy = effectiveStat(caster, 'strategy');
            const steps = create.steps.map((s) => ({
              low: round1(scaledValue(s.low, s.lowGrowthRate ?? 0, fluxStrategy)),
              high: round1(scaledValue(s.high, s.highGrowthRate ?? 0, fluxStrategy)),
            }));
            inflictStatus(ctx, t, { ...create, steps }, skill.type, skill.id, caster.general.id);
          } else if (create.type === 'morale_boost' && create.strategyScaled && create.growthRate !== undefined) {
            /**
             * 士气提升受谋略影响（徽言龙凤）：包内 21229401 effect 113，intel 10 / const 6 / init 50
             * ⇒ 值@80 = 6+0.4×10 = 10、成长率 = 10/200 = 0.05/点。与属性点数同口径：
             * 按绝对值缩放后恢复符号，施加时冻结进 Status.amount；缺省不缩放（谋议宏图 +8 固定）。
             */
            const scaled = scaledValue(Math.abs(create.amount), create.growthRate, effectiveStat(caster, 'strategy'));
            const amount = Math.round(scaled) * Math.sign(create.amount);
            inflictStatus(ctx, t, { ...create, amount }, skill.type, skill.id, caster.general.id);
          } else if (
            (create.type === 'attack_buff' || create.type === 'defense_buff' || create.type === 'strategy_buff' || create.type === 'speed_buff') &&
            ((create.strategyScaled && create.growthRate !== undefined) ||
              (create.attackScaled && create.growthRate !== undefined) ||
              (create.defenseScaled && create.growthRate !== undefined) ||
              (create.speedScaled && create.growthRate !== undefined))
          ) {
            // 属性 buff 受谋略 / 受攻击 / 受防御 / 受速度影响（其疾如风速度+41 / 魏武之世四维-15% / 道行险阻防御 −50 受攻击 /
            // 鏖兵卫主防御 +50 受防御 / 武锋攻击·谋略 −56 受速度）：
            // 实际数值 = 基础 + 成长率×(生效属性-80)；按绝对值缩放后恢复符号
            // （减益类基础值为负，效果幅度随属性增强：如 -15% 谋略216 → -35%）
            // 百分比类（percent）按 **0.1% 粒度**四舍五入（游戏内百分比显示到一位小数，如
            // 五兵之烈「防御 −36 受攻击」实测攻击 200.6 → 49.6%；1% 粒度「八舍九入」只用于
            // 伤害率/恢复率/增减伤率等 rate 字段）；点数类四舍五入。
            const attr = create.attackScaled
              ? effectiveStat(caster, 'attack')
              : create.defenseScaled
                ? effectiveStat(caster, 'defense')
                : create.speedScaled
                  ? effectiveStat(caster, 'speed')
                  : effectiveStat(caster, 'strategy');
            const scaled = scaledValue(Math.abs(create.amount), create.growthRate, attr);
            const amount = (create.percent ? Math.round(scaled * 10) / 10 : Math.round(scaled)) * Math.sign(create.amount);
            inflictStatus(ctx, t, { ...create, amount }, skill.type, skill.id);
          } else {
            // 增减伤/减伤（步步为营等）：记录施法者，供战报「增减伤统计」归因
            inflictStatus(ctx, t, create, skill.type, skill.id, caster.general.id);
          }
          }
        }
        // 控制效果 +1 目标（鸾凤和鸣）：额外命中 1 个「距离内、未在本段目标池内」的敌军。
        // 2026-10-18 用户报障「小乔给队友的状态没有正确生效，控制目标为加一」后钉死的口径：
        //   ① 额外目标优先取「当前没有该控制」的敌军 → +1 一定带来一个新的被控对象；
        //   ② 额外施加后**必发一条战报** —— 否则玩家只看到「状态解除」；
        //   ③ 只有「额外目标真的新挂了这条控制」才消耗标记；没有额外目标（敌军全在本段池内 /
        //      已阵亡 / 距离外）或额外目标本就处于该控制时，标记保留到下一次控制，不白消耗。
        // 2026-10-19 补：控制类按包内 `replace_type=3`「不叠加·先施加者生效」——已有该控制时
        // **连时长都不刷新**，故这里不再调 inflictStatus（否则会多一条同义 status_conflict）。
        if (controlSpread && spreadCreate) {
          const extra = pickExtraControlTarget(ctx, caster, skill.range, hitIds, spreadCreate.type);
          if (extra) {
            const hadControl = hasStatus(extra, spreadCreate.type);
            if (!hadControl) inflictStatus(ctx, extra, spreadCreate, skill.type, skill.id, caster.general.id);
            const landedOnExtra = !hadControl && hasStatus(extra, spreadCreate.type);
            ctx.events.push({
              type: 'status_changed',
              unitId: extra.general.id,
              statusType: spreadCreate.type,
              detail: `【${extra.general.name}】被【${skill.name}】的控制扩散额外命中（${
                hadControl ? '该目标已有此控制，先施加者生效，本次不生效' : '新增控制'
              }）`,
            });
            if (landedOnExtra) consumeControlSpread(ctx, caster, controlSpread);
          }
        }
        break;
      }
      case 'remove_buffs': {
        // 看破 / 索敌 / 驱逐 / 火积「移除其有益效果」：口径见 removeBeneficialStatuses
        // （有益判定 + 来源优先级 ≤ 自身 + undispellable 跳过）
        const selfPrio = SKILL_TYPE_PRIORITY[skill.type];
        for (const t of pool) {
          removeBeneficialStatuses(ctx, t, selfPrio);
        }
        break;
      }
      case 'grant_cover': {
        // 援护（D 主动「援护友军单体，为其抵挡普通攻击」）：
        // cover 挂施法者自身（保护者），protectId = 战法有效距离内随机 1 名友军（不含自身）
        const candidates = allies.filter((u) => u.alive && u.general.id !== caster.general.id);
        const chosen =
          candidates.length > 0
            ? skillTargets(ctx, caster, candidates, skill.range, 'random_single')[0]
            : undefined;
        if (!chosen) break;
        inflictStatus(
          ctx,
          caster,
          { type: 'cover', duration: out.duration, protectId: chosen.general.id },
          skill.type,
          skill.id
        );
        break;
      }
      case 'schedule_strike': {
        // 道行险阻：把后续段排入延迟队列，目标下次行动开始前由施法者结算
        ctx.pendingStrikes ??= [];
        for (const t of pool) {
          if (!t.alive) continue;
          ctx.pendingStrikes.push({
            targetId: t.general.id,
            casterId: caster.general.id,
            skillId: skill.id,
            output: out.output,
          });
        }
        break;
      }
      case 'mark_deal_punish': {
        // 翕处还张：给 1~2 名敌军挂「下一次造成伤害后再受一次策略伤害」标记（目标独立于主段攻击）
        const rate =
          out.strategyScaled && out.growthRate != null
            ? roundRate(scaledValue(out.rate, out.growthRate, effectiveStat(caster, 'strategy')))
            : out.rate;
        const picks = skillTargets(ctx, caster, rampageAwarePool(ctx, caster, enemies), skill.range, 'group', out.groupCount ?? 2);
        ctx.dealPunishMarks ??= [];
        for (const t of picks) {
          if (!t.alive) continue;
          ctx.dealPunishMarks.push({
            holderId: t.general.id,
            casterId: caster.general.id,
            skillId: skill.id,
            rate,
          });
        }
        break;
      }
      case 'remove_debuffs':
        removeDebuffs(ctx, pool, skill.id);
        break;
      case 'remove_by_source_skill_type': {
        // 辞后定朝：移除目标身上由指定来源战法类型施加的状态（有害 + 有益都移除）
        // 垒实迎击：debuffsOnly = true 时只移除**有害**状态（主动/追击带来的负面效果）
        const fromTypes = out.skillTypes;
        const isTarget = (s: Status) =>
          fromTypes.includes(s.sourceSkillType) &&
          !('undispellable' in s && s.undispellable) &&
          (!out.debuffsOnly || DEBUFF_TYPES.includes(s.type as StatusType));
        for (const t of pool) {
          if (!t.alive) continue;
          const removed = t.statuses.filter(isTarget);
          if (removed.length === 0) continue;
          for (const s of removed) {
            ctx.events.push({ type: 'status_expired', unitId: t.general.id, statusType: s.type });
          }
          t.statuses = t.statuses.filter((s) => !isTarget(s));
          ctx.events.push({
            type: 'status_changed',
            unitId: t.general.id,
            statusType: removed[0].type,
            detail: `移除 ${removed.length} 个由${fromTypes.map((x) => skillTypeName(x)).join('/')}战法带来的效果`,
          });
        }
        break;
      }
      case 'grant_evasion':
        for (const t of pool) {
          if (!t.alive) continue;
          inflictStatus(ctx, t, { type: 'evasion', stacks: out.stacks }, skill.type, skill.id);
        }
        break;
      case 'grant_damage_boost': {
        // 受生效谋略影响（effectiveStat，含持节镇西等谋略增益层）：
        // 实际增伤% = 基础 + 成长率×(生效谋略-80)，八舍九入后转小数（0.4 = 40%）
        const scaled = scaledValue(out.rate, out.growthRate, effectiveStat(caster, 'strategy'));
        const rate = roundRate(scaled) / 100;
        const direction = out.direction ?? 'taken';
        for (const t of pool) {
          if (!t.alive) continue;
          inflictStatus(ctx, t, { type: 'damage_boost', rate, duration: out.duration, direction, stack: out.stack }, skill.type, skill.id, caster.general.id);
        }
        break;
      }
      case 'morale_branch': {
        const threshold = out.threshold ?? 100;
        // compareTo:'caster'（望风而降 / 激水之疾 / 蓄盈待竭）：与施法者当前生效士气**相对**比较——
        // 目标士气**严格低于**施法者走 low（描述「若目标士气低于自身」的成立分支），
        // 不低于（含相等）走 high（用户 2026-09-19 确认「低于」= 严格小于）。
        // compareTo:'threshold'（缺省）：> threshold 走 high（盛气横凌 / 列营守险 / 胜负先征）。
        const casterMorale = effectiveMorale(caster);
        const pickHigh = (u: UnitState): boolean =>
          out.compareTo === 'caster'
            ? effectiveMorale(u) >= casterMorale
            : effectiveMorale(u) > threshold;
        // by:'caster'（列营守险「若自身士气高昂时，规避状态的目标变为我军全体」/ 胜负先征）：
        // 按施法者自身士气**整体判定一次**，对整个目标池执行选中分支
        // （逐目标判定会按目标数重复施加同一段状态，战报出现多条重复）
        if (out.by === 'caster') {
          const branch = pickHigh(caster) ? out.high : out.low;
          executeSkillOutputs(ctx, caster, skill, pool, branch);
          break;
        }
        // 缺省 'target'：逐目标按各自士气分支（盛气横凌 / 望风而降 / 激水之疾 / 蓄盈待竭）
        for (const t of pool) {
          if (!t.alive) continue;
          const branch = pickHigh(t) ? out.high : out.low;
          executeSkillOutputs(ctx, caster, skill, [t], branch);
        }
        break;
      }
      case 'positional_physical_damage': {
        // 指挥免疫（象兵野性 / 藤甲突击）：指挥战法的站位伤害段同样整段跳过
        const positioned = enemies.filter((t) => {
          if (!(out.positions.includes(t.general.position) && t.alive)) return false;
          if (isCommandImmuneTarget(ctx, t, skill.type, caster)) {
            reportCommandImmune(ctx, t, skill, immuneReported);
            return false;
          }
          return true;
        });
        const source = out.source === 'self' ? caster : fastestAlly(allies, caster);
        if (!source) {
          rememberDamageTargets([]);
          break;
        }
        const rate = Array.isArray(out.rate) ? ctx.rng.intInclusive(out.rate[0], out.rate[1]) : out.rate;
        let attacked = false;
        const selectedIds: string[] = [];
        for (const raw of positioned) {
          if (!raw.alive) continue;
          const t = redirectPhysicalHit(ctx, raw);
          if (!t.alive) continue;
          // 指挥免疫（象兵野性 / 藤甲突击）：指挥战法伤害段对其整段跳过
          if (isCommandImmuneTarget(ctx, t, skill.type, caster)) {
            reportCommandImmune(ctx, t, skill, immuneReported);
            continue;
          }
          attacked = true;
          selectedIds.push(t.general.id);
          triggerStackBuff(ctx, source, t, 'physical');
          // 规避（用户 2026-11-23 报障）：站位伤害**不是**天然无视规避的 —— 本输出类型没有
          // `ignoresEvasion` / `ignoresEvasionFirstRepeat` 字段（前者只存在于主动/追击伤害段），
          // 因此一律走规避判定。魏延【奇兵拒北】此前能穿透孙权【主战法规避】正是漏了这一行；
          // 吕蒙【白衣渡江】的无视规避来自一类指挥 `delayedOutput` 预结算路径，不经过本段。
          if (consumeEvasion(ctx, t, source.general.id)) continue;
          const atk = effectiveStat(source, 'attack');
          const def = physicalTargetDefense(source, t);
          const hit: DamageHitContext = { damageSource: 'skill', damageType: 'physical', skillType: skill.type, skillId: skill.id };
          const { causedMult, takenMult } = damageBoosts(ctx, source, t, hit);
          const pre = triggerBeforeDamageHooks(ctx, t, source, hit);
          if (pre.evasionBlocked) continue;
          const counterReduce = out.ignoresTroopCounter ? 0 : troopCounterReduceOf(source, t);
          const reduce = sumReduce(ctx, t, hit, source) + counterReduce + pre.reduce;
          const { damage, breakdown } = calcDamage(
            {
              damageType: 'physical',
              rate,
              attackerAttack: atk,
              attackerStrategy: source.general.strategy,
              attackerTroops: source.troops,
              targetDefense: def,
              targetStrategy: t.general.strategy,
              mult: buffMult(causedMult, takenMult, reduce),
            },
            ctx.rng
          );
          const capped = applyTroopCap(damage, t.troops);
          const posMods = collectDamageModifiers(ctx, source, t, true, hit, { ignoresTroopCounter: out.ignoresTroopCounter });
          ctx.events.push({
            type: 'damage',
            sourceId: source.general.id,
            creditToId: source.general.id === caster.general.id ? undefined : caster.general.id,
            targetId: t.general.id,
            skillId: skill.id,
            skillName: skill.name,
            damageType: 'physical',
            damage: capped,
            breakdown,
            modifiers: posMods,
          });
          applyDamage(ctx, t, capped, source, 'physical', 'skill', posMods, hit);
        }
        rememberDamageTargets(selectedIds);
        if (attacked) consumeAttackCharges(ctx, source, { damageSource: 'skill', damageType: 'physical', skillType: skill.type });
        break;
      }
    }
  }
}

/** 主动战法：发动率判定 → 准备检查 → 目标选择 → 执行效果 */
/**
 * 未雨绸缪（200301·主动·目标自己）：下回合开始后 2 回合内，自身**下一次造成策略伤害的
 * 主动战法**发动后可**再次发动一次** —— 跳过准备回合、造成原战法 **50%** 的伤害与恢复效果。
 *
 * 实现：`repeat_strategy` 纯标记型状态（duration 2），在主动战法结算末尾消费。
 *   · 「造成策略伤害」的判定见 `skillCanDealStrategyDamage`（**唯一真源**）：自有输出树 / 委派子战法 /
 *     谋略型 DoT 三条来源都算 —— 旧实现只看自有 output 树里的 `strategy_damage` 段，
 *     十常侍·乱政（谋略伤害全在恐慌/燃烧/妖术的跳伤里）与河内世泽（伤害全在被随机到的子战法里）
 *     永远不会触发（用户 2026-10-22 报障）；
 *   · 再发动直接执行 output（**不经准备段与发动率判定** = 跳过准备回合）；自有输出为空也要再走一趟
 *     —— 战法链（连环计 `output: []`）/ 随机战法组（河内世泽）的伤害全在被委派的子战法里；
 *   · 数值按 50% 缩放（顶层 `rate`、`status.rate`（含**状态数组**逐项）与子战法输出一起缩）；
 *   · 自身不触发（防自递归）。
 *
 * 机制 161「无视敌方属性」两趟都吃（用户 2026-10-21 口径：「本次发动与再次发动都具备无视 X% 谋略」）：
 *   · **本次发动**在 `executeSkillWithTargets` 结算前由 `repeatStrategyRewrite` 注入；
 *   · **再次发动**在本函数里由 `scaleRecastOutputs` 注入；
 *   · 数值只来自战法配置 `repeatStrategy`（经 `repeatStrategySpec` 读取），同段不做加算
 *     （段上已有更大的无视比例时保留原值 = 不重复叠加）。
 */
function triggerRepeatStrategy(
  ctx: CombatContext,
  unit: UnitState,
  skill: Skill,
  enemies: UnitState[],
  _allies: UnitState[]
): void {
  if (skill.type !== 'active') return;
  if (skill.id === 'weiyu_choumou') return;
  const idx = unit.statuses.findIndex((s) => s.type === 'repeat_strategy');
  if (idx < 0) return;
  // 「造成策略伤害的主动战法」判定：递归自有输出树（光武中兴藏在 random_pick → combo_tag、
  // 道行险阻藏在 schedule_strike）+ **委派子战法**（河内世泽 / 连环计）+ **谋略型 DoT**（乱政）。
  if (!skillCanDealStrategyDamage(ctx, skill)) return;
  // 标记**一次性全清**（不是只 splice 命中的那一条）：同源重复施加若在栈里留下多份同型标记，
  // 每份都会触发一次「再发动」—— 表现为效果叠加。一次发动只吃一次。
  unit.statuses = unit.statuses.filter((s) => s.type !== 'repeat_strategy');
  const spec = repeatStrategySpec(ctx);
  const outputs = 'output' in skill ? skill.output : [];
  const rewrite: RecastRewrite = {
    factor: spec.recastRate,
    ignore: { pct: spec.ignoreStrategyPct, growth: spec.ignoreStrategyGrowthRate },
  };
  ctx.events.push({
    type: 'skill_cast',
    unitId: unit.general.id,
    skillId: skill.id,
    skillName: skill.name,
    recastBy: RECAST_SOURCE,
    recastRate: spec.recastRate,
  });
  // `rewrite` 一并下传：本战法自己 output 为空 / 只有增益时，子战法链会借它重新执行一次（×50%）。
  executeSkillOutputs(
    ctx,
    unit,
    skill,
    enemies,
    scaleRecastOutputs(outputs, rewrite.factor, rewrite.ignore),
    true,
    undefined,
    rewrite
  );
}

/**
 * 输出树判定 / 改写用的**结构递归**（不按 kind 枚举）。
 *
 * 为什么不能枚举：战法的输出除了顶层与 `random_pick / conditional / chance_group / combo_tag /
 * morale_branch / schedule_strike` 这几层，还会挂在**钩子容器**上 —— `heal.onHealCast.outputs`
 * （光武中兴 6 段策略伤害就在这里：治疗结算时再判定一次落雷/落石/绝水遏敌）。
 * 只枚举已知 kind 时这些段落既不会被识别、也不会被注入（`scripts/_scan_weiyu_hooks.mts` 探明）。
 */
function isOutputNode(v: unknown): v is SkillOutput {
  return !!v && typeof v === 'object' && typeof (v as { kind?: unknown }).kind === 'string';
}

/** 跳过非输出字段：`status` 是状态模板、`label` 是子战法名、`kind` 是类型标识 */
function isOutputTreeKey(key: string): boolean {
  return key !== 'status' && key !== 'label' && key !== 'kind';
}

/** 数组逐项改写（没有变化就返回原引用，避免无谓复制） */
function mapOutputArray(value: unknown[], visit: (v: unknown) => unknown): unknown[] {
  let changed = false;
  const arr = value.map((v) => {
    const out = visit(v);
    if (out !== v) changed = true;
    return out;
  });
  return changed ? arr : value;
}

/**
 * 下钻对象里所有「可能挂着输出」的字段（没有变化返回 undefined）。
 * ⚠️ **钩子容器也要下钻**：`heal.onHealCast` 这类配置对象本身**没有 `kind`**，
 * 光武中兴的 6 段策略伤害就藏在 `onHealCast.outputs` 里 —— 只认 `kind` 节点会整块跳过。
 */
function mapOutputChildren(
  obj: Record<string, unknown>,
  visit: (v: unknown) => unknown
): Record<string, unknown> | undefined {
  let out: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(obj)) {
    if (!isOutputTreeKey(key)) continue;
    const replaced = visit(value);
    if (replaced === value) continue;
    out ??= { ...obj };
    out[key] = replaced;
  }
  return out;
}

/** 递归判定输出树里是否存在策略伤害段（任意层级，含钩子容器） */
function hasStrategyDamageIn(outs: SkillOutput[]): boolean {
  return outs.some((o) => hasStrategyDamageInNode(o));
}

function hasStrategyDamageInNode(node: SkillOutput): boolean {
  if (node.kind === 'strategy_damage') return true;
  // 谋略型 DoT：伤害不在本段结算，靠后续跳伤出（乱政的恐慌/燃烧/妖术），同样是「该战法造成的策略伤害」
  if (node.kind === 'inflict_status' && hasStrategyDotStatus(node.status)) return true;
  const src = node as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(src)) {
    if (!isOutputTreeKey(key)) continue;
    if (hasStrategyDamageInValue(value)) return true;
  }
  return false;
}

function hasStrategyDamageInValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((v) => hasStrategyDamageInValue(v));
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (obj.kind === 'strategy_damage') return true;
  // 谋略型 DoT：与 `hasStrategyDamageInNode` 同一口径。下钻时必须同样认得 ——
  // 旧实现这一层只认 `strategy_damage`，把恐慌/燃烧挂在 `random_pick` / `chance_group` / `conditional`
  // 内层的纯 DoT 战法整块漏掉 ⇒ 未雨绸缪不触发（用户 2026-10 报障，与宝物「筹算」同源）。
  if (
    obj.kind === 'inflict_status' &&
    hasStrategyDotStatus((obj as { status: CreateStatus | CreateStatus[] }).status)
  ) {
    return true;
  }
  for (const [key, child] of Object.entries(obj)) {
    if (!isOutputTreeKey(key)) continue;
    if (hasStrategyDamageInValue(child)) return true;
  }
  return false;
}

/**
 * 「造成策略伤害的主动战法」判定 —— 未雨绸缪触发条件的**唯一真源**，三条来源：
 *  ① 自有输出树（任意嵌套层 + 钩子容器，见 `hasStrategyDamageIn`）；
 *  ② **谋略型 DoT**（`STRATEGY_DOT_TYPES`）：乱政把恐慌/燃烧/妖术挂到目标身上，伤害靠后续跳伤出；
 *  ③ **委派子战法**：`chainSkillPickGroups`（河内世泽「随机发动落雷/迷阵/溃堤/夹攻 + 伐谋/雀伏/火辎/毒泉」）
 *     与 `chainSkills`（连环计依次发动伐谋/迷阵/落雷）—— 伤害事件归被引用战法，
 *     但「造成策略伤害的主动战法」仍是本战法（用户 2026-10-22 报障：这两类完全不触发）。
 * `copyRandomActive`（奇门遁甲）**不计**：复制到的是别人的战法，与本战法自身口径无关。
 */
function skillCanDealStrategyDamage(ctx: CombatContext, skill: Skill, seen: Set<string> = new Set()): boolean {
  if (seen.has(skill.id)) return false;
  seen.add(skill.id);
  if (hasStrategyDamageIn('output' in skill ? skill.output : [])) return true;
  const chain = 'chainSkills' in skill ? skill.chainSkills : undefined;
  for (const step of chain ?? []) {
    const ref = resolveSkill(ctx, step.skillId);
    if (ref && skillCanDealStrategyDamage(ctx, ref, seen)) return true;
  }
  const groups = 'chainSkillPickGroups' in skill ? skill.chainSkillPickGroups : undefined;
  for (const group of groups ?? []) {
    for (const id of group.skillIds) {
      const ref = resolveSkill(ctx, id);
      if (ref && skillCanDealStrategyDamage(ctx, ref, seen)) return true;
    }
  }
  return false;
}

/** 未雨绸缪在战报里的来源名（`skill_cast.recastBy`） */
const RECAST_SOURCE = '未雨绸缪';

/**
 * 未雨绸缪的改写口径（由 `executeSkillOutputs` 下传给子战法链）：
 * `factor` = 效果倍率（再次发动 = `recastRate`；本次发动 = 1，只注入机制 161、不缩放）。
 */
interface RecastRewrite {
  factor: number;
  ignore: { pct: number; growth?: number };
}

/** 未雨绸缪数值的缺省（战法配置 `repeatStrategy` 缺失时才用；正常路径一律走配置） */
const REPEAT_STRATEGY_DEFAULTS: Required<RepeatStrategySpec> = {
  recastRate: 0.5,
  ignoreStrategyPct: 30,
  ignoreStrategyGrowthRate: 0.15,
};

/** 读未雨绸缪的数值配置（X = 该战法配置的数值，引擎不硬编码；缺配置时回退缺省） */
function repeatStrategySpec(ctx: CombatContext): Required<RepeatStrategySpec> {
  const spec = ctx.skills.get('weiyu_choumou')?.repeatStrategy;
  return { ...REPEAT_STRATEGY_DEFAULTS, ...(spec ?? {}) };
}

/**
 * **本次发动**的改写口径：身上有 `repeat_strategy` 标记 + 本战法是「会造成策略伤害的主动战法」
 * （且不是未雨绸缪自身）时返回 `{ factor: 1, ignore }` —— 调用方用它给自有输出注入机制 161，
 * 并把同一份口径下传给子战法链（河内世泽/连环计的子战法伤害同样「无视目标 X% 谋略属性」）。
 * 返回 `undefined` = 不改写：其它战法 / 无标记时零影响。
 */
function repeatStrategyRewrite(ctx: CombatContext, unit: UnitState, skill: Skill): RecastRewrite | undefined {
  if (skill.type !== 'active') return undefined;
  if (skill.id === 'weiyu_choumou') return undefined;
  if (!unit.statuses.some((s) => s.type === 'repeat_strategy')) return undefined;
  if (!skillCanDealStrategyDamage(ctx, skill)) return undefined;
  const spec = repeatStrategySpec(ctx);
  return { factor: 1, ignore: { pct: spec.ignoreStrategyPct, growth: spec.ignoreStrategyGrowthRate } };
}

/**
 * 给输出树里的**每个**策略伤害段挂机制 161「无视目标 X% 谋略属性」（只注入、不缩放）。
 * 结构递归（同 `hasStrategyDamageIn`）：**钩子容器一起改** —— 官方「该战法造成的伤害」包含
 * 该战法（含其 `onHealCast` 等附加结算）打出的伤害，只改顶层/枚举层会让钩子里那几段按原值结算。
 * 同段**只保留一份**比例：段上已有 ≥ 本次的 `ignoreStrategyPct`（原战法自带更强的无视）时原样保留，
 * 不做加算 —— 这就是「效果不重复叠加」的落点。
 */
function injectIgnoreStrategy(outs: SkillOutput[], pct: number, growth?: number): SkillOutput[] {
  return outs.map((o) => injectIgnoreStrategyNode(o, pct, growth));
}

function injectIgnoreStrategyNode(node: SkillOutput, pct: number, growth?: number): SkillOutput {
  if (node.kind === 'strategy_damage') {
    if (node.ignoreStrategyPct != null && node.ignoreStrategyPct >= pct) return node;
    return { ...node, ignoreStrategyPct: pct, ignoreStrategyGrowthRate: growth } as SkillOutput;
  }
  const src = node as unknown as Record<string, unknown>;
  const next = mapOutputChildren(src, (v) => injectIgnoreStrategyValue(v, pct, growth));
  return (next ?? node) as unknown as SkillOutput;
}

function injectIgnoreStrategyValue(value: unknown, pct: number, growth?: number): unknown {
  if (Array.isArray(value)) return mapOutputArray(value, (v) => injectIgnoreStrategyValue(v, pct, growth));
  if (!value || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  if (isOutputNode(obj)) return injectIgnoreStrategyNode(obj, pct, growth);
  // 非输出节点 = 钩子容器（heal.onHealCast / X.onHit …）：本身不是输出，但里面挂着输出树
  return mapOutputChildren(obj, (v) => injectIgnoreStrategyValue(v, pct, growth)) ?? value;
}

/**
 * 未雨绸缪「**再次发动**」修正后的输出：伤害 / 恢复率 × `factor`（配置 `recastRate`，50%），
 * 并给每个策略伤害段挂机制 161（无视目标 X% 谋略属性，受谋略缩放）。
 * 递归下钻的理由同 `hasStrategyDamageIn`：只改顶层会让嵌套段按原值结算。
 */
function scaleRecastOutputs(
  outs: SkillOutput[],
  factor: number,
  ignore: { pct: number; growth?: number }
): SkillOutput[] {
  return outs.map((o) => scaleRecastNode(o, factor, ignore));
}

/** 与 `injectIgnoreStrategyNode` 同构：结构递归（含 `onHealCast` 等钩子容器），逐段 ×`factor` 并注入无视 */
function scaleRecastNode(
  node: SkillOutput,
  factor: number,
  ignore: { pct: number; growth?: number }
): SkillOutput {
  let next = node;
  if ('rate' in next && typeof next.rate === 'number') {
    next = { ...next, rate: next.rate * factor } as SkillOutput;
  }
  // DoT / 状态类段：真实数值在 `status.rate`；**`status` 为数组时逐项缩**（乱政的 10 选 1 池即数组口径，
  // 旧实现按单个对象读 `status.rate` → 数组整段跳过，再次发动 50% 缩不到 DoT 上）
  if ('status' in next && next.status != null) {
    next = {
      ...next,
      status: scaleStatusRates(next.status as CreateStatus | CreateStatus[], factor),
    } as SkillOutput;
  }
  if (next.kind === 'strategy_damage') return injectIgnoreStrategyNode(next, ignore.pct, ignore.growth);
  const src = next as unknown as Record<string, unknown>;
  const out = mapOutputChildren(src, (v) => scaleRecastValue(v, factor, ignore));
  return (out ?? next) as unknown as SkillOutput;
}

function scaleRecastValue(value: unknown, factor: number, ignore: { pct: number; growth?: number }): unknown {
  if (Array.isArray(value)) return mapOutputArray(value, (v) => scaleRecastValue(v, factor, ignore));
  if (!value || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  if (isOutputNode(obj)) return scaleRecastNode(obj, factor, ignore);
  return mapOutputChildren(obj, (v) => scaleRecastValue(v, factor, ignore)) ?? value;
}

/**
 * 状态模板（或状态数组）里的 `rate` × factor：
 * 无 `rate` 的状态 / factor 为 1 时**原样返回**（不复制 —— 本次发动只注入机制 161 的那一趟不该改动状态对象）。
 */
function scaleStatusRates(st: CreateStatus | CreateStatus[], factor: number): CreateStatus | CreateStatus[] {
  if (factor === 1) return st;
  const one = (s: CreateStatus): CreateStatus => {
    const rate = (s as unknown as { rate?: number }).rate;
    if (typeof rate !== 'number') return s;
    return { ...s, rate: rate * factor } as unknown as CreateStatus;
  };
  return Array.isArray(st) ? st.map(one) : one(st);
}

export function triggerActiveSkill(
  ctx: CombatContext,
  unit: UnitState,
  skill: Skill,
  enemies: UnitState[],
  allies: UnitState[],
  attackPool: UnitState[]
): void {
  // 七步释嫌等：进入主动发动率判定即「试图发动」
  triggerAllyActCommands(ctx, unit);
  if (!unit.alive) return;
  // 令无空悬：每次试图发动主动战法时（进入判定即算，无论发动率结果）
  triggerActiveAttemptHooks(ctx, unit);
  if (!unit.alive) return;
  // 发动率按此前成功发动次数修正（威震河朔 −decay / 自擅江表 +boost），在 trigger_boost 与士气之前
  const decayPerCast = skill.triggerRateDecayPerCast ?? 0;
  const boostPerCast = skill.triggerRateBoostPerCast ?? 0;
  const castCount = decayPerCast > 0 || boostPerCast > 0 ? (ctx.skillCastCounters?.get(`${unit.general.id}:${skill.id}`) ?? 0) : 0;
  const rolled = rollTriggerRate(ctx.rng, skill.triggerRate);
  let decayed = decayPerCast > 0 ? Math.max(0, rolled - decayPerCast * castCount) : rolled;
  if (boostPerCast > 0) decayed = Math.min(1, decayed + boostPerCast * castCount);
  // 发动率提升：乘算（难知如阴）或加算封顶（动如雷震），再乘士气系数
  const base = boostedBaseRate(unit, 'active', decayed, skill);
  const morale = effectiveMorale(unit);
  const rate = moraleTriggerRate(morale, base);
  const success = ctx.rng.chance(rate);
  ctx.events.push({
    type: 'skill_trigger',
    unitId: unit.general.id,
    skillId: skill.id,
    skillName: skill.name,
    success,
    // 战报显示：当前生效几率（含士气修正）——70% × 士气系数 1.12 = 78%
    rate: Math.round(rate * 100),
    baseRate: Math.round(base * 100),
    morale,
  });
  if (!success) return;

  // 准备主动：本回合登记准备槽，准备回合数满足后再释放。
  if (skill.type === 'active' && skill.prepare) {
    // 宝物「谋断」：第 N 次发动需要准备的（主）主动战法时，跳过 1 个准备回合
    applyTreasurePrepareSkip(ctx, unit, skill);
    // 「跳过准备回合」（难知如阴 / 胜兵求战 / 宝物谋断）：逐条状态按 rate 掷骰，累计**本次跳过几个准备回合**。
    // ⚠️ 语义 = 减少 N 个准备回合（N 缺省 1；包内 effect 581 子战法 21175401 / 21382801 的 constant_param 皆为 1），
    //    **不是**「跳过全部准备」：张飞【长坂之吼】prepareTurns=2 命中后仍需准备 1 回合
    //    （用户 2026-11-05 报障：原实现直接释放，等价跳过了全部 2 个准备回合）。
    // 主战法限定（难知如阴 / 胜兵求战「需要准备的**主战法**」）：非主战法不吃跳过准备
    const prepareTotal = skill.prepareTurns ?? 1;
    let skippedTurns = 0;
    for (const s of unit.statuses) {
      if (s.type !== 'jump_prep') continue;
      if (s.mainSkillOnly && skill.id !== unit.general.mainSkillId) continue;
      if (!ctx.rng.chance(s.rate)) continue;
      skippedTurns += s.turns ?? 1;
    }
    const leftTurns = prepareTotal - skippedTurns;
    if (leftTurns <= 0) {
      ctx.events.push({
        type: 'prepare_skip',
        unitId: unit.general.id,
        skillId: skill.id,
        skillName: skill.name,
        // 报「实际省下的准备回合数」：多条来源累计超出总回合数时（1 回合准备 + 两条跳过）不算多跳
        ...(skippedTurns > 0 ? { turns: Math.min(skippedTurns, prepareTotal) } : {}),
      });
    } else {
      // 登记本战法自己的准备槽（多准备槽：其他准备战法可同时各自准备）
      unit.preparations.push({ skillId: skill.id, left: leftTurns });
      ctx.events.push({
        type: 'prepare_start',
        unitId: unit.general.id,
        skillId: skill.id,
        skillName: skill.name,
        ...(skippedTurns > 0 ? { skippedTurns, remaining: leftTurns } : {}),
      });
      // 「发动需要准备的主战法时」钩子（谋定后动）：进入准备时判定/生效（用户确认时点）
      triggerPrepareStartHooks(ctx, unit, skill);
      return;
    }
  }

  executeSkillWithTargets(ctx, unit, skill, enemies, allies, attackPool);
  runPostActiveCastHooks(ctx, unit, skill);
}

/**
 * 「主动战法成功发动后」钩子链（**唯一真源**）：瞬发 / 跳过准备直放（`triggerActiveSkill`）与
 * 准备完成释放（`executePreparedSkill`）共用，**再次发动**（赐剑长驱 `allyRecast` / 正始之变）也从这里走。
 *
 * 用户 2026-10-20 口径（报障 2/3）：「再次发动战法的效果也是属于【发动战法】，要触发发动战法的特效」——
 * 故再次发动同样要叠宝物·金鸠「鸠佑」（`applyTreasureAfterActive`）、计乘间击隙层数并满层出伤
 * （`triggerCastKindHooks`）、给奉令护蜀叠层（`triggerActHooks`）、计归心次数。
 *
 * `allowRecast: false` = 本次本身是「再次发动」：**不再触发再次发动**（否则 正始之变 `everyCast`
 * 会无限递归），也不触发未雨绸缪（`triggerRepeatStrategy`）的再发动链。
 */
function runPostActiveCastHooks(
  ctx: CombatContext,
  unit: UnitState,
  skill: Skill,
  opts: { allowRecast?: boolean } = {}
): void {
  const allowRecast = opts.allowRecast ?? true;
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  triggerAfterFirstActiveCommands(ctx, unit);
  if (allowRecast) triggerAllyRecastCommands(ctx, unit, skill);
  if (!unit.alive) return;
  triggerPassiveAfterActive(ctx, unit);
  applyTreasureAfterActive(ctx, unit, skill);
  // 三军夺帅：成功发动主动战法后触发；奉令护蜀：本侧友军行动叠层
  triggerActHooks(ctx, unit);
  // 乘间击隙 / 勠力同心：主动战法成功发动后钩子（准备战法在释放时同样算发动）
  triggerCastKindHooks(ctx, unit, 'active', skill);
  triggerAfterEnemyActWatch(ctx, unit, 'active');
  // 尽言直谏：窗口监视（被加持的**战法槽**发动 → 下回合数量升级为 3）
  triggerAllySlotBoostWatch(ctx, unit, skill.id);
  // 未雨绸缪：自身下一次「造成策略伤害的主动战法」发动后再发动一次（50% 效果）
  if (allowRecast) triggerRepeatStrategy(ctx, unit, skill, enemies, allies);
}

/** 准备完成的战法自动发动 */
function executePreparedSkill(
  ctx: CombatContext,
  unit: UnitState,
  skill: Skill,
  enemies: UnitState[],
  attackPool: UnitState[]
): void {
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  // 释放前先走一遍二类指挥 before_active 链（运筹决胜 / 谋谟帷幄）：释放算一次「发动」。
  // ⚠️ 释放**不是**新的发动率判定 —— 令无空悬（onActiveAttempt）/ 兵者诡道（attemptEvery）
  //    已在「进入准备」那次判定里计过数，不在这里再叠一层（见 tests/active_prepare_not_skip_instant.test.ts）。
  triggerBeforeActiveCommands(ctx, unit);
  if (!unit.alive) return;
  executeSkillWithTargets(ctx, unit, skill, enemies, allies, attackPool);
  runPostActiveCastHooks(ctx, unit, skill);
}

/**
 * 本回合首次主动战法实际释放成功后触发二类指挥（文德椒房）。
 * 进入准备不算；准备完成释放与 jump_prep 跳过准备直放都算。
 * 每次按战法距离 / groupCount 重选目标；施法者已阵亡则只记标记不结算。
 */
function triggerAfterFirstActiveCommands(ctx: CombatContext, unit: UnitState): void {
  if (unit.firstActiveSucceededThisRound) return;
  unit.firstActiveSucceededThisRound = true;
  if (!unit.alive) return;
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const id of unit.general.commandSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'command' || skill.phase !== 'round') continue;
    // 主判定时机为 after_first_active 的走 skill.output；否则仅在声明了附加段（鸾凤和鸣）时执行
    const mainAfterFirstActive = skill.roundTrigger === 'after_first_active';
    const extraOutput = skill.afterFirstActiveOutput;
    if (!mainAfterFirstActive && !(extraOutput && extraOutput.length > 0)) continue;
    const side = skill.targetSide ?? 'ally';
    const pool = side === 'ally' ? allies : enemies;
    const mode = resolveCombatTargetMode(skill.targetMode, 'group');
    const selected = skillTargets(ctx, unit, pool, skill.range, mode, skill.groupCount);
    ctx.events.push({
      type: 'skill_cast',
      unitId: unit.general.id,
      skillId: skill.id,
      skillName: skill.name,
    });
    executeSkillOutputs(ctx, unit, skill, selected, mainAfterFirstActive ? skill.output : extraOutput);
  }
}

/**
 * 再次发动的输出缩放（赐剑长驱「造成原战法 50.0% 的伤害和恢复效果」）：
 * 只缩放**伤害/恢复类数值**——物理/策略/位置伤害 rate、代打定轨两率（recipientDamageByHigherStat）、
 * DoT rate（妖术/燃烧/恐慌/诅咒/引燃）、heal.rate、grant_first_aid.healRate；
 * 属性增减 / 控制 / 增减伤等非伤害恢复段保持原样。chance_group / random_pick / morale_branch 递归处理。
 * 说明：战法链（连环计 chainSkills）等元机制段不在本口径内（再次发动只缩放战法自身 output）。
 */
function scaleDamageHealOutputs(outputs: SkillOutput[], factor: number): SkillOutput[] {
  const scaleRate = (v: number): number => (v === 0 ? 0 : roundRate(v * factor));
  const scaleRateOrRange = (v: number | [number, number]): number | [number, number] =>
    Array.isArray(v) ? [scaleRate(v[0]), scaleRate(v[1])] : scaleRate(v);
  return outputs.map((raw) => {
    const out = structuredClone(raw) as unknown as Record<string, unknown>;
    switch (out.kind) {
      case 'physical_damage': {
        if (out.rate != null) out.rate = scaleRateOrRange(out.rate as number | [number, number]);
        const byHigher = out.recipientDamageByHigherStat as
          | { attackRate: number; strategyRate: number; strategyGrowthRate?: number }
          | undefined;
        if (byHigher) {
          out.recipientDamageByHigherStat = {
            attackRate: scaleRate(byHigher.attackRate),
            strategyRate: scaleRate(byHigher.strategyRate),
            ...(byHigher.strategyGrowthRate !== undefined
              ? { strategyGrowthRate: Number((byHigher.strategyGrowthRate * factor).toFixed(4)) }
              : {}),
          };
        }
        break;
      }
      case 'strategy_damage':
      case 'positional_physical_damage':
        if (out.rate != null) out.rate = scaleRateOrRange(out.rate as number | [number, number]);
        break;
      case 'heal':
        out.rate = scaleRate(out.rate as number);
        break;
      case 'grant_first_aid':
        out.healRate = scaleRate(out.healRate as number);
        break;
      case 'inflict_status': {
        const statuses = (
          Array.isArray(out.status) ? out.status : [out.status]
        ) as Array<Record<string, unknown>>;
        for (const st of statuses) {
          if (!st) continue;
          if (['sorcery', 'burning', 'panic', 'unrest', 'curse', 'ignite'].includes(String(st.type)) && st.rate != null) {
            st.rate = scaleRate(st.rate as number);
          }
        }
        break;
      }
      case 'chance_group':
        out.outputs = scaleDamageHealOutputs(out.outputs as SkillOutput[], factor);
        break;
      case 'random_pick':
        out.options = (out.options as SkillOutput[][]).map((option) => scaleDamageHealOutputs(option, factor));
        break;
      case 'morale_branch':
        out.high = scaleDamageHealOutputs((out.high ?? []) as SkillOutput[], factor);
        out.low = scaleDamageHealOutputs((out.low ?? []) as SkillOutput[], factor);
        break;
      default:
        break;
    }
    return out as unknown as SkillOutput;
  });
}

/**
 * 友军「再次发动」监听（赐剑长驱）：我军全体**每回合首次成功释放主动战法后**，由存活携带者按
 * 「基础几率（受谋略缩放）× 士气」判定一次；命中则该友军立即再次发动**同一战法**——跳过所有准备回合、
 * 重新选目标，但只造成原战法 `factor` 倍的伤害与恢复效果（见 scaleDamageHealOutputs）。
 * 逐「友军 × 每回合首次成功主动」只判定一次；再次发动走 executeSkillWithTargets（不会再触发本监听）。
 */
export function triggerAllyRecastCommands(
  ctx: CombatContext,
  actor: UnitState,
  cast: Skill,
  /** 追击战法再次发动的目标（追击由普攻命中触发，`executeSkillWithTargets` 不处理追击） */
  castTarget?: UnitState
): void {
  if (cast.type !== 'active' && cast.type !== 'pursuit') return; // 缺省只认主动（赐剑长驱）；正始之变含追击
  const team = actor.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const enemies = actor.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const caster of team) {
    if (!caster.alive) continue; // 施法者兵力为 0 后不再生效
    for (const id of caster.general.commandSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (skill?.type !== 'command' || !skill.allyRecast) continue;
      const cfg = skill.allyRecast;
      // 来源战法类型过滤（正始之变：主动 + 追击；缺省仅主动 = 赐剑长驱口径）
      const allowed = cfg.skillTypes ?? ['active'];
      if (!allowed.includes(cast.type)) continue;
      // 生效窗口（正始之变：敌军伤害达标后的那一回合内才生效；赐剑长驱未登记窗口 = 整场）
      if (!recastWindowActive(ctx, caster, skill)) continue;
      if (!cfg.everyCast) {
        ctx.allyRecastOnceKeys ??= new Set();
        const onceKey = `${ctx.currentRound}:${skill.id}:${caster.general.id}:${actor.general.id}`;
        if (ctx.allyRecastOnceKeys.has(onceKey)) continue;
        ctx.allyRecastOnceKeys.add(onceKey);
      }

      const base = roundRate(scaledValue(cfg.rate, cfg.growthRate ?? 0, effectiveStat(caster, 'strategy'))) / 100;
      const morale = effectiveMorale(caster);
      const rate = moraleTriggerRate(morale, base);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: caster.general.id,
        targetId: actor.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(base * 100),
        morale,
      });
      if (!success) continue;
      // 再次发动：跳过所有准备回合（直接执行输出）、重选目标，伤害/恢复按 factor 缩放
      const recast = {
        ...(structuredClone(cast) as Skill),
        output: scaleDamageHealOutputs(cast.output, cfg.factor),
      } as Skill;
      if (cast.type === 'pursuit') {
        // 追击：重打同一目标（不重走普攻命中链）
        if (!castTarget || !castTarget.alive) continue;
        executeSkillOutputs(ctx, actor, recast, [castTarget], recast.output);
        triggerPursuitCastHooks(ctx, actor, recast, castTarget, false);
        continue;
      }
      executeSkillWithTargets(
        ctx,
        actor,
        recast,
        enemies,
        team,
        hasStatus(actor, 'rampage') ? mixedPool(ctx, actor) : enemies
      );
      // 「再次发动」也算一次【发动战法】（用户 2026-10-20 报障 2/3）：走完整钩子链，但不许再触发再次发动
      runPostActiveCastHooks(ctx, actor, recast, { allowRecast: false });
    }
  }
}

/**
 * 友军行动叠层（奉令护蜀）：本侧每次成功发动普攻 / 主动 / 追击后，给带 `allyActStacks` 被动的**其他**友军
 * 挂 / 叠加 1 层 `pending_stacks`（**不含行动者自身**——官方「任意友军」与「我军全体」措辞刻意区分，待复核）。
 * 每层数值在**首次叠层**时按持有者生效攻击 / 生效防御缩放后冻结（受攻击 / 受防御；成长率未确认时按基值）。
 */
export function triggerAllyActStacks(ctx: CombatContext, actor: UnitState): void {
  const team = actor.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  for (const holder of team) {
    if (!holder.alive) continue;
    // 「任意友军」= 除行动者自身以外的友军（待复核：官方另有「我军全体」措辞用于含己场景）
    if (holder === actor) continue;
    for (const id of holder.general.passiveSkillIds) {
      const skill = resolveSkill(ctx, id);
      if (skill?.type !== 'passive' || !skill.allyActStacks) continue;
      addPendingStack(ctx, holder, skill);
    }
  }
}

/** 「成功发动」后的统一监听入口（普攻 / 主动 / 追击三来源共用）：
 *  ① 行动者自身 `afterAct`（三军夺帅）；② 本侧 `allyActStacks` 叠层（奉令护蜀）。
 *  叠层发生在本次行动**之后**，不影响本次行动的伤害结算。 */
export function triggerActHooks(ctx: CombatContext, actor: UnitState): void {
  triggerPassiveAfterAct(ctx, actor);
  triggerAllyActStacks(ctx, actor);
}

/** 叠 1 层待发（奉令护蜀）：首次叠层时冻结「每层增伤 / 每层减伤」，此后**增伤层与减伤层各 +1**
 *  （各自上限 maxStacks；用户 2026-10-19 口径：两段计数器独立，互不消耗）。 */
function addPendingStack(
  ctx: CombatContext,
  holder: UnitState,
  skill: Extract<Skill, { type: 'passive' }>
): void {
  const cfg = skill.allyActStacks;
  if (!cfg) return;
  const existing = holder.statuses.find(
    (s): s is Extract<Status, { type: 'pending_stacks' }> =>
      s.type === 'pending_stacks' && s.sourceSkillId === skill.id
  );
  if (existing) {
    existing.boostStacks = Math.min(cfg.maxStacks, existing.boostStacks + 1);
    existing.reduceStacks = Math.min(cfg.maxStacks, existing.reduceStacks + 1);
    ctx.events.push({
      type: 'status_inflicted',
      unitId: holder.general.id,
      statusType: 'pending_stacks',
      detail: `${skill.name} 增伤 ${existing.boostStacks}/${cfg.maxStacks} 层 · 减伤 ${existing.reduceStacks}/${cfg.maxStacks} 层`,
    });
    return;
  }
  // 每层数值：受攻击 / 受防御缩放（growthRate 未确认时不缩放、用基值），挂上时冻结
  const atk = effectiveStat(holder, 'attack');
  const def = effectiveStat(holder, 'defense');
  const perLayerBoost =
    cfg.boostAttackScaled && cfg.boostGrowthRate !== undefined
      ? roundRate(scaledValue(cfg.boostRate * 100, cfg.boostGrowthRate, atk)) / 100
      : cfg.boostRate;
  const perLayerReduce =
    cfg.reduceDefenseScaled && cfg.reduceGrowthRate !== undefined
      ? roundRate(scaledValue(cfg.reduceRate * 100, cfg.reduceGrowthRate, def)) / 100
      : cfg.reduceRate;
  holder.statuses.push({
    type: 'pending_stacks',
    boostStacks: 1,
    reduceStacks: 1,
    maxStacks: cfg.maxStacks,
    perLayerBoost,
    perLayerReduce,
    appliedRound: ctx.currentRound,
    sourceSkillType: 'passive',
    sourceSkillId: skill.id,
    sourceUnitId: holder.general.id,
  });
  ctx.events.push({
    type: 'status_inflicted',
    unitId: holder.general.id,
    statusType: 'pending_stacks',
    detail: `${skill.name} 增伤 1/${cfg.maxStacks} 层 · 减伤 1/${cfg.maxStacks} 层`,
  });
}

/**
 * 消耗「叠层待发」（奉令护蜀）——**两段分开清空**（用户 2026-10-19 口径，原话「二者分开计算」）：
 *  - 普攻打出 → 只清 `boostStacks`（本次普攻已按 层数×每层 吃到增伤），减伤层原样保留；
 *  - 受到实际伤害 → 只清 `reduceStacks`（本次伤害已按 层数×每层 吃到减伤），增伤层原样保留。
 * 两段都归零时才移除状态（`prune`）。
 */
function consumePendingBoostStacks(ctx: CombatContext, unit: UnitState): void {
  consumePendingStacksBy(unit, 'boost', ctx);
}

function consumePendingReduceStacks(ctx: CombatContext, unit: UnitState): void {
  consumePendingStacksBy(unit, 'reduce', ctx);
}

function consumePendingStacksBy(
  unit: UnitState,
  kind: 'boost' | 'reduce',
  ctx: CombatContext
): void {
  const hits = unit.statuses.filter(
    (s): s is Extract<Status, { type: 'pending_stacks' }> =>
      s.type === 'pending_stacks' && (kind === 'boost' ? s.boostStacks > 0 : s.reduceStacks > 0)
  );
  if (hits.length === 0) return;
  for (const s of hits) {
    const used = kind === 'boost' ? s.boostStacks : s.reduceStacks;
    if (kind === 'boost') s.boostStacks = 0;
    else s.reduceStacks = 0;
    const skillName = resolveSkill(ctx, s.sourceSkillId)?.name ?? '叠层待发';
    ctx.events.push({
      type: 'status_changed',
      unitId: unit.general.id,
      statusType: 'pending_stacks',
      detail:
        kind === 'boost'
          ? `${skillName} 普攻消耗 ${used} 层增伤（剩余减伤 ${s.reduceStacks} 层）`
          : `${skillName} 受击消耗 ${used} 层减伤（剩余增伤 ${s.boostStacks} 层）`,
    });
  }
  prunePendingStacks(ctx, unit);
}

/** 两段计数器都归零 → 移除叠层待发（各发一条 status_expired）。 */
function prunePendingStacks(ctx: CombatContext, unit: UnitState): void {
  const dead = unit.statuses.filter(
    (s): s is Extract<Status, { type: 'pending_stacks' }> =>
      s.type === 'pending_stacks' && s.boostStacks <= 0 && s.reduceStacks <= 0
  );
  if (dead.length === 0) return;
  unit.statuses = unit.statuses.filter(
    (s) => !(s.type === 'pending_stacks' && s.boostStacks <= 0 && s.reduceStacks <= 0)
  );
  for (const _s of dead) {
    ctx.events.push({ type: 'status_expired', unitId: unit.general.id, statusType: 'pending_stacks' });
  }
}

/**
 * 宝物「济世」：受到**下一次**伤害后**全部层数**清空（本次伤害已由 `sumReduce` 计入）。
 * 用户 2026-10-17 口径：可无限叠加、只覆盖一次攻击 —— 与奉令护蜀的「层数待发」同型，不分伤害类型、不分来源。
 */
function consumeNextHitReduce(ctx: CombatContext, unit: UnitState): void {
  const list = unit.statuses.filter((s) => s.type === 'damage_reduce' && s.consumeOnHurt);
  if (list.length === 0) return;
  unit.statuses = unit.statuses.filter((s) => !(s.type === 'damage_reduce' && s.consumeOnHurt));
  for (const _s of list) {
    ctx.events.push({ type: 'status_expired', unitId: unit.general.id, statusType: 'damage_reduce' });
  }
}

/** 叠层待发·下次普攻增伤（奉令护蜀）：仅**普通攻击**读取（不含分兵溅射）。
 *  只读 `boostStacks`（减伤层不参与本段，两段独立计数）。 */
function pendingStacksBoostOf(source: UnitState, hit?: DamageHitContext): number {
  if (!hit || hit.damageSource !== 'basic' || hit.split) return 0;
  let boost = 0;
  for (const s of source.statuses) {
    if (s.type === 'pending_stacks') boost += s.perLayerBoost * s.boostStacks;
  }
  return boost;
}

/** 叠层待发·下次受击减伤（奉令护蜀）：**任何**伤害都读取，只读 `reduceStacks`。 */
function pendingStacksReduceOf(target: UnitState): number {
  let reduce = 0;
  for (const s of target.statuses) {
    if (s.type === 'pending_stacks') reduce += s.perLayerReduce * s.reduceStacks;
  }
  return reduce;
}

/**
 * 被动「成功发动普通攻击 / 主动战法 / 追击战法后」触发（三军夺帅）：三种来源每次成功后各结算一次 output。
 * 与 `triggerPassiveAfterActive`（仅主动战法）区分；无次数上限。
 * 调用点：普攻（performNormalAttack）／主动释放（普通 + 准备完成）／追击成功释放。
 * 注意：本钩子输出的伤害段**不再**回触发本钩子（只有三类「发动」动作会调用它），故无自递归。
 */
export function triggerPassiveAfterAct(ctx: CombatContext, unit: UnitState): void {
  if (!unit.alive) return;
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const id of unit.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'passive' || !skill.afterAct) continue;
    ctx.events.push({
      type: 'skill_cast',
      unitId: unit.general.id,
      skillId: skill.id,
      skillName: skill.name,
    });
    executeSkillOutputs(ctx, unit, skill, enemies, skill.afterAct.output);
  }
}

/**
 * 宝物「谋断」（掩日）：**第 N 次**发动需要准备的（主）主动战法时，跳过 1 个准备回合。
 * 时点：在 `jump_prep` 判定之前挂 `jump_prep{turns:1, rate:1}`（与胜兵求战同为「减少 1 个准备回合」，
 * 不是跳过全部：`prepareTurns: 2` 的战法命中后仍需准备 1 回合）。
 */
function applyTreasurePrepareSkip(ctx: CombatContext, unit: UnitState, skill: Skill): void {
  for (const s of unit.statuses) {
    if (s.type !== 'treasure_prepare_skip') continue;
    if (s.mainSkillOnly && skill.id !== unit.general.mainSkillId) continue;
    const key = `${unit.general.id}:${s.sourceSkillId}`;
    ctx.treasurePrepareCounters ??= new Map();
    const n = (ctx.treasurePrepareCounters.get(key) ?? 0) + 1;
    ctx.treasurePrepareCounters.set(key, n);
    if (n !== s.atCast) continue;
    inflictStatus(ctx, unit, { type: 'jump_prep', rate: 1, duration: 1, turns: 1 }, s.sourceSkillType, s.sourceSkillId, unit.general.id);
  }
}

/**
 * 宝物·主动战法发动后钩子（在主动/准备战法成功释放后调用，与 `triggerPassiveAfterActive` 同点）： *  - `treasure_after_main`（鸠佑）：**主战法**发动后 → 叠 1 层「造成攻击伤害提高」
 *  - `treasure_ally_active_heal`（归心）：我军全体每发动 N 次主动战法 → **携带者自身**恢复
 * 无宝物时零开销（状态不存在即空转）。
 */
export function applyTreasureAfterActive(ctx: CombatContext, unit: UnitState, skill: Skill): void {
  const allies = unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const isMainSkill = !!unit.general.mainSkillId && skill.id === unit.general.mainSkillId;
  for (const u of allies) {
    if (!u.alive) continue;
    for (const s of [...u.statuses]) {
      if (s.type === 'treasure_after_main') {
        if (!isMainSkill || s.stacks >= s.maxStacks) continue;
        s.stacks += 1;
        inflictStatus(
          ctx,
          u,
          { type: 'damage_boost', rate: s.perStack, duration: 999, direction: 'caused', damageType: 'physical' },
          s.sourceSkillType,
          s.sourceSkillId,
          u.general.id,
        );
      } else if (s.type === 'treasure_ally_active_heal') {
        const key = `${u.general.id}:${s.sourceSkillId}`;
        ctx.treasureActiveCounters ??= new Map();
        const n = (ctx.treasureActiveCounters.get(key) ?? 0) + 1;
        ctx.treasureActiveCounters.set(key, n);
        if (n % s.every !== 0) continue;
        if (hasStatus(u, 'siege')) {
          ctx.events.push({ type: 'siege_blocked', unitId: u.general.id, skillId: s.sourceSkillId });
          continue;
        }
        const before = u.troops;
        const healed = recoverTroops(ctx, u, calcHealAmount(u.troops, s.rate), u);
        if (healed > 0) {
          ctx.events.push({
            type: 'heal',
            sourceId: u.general.id,
            targetId: u.general.id,
            skillId: s.sourceSkillId,
            skillName: statusName('treasure_ally_active_heal') ?? s.sourceSkillId,
            amount: healed,
            before,
            after: u.troops,
          });
        }
      }
    }
  }
}

/**
 * 被动「发动主动战法后」触发（九伐中原）：**每次**主动战法成功释放后结算（不限本回合首次，
 * 与二类指挥 after_first_active 区分）。maxTriggers = 整场战斗可发动次数上限（九伐中原 9 次），
 * 计数走战法级计数器 ctx.afterActiveCounters（整场累计、不随回合重置）。
 * 目标池：交给 output 段的 targetMode 重选（缺省传入对侧全体存活作为兜底）。
 */
export function triggerPassiveAfterActive(ctx: CombatContext, unit: UnitState): void {
  if (!unit.alive) return;
  const enemies = unit.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  for (const id of unit.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'passive' || !skill.afterActive) continue;
    const cfg = skill.afterActive;
    // 每回合只触发一次（藤甲突击「每回合首次发动主动战法后」）
    if (cfg.oncePerRound) {
      ctx.afterActiveRoundKeys ??= new Set();
      const rk = `${ctx.currentRound}:${skill.id}:${unit.general.id}`;
      if (ctx.afterActiveRoundKeys.has(rk)) continue;
      ctx.afterActiveRoundKeys.add(rk);
    }
    if (cfg.maxTriggers != null) {
      ctx.afterActiveCounters ??= new Map();
      const key = `${unit.general.id}:${skill.id}`;
      const used = ctx.afterActiveCounters.get(key) ?? 0;
      if (used >= cfg.maxTriggers) continue;
      ctx.afterActiveCounters.set(key, used + 1);
    }
    ctx.events.push({
      type: 'skill_cast',
      unitId: unit.general.id,
      skillId: skill.id,
      skillName: skill.name,
    });
    executeSkillOutputs(ctx, unit, skill, enemies, cfg.output);
  }
}

function executeSkillWithTargets(
  ctx: CombatContext,
  unit: UnitState,
  skill: Skill,
  enemies: UnitState[],
  allies: UnitState[],
  attackPool: UnitState[]
): void {
  if (skill.type === 'pursuit') {
    // 追击战法由普攻命中触发，不在此处理
    return;
  }
  // 发动率递减计数：本战法实际释放一次（威力上即「发动一次」，准备主动在释放时计一次）
  if (skill.triggerRateDecayPerCast) {
    ctx.skillCastCounters ??= new Map();
    const key = `${unit.general.id}:${skill.id}`;
    ctx.skillCastCounters.set(key, (ctx.skillCastCounters.get(key) ?? 0) + 1);
  }

  const targetMode = skill.targetMode;
  let targets: UnitState[];
  if (targetMode === 'self') {
    targets = [unit];
  } else {
    // 暴走：战法目标不分敌我（含友军/敌军）
    const rampage = hasStatus(unit, 'rampage');
    // 增益类效果（清 debuff / 上规避 / 治疗 / 正向属性 buff）作用于友军（非暴走时）。
    // 负值属性 buff（debuff，amount<0）作用于敌军；target:'self' 的输出只作用于施法者自身，不决定战法整体目标池
    const selfBuff = skill.output.some(
      (o) =>
        o.kind !== 'positional_physical_damage' &&
        o.kind !== 'morale_branch' &&
        o.kind !== 'random_pick' &&
        o.kind !== 'chance_group' &&
        o.kind !== 'conditional' &&
        o.kind !== 'detonate_sorcery_marks' &&
        o.kind !== 'grant_cover' &&
        o.kind !== 'mark_deal_punish' &&
        o.kind !== 'mark_position_snipe' &&
        o.kind !== 'schedule_strike' &&
        o.kind !== 'combo_tag' &&
        o.target !== 'self' &&
        // 单输出已覆盖目标池的 heal/inflict 不决定战法整体目标（利兵谋胜：伤敌 + 治友）
        !('targetSide' in o && o.targetSide) &&
        (o.kind === 'remove_debuffs' ||
          o.kind === 'grant_evasion' ||
          o.kind === 'heal' ||
          (o.kind === 'inflict_status' &&
            (Array.isArray(o.status) ? o.status : [o.status]).some(
              (st) =>
                (st.type === 'attack_buff' && (st.amount ?? 0) > 0) ||
                (st.type === 'defense_buff' && (st.amount ?? 0) > 0) ||
                (st.type === 'strategy_buff' && (st.amount ?? 0) > 0) ||
                (st.type === 'speed_buff' && (st.amount ?? 0) > 0) ||
                st.type === 'damage_reduce' ||
                st.type === 'evasion'
            )))
    );
    // targetSide 覆盖：'enemy'=对敌施放（闭月等防御减益）、'ally'=对友施放；缺省按启发式
    const targetSide = 'targetSide' in skill ? skill.targetSide : undefined;
    // 暴走：**一切需要选取目标**的战法效果都敌我不分（用户 2026-10-18 二次口径：
    // 治疗 / 增益 / 二类指挥同样如此 —— 例：乐进【奋疾先登】被挂暴走后会砍到队友）。
    // 唯一例外是 `targetMode:'self'` 与段级 `target:'self'`：不选目标，恒为自身。
    const rampageMixed = rampage;
    const pool =
      // 敌我同池（率尔方雅「对自身以外的随机 3 名武将」）：双方存活单位、不含施法者自身
      skill.targetPool === 'mixed'
        ? mixedPool(ctx, unit)
        : rampageMixed
          ? attackPool
          : targetSide === 'enemy'
          ? enemies
          : targetSide === 'ally'
            ? allies
            : rampage
              ? attackPool
              : selfBuff
                ? allies
                : enemies;
    targets = skillTargets(ctx, unit, pool, skill.range, targetMode, skill.groupCount ?? 2);
    // 战法级「目标数 +1」（五兵之烈【弓】）：选目标阶段掷一次（士气修正 + skill_trigger），
    // 命中则从「战法有效距离内、未选中」的存活单位中随机补 1 个；本次发动的全部输出段共用扩大后的池。
    const bonus = skill.bonusGroupTargets;
    if (bonus && outputConditionMatches(ctx, unit, bonus.condition)) {
      const morale = effectiveMorale(unit);
      const rate = moraleTriggerRate(morale, bonus.rate);
      const success = ctx.rng.chance(rate);
      ctx.events.push({
        type: 'skill_trigger',
        unitId: unit.general.id,
        skillId: skill.id,
        skillName: skill.name,
        success,
        rate: Math.round(rate * 100),
        baseRate: Math.round(bonus.rate * 100),
        morale,
      });
      const picked = new Set(targets.map((t) => t.general.id));
      const candidates = unitsInSkillRange(ctx, unit, pool, skill.range).filter(
        (u) => !picked.has(u.general.id)
      );
      if (success && candidates.length > 0 && targets.length > 0) {
        targets = [...targets, candidates[ctx.rng.int(candidates.length)]];
      }
    }
  }

  ctx.events.push({
    type: 'skill_target',
    unitId: unit.general.id,
    skillId: skill.id,
    targetIds: targets.map((t) => t.general.id),
  });
  if (targets.length === 0) return;
  if (skill.teamTroopFilter && !teamPassesTroopFilter(
    unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam,
    skill.teamTroopFilter
  )) return;
  // 阵营条件（合纵连横）：我军出战 3 将阵营两两不同，否则整次不生效
  if (skill.teamFactionDistinct && !teamFactionsDistinct(unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam)) return;
  // 兵系条件（形兵之极）：我军出战 3 将兵系两两不同，否则整次不生效
  if (skill.teamTroopDistinct && !teamTroopsDistinct(unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam)) return;
  // 基础攻击距离条件（计险远近）：我军出战 3 将基础攻击距离两两不同，否则整次不生效
  if (skill.teamAttackRangeDistinct && !teamAttackRangesDistinct(unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam)) return;
  // 性别条件（美人计）：我军出战 3 将须全为指定性别，否则整次不生效
  if (skill.teamGenderFilter && !teamGendersMatch(unit.side === 'my' ? ctx.myTeam : ctx.enemyTeam, skill.teamGenderFilter)) return;

  ctx.events.push({
    type: 'skill_cast',
    unitId: unit.general.id,
    skillId: skill.id,
    skillName: skill.name,
  });
  // 未雨绸缪（机制 161）：标记在身且本战法「造成策略伤害」时，**本次发动**的策略伤害同样无视目标 X% 谋略
  //（用户 2026-10-21 口径：本次与再次发动都吃；再次发动那一趟由 triggerRepeatStrategy 自行注入）。
  // 同一份改写口径也下传给**子战法链**：河内世泽 / 连环计的伤害全在被委派的子战法里，
  // 只改自有输出等于没改（factor 1 = 不缩放，只注入机制 161）。
  const recastRewrite = repeatStrategyRewrite(ctx, unit, skill);
  executeSkillOutputs(
    ctx,
    unit,
    skill,
    targets,
    recastRewrite
      ? scaleRecastOutputs('output' in skill ? skill.output : [], recastRewrite.factor, recastRewrite.ignore)
      : undefined,
    false,
    undefined,
    recastRewrite
  );
  // 每次成功发动后计数 +1（及锋而试 / 自擅江表伤害与发动率递增；结算中读到的即此前发动次数）
  if (skill.damageRatePerCast != null || skill.triggerRateBoostPerCast != null || hasRatePerCastSegment(skill.output)) {
    ctx.skillCastCounters ??= new Map();
    const key = `${unit.general.id}:${skill.id}`;
    ctx.skillCastCounters.set(key, (ctx.skillCastCounters.get(key) ?? 0) + 1);
  }
}

/** 追击战法：普攻命中后，对命中目标执行 */
function triggerPursuitSkill(
  ctx: CombatContext,
  unit: UnitState,
  skill: Skill,
  hitTarget: UnitState,
  enemies: UnitState[]
): void {
  // 妖术诅咒（密谋定蜀）：试图发动追击战法时（进入判定，无论发动率结果）受到妖术诅咒伤害；诅咒致死则终止判定
  triggerCurseOnPursuit(ctx, unit);
  if (!unit.alive) return;
  // 「试图发动追击战法时」钩子（势无虚动 / 众谋不懈）：进入发动率判定前（无论结果）
  triggerPursuitAttemptHooks(ctx, unit, hitTarget);
  if (!unit.alive) return;
  // 七步释嫌等：进入追击发动率判定即「试图发动」
  triggerAllyActCommands(ctx, unit);
  if (!unit.alive) return;
  // 发动率提升：追击同样吃 trigger_boost（动如雷震仅追击加算 +100 个百分点）
  const rolled = rollTriggerRate(ctx.rng, skill.triggerRate);
  const prior = skill.triggerRateBoostPerCast
    ? (ctx.skillCastCounters?.get(`${unit.general.id}:${skill.id}`) ?? 0)
    : 0;
  const boosted = prior ? Math.min(1, rolled + prior * (skill.triggerRateBoostPerCast ?? 0)) : rolled;
  const base = boostedBaseRate(unit, 'pursuit', boosted, skill);
  const morale = effectiveMorale(unit);
  const rate = moraleTriggerRate(morale, base);
  const success = ctx.rng.chance(rate);
  ctx.events.push({
    type: 'skill_trigger',
    unitId: unit.general.id,
    skillId: skill.id,
    skillName: skill.name,
    success,
    rate: Math.round(rate * 100),
    baseRate: Math.round(base * 100),
    morale,
  });
  if (!success) return;

  // 宝物「迸发」（元戎）：首次发动**追击主战法**时，额外选取攻击距离内 1 个目标（触发即移除）。
  // 官方文案限定「追击**主**战法」——同次普攻按槽位逐个判定追击，主战法判定失败时装配追击仍会发动，
  // 那种情况下不得消费标记（标记留给之后真正发动的主战法追击）。
  let targets = [hitTarget];
  const isMainPursuit = unit.general.mainSkillId != null && unit.general.mainSkillId === skill.id;
  const extraMark = isMainPursuit
    ? unit.statuses.find((s) => s.type === 'treasure_extra_pursuit_target')
    : undefined;
  if (extraMark) {
    unit.statuses = unit.statuses.filter((s) => s !== extraMark);
    const range = attackRangeOf(unit);
    // 选取池 = 攻击距离内**全部**存活敌军，**含本次命中的目标**（用户口径：官方只写「额外选取攻击距离内
    // 1 个目标」，未排除已命中的那个 → 两次追击可以是同一个目标；单敌 / 攻击距离 1 时也能额外完整结算一次）。
    const candidates = enemies.filter((e) => e.alive && distanceBetween(ctx, unit, e) <= range);
    if (candidates.length > 0) {
      targets = [...targets, candidates[ctx.rng.intInclusive(0, candidates.length - 1)]];
    }
  }

  ctx.events.push({
    type: 'skill_target',
    unitId: unit.general.id,
    skillId: skill.id,
    targetIds: targets.map((t) => t.general.id),
  });
  ctx.events.push({
    type: 'skill_cast',
    unitId: unit.general.id,
    skillId: skill.id,
    skillName: skill.name,
  });
  // 势无虚动：「下一次追击增伤」的消耗点是**追击战法发动**（不要求该战法有直接伤害段）
  const pursuitBoostSnap = snapshotPursuitBoostCharges(unit);
  executeSkillOutputs(ctx, unit, skill, targets);
  consumePursuitBoostOnCast(unit, pursuitBoostSnap);
  triggerPursuitCastHooks(ctx, unit, skill, targets[0]);
}

/**
 * 「追击战法成功发动后」钩子链（唯一真源）：正常发动与再次发动（赐剑长驱 `allyRecast`，若登记追击类型）共用。
 * 用户 2026-10-20 口径：再次发动同样算【发动战法】，要触发发动类特效（奉令护蜀叠层 / 乘间击隙计数等）。
 * `allowRecast: false` = 本次本身是再次发动 → 不再触发再次发动（防递归）。
 */
function triggerPursuitCastHooks(
  ctx: CombatContext,
  unit: UnitState,
  skill: Skill,
  castTarget?: UnitState,
  allowRecast = true
): void {
  // 每次发动计一次，包括再次发动。多目标追击只叠一层。
  if (skill.triggerRateBoostPerCast) {
    ctx.skillCastCounters ??= new Map();
    const key = `${unit.general.id}:${skill.id}`;
    ctx.skillCastCounters.set(key, (ctx.skillCastCounters.get(key) ?? 0) + 1);
  }
  if (allowRecast) triggerAllyRecastCommands(ctx, unit, skill, castTarget);
  // 三军夺帅：成功发动追击战法后触发；奉令护蜀：本侧友军行动叠层
  triggerActHooks(ctx, unit);
  // 乘间击隙 / 勠力同心：追击战法成功发动后钩子
  triggerCastKindHooks(ctx, unit, 'pursuit', skill);
}

// ─── 普通攻击 ───

/** 普通攻击选敌：被挑衅时强制打挑衅者，否则在攻击距离内随机。
 *  ⚠️ 援护（cover）**不在这里**结算 —— 它必须发生在「本次普攻真正确定打谁」之后（`dealAttack`）。
 *     旧实现放在本函数里，只覆盖「随机选中的那个目标恰好被保护」这一条路径；
 *     连击第二刀 / 追击 / 分兵 / 劲弩横扫这些路径会绕过援护
 *     （2026-10-17 用户报障：连击第二刀不受援护影响、追击目标不跟随援护者）。
 *  挑衅：攻击者身上有 taunt 状态 → 强制普攻挑衅者（targetId）。
 *  暴走：目标池改为敌我全体（不含自己）——攻击距离内没有敌军时仍会照常普攻友军
 *     （用户 2026-10-19 报障：曹彰在大营、敌军只剩大营，攻击距离 2 内的我军前锋/中军可被打）。
 *  援护：`cover` 状态挂在**保护者**身上、`protectId` 指向被保护者（缺省 = 援护友军全体）；
 *        保护者只能从**受击方队伍**里找（`findCoverGuard`），绝不可是攻击者自家队友。 */
function selectAttackTarget(ctx: CombatContext, unit: UnitState, enemies: UnitState[]): UnitState | null {
  // 挑衅：攻击者被挑衅 → 无视距离强制普攻挑衅者
  const taunt = getStatus(unit, 'taunt');
  if (taunt) {
    const taunter = enemies.find((e) => e.alive && e.general.id === taunt.targetId);
    if (taunter) {
      ctx.events.push({
        type: 'status_inflicted',
        unitId: unit.general.id,
        statusType: 'taunt',
        detail: `挑衅：强制普攻 ${taunter.general.name}`,
      });
      return taunter;
    }
  }
  // 援护改判在 `dealAttack` 里做（本次普攻确定目标之后），这里只做「选谁」。
  // 暴走：普攻目标池 = 敌我全体（不含自己），与主动战法同口径（用户 2026-10-19 报障：
  // 攻击距离内没有敌军时不再空转，照常打攻击距离内的友军）。
  return nearestEnemy(ctx, unit, rampageAwarePool(ctx, unit, enemies));
}

/** 援护改判：本次普攻的目标若被其**本方** cover 持有者保护 → 改为打那位保护者，并记 `cover` 事件。
 *  普攻的**每一次**（连击各刀 / 劲弩横扫 / 追击前的那一刀）都要过这里；追击与分兵随后跟随返回值。 */
function applyCoverRedirect(ctx: CombatContext, victim: UnitState): UnitState {
  const guard = findCoverGuard(ctx, victim);
  if (!guard) return victim;
  const coverStatus = guard.statuses.find((s) => s.type === 'cover');
  ctx.events.push({
    type: 'cover',
    unitId: guard.general.id,
    targetId: victim.general.id,
    skillId: coverStatus && 'sourceSkillId' in coverStatus ? coverStatus.sourceSkillId : undefined,
  });
  return guard;
}

/** 普通攻击：返回本次普攻**实际结算的目标**（含援护改判 / 承担改判），供追击与分兵跟随；无法普攻返回 null */
function normalAttack(
  ctx: CombatContext,
  unit: UnitState,
  enemies: UnitState[],
  allies: UnitState[],
  canAttack: boolean
): UnitState | null {
  if (!canAttack) {
    ctx.events.push({
      type: 'no_attack_target',
      unitId: unit.general.id,
      name: unit.general.name,
      reason: '怯战：无法进行普通攻击',
    });
    return null;
  }

  const chosen = selectAttackTarget(ctx, unit, enemies);
  if (!chosen) {
    ctx.events.push({
      type: 'no_attack_target',
      unitId: unit.general.id,
      name: unit.general.name,
      reason: hasStatus(unit, 'rampage')
        ? `攻击距离 ${attackRangeOf(unit)} 内无存活目标（暴走：敌我全体）`
        : `攻击距离 ${attackRangeOf(unit)} 内无存活敌军`,
    });
    return null;
  }

  // 实际结算目标：`dealAttack` 内部还会走「天子诏令 / 定军山强制目标 → 援护改判 → 舍身卫主承担」，
  // 追击与分兵必须跟随**改判后**的目标（用户 2026-10-17 口径：追击跟着普攻的目标走）。
  const target = dealAttack(ctx, unit, chosen);
  // 宝物「劲弩」（神锋）：第 2 回合起首次发动普通攻击时，对攻击距离内敌军全体各发动 1 次普通攻击
  const sweep = unit.statuses.find((s) => s.type === 'treasure_basic_sweep');
  if (unit.alive && sweep && ctx.currentRound >= 2) {
    unit.statuses = unit.statuses.filter((s) => s !== sweep);
    // 暴走时同样敌我不分（与普攻主目标同口径；同侧距离走压缩位次）
    for (const e of attackTargetsInRange(ctx, unit, rampageAwarePool(ctx, unit, enemies))) {
      if (!unit.alive) break;
      if (e === target) continue;
      dealAttack(ctx, unit, e);
    }
  }
  // 七步释嫌等：成功发动普通攻击（含规避命中）后触发
  triggerAllyActCommands(ctx, unit);
  // 威震逍遥：发动普通攻击后 → 动摇跳 1 次逃兵（含被规避 / 无伤害的普攻，官方「发动…普通攻击后」）
  triggerUnrestOnBasic(ctx, unit);
  // 三军夺帅：成功发动普通攻击后触发；奉令护蜀：本侧友军行动叠层
  triggerActHooks(ctx, unit);
  // 卞夫人【俭仪蹈和】：敌方成功打出普通攻击后，监听方按其锁定目标判定犹豫 / 怯战
  triggerAfterEnemyActWatch(ctx, unit, 'basic');
  return target;
}

/** 计算并结算一次普攻；返回**实际结算目标**（强制目标 / 援护改判 / 承担改判后的目标）。 */
function dealAttack(ctx: CombatContext, unit: UnitState, target: UnitState): UnitState {
  // 天子诏令：本回合首次伤害/普攻强制选中点名目标（无视距离）；定军山：首次普攻按几率选中敌军指定站位
  target = decreeForceTarget(ctx, unit) ?? consumePositionSnipe(ctx, unit, 'basic') ?? target;
  // 援护（唯一结算点）：不论目标来自随机选敌 / 挑衅 / 强制目标 / 连击第二刀，都改由保护者承接。
  // 官方「为其抵挡普通攻击」= 攻击**选取**到被保护者就换成保护者，因此追击 / 分兵也随之跟随。
  target = applyCoverRedirect(ctx, target);
  const hit = redirectPhysicalHit(ctx, target);
  if (!hit.alive) return hit;
  // 距离口径与选敌一致：暴走普攻同侧目标走同侧压缩位次（大营→中军 = 1），
  // 不能统一用敌对矩阵（否则战报会把同侧距离写成 3/4）。
  const distance = attackDistanceBetween(ctx, unit, hit);
  // 常驻伤害前叠层（持节镇西）：攻击方叠攻击、受击者叠防御
  triggerStackBuff(ctx, unit, hit, 'physical');
  const atk = effectiveStat(unit, 'attack');
  const def = physicalTargetDefense(unit, hit);
  const hitCtx: DamageHitContext = { damageSource: 'basic', damageType: 'physical' };
  const { causedMult, takenMult } = damageBoosts(ctx, unit, hit, hitCtx);
  // 受击减伤（健卒不殆 / 分险 thisHitReduce）：并进同一求和池（加算），不另开乘区
  const pre = triggerBeforeDamageHooks(ctx, hit, unit, hitCtx);
  if (pre.evasionBlocked) {
    consumeAttackCharges(ctx, unit, { damageSource: 'basic', damageType: 'physical' });
    consumePendingBoostStacks(ctx, unit);
    return hit;
  }
  const reduce = sumReduce(ctx, hit, hitCtx, unit) + troopCounterReduceOf(unit, hit) + pre.reduce;
  const mult = buffMult(causedMult, takenMult, reduce);
  const { damage, breakdown } = calcDamage(
    {
      damageType: 'physical',
      rate: 100,
      attackerAttack: atk,
      attackerStrategy: unit.general.strategy,
      attackerTroops: unit.troops,
      targetDefense: def,
      targetStrategy: hit.general.strategy,
      mult,
    },
    ctx.rng
  );
  const capped = applyTroopCap(damage, hit.troops);

  // 规避：命中前判定免疫（传入本次普攻口径，供宝物「奋武」判增伤阈值）
  if (consumeEvasion(ctx, hit, unit.general.id, hitCtx)) {
    consumeAttackCharges(ctx, unit, { damageSource: 'basic', damageType: 'physical' });
    // 奉令护蜀：本次普攻已打出 → 只清**增伤层**（减伤层保留，两段独立计数）
    consumePendingBoostStacks(ctx, unit);
    return hit;
  }

  // 伏波扬砂：普攻命中后把该次伤害的**增减伤净幅度**（百分点，含兵种克制）累入【扬砂】计数器
  accumulateStacksConsume(ctx, unit, (mult - 1) * 100);

  const basicMods = collectDamageModifiers(ctx, unit, hit, true, hitCtx);
  ctx.events.push({
    type: 'attack_hit',
    sourceId: unit.general.id,
    targetId: hit.general.id,
    distance,
    damage: capped,
    breakdown,
    modifiers: basicMods,
  });
  applyDamage(ctx, hit, capped, unit, 'physical', 'basic', basicMods, hitCtx);
  // 普攻命中后钩子（疾风迅雷）：未被规避且命中目标存活时判定
  triggerBasicHitHooks(ctx, unit, hit);
  consumeAttackCharges(ctx, unit, { damageSource: 'basic', damageType: 'physical' });
  // 奉令护蜀：普攻打出后只清**增伤层**（攻击已消耗本次增伤；减伤层保留）
  consumePendingBoostStacks(ctx, unit);
  return hit;
}

/** 持续型急救受击触发（皇裔流离/金匮要略）：目标受到伤害后判定。
 *  每个急救状态独立判定一次：按战法级计数器当前触发率 rng 判定，成功则恢复兵力（受围困拦截），
 *  并累计战法级总生效次数——每达到 triggerUpEvery 次，触发率 +triggerUpIncrement（可叠加）。
 *  兵力已归零或已阵亡时不判定（致死一击不可救回、不可复活）。 */
function triggerFirstAidOnHurt(ctx: CombatContext, target: UnitState): void {
  // 致死一击（兵力已归零）或已阵亡：不判定急救，避免「打死又复活」
  if (!target.alive || target.troops <= 0) return;
  const aids = target.statuses.filter((s) => s.type === 'first_aid') as Extract<Status, { type: 'first_aid' }>[];
  for (const aid of aids) {
    ctx.firstAidCounters ??= [];
    const counter = ctx.firstAidCounters.find((c) => c.skillId === aid.sourceSkillId && c.casterId === aid.sourceUnitId);
    if (!counter) continue; // 计数器缺失（单元测试直构状态）：不触发
    // 触发率受施法者士气修正（一类指挥生效几率，如 50% × 士气系数 1.12 = 56%）
    const rate = moraleTriggerRate(casterMorale(ctx, aid.sourceUnitId), counter.rate / 100);
    if (!ctx.rng.chance(rate)) continue; // 触发率判定（皇裔流离 50%）

    const skill = resolveSkill(ctx, aid.sourceSkillId);
    // 恢复值 = floor(round(单位伤害(施法者挂上时兵力)) × 恢复率/100 × (1+恢复提高))：
    // 恢复率与施法者兵力均在挂上时冻结（十面埋伏《率土秘卷一》）；直构状态（无 healTroops）回退目标当前兵力
    const amount = calcHealAmount(aid.healTroops ?? target.troops, aid.healRate);
    if (hasStatus(target, 'siege')) {
      // 围困拦截的恢复不计入皇裔流离的累计生效次数。
      ctx.events.push({
        type: 'siege_blocked',
        unitId: target.general.id,
        skillId: aid.sourceSkillId,
      });
      continue;
    } else {
      const before = target.troops;
      // 伤兵机制：恢复只能从伤兵池扣除（死亡兵力不可恢复；受伤即刻入池，受击恢复立即可用）
      const healed = recoverTroops(ctx, target, amount, castUnit(ctx, aid.sourceUnitId));
      if (healed > 0) {
        ctx.events.push({
          type: 'heal',
          sourceId: aid.sourceUnitId,
          targetId: target.general.id,
          skillId: aid.sourceSkillId,
          skillName: skill?.name ?? aid.sourceSkillId,
          amount: healed,
          before,
          after: target.troops,
        });
      }
    }
    // 总生效次数 +1；每达到 triggerUpEvery 次 → 触发率 +triggerUpIncrement（可叠加：50→55→60…）
    counter.triggerCount += 1;
    if (aid.triggerUpEvery > 0 && counter.triggerCount % aid.triggerUpEvery === 0) {
      counter.rate += aid.triggerUpIncrement;
      ctx.events.push({
        type: 'status_inflicted',
        unitId: target.general.id,
        statusType: 'first_aid',
        detail: `持续型急救生效几率提升至 ${counter.rate}%（累计生效 ${counter.triggerCount} 次）`,
      });
    }
  }
}

/** 百分比钳制到 [0, 100]（伤兵机制的两个固定率共用） */
function clampPercent(rate: number): number {
  return Math.max(0, Math.min(100, rate));
}

/** 回合开始：累计伤兵池按固定死亡率 `woundedDecayRate`（%）阵亡——由 runBattle 每回合开始时调用一次。
 *  只把池中兵力转入 totalDead（永久损失），`troops` 不变；返回本次**全队阵亡合计**（测试用）。
 *  阵亡按 `Math.round` 取整；未配置机制 / 阵亡率为 0 / 池为空时不做任何事。
 *  例：池 950、14% → 阵亡 round(133) = 133，剩 817（用户示例）。 */
export function decayWoundedPool(ctx: CombatContext): number {
  const cfg = ctx.woundedMortality;
  if (!cfg) return 0;
  const rate = clampPercent(cfg.woundedDecayRate);
  if (rate <= 0) return 0;
  let total = 0;
  for (const u of [...ctx.myTeam, ...ctx.enemyTeam]) {
    if (!u.alive) continue; // 阵亡单位伤兵池冻结：阵亡瞬间已结清 40%，剩余 60% 不再参与每回合衰减
    if (u.wounded <= 0) continue;
    const dead = Math.round((u.wounded * rate) / 100);
    if (dead <= 0) continue;
    u.wounded -= dead;
    u.totalDead += dead;
    total += dead;
  }
  return total;
}

/** 受恢复触发：被恢复者是否匹配战法 victim 侧（self=施法者自身 / ally=同侧含自己） */
function matchOnHealVictim(cfg: OnHealConfig, caster: UnitState, target: UnitState): boolean {
  if (cfg.victim === 'self') return caster.general.id === target.general.id;
  return caster.side === target.side;
}

/** 受恢复触发率：基础率 × 施法者士气系数（缺省必中） */
function rollOnHeal(
  ctx: CombatContext,
  caster: UnitState,
  cfg: OnHealConfig
): { success: boolean; rate: number; baseRate: number } {
  const base = cfg.rate ?? 1;
  const rate = moraleTriggerRate(effectiveMorale(caster), base);
  return { success: ctx.rng.chance(rate), rate, baseRate: base };
}

/** 受恢复触发效果落点：self=只对施法者结算；allies=友军全体（含自己）；
 *  victim=只对**本次被恢复的武将**结算（守静却敌：层数只叠在被恢复者身上）。 */
function applyOnHealEffect(
  ctx: CombatContext,
  caster: UnitState,
  skill: Skill,
  cfg: OnHealConfig,
  victim: UnitState
): void {
  ctx.events.push({
    type: 'skill_cast',
    unitId: caster.general.id,
    skillId: skill.id,
    skillName: skill.name,
  });
  if (cfg.applyTo === 'self') {
    executeSkillOutputs(ctx, caster, skill, [caster], cfg.output);
    return;
  }
  if (cfg.applyTo === 'victim') {
    executeSkillOutputs(ctx, caster, skill, [victim], cfg.output);
    return;
  }
  const team = caster.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const allies = team.filter((a) => a.alive);
  executeSkillOutputs(ctx, caster, skill, allies, cfg.output);
}

/**
 * 受恢复触发（赏顺伐逆）：`recoverTroops` 实际恢复 > 0 后判定。
 * 群体奶再走 `recoverTroops` 时由 `resolvingHealHooks` 防重入，避免自己奶自己再套一层。
 */
function triggerOnHeal(ctx: CombatContext, target: UnitState): void {
  if (ctx.resolvingHealHooks) return;
  ctx.resolvingHealHooks = true;
  try {
    const all = ctx.myTeam.concat(ctx.enemyTeam);
    for (const caster of all) {
      const ids = [...caster.general.commandSkillIds, ...caster.general.passiveSkillIds];
      for (const id of ids) {
        const skill = resolveSkill(ctx, id);
        if (!skill || (skill.type !== 'command' && skill.type !== 'passive') || !skill.onHeal) continue;
        const cfg = skill.onHeal;
        if (!caster.alive && !skill.retainAfterDeath) continue;
        if (!matchOnHealVictim(cfg, caster, target)) continue;
        const rolled = rollOnHeal(ctx, caster, cfg);
        if ((cfg.rate ?? 1) < 1) {
          ctx.events.push({
            type: 'skill_trigger',
            unitId: caster.general.id,
            targetId: target.general.id,
            skillId: skill.id,
            skillName: skill.name,
            success: rolled.success,
            rate: Math.round(rolled.rate * 100),
            baseRate: Math.round(rolled.baseRate * 100),
            morale: effectiveMorale(caster),
          });
        }
        if (!rolled.success) continue;
        applyOnHealEffect(ctx, caster, skill, cfg, target);
      }
    }
  } finally {
    ctx.resolvingHealHooks = false;
  }
}

/**
 * 称号「桃园结义」特殊效果（2026-12）：任一有效三人组在同一队时，我军单位每次实际受到恢复后，
 * 给受恢复者叠 1 层「受到伤害降低 5%」，最多 20 层；称号状态与常规战法互不冲突，同源正常叠层。
 */
function applyTitleHealEffects(ctx: CombatContext, target: UnitState): void {
  const team = target.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  const present = new Set(team.map((u) => u.general.id));
  for (const title of TITLE_REGISTRY) {
    const cfg = title.onHealDamageReduce;
    if (!cfg) continue;
    const groups = title.trios?.length ? title.trios : [title.memberIds];
    if (!groups.some((ids) => ids.every((id) => present.has(id)))) continue;
    inflictStatus(
      ctx,
      target,
      { type: 'damage_reduce', rate: cfg.rate, duration: 999, stack: true, maxStacks: cfg.maxStacks },
      'passive',
      `${TITLE_SOURCE_PREFIX}${title.id}`
    );
  }
}

/** 恢复兵力（heal/持续急救统一入口）：配置了伤兵机制时只能从伤兵池恢复——死亡兵力（totalDead）不可恢复，
 *  实际恢复量 = min(请求量, 伤兵池剩余, 兵力缺口) 且扣减伤兵池；
 *  未配置机制（直接构造 ctx 的单元测试）时保持旧行为：恢复只受兵力上限限制。
 *  已阵亡或兵力已为 0 时返回 0（不可复活）。
 *  实际恢复 > 0 后走 `triggerOnHeal`（主动奶 / 持续急救 / 休整共用）。
 *
 *  **「恢复提高效果统一入口」**：请求量在算 recoverable 之前先按携带者的 `heal_boost` 状态加成 ——
 *  `demand = floor(amount × (1 + Σheal_boost.rate))`。这是全引擎唯一收口处（主动 heal / 休整 rest /
 *  持续急救 first_aid / 每回合恢复 recoverEachRound / 代打 healSource 均经此函数），
 *  故新状态 heal_boost（勇挚刚毅「受到恢复效果提升」）只需在这里加一次，所有恢复途径统一受益。 */
export function recoverTroops(ctx: CombatContext, target: UnitState, amount: number, caster?: UnitState): number {
  // 已阵亡（兵力 0）不可被急救/休整/主动恢复复活
  if (!target.alive || target.troops <= 0) return 0;
  // 受恢复方（heal_boost）+ 施法方（宝物 仁心/矜节 heal_out_boost）两边加成，统一收口
  // 另加宝物「不懈」：自身每低于初始兵力 stepPct%（缺省 15%）→ 受到的恢复效果提升 perStep（多档累加）
  const lostPct = target.general.maxTroops > 0
    ? ((target.general.maxTroops - target.troops) / target.general.maxTroops) * 100
    : 0;
  const lowTroopsBoost = target.statuses
    .filter((s): s is Extract<Status, { type: 'heal_low_troops' }> => s.type === 'heal_low_troops')
    .reduce((a, s) => a + Math.floor(lostPct / (s.stepPct ?? 15)) * s.perStep, 0);
  const boost =
    target.statuses.filter((s) => s.type === 'heal_boost').reduce((a, s) => a + s.rate, 0) +
    (caster ? caster.statuses.filter((s) => s.type === 'heal_out_boost').reduce((a, s) => a + s.rate, 0) : 0) +
    lowTroopsBoost;
  const demand = boost > 0 ? Math.floor(amount * (1 + boost)) : amount;
  const pool = ctx.woundedMortality ? Math.min(target.wounded, target.general.maxTroops - target.troops) : target.general.maxTroops - target.troops;
  const recoverable = Math.max(0, Math.min(demand, pool));
  if (recoverable > 0) {
    target.troops += recoverable;
    if (ctx.woundedMortality) target.wounded -= recoverable;
  }
  if (recoverable > 0 && caster) applyTreasureHealOnTarget(ctx, caster, target);
  if (recoverable > 0) triggerOnHeal(ctx, target);
  if (recoverable > 0) applyTitleHealEffects(ctx, target);
  return recoverable;
}

/** 宝物「济世」：携带者每造成一次恢复 → 被恢复者获得一条「受到伤害降低」（**无限叠加**，下一次受伤后全部清空） */
function applyTreasureHealOnTarget(ctx: CombatContext, caster: UnitState, target: UnitState): void {
  for (const s of caster.statuses) {
    if (s.type !== 'heal_trigger_reduce') continue;
    inflictStatus(
      ctx,
      target,
      { type: 'damage_reduce', rate: s.rate, duration: 999, stack: true, consumeOnHurt: true },
      s.sourceSkillType,
      s.sourceSkillId,
      caster.general.id,
    );
  }
}

export /** 妖术诅咒（密谋定蜀）：携带者试图发动追击战法时触发——结算一次妖术伤害（挂上时冻结），
 *  每次判定追击都触发、不消耗状态；诅咒致死则终止后续追击判定。 */
function triggerCurseOnPursuit(ctx: CombatContext, unit: UnitState): void {
  const curses = unit.statuses.filter((s): s is Extract<Status, { type: 'curse' }> => s.type === 'curse');
  for (const curse of curses) {
    dealDotDamage(ctx, unit, curse);
    if (!unit.alive) break;
  }
}

/** 引燃标记（火势风威）：携带者受到伤害时触发——额外引发一次燃烧伤害（挂上时冻结），
 *  随后标记移除（一次性）。 */
/**
 * 自身造成伤害后追加打击（京观垒冢，皇甫嵩「自身造成伤害时，有 70.0% 几率对目标额外发动一次攻击
 * （伤害率 200.0%）或策略攻击（伤害率 200.0%）」）：携带者每次造成伤害（实际扣兵 > 0）后按 `chance`
 * 判定（走士气修正，同 actLayer / first_aid 口径，**推定**），命中则对**同一目标**结算 `output`
 * （「或」= `random_pick` 50/50，三军夺帅先例）。追加打击自身不再回灌本钩子（`resolvingDealStrike`）。
 */
function triggerDealExtraStrike(ctx: CombatContext, source: UnitState, target: UnitState): void {
  for (const id of source.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    const cfg = skill?.type === 'passive' ? skill.dealExtraStrike : undefined;
    if (!skill || !cfg) continue;
    const morale = effectiveMorale(source);
    const rate = moraleTriggerRate(morale, cfg.chance);
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: source.general.id,
      targetId: target.general.id,
      skillId: skill.id,
      skillName: skill.name,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(cfg.chance * 100),
      morale,
    });
    if (!success) continue;
    executeSkillOutputs(ctx, source, skill, [target], cfg.output);
  }
}

/**
 * 避锐消耗后的附加效果（疲兵沮意「避锐效果生效后有 50% 几率令敌军单体陷入燃烧状态（伤害率 150%，
 * 受谋略），持续 1 回合，并使其后续受到疲兵沮意的燃烧伤害伤害率提升 80%，可叠加至战斗结束」）：
 * 由消耗该层的施法者按 `avoidOnConsume.chance` 判定（士气修正，同 actLayer 口径），命中则对
 * **战法距离内随机敌军单体**结算 output —— 燃烧与「受到本战法燃烧伤害提升」同源叠层落在同一目标。
 */
function triggerAvoidConsume(ctx: CombatContext, status: Extract<Status, { type: 'avoid_charge' }>): void {
  const skill = resolveSkill(ctx, status.sourceSkillId);
  if (skill?.type !== 'command' || !skill.avoidOnConsume) return;
  const caster = status.sourceUnitId ? castUnit(ctx, status.sourceUnitId) : undefined;
  if (!caster) return;
  const enemies = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
  const pool = skillTargets(ctx, caster, rampageAwarePool(ctx, caster, enemies), skill.range, 'random_single');
  if (pool.length === 0) return;
  const target = pool[0];
  const morale = effectiveMorale(caster);
  const rate = moraleTriggerRate(morale, skill.avoidOnConsume.chance);
  const success = ctx.rng.chance(rate);
  ctx.events.push({
    type: 'skill_trigger',
    unitId: caster.general.id,
    targetId: target.general.id,
    skillId: skill.id,
    skillName: skill.name,
    success,
    rate: Math.round(rate * 100),
    baseRate: Math.round(skill.avoidOnConsume.chance * 100),
    morale,
  });
  if (!success) return;
  executeSkillOutputs(ctx, caster, skill, [target], skill.avoidOnConsume.output);
}

function triggerIgniteOnHurt(ctx: CombatContext, target: UnitState): void {
  const ignites = target.statuses.filter((s): s is Extract<Status, { type: 'ignite' }> => s.type === 'ignite');
  if (ignites.length === 0) return;
  // 先移除标记（一次性），再结算伤害（结算伤害走 applyDamage 不会再触发本标记）
  target.statuses = target.statuses.filter((s) => s.type !== 'ignite');
  for (const ignite of ignites) {
    dealDotDamage(ctx, target, ignite);
    if (!target.alive) break;
  }
}

/** 受击触发妖术（破凰「条件妖术」）：携带者每受到 1 次伤害额外引发 1 次妖术伤害
 *  （挂上时冻结 stored，滞后触发），charges 递减、用尽即移除；
 *  与 remaining 持续回合两者先到先失效。
 *  结算前**临时移除本标记**再打伤害——否则本次妖术伤害走 applyDamage 会再次触发本标记，
 *  一次受击就把剩余次数全部吃掉（对照 ignite 一次性标记的「先移除再结算」）。 */
function triggerSorceryMarkOnHurt(ctx: CombatContext, target: UnitState): void {
  const marks = target.statuses.filter(
    (s): s is Extract<Status, { type: 'sorcery' }> => s.type === 'sorcery' && s.onHurt === true
  );
  for (const mark of marks) {
    if (!target.alive) break;
    const left = (mark.charges ?? 0) - 1;
    target.statuses = target.statuses.filter((x) => x !== mark);
    dealDotDamage(ctx, target, mark);
    if (!target.alive) break;
    if (left > 0) {
      mark.charges = left;
      target.statuses.push(mark);
    } else {
      ctx.events.push({ type: 'status_expired', unitId: target.general.id, statusType: 'sorcery' });
    }
  }
}

/**
 * 受击判定标记（举义诛暴「敌军群体受到下 2 次伤害时，都有 50.0% 几率陷入怯战、犹豫、混乱、暴走状态之一」）：
 * 携带者每次实际扣兵后消耗 1 次机会、各掷一次判定（走施法者士气修正，逐次发 skill_trigger / skill_trigger 同口径）；
 * 命中则从 `controls` 随机 1 种控制挂给携带者（持续 `controlDuration` 回合，走 inflictStatus 的常规冲突规则）。
 * 与破凰的条件妖术同型：**先消耗次数再判定**，判定失败也消耗；用尽即移除，不按回合递减。
 * 控制施加不产生伤害 → 无递归风险。
 */
function triggerHurtControlMark(ctx: CombatContext, target: UnitState): void {
  const marks = target.statuses.filter(
    (s): s is Extract<Status, { type: 'hurt_control' }> => s.type === 'hurt_control'
  );
  for (const mark of marks) {
    if (!target.alive) break;
    const caster = mark.sourceUnitId ? castUnit(ctx, mark.sourceUnitId) : undefined;
    const morale = caster ? effectiveMorale(caster) : 100;
    // 施法者已阵亡时仍保留标记（战法已发动），按基础率判定（士气缺省 100）
    const rate = moraleTriggerRate(morale, mark.rate);
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: caster?.general.id ?? target.general.id,
      targetId: target.general.id,
      skillId: mark.sourceSkillId,
      skillName: resolveSkill(ctx, mark.sourceSkillId)?.name ?? mark.sourceSkillId,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(mark.rate * 100),
      morale,
    });
    if (success && mark.controls.length > 0) {
      const pick = mark.controls[ctx.rng.int(mark.controls.length)];
      inflictStatus(
        ctx,
        target,
        { type: pick, duration: mark.controlDuration },
        mark.sourceSkillType,
        mark.sourceSkillId,
        mark.sourceUnitId
      );
    }
    const left = mark.charges - 1;
    if (left > 0) {
      mark.charges = left;
    } else {
      target.statuses = target.statuses.filter((x) => x !== mark);
      ctx.events.push({ type: 'status_expired', unitId: target.general.id, statusType: 'hurt_control' });
    }
  }
}

/**
 * 普攻触发动摇（威震逍遥「使敌军群体陷入动摇状态，发动或受到普通攻击后产生一定逃兵（伤害率 125.0%），
 * 该效果最多生效 2 次，持续 2 回合」）：携带者**发动**普攻（`normalAttack` 收尾）
 * 或**受到**普攻（`applyDamage` 实际扣兵后）时各触发 1 次逃兵，`charges` 次用尽即移除。
 * 与「行动时每回合跳伤」的既有动摇（`unrest` 缺省口径）互不影响；跳伤可被规避（张辽【追加】另行豁免）。
 */
function triggerUnrestOnBasic(ctx: CombatContext, unit: UnitState): void {
  const marks = unit.statuses.filter(
    (s): s is Extract<Status, { type: 'unrest' }> => s.type === 'unrest' && s.triggerOnBasic === true
  );
  for (const mark of marks) {
    if (!unit.alive) break;
    const left = (mark.charges ?? 0) - 1;
    unit.statuses = unit.statuses.filter((x) => x !== mark);
    dealDotDamage(ctx, unit, mark);
    if (!unit.alive) break;
    if (left > 0) {
      mark.charges = left;
      unit.statuses.push(mark);
    } else {
      ctx.events.push({ type: 'status_expired', unitId: unit.general.id, statusType: 'unrest' });
    }
  }
}

/**
 * 受击触发动摇（将门虎女「在 1 回合内，使其受到攻击伤害时有 80.0% 的几率引发一次动摇效果（伤害率 60.0%）」）：
 * 携带者每次**受到攻击伤害**（物理伤害、且不是 DoT 逃兵）并实际扣兵后，逐条 `onHurt` 动摇各掷一次判定
 * （走施法者士气修正 `moraleTriggerRate`，逐次发 `skill_trigger`），命中即按挂上时冻结的 `stored` 跳 1 次逃兵。
 *
 * 与威震逍遥的 `triggerOnBasic` 区分：那条是「发动 / 受到**普通攻击**后」按 `charges` 消耗次数；
 * 本条官方只写「有 X% 几率引发一次」，没有「最多生效 N 次」⇒ **不消耗次数**，只受 `remaining`
 * （= duration 窗口）约束，因此不摘除标记。跳伤自身带 `hit.dotType='unrest'` ⇒ applyDamage 侧判据
 * 会把 DoT 逃兵排除在本钩子之外，不会自我触发（无递归、无需额外闸门）。
 */
function triggerUnrestMarkOnHurt(ctx: CombatContext, target: UnitState): void {
  const marks = target.statuses.filter(
    (s): s is Extract<Status, { type: 'unrest' }> => s.type === 'unrest' && s.onHurt === true
  );
  for (const mark of marks) {
    if (!target.alive) break;
    const caster = mark.sourceUnitId ? castUnit(ctx, mark.sourceUnitId) : undefined;
    // 施法者已阵亡时标记仍保留（战法已发动），按基础率判定（士气缺省 100）
    const morale = caster ? effectiveMorale(caster) : 100;
    const baseRate = mark.triggerRate ?? 1;
    const rate = moraleTriggerRate(morale, baseRate);
    const success = ctx.rng.chance(rate);
    ctx.events.push({
      type: 'skill_trigger',
      unitId: caster?.general.id ?? target.general.id,
      targetId: target.general.id,
      skillId: mark.sourceSkillId,
      skillName: resolveSkill(ctx, mark.sourceSkillId)?.name ?? mark.sourceSkillId,
      success,
      rate: Math.round(rate * 100),
      baseRate: Math.round(baseRate * 100),
      morale,
    });
    if (!success) continue;
    dealDotDamage(ctx, target, mark);
  }
}

/**
 * 属性下降触发恐慌（袭屯夺气「在被成功施加属性下降效果时损失一定兵力（伤害率 87%），最多生效 4 次，
 * **每种属性单独计算**」；官方原文是恐慌 DoT，不是动摇）：携带者被施加攻击/防御/谋略/速度**下降**状态时
 * （`inflictStatusCore` 属性分支在「成功施加之前」调用，与举贤决机 `triggerOnAttrChange` 同点），
 * 逐条 `triggerOnAttrDown` 恐慌各跳 1 次；每种属性独立计数（`chargesPerAttr`，缺省 4），该属性用尽后
 * 不再触发（恐慌本体仍保留到 `remaining` 到期）。跳伤沿用「挂上时冻结」的 stored 伤害（同 DoT 口径）。
 */
function triggerPanicOnAttrDown(ctx: CombatContext, unit: UnitState, attrType: StatusType): void {
  const marks = unit.statuses.filter(
    (s): s is Extract<Status, { type: 'panic' }> => s.type === 'panic' && s.triggerOnAttrDown === true
  );
  for (const mark of marks) {
    if (!unit.alive) break;
    const per = mark.chargesPerAttr ?? 4;
    const counts = (mark.attrDownCounts ??= {});
    if ((counts[attrType] ?? 0) >= per) continue;
    counts[attrType] = (counts[attrType] ?? 0) + 1;
    dealDotDamage(ctx, unit, mark);
  }
}

/**
 * 「每受到 N 次伤害」触发（蛮王御众）：受伤者携带 `hurtEvery` 的被动时累计受击次数，
 * 每满 `hits` 次对携带者（施法者）结算一次该配置的 output。
 * 调用点：`applyDamage` 扣兵后、受击 hook（triggerOnHurt）之后，外层包 `ctx.resolvingHurtHooks`
 * ——触发段打出的伤害不再回灌计数/受击钩子（防递归）。
 */
function triggerPassiveHurtEvery(ctx: CombatContext, victim: UnitState): void {
  for (const id of victim.general.passiveSkillIds) {
    const skill = resolveSkill(ctx, id);
    if (skill?.type !== 'passive' || !skill.hurtEvery) continue;
    ctx.hurtEveryCounters ??= new Map();
    const key = `${victim.general.id}:${skill.id}`;
    const count = (ctx.hurtEveryCounters.get(key) ?? 0) + 1;
    ctx.hurtEveryCounters.set(key, count);
    if (count % skill.hurtEvery.hits !== 0) continue;
    ctx.events.push({
      type: 'skill_exec',
      unitId: victim.general.id,
      detail: `【${victim.general.name}】执行来自【${victim.general.name}】的【${skill.name}】效果（累计受到 ${count} 次伤害）！`,
    });
    let outputs = skill.hurtEvery.output;
    if (skill.id === 'manwang_yuzhong') {
      const allies = (victim.side === 'my' ? ctx.myTeam : ctx.enemyTeam).filter((a) => a.general.id !== victim.general.id);
      const top = highestStatAlly(allies, 'attack');
      const troop = top?.general.secondaryTroop;
      if (troop && MANWANG_TROOPS.has(troop)) {
        outputs = outputs.map((o) =>
          o.kind === 'physical_damage' && typeof o.rate === 'number' ? { ...o, chance: 1, rate: o.rate + 120 } : o
        );
      }
    }
    executeSkillOutputs(ctx, victim, skill, [victim], outputs);
  }
}

/**
 * 受击触发的「来源距离」上限：`sourceMaxDistance`（官方「受到 N 距离内敌军的伤害」）记的是**战法面板距离**，
 * 实际可达距离随 `skill_range_buff`（合纵连横「我军全体战法距离 +1」）与二级兵种「骑射」同幅增长 ——
 * 与 `target.skillRangeOf` 同一口径（用户 2026-10-17 报障：典韦经战法距离 +1 达 3 距离，仍反击不到敌方大营）。
 * 例：舍身卫主 range 2 / sourceMaxDistance 2，+1 后判定上限 3。
 */
function onHurtSourceMaxDistance(caster: UnitState, skill: Skill, cfg: OnHurtConfig): number {
  if (cfg.sourceMaxDistance == null) return Infinity;
  const delta = skillRangeOf(caster, skill.range) - skill.range;
  return Math.max(0, cfg.sourceMaxDistance + delta);
}

/** 受击触发（盲侯奋勇/陷储立齐/同仇敌忾/缓师徐持）：扣兵后、阵亡标记前判定。
 *  反击等二次 applyDamage 不再递归（resolvingHurtHooks），避免盲侯循环。
 *  @param damageType 本次伤害类型；缺省不按 `onHurt.damageKind` 过滤（旧调用保持原行为）
 *  @param damageSource 伤害来源；缺省不传或 `'basic'` 均匹配 `cfg.damageSource==='basic'`，仅 `'skill'` 被拒绝
 *  @param timing 判定时机；缺省 `after_damage`（扣兵后）。`before_damage` 由 `applyDamage` 扣兵前调用 */
function triggerOnHurt(
  ctx: CombatContext,
  victim: UnitState,
  source?: UnitState,
  damageType?: DamageType,
  damageSource?: 'basic' | 'skill',
  timing: 'before_damage' | 'after_damage' = 'after_damage'
): { thisHitReduce: number; evasionBlocked: boolean } {
  const none = { thisHitReduce: 0, evasionBlocked: false };
  if (ctx.resolvingHurtHooks) return none;
  ctx.resolvingHurtHooks = true;
  /** 本次伤害的减伤合计：多条 `thisHitReduce` **相加**（与其它减伤同一求和池口径，
   *  用户 2026-11-23 口径「应为和其他类型增减伤进行合计相加」，旧实现各自乘算 (1 − rate)） */
  let hitReduceTotal = 0;
  let evasionBlocked = false;
  try {
    const all = ctx.myTeam.concat(ctx.enemyTeam);
    for (const caster of all) {
      const ids = [...caster.general.commandSkillIds, ...caster.general.passiveSkillIds];
      for (const id of ids) {
        const skill = resolveSkill(ctx, id);
        if (!skill || (skill.type !== 'command' && skill.type !== 'passive') || !skill.onHurt) continue;
        if (!passesCasterPosition(skill, caster)) continue; // 站位条件（潜谋远计：仅前锋/中军生效）
        if (!caster.alive && !skill.retainAfterDeath) continue;
        const cfgs = Array.isArray(skill.onHurt) ? skill.onHurt : [skill.onHurt];
        for (const cfg of cfgs) {
          const hookTiming = cfg.timing ?? 'after_damage';
          if (hookTiming !== timing) continue;
          if (cfg.damageSource === 'basic' && damageSource === 'skill') continue;
          if (cfg.startRound != null && ctx.currentRound < cfg.startRound) continue;
          if (cfg.endRound != null && ctx.currentRound > cfg.endRound) {
            // hasActedThisRound 在行动结束时置位，行动中的反击或跳伤也要排除。
            if (!cfg.untilNextRoundAct || ctx.currentRound !== cfg.endRound + 1 ||
                victim.hasActedThisRound || ctx.actingUnitId === victim.general.id) continue;
          }
          if (!matchOnHurtVictim(ctx, skill, cfg, caster, victim)) continue;
          // 站位条件（美人计：仅前锋）
          if (cfg.victimPositions && !cfg.victimPositions.includes(victim.general.position)) continue;
          if (cfg.damageKind && damageType && cfg.damageKind !== damageType) continue;
          if (cfg.onlyIfActed && !victim.hasActedThisRound) continue;
          // 攻击距离门槛（雪奋短兵：攻击距离 ≤1 后不再触发「受击 50% 规避」）
          if (cfg.casterAttackRangeAbove != null && attackRangeOf(caster) <= cfg.casterAttackRangeAbove) continue;
          if (cfg.onlyIfSourceTauntsVictim) {
            if (!source || !source.alive) continue;
            if (!source.statuses.some((s) => s.type === 'taunt' && s.targetId === victim.general.id)) continue;
          }
          if (cfg.applyTo === 'source' || cfg.sourceMaxDistance != null) {
            if (!source || !source.alive || source.side === caster.side) continue;
            if (cfg.sourceMaxDistance != null && distanceBetween(ctx, caster, source) > onHurtSourceMaxDistance(caster, skill, cfg)) continue;
          }
          if (cfg.oncePerRound) {
            ctx.hurtOnceKeys ??= new Set();
            const key = `${ctx.currentRound}:${skill.id}:${caster.general.id}:${victim.general.id}`;
            if (ctx.hurtOnceKeys.has(key)) continue;
            ctx.hurtOnceKeys.add(key);
          }
          // 兵力阈值（持玺兴兵：「若其兵力低于初始兵力 50%」）——判定受伤者实时兵力
          if (cfg.troopRatio && !troopRatioMatches(victim, cfg.troopRatio)) continue;
          // 整场触发次数上限（持玺兴兵：「该效果共可触发 3 次」）——按「战法 × 施法者」整场累计
          if (cfg.maxTriggers != null) {
            ctx.hurtTriggerCounters ??= new Map();
            const tKey = `${caster.general.id}:${skill.id}`;
            if ((ctx.hurtTriggerCounters.get(tKey) ?? 0) >= cfg.maxTriggers) continue;
          }
          // 首次受击必触发，且额外触发 1 次（疮痍累身：
          // 「首次受到伤害时，该效果必定触发且额外触发1次」）
          let guaranteedFirst = false;
          if (cfg.firstGuaranteed) {
            ctx.hurtFirstKeys ??= new Set();
            const firstKey = `${skill.id}:${caster.general.id}:${victim.general.id}`;
            if (!ctx.hurtFirstKeys.has(firstKey)) {
              ctx.hurtFirstKeys.add(firstKey);
              guaranteedFirst = true;
            }
          }
          const rolls = (cfg.rolls ?? 1) + (guaranteedFirst ? 1 : 0);
          for (let i = 0; i < rolls; i++) {
            const rolled = rollOnHurt(ctx, caster, skill, cfg);
            // 首次必中：覆盖判定结果，但 rate/baseRate 仍取原值供战报显示
            const hitOk = guaranteedFirst || rolled.success;
            if ((cfg.rate ?? 1) < 1 || cfg.rateStrategyScaled) {
              ctx.events.push({
                type: 'skill_trigger',
                unitId: caster.general.id,
                targetId: victim.general.id,
                skillId: skill.id,
                skillName: skill.name,
                success: hitOk,
                rate: Math.round(rolled.rate * 100),
                baseRate: Math.round(rolled.baseRate * 100),
                morale: effectiveMorale(caster),
              });
            }
            if (!hitOk) continue;
            if (cfg.maxTriggers != null) {
              ctx.hurtTriggerCounters ??= new Map();
              const tKey = `${caster.general.id}:${skill.id}`;
              ctx.hurtTriggerCounters.set(tKey, (ctx.hurtTriggerCounters.get(tKey) ?? 0) + 1);
            }
            // 官方口径（疮痍累身）：自带 output 的受击战法在每次触发时先出一行
            // 「【周泰】执行来自【周泰】的【疮痍累身】效果！」——仅此类战法推送，
            // 盲侯/陷储/同仇等「output 落在战法整体」的既有受击战法事件流不变（零回归）
            if (cfg.output && cfg.output.length > 0) {
              ctx.events.push({
                type: 'skill_exec',
                unitId: victim.general.id,
                detail: `【${victim.general.name}】执行来自【${caster.general.name}】的【${skill.name}】效果！`,
              });
            }
            if (timing === 'before_damage') {
              if (cfg.thisHitReduce != null) hitReduceTotal += cfg.thisHitReduce;
              const outs = cfg.output;
              if (outs && outs.length > 0) {
                applyOnHurtEffect(ctx, caster, skill, cfg, victim, source);
                if (outs.some((o) => o.kind === 'grant_evasion')) {
                  if (consumeEvasion(ctx, victim, source?.general.id ?? '')) {
                    evasionBlocked = true;
                    return { thisHitReduce: hitReduceTotal, evasionBlocked: true };
                  }
                }
              }
            } else {
              applyOnHurtEffect(ctx, caster, skill, cfg, victim, source);
              // 施法者自身落点（持玺兴兵：「同时自身攻击、谋略属性下降 30」）
              if (cfg.selfOutput && cfg.selfOutput.length > 0) {
                executeSkillOutputs(ctx, caster, skill, [caster], cfg.selfOutput);
              }
            }
          }
        }
      }
    }
  } finally {
    ctx.resolvingHurtHooks = false;
  }
  return { thisHitReduce: hitReduceTotal, evasionBlocked };
}

/**
 * 结算点侧的 `before_damage` 受击钩子入口（健卒不殆 / 分险的 `thisHitReduce`）。
 *
 * 伤害结算点在算 `mult = buffMult(caused, taken, reduce)` **之前**调用本函数，把返回值里的
 * `reduce` 并进同一个 `reduce` 求和：`sumReduce(...) + counterReduce + pre.reduce`，
 * 于是 `thisHitReduce` 与其它类型增减伤走**加算**（用户 2026-11-23 报障口径）。
 *
 * 调用后 `hit.hurtHooksResolved = true`，`applyDamage` 据此跳过重复触发（同一次伤害只判定一次）。
 * 非池化路径（DoT 冻结跳伤 / 延迟预存 / 分摊 / 直调 `applyDamage`）没有 `mult` 可加，
 * 仍由 `applyDamage` 内部触发并按 `(1 − reduce)` 乘算兜底 —— 与避锐 `avoid_charge` 的
 * 「池化 + 兜底」双路径同款。
 */
export function triggerBeforeDamageHooks(
  ctx: CombatContext,
  victim: UnitState,
  source: UnitState | undefined,
  hit?: DamageHitContext
): { reduce: number; evasionBlocked: boolean } {
  if (ctx.resolvingHurtHooks || hit?.hurtHooksResolved) return { reduce: 0, evasionBlocked: false };
  if (hit) hit.hurtHooksResolved = true;
  const r = triggerOnHurt(ctx, victim, source, hit?.damageType, hit?.damageSource, 'before_damage');
  return { reduce: r.thisHitReduce, evasionBlocked: r.evasionBlocked };
}

/** 受击触发：受伤者是否匹配战法 victim 侧（含一类指挥 locked 锁定目标） */
function matchOnHurtVictim(
  ctx: CombatContext,
  skill: Skill,
  cfg: OnHurtConfig,
  caster: UnitState,
  victim: UnitState
): boolean {
  if (cfg.victim === 'self') return caster.general.id === victim.general.id;
  if (cfg.victim === 'ally') return caster.side === victim.side;
  if (cfg.victim === 'locked') {
    return ctx.lockedCommands.some(
      (l) =>
        l.skill.id === skill.id &&
        l.casterId === caster.general.id &&
        l.targets.some((t) => t.general.id === victim.general.id)
    );
  }
  if (caster.side === victim.side) return false;
  if (skill.type === 'command' && skill.enemyHurtGroupCount != null) {
    return ctx.lockedCommands.some(l => l.skill.id === skill.id && l.casterId === caster.general.id &&
      l.enemyHurtTargets?.includes(victim));
  }
  return true;
}

/** 受击触发率：可选谋略缩放 + 士气修正 */
function rollOnHurt(
  ctx: CombatContext,
  caster: UnitState,
  _skill: Skill,
  cfg: OnHurtConfig
): { success: boolean; rate: number; baseRate: number } {
  let base = cfg.rate ?? 1;
  if (cfg.rateStrategyScaled || cfg.rateAttackScaled) {
    const growth = cfg.rateGrowthRate ?? 0.15;
    const attr = cfg.rateAttackScaled ? effectiveStat(caster, 'attack') : effectiveStat(caster, 'strategy');
    base = roundRate(scaledValue(base * 100, growth, attr)) / 100;
  }
  const rate = moraleTriggerRate(effectiveMorale(caster), base);
  return { success: ctx.rng.chance(rate), rate, baseRate: base };
}

const STEAL_STAT_TYPE: Record<'attack' | 'defense' | 'strategy', 'attack_buff' | 'defense_buff' | 'strategy_buff'> = {
  attack: 'attack_buff',
  defense: 'defense_buff',
  strategy: 'strategy_buff',
};

/** 受击触发效果落点 */
function applyOnHurtEffect(
  ctx: CombatContext,
  caster: UnitState,
  skill: Skill,
  cfg: OnHurtConfig,
  victim: UnitState,
  source?: UnitState
): void {
  if (cfg.applyTo === 'steal') {
    if (!source || !cfg.steal || source.general.id === victim.general.id) return;
    const stats = cfg.steal.stats;
    const pick = stats[ctx.rng.int(stats.length)];
    const type = STEAL_STAT_TYPE[pick];
    inflictStatus(ctx, source, { type, amount: -cfg.steal.amount, duration: cfg.steal.duration }, skill.type, skill.id, caster.general.id);
    inflictStatus(ctx, victim, { type, amount: cfg.steal.amount, duration: cfg.steal.duration }, skill.type, skill.id, caster.general.id);
    return;
  }

  if (cfg.maxStacks && (cfg.applyTo === 'victim' || cfg.applyTo === 'source')) {
    const dest = cfg.applyTo === 'source' ? source : victim;
    if (!dest) return;
    const existing = dest.statuses.find((s) => s.type === 'damage_boost' && s.sourceSkillId === skill.id);
    const stacks = existing && 'stacks' in existing ? (existing.stacks ?? 1) : 0;
    if (stacks >= cfg.maxStacks) return;
  }

  ctx.events.push({
    type: 'skill_cast',
    unitId: caster.general.id,
    skillId: skill.id,
    skillName: skill.name,
  });

  if (cfg.applyTo === 'skill_targets') {
    const enemies = caster.side === 'my' ? ctx.enemyTeam : ctx.myTeam;
    const targetMode = 'targetMode' in skill ? skill.targetMode : 'group';
    const mode =
      targetMode === 'single' ||
      targetMode === 'nearest' ||
      targetMode === 'random_single' ||
      targetMode === 'farthest' ||
      targetMode === 'group' ||
      targetMode === 'all'
        ? targetMode
        : 'group';
    const targets = skillTargets(ctx, caster, rampageAwarePool(ctx, caster, enemies), skill.range, mode, 'groupCount' in skill ? skill.groupCount : 2);
    executeSkillOutputs(ctx, caster, skill, targets, cfg.output);
    return;
  }

  if (cfg.applyTo === 'source') {
    if (!source || !source.alive) return;
    executeSkillOutputs(ctx, caster, skill, [source], cfg.output);
    return;
  }

  if (cfg.applyTo === 'victim') {
    executeSkillOutputs(ctx, caster, skill, [victim], cfg.output);
    return;
  }

  if (cfg.applyTo === 'allies_within') {
    const team = victim.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
    const within = cfg.withinDistance ?? 1;
    const allies = team.filter((a) => {
      if (!a.alive && a.general.id !== victim.general.id) return false;
      if (sameSideDistance(ctx, victim, a) > within) return false;
      if (!cfg.maxStacks) return true;
      const existing = a.statuses.find((s) => s.type === 'damage_boost' && s.sourceSkillId === skill.id);
      const stacks = existing && 'stacks' in existing ? (existing.stacks ?? 1) : 0;
      return stacks < cfg.maxStacks;
    });
    if (allies.length === 0) return;
    executeSkillOutputs(ctx, caster, skill, allies, cfg.output);
  }
}

/**
 * 普攻实际扣兵后结算反击：按 dealAttack 同口径对来源打攻击。
 * 调用方须已设 `resolvingHurtHooks`，使本次 applyDamage 不再套 before/after/counter。
 * 不消耗 counter 状态。
 */
function settleCounterOnHurt(ctx: CombatContext, holder: UnitState, attacker: UnitState): void {
  // 宝物「强击」：攻击方在前 N 回合内普通攻击不触发反击
  if (attacker.statuses.some((s) => s.type === 'no_retaliate' && s.remaining > 0)) return;
  const counters = holder.statuses.filter(
    (s): s is Extract<Status, { type: 'counter' }> => s.type === 'counter'
  );
  for (const status of counters) {
    if (!attacker.alive) break;
    const atk = effectiveStat(holder, 'attack');
    const def = physicalTargetDefense(holder, attacker);
    const hit: DamageHitContext = { damageSource: 'skill', damageType: 'physical', skillType: 'command' };
    const { causedMult, takenMult } = damageBoosts(ctx, holder, attacker, hit);
    // 反击在受击钩子内嵌套结算（`ctx.resolvingHurtHooks`）——applyDamage 的避锐消耗段不执行，
    // 因此这里也排除避锐，避免「入池减伤但不扣层」的免费减伤。
    const reduce =
      sumReduce(ctx, attacker, hit, holder, { excludeAvoidCharge: true }) + troopCounterReduceOf(holder, attacker);
    const { damage, breakdown } = calcDamage(
      {
        damageType: 'physical',
        rate: status.rate,
        attackerAttack: atk,
        attackerStrategy: holder.general.strategy,
        attackerTroops: holder.troops,
        targetDefense: def,
        targetStrategy: attacker.general.strategy,
        mult: buffMult(causedMult, takenMult, reduce),
      },
      ctx.rng
    );
    const capped = applyTroopCap(damage, attacker.troops);
    const retMods = collectDamageModifiers(ctx, holder, attacker, true, hit, { includeAvoid: false });
    ctx.events.push({
      type: 'damage',
      sourceId: holder.general.id,
      creditToId: holder.general.id,
      targetId: attacker.general.id,
      skillId: status.sourceSkillId,
      skillName: resolveSkill(ctx, status.sourceSkillId)?.name ?? status.sourceSkillId,
      damageType: 'physical',
      damage: capped,
      breakdown,
      modifiers: retMods,
    });
    applyDamage(ctx, attacker, capped, holder, 'physical', 'skill', retMods);
  }
}

/**
 * 扣减目标兵力并走受击钩子（急救 / 引燃 / onHurt）。
 * @param damageType 本次伤害类型；缺省不按 `onHurt.damageKind` 过滤，旧调用保持原行为
 * @param damageSource 伤害来源；缺省不传或 `'basic'` 均匹配 `onHurt.damageSource==='basic'`，仅明确 `'skill'` 被拒绝
 */
/**
 * 援护（移花接木 / 疮痍累身）：受击者为友军时，由同阵营带 cover 状态且存活的单位代为承受。
 * 官方口径为「为其抵挡普通攻击」——仅普攻伤害转移，战法伤害不转移；援护者不援护自己。
 */
function findCoverGuard(ctx: CombatContext, victim: UnitState): UnitState | undefined {
  const team = victim.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
  return team.find(
    (u) =>
      u.alive &&
      u.general.id !== victim.general.id &&
      u.statuses.some(
        // cover 挂在**保护者**身上；protectId 缺省 = 援护友军全体（任何友军都代受），
        // 有值时只代受该友军的普攻（援护单体）
        (s) => s.type === 'cover' && (!s.protectId || s.protectId === victim.general.id)
      )
  );
}

/** 会改动兵力的伤害类事件（战报要在伤害数字后补「结算后兵力」） */
const TROOP_DAMAGE_TYPES = new Set(['damage', 'attack_hit', 'dot_tick', 'split_damage', 'share_damage']);

/**
 * 给「刚推入的动兵力事件」补上结算后兵力（`afterTroops`），供战报显示「（剩余 N）」。
 * 各伤害路径统一写法是「先 push 事件 → 紧接着 applyDamage」，所以这里从事件尾部往前找最近一条
 * 归因到本单位、且尚未写 afterTroops 的事件：
 *   - damage / attack_hit / dot_tick / split_damage：`targetId` = 受击者；
 *   - share_damage：`unitId` = 代为承担者（自己扣兵），`targetId` 是原受击者。
 * 找不到就跳过（例：援护代受 —— 事件 targetId 是被保护者，扣兵却发生在援护者身上）。
 */
function annotateAfterTroops(ctx: CombatContext, unit: UnitState): void {
  for (let i = ctx.events.length - 1; i >= 0 && i >= ctx.events.length - 6; i--) {
    const ev = ctx.events[i];
    if (!TROOP_DAMAGE_TYPES.has(ev.type)) continue;
    const e = ev as Extract<BattleEvent, { type: 'damage' | 'attack_hit' | 'dot_tick' | 'split_damage' | 'share_damage' }>;
    if (e.afterTroops !== undefined) continue;
    const mine = e.type === 'share_damage' ? e.unitId === unit.general.id : e.targetId === unit.general.id;
    if (!mine) continue;
    e.afterTroops = unit.troops;
    return;
  }
}

/**
 * 结算一次伤害扣兵。
 *
 * `hit`（可选）＝本次伤害的完整判定上下文（`dotType` / `skillType` / `skillId` / `split`）：
 * 目前只用于「每回合首次减伤」的**消耗记账**（`markFirstHitReduceUsed`）——`damageType` /
 * `damageSource` 两个入参已覆盖多数判定维，但 `excludeDot` 需要 `dotType` 才能判断本次是否
 * 真的吃到了该减伤（DoT 跳伤不得消耗「首次攻击」额度）。缺省时退化为 `{damageSource, damageType}`。
 */
export function applyDamage(
  ctx: CombatContext,
  target: UnitState,
  damage: number,
  source?: UnitState,
  damageType?: DamageType,
  damageSource?: 'basic' | 'skill',
  /** 本次伤害的增减伤归因（避锐治气累计净幅度用；缺省不累计——如分摊/结转等无归因路径） */
  modifiers?: DamageModifiers,
  /**
   * 本次伤害的完整判定上下文（`dotType` / `skillType` / `skillId`）——两个来源合并：
   *   ① 计险远近「每回合首次攻击或策略攻击」的**消耗记账**需要 `dotType`（DoT 跳伤不得消耗「首次攻击」额度）；
   *   ② 极火佐攻「下 1 次主动战法伤害提升」的次数消耗需要 `skillType`。
   * 缺省时退化为 `{damageSource, damageType}`。
   */
  hit?: DamageHitContext
): void {  // 已阵亡单位不再吃伤害、不再走急救（阻止伤兵池膨胀后被救回）
  if (!target.alive) return;
  if ((hit?.dotType === 'burning' || hit?.dotType === 'ignite') && target.general.secondaryTroop === '藤甲兵') {
    inflictStatus(ctx, target, { type: 'rampage', duration: 2 }, 'passive', 'trait_tengjia');
  }
  // 七擒七纵：我军前 N 次受到伤害实例的规避判定（共享计数；判定成败都消耗 1 次，第 N 次后惩罚）
  if (source && source.side !== target.side && resolveInstanceGuard(ctx, target, 'damage')) return;
  // 援护代受：被援护者的普攻转由援护者承接（战报记 cover 事件，原目标本次不受伤害）。
  // 嵌套结算（反击/引爆）不再次转移，避免与 ctx.resolvingHurtHooks 下的二次 applyDamage 打架。
  if (damageSource === 'basic' && !ctx.resolvingHurtHooks) {
    const guard = findCoverGuard(ctx, target);
    if (guard) {
      const coverStatus = guard.statuses.find((s) => s.type === 'cover');
      ctx.events.push({
        type: 'cover',
        unitId: guard.general.id,
        targetId: target.general.id,
        skillId:
          coverStatus && 'sourceSkillId' in coverStatus ? coverStatus.sourceSkillId : undefined,
      });
      target = guard;
    }
  }
  /** 本段 thisHitReduce 合计（缺省 0）；嵌套 applyDamage 跳过 before/after */
  let reduceRate = 0;
  if (!ctx.resolvingHurtHooks) {
    // 结算点已跑过 before_damage 钩子（`triggerBeforeDamageHooks`：减伤已并进 `mult` 求和池）：
    // 这里不再重复触发、也不再乘算。未跑过（DoT 冻结跳伤 / 延迟预存 / 分摊 / 直调本函数）
    // 才在此触发，并按 `(1 − reduce)` 整体乘算兜底。
    if (!hit?.hurtHooksResolved) {
      const before = triggerOnHurt(ctx, target, source, damageType, damageSource, 'before_damage');
      if (before.evasionBlocked) return;
      reduceRate = before.thisHitReduce;
    }
    // 避锐（疲兵沮意）：受到伤害前消耗 1 层，令**该次**伤害降低对应档位（受谋略，施加时冻结）。
    // 分档口径：攻击伤害吃 perStackRate、策略伤害吃 perStackRateStrategy
    // （客户端是两个独立机制位 effect 522 受攻击伤害降低 / 524 受策略攻击伤害降低；缺省档位回退到攻击档）
    // 口径（用户 2026-10-17）：减伤属**增减伤字段**（`buffMult` 单一总和池），由 `sumReduce` 计入、
    // `collectDamageModifiers` 归因并打 `avoidUnitId` → 这里**只消耗层数，不再二次乘算**；
    // 非池化路径（DoT 冻结跳伤 / 伤害分摊 / 延迟结算 / 直接调用，没有 `avoidUnitId`）保留旧口径单独乘算。
    const avoid = target.statuses.find(
      (s): s is Extract<Status, { type: 'avoid_charge' }> => s.type === 'avoid_charge' && s.stacks > 0
    );
    const pooledAvoidUnitId = modifiers?.avoidUnitId;
    if (avoid) {
      const perStack = (damageType === 'strategy' ? avoid.perStackRateStrategy : undefined) ?? avoid.perStackRate;
      // 池内避锐归属**另一名单位**（援护改判等）：本次已被那份避锐减过，不重复消耗/乘算
      if (pooledAvoidUnitId === undefined) {
        reduceRate += perStack;
      }
      if (pooledAvoidUnitId === undefined || pooledAvoidUnitId === target.general.id) {
        avoid.stacks -= 1;
        ctx.events.push({
          type: 'status_changed',
          unitId: target.general.id,
          statusType: 'avoid_charge',
          detail:
            `避锐效果生效（剩余 ${avoid.stacks} 层），本次伤害降低 ${Math.round(perStack * 100)}%` +
            (pooledAvoidUnitId === undefined ? '' : '（计入增减伤）'),
        });
        if (avoid.stacks <= 0) {
          target.statuses = target.statuses.filter((x) => x !== avoid);
          ctx.events.push({ type: 'status_expired', unitId: target.general.id, statusType: 'avoid_charge' });
        }
        triggerAvoidConsume(ctx, avoid);
      }
    }
  }
  let incoming = Math.round(Math.max(0, damage) * (1 - reduceRate));
  // 伤害分摊（言出必克「为友军全体分摊一次 50% 受到的策略伤害」/ 雅虑适时「同心…分摊 15%」）：
  // 同侧携带 damage_share 的友军按 rate 立即替受击者承担（自身扣兵、受击者少扣）；分摊出去的伤害
  // 不再被二次分摊（resolvingDamageShare 防递归）。「分摊」= 受击主体仍承担剩余部分（待拍板项按字面解读）。
  if (!ctx.resolvingDamageShare && !ctx.sealResolving) {
    const team = target.side === 'my' ? ctx.myTeam : ctx.enemyTeam;
    const sharers = team.filter((u) => {
      if (!u.alive || u === target) return false;
      return u.statuses.some(
        (s): s is Extract<Status, { type: 'damage_share' }> =>
          s.type === 'damage_share' && (s.damageKind == null || s.damageKind === (damageType ?? 'physical'))
      );
    });
    if (sharers.length > 0) {
      ctx.resolvingDamageShare = true;
      try {
        // 各分摊者按**原始伤害**计算（雅虑适时：其余每名同心武将各分摊 15%），逐个扣减受击者的待扣量
        const baseIncoming = incoming;
        for (const sharer of sharers) {
          if (incoming <= 0) break;
          const st = sharer.statuses.find(
            (s): s is Extract<Status, { type: 'damage_share' }> =>
              s.type === 'damage_share' && (s.damageKind == null || s.damageKind === (damageType ?? 'physical'))
          );
          if (!st || (st.charges != null && st.charges <= 0)) continue;
          // 各份独立四舍五入可能超过总额（101 的两个 50% = 51 + 51）。
          // 最后一份最多承担剩余伤害，避免 incoming 变负、原目标反而加兵。
          const transfer = Math.min(incoming, sharer.troops, Math.round(baseIncoming * st.rate));
          if (transfer <= 0) continue;
          if (st.charges != null) {
            st.charges -= 1;
            if (st.charges <= 0) {
              sharer.statuses = sharer.statuses.filter((x) => x !== st);
              ctx.events.push({ type: 'status_expired', unitId: sharer.general.id, statusType: 'damage_share' });
            }
          }
          ctx.events.push({
            type: 'share_damage',
            unitId: sharer.general.id,
            targetId: target.general.id,
            skillId: st.sourceSkillId,
            amount: transfer,
          });
          applyDamage(ctx, sharer, transfer, undefined, damageType, 'skill');
          incoming -= transfer;
        }
      } finally {
        ctx.resolvingDamageShare = false;
      }
    }
  }
  // 本次伤害的完整判定上下文（调用方给的 dotType/skillType/skillId 优先，显式入参补 damageSource/damageType）
  const hitCtx: DamageHitContext = { ...(hit ?? {}), damageSource, damageType };
  let actual = Math.min(incoming, target.troops);
  // 玉玺（僭号天子）：我方受到的伤害按比例转入玉玺账本，本回合不从受击者扣兵（回合开始结转给持有者）。
  // 结转结算自身置 ctx.sealResolving → 不再被玉玺转移（防自循环）。
  if (!ctx.sealResolving && ctx.sealLedgers && ctx.sealLedgers.length > 0) {
    const seal = findSealLedger(ctx, target);
    const holder = seal ? castUnit(ctx, seal.casterId) : undefined;
    const cfg = seal ? resolveSkill(ctx, seal.skillId) : undefined;
    const transfer = cfg?.type === 'command' ? cfg.sealTransfer : undefined;
    if (seal && holder && transfer && actual > 0) {
      const rate =
        roundRate(scaledValue(transfer.rate, transfer.growthRate ?? 0, effectiveStat(holder, 'defense'))) / 100;
      const diverted = Math.min(actual, Math.round(actual * rate));
      if (diverted > 0) {
        seal.carried += diverted;
        actual -= diverted;
      }
    }
  }
  target.troops -= actual;
  if (target.troops <= 0) target.troops = 0;
  // 给刚推入的动兵力事件补「结算后兵力」（战报在伤害数字后显示「（剩余 N）」）；
  // 补在受击钩子之前 → 该值=本次伤害结算后的兵力，不含随之触发的急救恢复
  annotateAfterTroops(ctx, target);
  const lethal = target.troops <= 0;
  // 伤兵机制（v0.15 修正）：受击损失按**固定**直接死亡率即时拆分——每 100 点伤害直接死亡 `deathRate`
  // （默认 5）点（永久损失，不可恢复），其余入伤兵池（可恢复，池跨回合累计）。
  // 死亡按受伤量结算，治疗不冲减死亡（避免高恢复队伍在战场上太过逆天）。
  // 配置了机制即入池（deathRate=0 时全部为伤兵）；未配置（直接构造 ctx）不启用。
  // 按实际扣减量拆分（溢出伤害不入池），避免致死溢出把伤兵池撑爆后再被急救拉回。
  // 池的每回合阵亡（默认 14%）不在受击时结算，由 `decayWoundedPool` 在每回合开始时统一结算。
  if (ctx.woundedMortality && actual > 0) {
    const dead = Math.round((actual * clampPercent(ctx.woundedMortality.deathRate)) / 100);
    const wounded = actual - dead;
    if (wounded > 0) target.wounded += wounded;
    target.totalDead += dead;
  }
  if (actual > 0) {
    // 尚武营（设施）：首次物理伤害实际扣兵后消耗一次性「无视兵种相克」标记。
    // 放在 actual>0 之内：被规避 / 完全减伤 / 玉玺转移为 0 的那次不算「伤害结算」，
    // 标记留给下一次真正打到兵的物理伤害（与用户口径「首次攻击无视相克」一致）。
    if (
      source &&
      (hitCtx.damageType ?? 'physical') === 'physical' &&
      !hit?.dotType &&
      source.facilityIgnoreTroopCounter
    ) {
      source.facilityIgnoreTroopCounter = false;
    }
    // 「上次行动阶段造成伤害的目标」记账（持刀从武）：只记录**当前正在行动的单位本人**打出的伤害，
    // 且以实际扣兵（actual>0）为准；DoT 跳伤 / 反击 / 玉玺结转等非其行动阶段者不计入。
    if (source && ctx.actingUnitId === source.general.id) {
      ctx.actDamageTargets ??= [];
      if (!ctx.actDamageTargets.includes(target.general.id)) ctx.actDamageTargets.push(target.general.id);
    }
    // 造成伤害按份衰减（抚民励德）：携带者造成伤害后其自身属性/减伤 −1/4
    if (source) decayOnDealStatuses(ctx, source);
    // 天子诏令：点名目标回合内累计受击达阈值 → 追加受伤提升 + 全属性下降
    decreePunish(ctx, target);
    // 本次伤害的完整判定上下文由外层统一构造（hitCtx）
    // 单位累计造成伤害（七擒七纵「造成伤害累计最高的敌军单体」）与敌军伤害计数（正始之变）
    if (source) {
      ctx.damageDealtTotals ??= new Map();
      ctx.damageDealtTotals.set(source.general.id, (ctx.damageDealtTotals.get(source.general.id) ?? 0) + actual);
      noteEnemyDamageThreshold(ctx, source);
    }
    // 全队累计伤害门槛（徽言龙凤）：本侧造成伤害即计数，达到门槛激活光环
    if (source) noteTeamDamage(ctx, source);
    // 攻心 / 士气降低（心战为上）：我军对敌军造成伤害后的监听（伤害值 = 本次实际扣兵）
    if (source) triggerHealOnDamageCommands(ctx, source, target, actual, damageType);
    consumeTakenCharges(target, hitCtx);
    decayFifthsOnHit(ctx, target, hitCtx);
    // 宝物「济世」：下一次受到伤害后全部层数清空（本次伤害已计入）
    consumeNextHitReduce(ctx, target);
    // 避锐治气：受击「增减伤净幅度」累计（实际扣兵 > 0 才计；每满 50% 判定一次）
    if (modifiers) noteTakenMagnitude(ctx, target, modifiers);
    // 受击叠层（凤仪亭）：实际扣兵后自身增伤 +1 层（上限 maxStacks）
    hurtStackBoostStatuses(ctx, target);
    // 奉令护蜀：受到实际伤害后只清**减伤层**（本次减伤已被 sumReduce 计入；增伤层保留）
    consumePendingReduceStacks(ctx, target);
    // 百战无怯：造成伤害后 +1 层（封顶）
    gainStacksReduceOnDeal(ctx, source);
    // 每回合首次造成伤害后（以直报怨）：对本次伤害目标结算 output
    if (source) triggerDealFirstPerRound(ctx, source, target);
    // 造成伤害后再受一次策略伤害（翕处还张）：命中标记即结算并消耗
    if (source) triggerDealPunish(ctx, source);
    // 友军造成匹配伤害后同源叠层（久战熟谋）
    if (source) triggerAllyDealStack(ctx, source, damageType);
    // 自身造成「攻击伤害」后叠层（selfPhysBoost.onDealPhysical）+ 宝物「穿影」计次：
    // DoT 逃兵（动摇）不是攻击，不计入
    if (source && damageType === 'physical' && !hit?.dotType) {
      countTreasureStrikeMark(ctx, source);
      for (const id of source.general.passiveSkillIds) {
        const skill = resolveSkill(ctx, id);
        if (skill?.type === 'passive' && skill.selfPhysBoost?.onDealPhysical) {
          applySelfPhysBoost(ctx, source, skill);
        }
      }
    }
    // 百战无怯：受到伤害（实际扣兵）后 −1 层并恢复（0 层不掉不回血）；致死一击不回血
    if (target.alive) loseStacksReduceOnEvent(ctx, target);
    // 兵力阈值首次跨越（甚陷不惧）：受击实际扣兵后逐档检查
    triggerTroopThresholdBuff(ctx, target);
    // 友军兵力阈值首次跨越（鏖兵卫主）：大营兵力跌破 90%/70%/50% → 携带者援护 + 自身下 2 次受伤大幅降低
    triggerAllyTroopThreshold(ctx, target);
    // 自身造成伤害后追加打击（京观垒冢）：对同一目标额外发动一次攻击或策略攻击（不递归回灌）
    if (source && source.alive && !ctx.resolvingDealStrike) {
      ctx.resolvingDealStrike = true;
      try {
        triggerDealExtraStrike(ctx, source, target);
      } finally {
        ctx.resolvingDealStrike = false;
      }
    }
  }
  // 受击引燃（火势风威）：受到伤害时额外引发一次燃烧（触发后移除标记）
  triggerIgniteOnHurt(ctx, target);
  // 受到普通攻击后（威震逍遥）：动摇跳 1 次逃兵（仅实际扣兵时判定）
  if (actual > 0 && damageSource === 'basic') triggerUnrestOnBasic(ctx, target);
  // 受到攻击伤害后（将门虎女）：受击触发动摇按施法者士气掷几率，命中即跳 1 次逃兵（不消耗次数）。
  // 判据 = 物理伤害且非 DoT 逃兵（`hit.dotType`）——后者排除掉本次跳伤的回灌，避免自我触发。
  if (actual > 0 && (damageType ?? 'physical') === 'physical' && !hit?.dotType) {
    triggerUnrestMarkOnHurt(ctx, target);
  }
  // 受击触发妖术（破凰「条件妖术」）：受到伤害时额外引发一次妖术伤害（charges 次用尽移除）
  triggerSorceryMarkOnHurt(ctx, target);
  // 受击判定（举义诛暴）：实际扣兵后逐个标记掷 50% 判控制（纯状态变更，不产生二次伤害，无需防重入）
  if (actual > 0) triggerHurtControlMark(ctx, target);
  // 持续型急救：仅非致死（扣兵后仍有兵力）可触发；兵力归零立即阵亡，不得复活
  if (!lethal && target.alive && target.troops > 0) {
    triggerFirstAidOnHurt(ctx, target);
  }
  // 受击触发战法（盲侯/陷储/同仇/缓师）：在阵亡标记前判定，致死一击仍可反击
  if (actual > 0) triggerOnHurt(ctx, target, source, damageType, damageSource);
  // 宝物·受击叠层（不屈/破浪）与首次受击规避（避险）——纯状态变更，不产生二次伤害
  if (actual > 0) updateTreasureOnHurt(ctx, target);
  // 宝物「强固」/ 计险远近：本次扣兵后标记「本回合已用」（仅对本次真的吃到该减伤的伤害类型生效）
  if (actual > 0) markFirstHitReduceUsed(ctx, target, hitCtx);
  // 每受到 N 次伤害触发（蛮王御众）：包一层 resolvingHurtHooks，触发段的伤害不再回灌计数/受击钩子
  if (!ctx.resolvingHurtHooks && actual > 0) {
    ctx.resolvingHurtHooks = true;
    try {
      triggerPassiveHurtEvery(ctx, target);
    } finally {
      ctx.resolvingHurtHooks = false;
    }
  }
  // 反击：after_damage 已清 resolvingHurtHooks，必须再包一层，避免反击段重入 before/after/counter
  if (
    !ctx.resolvingHurtHooks &&
    actual > 0 &&
    damageSource === 'basic' &&
    source &&
    source.alive &&
    source !== target
  ) {
    ctx.resolvingHurtHooks = true;
    try {
      settleCounterOnHurt(ctx, target, source);
    } finally {
      ctx.resolvingHurtHooks = false;
    }
  }
  // 忠克猛烈：目标每受到 1 次攻击伤害 → 标记施法者追加 1 次攻击（最多 2 次）。
  // 动摇（物理 DoT）的逃兵不是「攻击伤害」，不计入。
  // 同样包一层 resolvingHurtHooks：追加攻击段不再触发受击/反击/引燃等二次钩子（防循环）
  if (!ctx.resolvingHurtHooks && actual > 0 && damageType === 'physical' && !hit?.dotType) {
    ctx.resolvingHurtHooks = true;
    try {
      settleRetaliateOnHurt(ctx, target);
    } finally {
      ctx.resolvingHurtHooks = false;
    }
  }
  if (target.troops <= 0 && target.alive) {
    // 阵亡瞬间：伤兵池立即损失 40%（Math.round 取整）转入永久死亡，剩余 60% 冻结
    // （decayWoundedPool 跳过已阵亡单位，此后不再参与每回合 14% 池阵亡）；只对 wounded > 0 执行。
    if (target.wounded > 0) {
      const deadFromWounded = Math.round(target.wounded * 0.4);
      if (deadFromWounded > 0) {
        target.wounded -= deadFromWounded;
        target.totalDead += deadFromWounded;
      }
    }
    target.alive = false;
    ctx.events.push({
      type: 'unit_dead',
      unitId: target.general.id,
      name: target.general.name,
      side: target.side,
    });
  }
}

/**
 * 忠克猛烈：携带者每受到 1 次**攻击伤害**（普攻 / 攻击战法 / 反击均可），由标记施法者对其追加 1 次攻击
 * （伤害率 rate，无视兵种相克与目标防御 —— 与该战法主动段同口径），每个标记最多 maxTriggers 次。
 */
function settleRetaliateOnHurt(ctx: CombatContext, target: UnitState): void {
  const marks = target.statuses.filter(
    (s): s is Extract<Status, { type: 'retaliate' }> => s.type === 'retaliate',
  );
  for (const mark of marks) {
    if (!target.alive) return;
    const caster = castUnit(ctx, mark.sourceUnitId);
    const skill = resolveSkill(ctx, mark.sourceSkillId);
    if (!caster || !caster.alive || !skill) continue;
    executeSkillOutputs(ctx, caster, skill, [target], [
      { kind: 'physical_damage', rate: mark.rate, ignoresTroopCounter: true, ignoresDefense: true },
    ]);
    mark.triggers += 1;
    if (mark.triggers >= mark.maxTriggers) {
      target.statuses = target.statuses.filter((s) => s !== mark);
    }
  }
}

/**
 * 忠克猛烈：施法者下一次行动开始时，清除其施加的「受击追加攻击」标记（官方「直到陈到下回合行动前」）。
 * 标记挂在目标身上，故不能走目标自己的 markStatusesOnActStart，需要在**施法者**行动时全局清扫。
 */
function expireRetaliateOnCasterAct(ctx: CombatContext, actor: UnitState): void {
  for (const u of [...ctx.myTeam, ...ctx.enemyTeam]) {
    u.statuses = u.statuses.filter(
      (s) =>
        !(
          s.type === 'retaliate' &&
          s.sourceUnitId === actor.general.id &&
          s.appliedRound < ctx.currentRound
        ),
    );
  }
}
