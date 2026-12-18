/**
 * 内置战法数据（v0.4：主动/准备/追击/指挥/被动）
 * 全部数值严格按《通用战法调研.md》描述（满级效果）。
 * 治疗战法恢复率成长率以《谋略战法受谋略成长调研.md》§七为准，不得用 0.7 惯例估。
 */
import type { CreateStatus, Skill, SkillOutput } from '../engine/types';
import { HUGE_MODIFIER_RATE } from '../engine/formulas';
import { BAIJIA_SKILLS } from './baijia';

/**
 * 举抑臧否（许劭）单属性效果组：随机选取属性后一次性结算的四段 ——
 * ① 该属性最低的敌军单体 −20（受谋略）；② 60% 概率 犹豫/怯战/围困 之一；
 * ③ 该属性最高的友军单体 +20（受谋略）；④ 60% 概率 先手/洞察/无视规避 之一。
 * 持续时间口径（官方「持续 1 回合」）：新口径（2026-09-18）下行动中施加的状态在携带者行动**结束后**递减，
 * duration 即官方字面回合数 = 目标接下来 N 次行动 → 控制 / 属性 / 洞察一律 duration 1；
 *  - 先手（priority）：duration 1（只影响下一回合出手顺序；duration 2 会连吃两次排序）；
 *  - 无视规避：消耗制（由下一次造成伤害消耗，tick 不递减）→ duration 999 占位。
 */
function juyizangfouOption(attr: 'attack' | 'defense' | 'strategy'): SkillOutput[] {
  const statStatus = (amount: number): CreateStatus => {
    switch (attr) {
      case 'attack':
        return { type: 'attack_buff', amount, duration: 1, strategyScaled: true, growthRate: 0.1 };
      case 'defense':
        return { type: 'defense_buff', amount, duration: 1, strategyScaled: true, growthRate: 0.1 };
      case 'strategy':
        return { type: 'strategy_buff', amount, duration: 1, strategyScaled: true, growthRate: 0.1 };
    }
  };
  return [
    { kind: 'inflict_status', targetPick: `lowest_${attr}_enemy`, status: statStatus(-20) },
    {
      kind: 'inflict_status',
      targetPick: `lowest_${attr}_enemy`,
      chance: 0.6,
      status: [
        { type: 'hesitation', duration: 1 },
        { type: 'cowardice', duration: 1 },
        { type: 'siege', duration: 1 },
      ],
    },
    { kind: 'inflict_status', targetPick: `highest_${attr}_ally`, status: statStatus(20) },
    {
      kind: 'inflict_status',
      targetPick: `highest_${attr}_ally`,
      chance: 0.6,
      status: [
        { type: 'priority', duration: 1 },
        { type: 'insight', duration: 1 },
        { type: 'ignore_evasion', duration: 999 },
      ],
    },
  ];
}

/**
 * 乱政（十常侍）负面效果池：官方 10 个效果，每次执行随机 1 个（引擎 `inflict_status` 的 status 数组口径，
 * 逐目标 `ctx.rng.int` 抽取 —— 奇佐鬼谋先例）。数值见下方 `luanzheng` 条目注释：
 * 满级值 = 包内 f13 + 0.4×f12，受属性成长率 = f12 / 200。
 */
const LUANZHENG_STATUSES: CreateStatus[] = [
  { type: 'unrest', duration: 2, rate: 100 },
  { type: 'panic', duration: 2, rate: 60, growthRate: 0.5 },
  { type: 'burning', duration: 2, rate: 60, growthRate: 0.5 },
  { type: 'sorcery', duration: 2, rate: 60, growthRate: 0.5 },
  { type: 'confusion', duration: 2 },
  { type: 'hesitation', duration: 2 },
  { type: 'rampage', duration: 2 },
  { type: 'cowardice', duration: 2 },
  { type: 'taunt', duration: 2, targetId: '' },
  { type: 'siege', duration: 2 },
];

/**
 * 光武中兴「额外派遣」段（刘秀 h841）：对 5 距离内敌方随机发动落雷 / 落石 / 绝水遏敌中的 1 个战法。
 * 每次调用**新建**对象——同一份战法里会被 heal 钩子与主输出多次引用，共享实例会被觉醒缩放重复改写。
 * 子战法各自带 `combo_tag`（回合内集齐 3 个 → 敌军全体士气 −20，见 `skill.roundCombo`）：
 *  - 落雷：单体 148%（受谋略，1.35/点）+ 混乱 1 回合
 *  - 落石：群体 2 92.2%（0.89/点）+ 防御 −5.2 1 回合
 *  - 绝水遏敌：群体 2~3 230%（2.25/点）+ 围困 1 回合（「无法恢复兵力」）
 */
function guangwuDispatch(): SkillOutput {
  return {
    kind: 'random_pick',
    count: 1,
    options: [
      [
        {
          kind: 'combo_tag',
          key: 'luolei',
          label: '落雷',
          targetSide: 'enemy',
          targetMode: 'random_single',
          outputs: [
            {
              kind: 'strategy_damage',
              rate: 148,
              strategyScaled: true,
              growthRate: 1.35,
            },
            { kind: 'inflict_status', status: { type: 'confusion', duration: 1 } },
          ],
        },
      ],
      [
        {
          kind: 'combo_tag',
          key: 'luoshi',
          label: '落石',
          targetSide: 'enemy',
          targetMode: 'group',
          groupCount: 2,
          outputs: [
            {
              kind: 'strategy_damage',
              rate: 92.2,
              strategyScaled: true,
              growthRate: 0.89,
            },
            {
              kind: 'inflict_status',
              status: { type: 'defense_buff', amount: -5.2, duration: 1 },
            },
          ],
        },
      ],
      [
        {
          kind: 'combo_tag',
          key: 'jueshui',
          label: '绝水遏敌',
          targetSide: 'enemy',
          targetMode: 'group',
          groupCount: [2, 3],
          outputs: [
            {
              kind: 'strategy_damage',
              rate: 230,
              strategyScaled: true,
              growthRate: 2.25,
            },
            { kind: 'inflict_status', status: { type: 'siege', duration: 1 } },
          ],
        },
      ],
    ],
  };
}

export const SKILL_REGISTRY: Record<string, Skill> = {
  /** 突进（D 主动）：距离1，25%，敌军单体，攻击伤害 115% */
  tujin: {
    id: 'tujin',
    name: '突进',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.25,
    targetMode: 'random_single',
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 115 }],
  },
  /** 凿穿（C 主动）：距离2，25%，敌军单体，攻击伤害 135% */
  zaochuan: {
    id: 'zaochuan',
    name: '凿穿',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.25,
    targetMode: 'random_single',
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 135 }],
  },
  /** 夹攻（C 主动）：距离4，45%，敌军群体1-2目标，谋略 89.6%（受谋略，成长率 0.945/点） */
  jiagong: {
    id: 'jiagong',
    name: '夹攻',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.45,
    targetMode: 'group',
    tags: ['damage'],
    output: [{ kind: 'strategy_damage', rate: 89.6, strategyScaled: true, growthRate: 0.945 }],
  },

  // ─── 三将主战法 ───

  /** 方阵突击（太史慈主战法）：追击，普攻后对目标再攻 200% 攻击伤害 + 混乱 1 回合 */
  fangzhen_tuji: {
    id: 'fangzhen_tuji',
    name: '方阵突击',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.3,
    tags: ['damage', 'confusion'],
    output: [
      { kind: 'physical_damage', rate: 200 },
      { kind: 'inflict_status', status: { type: 'confusion', duration: 1 } },
    ],
  },
  /**
   * 盛气横凌（文鸯主战法·追击）：普通攻击后对攻击目标猛攻 260%。
   * 再按目标生效士气分支：高昂（>100）陷入混乱 1 回合；一般或低落（≤100）额外攻击 80%~160%。
   */
  shengqi_hengling: {
    id: 'shengqi_hengling',
    name: '盛气横凌',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.5,
    tags: ['damage', 'confusion'],
    output: [
      { kind: 'physical_damage', rate: 260 },
      {
        kind: 'morale_branch',
        high: [{ kind: 'inflict_status', status: { type: 'confusion', duration: 1 } }],
        low: [{ kind: 'physical_damage', rate: [80, 160] }],
      },
    ],
  },
  /** 玄武洰流（周瑜主战法）：1 回合准备，全体 150% 谋略（受谋略）+ 怯战 2 回合 */
  xuanwu_fuliu: {
    id: 'xuanwu_fuliu',
    name: '玄武洰流',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'all',
    tags: ['damage', 'cowardice'],
    output: [
      { kind: 'strategy_damage', rate: 150, strategyScaled: true, growthRate: 1.5 },
      { kind: 'inflict_status', status: { type: 'cowardice', duration: 2 } },
    ],
  },
  /** 九锡黄龙（孙权主战法）：主动，移除我军全体有害效果 + 2 层规避 */
  jiuxi_huanglong: {
    id: 'jiuxi_huanglong',
    name: '九锡黄龙',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'all',
    tags: ['immunity', 'evasion'],
    output: [
      { kind: 'remove_debuffs' },
      { kind: 'grant_evasion', stacks: 2 },
    ],
  },

  // ─── 装配战法（T7 实验）───

  /** 先驱突击（A 一类指挥）：战斗开始后前3回合，先手、每回合两次普攻、攻击属性+30。准备阶段释放一次，效果由 buff 延续 */
  xianqu_tuji: {
    id: 'xianqu_tuji',
    name: '先驱突击',
    type: 'command',
    phase: 'prep',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    priorityRounds: 3,
    retainAfterDeath: true,
    tags: ['combo', 'attack_buff'],
    output: [
      { kind: 'inflict_status', status: { type: 'combo', duration: 3 } },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: 30, duration: 3 } },
    ],
  },
  /** 战必断金（S 一类指挥·预备负面）：准备阶段锁定敌军群体2目标为怯战预备，前3回合目标行动时 90% 判定怯战（持续1回合）。战法只释放一次 */
  zhanbi_duanjin: {
    id: 'zhanbi_duanjin',
    name: '战必断金',
    type: 'command',
    phase: 'prep',
    range: 4,
    triggerRate: 1,
    targetMode: 'group',
    roundRepeat: { startRound: 1, endRound: 3, rate: 0.9 },
    retainAfterDeath: true,
    tags: ['cowardice'],
    output: [{ kind: 'inflict_status', status: { type: 'cowardice', duration: 1 } }],
  },
  /** 白衣渡江（吕蒙主战法·一类指挥）：前2回合怯战预备（2目标群体）+ 第3回合对敌军全体发动 215% 无视规避谋略攻击。伤害按准备时兵力/属性结算 */
  baiyi_dujiang: {
    id: 'baiyi_dujiang',
    name: '白衣渡江',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    roundRepeat: { startRound: 1, endRound: 2, rate: 1, targetMode: 'group' },
    delayedOutput: { atRound: 3, targetMode: 'all', output: [{ kind: 'strategy_damage', rate: 215, strategyScaled: true, growthRate: 2.25, ignoresEvasion: true }] },
    retainAfterDeath: true,
    tags: ['cowardice', 'damage'],
    output: [{ kind: 'inflict_status', status: { type: 'cowardice', duration: 1 } }],
  },
  /** 奋疾先登（乐进主战法·二类指挥·行动叠层）：每回合行动时使自身攻击伤害提升 8%，
   *  与场上所有存活单位速度对比：速度高于目标 70% 几率额外 +8%，低于或等于目标 30% 几率额外 +8%；
   *  本战法增伤达到 40%（5 层）时，对距离 3 以内敌军群体发动一次攻击（伤害率 190%），
   *  发动后增伤层数清空，并使攻击目标速度属性降低 20（可叠加、持续到战斗结束） */
  fenji_xiandeng: {
    id: 'fenji_xiandeng',
    name: '奋疾先登',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 5,
    triggerRate: 1,
    targetMode: 'group',
    tags: ['damage_boost', 'speed_buff', 'damage'],
    actLayer: {
      perLayer: 8,
      cap: 40,
      speedHigherChance: 0.7,
      speedLowerOrEqualChance: 0.3,
      range: 3,
      speedReduce: 20,
      targetMode: 'group',
    },
    output: [{ kind: 'physical_damage', rate: 190 }],
  },
  /** 银龙冲阵（赵云主战法·主动）：随机对敌军单体发动 2 次攻击（伤害率 150%），每次目标独立判断；
   *  并使首次攻击的目标受到的攻击和策略攻击伤害提高 20%（受攻击属性影响，每点 +0.1%），
   *  持续至战斗结束，最多可叠加 3 次 */
  yinlong_chongzhen: {
    id: 'yinlong_chongzhen',
    name: '银龙冲阵',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.5,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'damage_boost'],
    output: [
      {
        kind: 'physical_damage',
        rate: 150,
        targetMode: 'random_single',
        markTakenBoost: { rate: 20, growthRate: 0.1, duration: 999, maxStacks: 3 },
      },
      { kind: 'physical_damage', rate: 150, targetMode: 'random_single' },
    ],
  },
  /** 奇兵拒北（魏延主战法·二类指挥）：每回合行动时判定，30% 起始发动率（未生效+5%）。生效：对敌军大营+中军各打一次 180%，并借速度最高友军对二者各打一次 120~180%。伤害率每次随机。按位置选目标 → 锁定全体敌军，执行时过滤大营/中军 */
  qibing_jubei: {
    id: 'qibing_jubei',
    name: '奇兵拒北',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    dynamicTriggerRate: { base: 0.3, increment: 0.05 },
    tags: ['damage'],
    output: [
      { kind: 'positional_physical_damage', positions: ['大营', '中军'], rate: 180, source: 'self' },
      { kind: 'positional_physical_damage', positions: ['大营', '中军'], rate: [120, 180], source: 'fastest_ally' },
    ],
  },
  /** 持节镇西（卫瓘主战法·一类指挥·常驻伤害前叠层）：友军每次造成攻击伤害前攻击+（受卫瓘攻击影响）、策略伤害前谋略+（受卫瓘谋略影响）、受到伤害前防御+（受卫瓘防御影响），各可叠4层，每层持续1回合（回合结束掉1层）；每层基值 22、成长率 0.15/点 */
  chijie_zhenxi: {
    id: 'chijie_zhenxi',
    name: '持节镇西',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    retainAfterDeath: true,
    tags: ['attack_buff', 'defense_buff', 'strategy_buff'],
    stackBuff: {
      onAttack: { maxStacks: 4, perStack: 22, growthRate: 0.15 },
      onStrategy: { maxStacks: 4, perStack: 22, growthRate: 0.15 },
      onDefense: { maxStacks: 4, perStack: 22, growthRate: 0.15 },
    },
    output: [],
  },
  /** 神兵天降（S 一类指挥·增减伤）：战斗开始后前3回合，使敌军群体受到攻击和策略攻击时的伤害提高30%（受谋略影响，成长率0.15/点） */
  shenbing_tianjiang: {
    id: 'shenbing_tianjiang',
    name: '神兵天降',
    type: 'command',
    phase: 'prep',
    range: 4,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage_boost'],
    output: [{ kind: 'grant_damage_boost', rate: 30, growthRate: 0.15, duration: 3 }],
  },
  /** 大赏三军（S 一类指挥·增减伤）：战斗开始后前3回合，使我军群体进行攻击和策略攻击时的伤害提高30%（受谋略影响，成长率0.15/点） */
  dashang_sanjun: {
    id: 'dashang_sanjun',
    name: '大赏三军',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'ally',
    tags: ['damage_boost'],
    output: [{ kind: 'grant_damage_boost', rate: 30, growthRate: 0.15, duration: 3, direction: 'caused' }],
  },
  /** 温酒斩将（A 追击）：普攻后对攻击目标再次发动猛攻（攻击伤害 200%） */
  wenjiu_zhanjiang: {
    id: 'wenjiu_zhanjiang',
    name: '温酒斩将',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.35,
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 200 }],
  },
  /** 浑水摸鱼（S 主动）：1 回合准备，使敌军群体陷入混乱状态，持续 2 回合 */
  hunshui_moyu: {
    id: 'hunshui_moyu',
    name: '浑水摸鱼',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    tags: ['confusion'],
    output: [{ kind: 'inflict_status', status: { type: 'confusion', duration: 2 } }],
  },
  /** 疮痍累身（周泰主战法·被动）：战斗开始后使自身受到的所有伤害降低 84.0%（受攻击伤害 / 受策略伤害
   *  两条各自独立的衰减轨），每当受到该类型伤害后，此类型减伤降低 1/12（12 份受击衰减，decayFifths）；
   *  位于前锋及中军时，前 2 回合援护友军全体——官方口径「为其抵挡普通攻击」，故仅普攻转移（cover 状态挂
   *  在施法者自身，由他代为承受，applyDamage 的 basic 分支判定）；同时每次受到伤害后有 50.0% 几率使
   *  攻击属性、防御属性、谋略属性提高 20.0，可叠加、持续直到战斗结束，且首次受到伤害时该效果必定触发
   *  并额外触发 1 次（onHurt.firstGuaranteed）。 */
  chuangyi_leishen: {
    id: 'chuangyi_leishen',
    name: '疮痍累身',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['damage_reduce', 'buff_attack', 'buff_defense', 'buff_strategy', 'cover'],
    output: [
      // ① 受攻击伤害降低 84%，每受该类型伤害 −1/12
      { kind: 'inflict_status', target: 'self', status: { type: 'damage_reduce', rate: 0.84, duration: 999, decayFifths: 12, damageType: 'physical' } },
      // ② 受策略伤害降低 84%，与①各自独立衰减
      { kind: 'inflict_status', target: 'self', status: { type: 'damage_reduce', rate: 0.84, duration: 999, decayFifths: 12, damageType: 'strategy' } },
      // ③ 位于前锋及中军时前 2 回合援护友军全体（施法者站位条件；cover 挂自身 = 自己代为承受）
      { kind: 'inflict_status', target: 'self', casterPositions: ['前锋', '中军'], status: { type: 'cover', duration: 2 } },
    ],
    onHurt: {
      victim: 'self',
      rate: 0.5,
      firstGuaranteed: true,
      applyTo: 'victim',
      output: [
        { kind: 'inflict_status', status: { type: 'attack_buff', amount: 20, duration: 999, stack: true } },
        { kind: 'inflict_status', status: { type: 'defense_buff', amount: 20, duration: 999, stack: true } },
        { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 20, duration: 999, stack: true } },
      ],
    },
  },
  /** 步步为营（A 被动）：使自身受到的所有伤害降低 11%，每回合开始额外叠加一次，持续直到战斗结束 */
  bubu_weiyin: {
    id: 'bubu_weiyin',
    name: '步步为营',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['damage_reduce'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.11, duration: 999, stack: true } }],
  },
  /** 青囊秘要（B 被动）：战斗中每回合都会恢复一定兵力（恢复率 150%，固定倍率，不受谋略） */
  qingnang_miyao: {
    id: 'qingnang_miyao',
    name: '青囊秘要',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['heal'],
    output: [{ kind: 'heal', rate: 150, strategyScaled: false, growthRate: 0 }],
  },

  // ─── 冲突规则对照战法（v0.4）───

  /** 措手不及（B 一类指挥·预备负面）：准备阶段锁定敌军群体，战斗开始后第 4 回合起目标行动时每回合 80% 几率怯战（持续3回合）。战法只释放一次 */
  cuoshou_buji: {
    id: 'cuoshou_buji',
    name: '措手不及',
    type: 'command',
    phase: 'prep',
    range: 4,
    triggerRate: 1,
    targetMode: 'group',
    roundRepeat: { startRound: 4, endRound: 8, rate: 0.8 },
    retainAfterDeath: true,
    tags: ['cowardice'],
    output: [{ kind: 'inflict_status', status: { type: 'cowardice', duration: 3 } }],
  },
  /** 避其锋芒（S 一类指挥）：战斗开始后前 3 回合，使我军群体受到攻击和策略攻击的伤害降低 30%（受谋略，成长率 0.15/点） */
  biqi_fengmang: {
    id: 'biqi_fengmang',
    name: '避其锋芒',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'ally',
    tags: ['damage_reduce'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.3, duration: 3, strategyScaled: true, growthRate: 0.15 } }],
  },
  /** 共饮避世（A 一类指挥）：使我军群体受到的伤害降低 28%（每次造成伤害时该效果降低 1/7，暂未建模） */
  gongyin_bishi: {
    id: 'gongyin_bishi',
    name: '共饮避世',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'group',
    tags: ['damage_reduce'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.28, duration: 999 } }],
  },

  // ─── 数据库武将主战法（v0.6，逐个实现）───

  /** 千里单骑（魏·关羽主战法）：追击，普攻后对攻击目标再次发动攻击 200%，并借此恢复一定兵力（30%） */
  qianli_danqi: {
    id: 'qianli_danqi',
    name: '千里单骑',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.5,
    tags: ['damage', 'heal'],
    output: [
      { kind: 'physical_damage', rate: 200 },
      { kind: 'heal', rate: 30, strategyScaled: false, growthRate: 0, target: 'self' },
    ],
  },
  /** 樊渊泅囚（蜀·关羽主战法）：1 回合准备，对敌军全体发动一次猛攻 190% + 犹豫 1 回合 */
  fanyuan_qiou: {
    id: 'fanyuan_qiou',
    name: '樊渊泅囚',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'all',
    tags: ['damage', 'hesitation'],
    output: [
      { kind: 'physical_damage', rate: 190 },
      { kind: 'inflict_status', status: { type: 'hesitation', duration: 1 } },
    ],
  },
  /** 枭姬（孙尚香主战法）：1 回合准备，对敌军全体发动一次攻击 160%，并随机对敌军群体 2 目标再度发动一次攻击 140% */
  xiaoji: {
    id: 'xiaoji',
    name: '枭姬',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'all',
    tags: ['damage'],
    output: [
      { kind: 'physical_damage', rate: 160 },
      { kind: 'physical_damage', rate: 140, targetMode: 'group' },
    ],
  },
  /** 上将潘凤（潘凤主战法）：对敌军单体发动一次猛攻 355%，下一回合内自身陷入混乱 */
  shangjiang_panfeng: {
    id: 'shangjiang_panfeng',
    name: '上将潘凤',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.8,
    targetMode: 'random_single',
    tags: ['damage', 'confusion'],
    output: [
      { kind: 'physical_damage', rate: 355 },
      { kind: 'inflict_status', status: { type: 'confusion', duration: 1 }, target: 'self' },
    ],
  },
  /** 将倾之柱（卢植主战法）：对敌军群体发动一次策略攻击 85%，使自身受到攻击与策略攻击的伤害下降 49%，持续 2 回合 */
  jiangqing_zhizhu: {
    id: 'jiangqing_zhizhu',
    name: '将倾之柱',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'group',
    tags: ['damage', 'damage_reduce'],
    output: [
      { kind: 'strategy_damage', rate: 85, strategyScaled: true, growthRate: 0.625 },
      // 减伤 49% 受谋略成长 0.175/点（包内 20000712/20000713：const 35 + intel 35 ⇒ 值@80 = (35+14)/100 = 49%、成长 35/200）
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.49, strategyScaled: true, growthRate: 0.175, duration: 2 }, target: 'self' },
    ],
  },
  /** 血溅黄砂（马超主战法·战斗开始被动）：以无法发动主动战法为代价，使自身进行攻击时的伤害提高 120%（以全局增伤近似） */
  xuejian_huangsha: {
    id: 'xuejian_huangsha',
    name: '血溅黄砂',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'physical', rate: 1.2, duration: 999, direction: 'caused' }, target: 'self' }],
  },

  // ─── 批量2（v0.6.2）───

  /**
   * 当敌制决（于禁主战法·二类指挥·战斗开始一次性）：
   * 自身受到伤害降低 50%；受到伤害后使伤害来源受到的伤害提升 8%（受防御，成长 0.026/点），可叠加至战斗结束。
   * 反制走 onHurt.applyTo:'source'；准备阶段只跑减伤（battleStartOnce）。
   */
  dangdi_zhijue: {
    id: 'dangdi_zhijue',
    name: '当敌制决',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    battleStartOnce: true,
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_reduce', 'damage_boost'],
    onHurt: {
      victim: 'self',
      applyTo: 'source',
      output: [
        {
          kind: 'inflict_status',
          status: {
            type: 'damage_boost',
            rate: 0.08,
            duration: 999,
            direction: 'taken',
            defenseScaled: true,
            growthRate: 0.026,
            stack: true,
          },
        },
      ],
    },
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.5, duration: 999 }, target: 'self' }],
  },
  /** 闭月（貂蝉主战法）：1 回合准备，使敌军群体陷入暴走状态（进行无差别攻击），并使其防御属性降低 29，持续 3 回合 */
  biyue: {
    id: 'biyue',
    name: '闭月',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['rampage', 'defense_buff'],
    output: [
      { kind: 'inflict_status', status: { type: 'rampage', duration: 3 } },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -29, strategyScaled: true, growthRate: 0.175, duration: 3 } },
    ],
  },
  /** 金吾飞将（吕布主战法）：对敌军单体发动一次猛攻 275%，并使其陷入混乱状态，持续 2 回合（「对混乱/暴走目标优先」条件简化） */
  jinwu_feijiang: {
    id: 'jinwu_feijiang',
    name: '金吾飞将',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'confusion'],
    output: [
      { kind: 'physical_damage', rate: 275 },
      { kind: 'inflict_status', status: { type: 'confusion', duration: 2 } },
    ],
  },
  /** 奇佐鬼谋（郭嘉主战法，S2）：自身+友军单体谋略 +22（2 回合），敌军群体 2 目标随机陷入混乱/暴走/怯战/犹豫 1 种（2 回合） */
  qizuo_guimou: {
    id: 'qizuo_guimou',
    name: '奇佐鬼谋',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['strategy_buff', 'confusion', 'rampage', 'cowardice', 'hesitation'],
    output: [
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 22, percent: true, duration: 2 }, targetSide: 'self' },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 22, percent: true, duration: 2 }, targetSide: 'ally', targetMode: 'random_single', excludeSelf: true },
      { kind: 'inflict_status', status: [
        { type: 'confusion', duration: 2 },
        { type: 'rampage', duration: 2 },
        { type: 'cowardice', duration: 2 },
        { type: 'hesitation', duration: 2 },
      ] },
    ],
  },
  /** 密谋定蜀（庞统主战法，S2）：敌军群体进行攻击和策略攻击的伤害降低 30%（受谋略，成长率待确认沿用 0.25）
   *  + 恐慌 143%（官方现行，受谋略，成长率 1.5）+ 妖术诅咒 133%（受谋略，成长率 1.225：试图发动追击战法时触发）；
   *  每次发动后自身造成策略攻击伤害 +5%（受谋略，成长待确认沿用 0.05）可叠加至战斗结束。
   *  解包 effect：攻击伤害降低 + 策略攻击伤害降低 = 造成侧（damage_boost direction caused 负值），不是受到侧 damage_reduce。 */
  mimou_dingshu: {
    id: 'mimou_dingshu',
    name: '密谋定蜀',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage_boost', 'panic', 'curse'],
    output: [
      { kind: 'inflict_status', status: { type: 'damage_boost', rate: -0.3, duration: 2, direction: 'caused', strategyScaled: true, growthRate: 0.25 } },
      { kind: 'inflict_status', status: { type: 'panic', duration: 2, rate: 143, growthRate: 1.5 } },
      { kind: 'inflict_status', status: { type: 'curse', duration: 2, rate: 133, growthRate: 1.225 } },
      { kind: 'inflict_status', status: { type: 'damage_boost', rate: 0.05, duration: 999, direction: 'caused', damageType: 'strategy', strategyScaled: true, growthRate: 0.05, stack: true }, targetSide: 'self' },
    ],
  },
  /** 火势风威（陆逊主战法，S2）：1 回合准备，敌军全体策略攻击 111%（受谋略，成长率 0.95/点）+ 引燃标记 221%（受谋略，成长率 2.45/点：
   *  受到下一次伤害时额外引发一次燃烧，触发后移除） */
  huoshi_fengwei: {
    id: 'huoshi_fengwei',
    name: '火势风威',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.45,
    targetMode: 'all',
    targetSide: 'enemy',
    tags: ['damage', 'burning', 'ignite'],
    output: [
      {
        kind: 'conditional',
        require: { enemyHasAnyStatuses: ['burning'] },
        outputs: [{ kind: 'strategy_damage', rate: 169, strategyScaled: true, growthRate: 0.95 }],
      },
      {
        kind: 'conditional',
        unless: { enemyHasAnyStatuses: ['burning'] },
        outputs: [{ kind: 'strategy_damage', rate: 111, strategyScaled: true, growthRate: 0.95 }],
      },
      { kind: 'inflict_status', status: { type: 'ignite', duration: 999, rate: 221, growthRate: 2.45 } },
    ],
  },
  /** 辕门射戟（群弓吕布 SP 主战法）：对敌军群体发动二次无视兵种相克的攻击（140%，每次攻击目标独立选择，
   *  目标数 50% 概率 2 个 / 50% 概率 3 个）；第一次攻击命中后对目标施加「造成攻击伤害大幅降低」debuff
   *  （哨兵 `-HUGE_MODIFIER_RATE` = −1000%；buffMult 10% 伤害下限 → 强制造成伤害 min 10%，官方「持续 1 回合」→ duration 1；
   *  新口径下行动中施加的状态在携带者行动结束后递减，duration 即字面回合数 = 目标接下来 1 次行动）；
   *  包内机制码 301 攻击伤害 / 532 攻击伤害降低 / 771 无视兵种相克：
   *  - 两段攻击都带 `ignoresTroopCounter`（兵种相克减伤不参与本战法）；
   *  - 首击 debuff 带 `attackOnly`（官方「进行攻击的伤害」，与闪击同口径，策略伤害不吃）。 */
  yuanmen_sheji: {
    id: 'yuanmen_sheji',
    name: '辕门射戟',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'group',
    targetSide: 'enemy',
    groupCount: [2, 3],
    tags: ['damage', 'damage_boost'],
    output: [
      {
        kind: 'physical_damage',
        rate: 140,
        targetMode: 'group',
        groupCount: [2, 3],
        ignoresTroopCounter: true,
        markCausedReduce: { rate: -HUGE_MODIFIER_RATE, duration: 1, attackOnly: true },
      },
      { kind: 'physical_damage', rate: 140, targetMode: 'group', groupCount: [2, 3], ignoresTroopCounter: true },
    ],
  },
  /**
   * 平壑拒吴（曹仁主战法）：对敌军群体发动一次攻击 210%，并使敌军群体陷入怯战状态，无法进行普通攻击，持续 2 回合
   * （「防御/兵力最低单体各一击」简化）。
   * 发动率 35% → **40%**：客户端 2026-11-04 热更 `tb_cfg_hero` 100585 的 `balance_activity_id 0→20318` /
   * `balance_skill_reset 0→1` 生效方向 = 平壑拒吴 200836 本行 `probability` 35→40（伤害率 210%、怯战 2 回合未动）。
   * 取证见 `docs/逆向对拍/宝物与曹仁加强取证-2026-11-04.md`。
   */
  pinghe_juwu: {
    id: 'pinghe_juwu',
    name: '平壑拒吴',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage', 'cowardice'],
    output: [
      { kind: 'physical_damage', rate: 210 },
      { kind: 'inflict_status', status: { type: 'cowardice', duration: 2 } },
    ],
  },
  /** 金匮要略（张机主战法·一类指挥）：战斗开始后前 3 回合，使我军全体受到的所有伤害降低 20.4%
   *  （受谋略影响，成长率 0.18/点），同时使我军全体受到伤害时有 50% 几率恢复一定兵力
   *  （恢复率 80%，受谋略影响，成长率 0.75/点）。
   *  战法词条：受到的攻击伤害降低 + 受到的谋略伤害降低 +（持续型急救）满足条件后执行效果恢复兵力——
   *  同为指挥战法的持续型急救冲突，先施加者生效（张机 vs 刘备皇裔流离）。前 3 回合到期后急救与减伤一并移除 */
  jinkui_yaolue: {
    id: 'jinkui_yaolue',
    name: '金匮要略',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    tags: ['damage_reduce', 'first_aid', 'heal'],
    output: [
      // 减伤 20.4% 受谋略成长 0.13/点（包内 20077301/20077302：const 10 + intel 26 ⇒ 值@80 = 20.4%、成长 26/200）
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.204, duration: 3, strategyScaled: true, growthRate: 0.13 } },
      { kind: 'grant_first_aid', rate: 50, healRate: 80, healGrowthRate: 0.75, duration: 3 },
    ],
  },
  /**
   * 谋议宏图（司马炎主战法·一类指挥）：官方口径「战斗开始后**首回合**」。
   * 准备阶段只释放并锁定我军全体（不结算）；效果在第 1 回合 `round_start` 后结算一次：
   *  - 减伤 30%（受谋略，成长率 0.175/点）按 8/8 挂上；第 1 回合 8/8，第 2 回合起每回合回合前 −1/8（第 8 回合 1/8）。
   *  - 士气每回合开始 +8（`roundStartRepeat`，同战法累加）：第 1 回合 +8、第 2 回合 +16、第 3 回合 +24。
   * 基准时点（用户口径 2026-09-18）：`settleOnFirstRound`——准备阶段不计数，第 1 回合才开始计数 8/8。
   * 不同指挥战法的士气提高冲突、数值取较高。
   */
  mouyi_hongtu: {
    id: 'mouyi_hongtu',
    name: '谋议宏图',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    settleOnFirstRound: true,
    tags: ['damage_reduce', 'morale_boost'],
    roundStartRepeat: {
      output: [{ kind: 'inflict_status', status: { type: 'morale_boost', amount: 8, duration: 999, stack: true } }],
    },
    output: [
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.3, duration: 999, strategyScaled: true, growthRate: 0.175, decayEighths: 8 } },
    ],
  },
  /** 皇裔流离（刘备主战法·一类指挥）：开始前准备回合阶段释放一次，使我军全体（三目标）受到伤害时有 50% 几率恢复一定兵力
   *  （恢复率 68%，受谋略属性影响，成长率 0.6/点：谋略 80 → 68%、谋略 200 → 140%；
   *  包内 `tb_cfg_skill_detail` 20001601 constant 20 / intel 120 印证，子战法 21101601 constant 5 = 每次 +5%）。该效果总生效次数每达到 3 次，
   *  生效几率提升 5% 可叠加（50% → 55% → 60%…）。战法词条：持续型急救（受击触发恢复）——
   *  同为指挥战法的持续型急救冲突，先施加者生效（典型：刘备皇裔流离 vs 张机金匮要略）。战报统计为回复触发次数/回复兵力 */
  huangyi_liuli: {
    id: 'huangyi_liuli',
    name: '皇裔流离',
    type: 'command',
    phase: 'prep',
    range: 0,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['first_aid', 'heal'],
    output: [
      {
        kind: 'grant_first_aid',
        rate: 50,
        healRate: 68,
        healGrowthRate: 0.6,
        triggerUp: { every: 3, increment: 5 },
      },
    ],
  },
  /** 献刀七星（曹操·汉**四星**主战法·主动）：对敌军单体发动一次猛攻 275%，并使其速度属性降低 28，持续 2 回合 */
  xiandao_qixing: {
    id: 'xiandao_qixing',
    name: '献刀七星',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.3,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'debuff_speed'],
    output: [
      { kind: 'physical_damage', rate: 275 },
      // 速度 −28 受谋略成长 0.1/点（包内 20004202：const 2000 + intel 2000 ⇒ 值@80 = 28 点、成长 2000/20000）
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: -28, strategyScaled: true, growthRate: 0.1, duration: 2 } },
    ],
  },
  /**
   * 举义诛暴（曹操·汉**五星** h42 主战法）：主动 S，距离 5，发动率 40%，目标「敌军群体（2 个目标）」。
   * 官方满级描述：`对敌军群体发动一次攻击（伤害率150.0%），并使其全属性下降5.0%（受攻击属性影响），
   *   敌军群体受到下2次伤害时，都有50.0%几率陷入怯战、犹豫、混乱、暴走状态之一，持续1回合`。
   * 来源：解包 `tb_cfg_hero` 100804（汉·五星·骑·距离 3·base 76/88/72/78·grow 1.48/2.32/1.38/1.16）
   *   的 `skill_init = 200287`；`tb_cfg_skill` 200287 概率 40/40、距离 5、type 3(主动)、main_detail 20028701。
   *
   * 解包逐槽实测（`tb_cfg_skill_detail`，换算公式见 `docs/` 与 20002301 魏武之世锚点）：
   *   ① 20028701 effect301：constant_param 150 / intel_param 0 / attack_max 2 → **伤害率 150%**、2 目标；
   *   ② 20028702~05 effect201/202/203/204（攻击/防御/谋略/速度属性降低）：
   *      constant 3,800,000 / intel 3,000,000 → 属性% = (const + 0.4×intel)/10⁶ = **5.0%**、
   *      成长率 = intel/(2×10⁸) = **0.015/点（受攻击属性）**、available_round 1 → **持续 1 回合**；
   *      （与 魏武之世 20002301 的 const 11,400,000/intel 9,000,000 → 15.0%/0.045 同型，口径已自证）
   *   ③ 20028706 effect123（子技能·有害）→ 子战法 **210287**（名亦为「举义诛暴」、prob 100、desc「子技能，用于控制」）：
   *      21028701~04 = 怯战(eff552) / 犹豫(502) / 混乱(501) / 暴走(503)，各 prob_init=prob_max=**50**、
   *      available_round 1 → **四选一、50% 几率、持续 1 回合**（effect 表三条 replace_type=3 = 先施加者生效）。
   *
   * 引擎落点：「受到下 2 次伤害时各掷 50% 判控制」= 新状态 `hurt_control`
   *   （charges 2 / rate 0.5 / controls 四控 / controlDuration 1；判定走施法者士气修正，见 action.ts
   *   `triggerHurtControlMark`）——与破凰「条件妖术」同型的「挂在敌方身上、按其受击次数消耗」范式。
   * 四维下降为 `percent: true` + `attackScaled: true` + `growthRate: 0.015`（受攻击属性，官方明写）。
   */
  juyi_zhubao: {
    id: 'juyi_zhubao',
    name: '举义诛暴',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: [
      'damage',
      'debuff_attack',
      'debuff_defense',
      'debuff_strategy',
      'debuff_speed',
      'cowardice',
      'hesitation',
      'confusion',
      'rampage',
    ],
    output: [
      { kind: 'physical_damage', rate: 150 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -5, percent: true, attackScaled: true, growthRate: 0.015, duration: 1 } },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -5, percent: true, attackScaled: true, growthRate: 0.015, duration: 1 } },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -5, percent: true, attackScaled: true, growthRate: 0.015, duration: 1 } },
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: -5, percent: true, attackScaled: true, growthRate: 0.015, duration: 1 } },
      {
        kind: 'inflict_status',
        status: {
          type: 'hurt_control',
          rate: 0.5,
          controls: ['cowardice', 'hesitation', 'confusion', 'rampage'],
          charges: 2,
          duration: 1,
        },
      },
    ],
  },

  // ─── 批量3（v0.6.3）───

  /**
   * 动如雷震（公孙瓒主战法）：主动战法，35%，我军群体（有效距离内 2–3 个目标，2:1 —— 2 目标 2/3、3 目标 1/3，见 `GROUP_COUNT_WEIGHTS`）
   * 追击战法发动率 +100 个百分点（上限 100%）、追击战法伤害提升 40%（受速度属性影响），持续 1 回合。
   * 官方有效距离 3（网易技能库 200955）。
   * 受速度成长率 = **0.2532 / 点**（2026-09-16 三点实测反解，用户提供）：
   *   速度 208.8 → 72%、256.9 → 84%、281.4 → 91%（游戏内实读）。
   *   在「基值 40 @ 速度 80 + 1% 粒度八舍九入」口径下三点自洽，反解区间 [0.25273, 0.25382)，
   *   取中点附近 0.2532（≈ 40/158，即 +158 速度使该效果翻倍）。
   * 伤害口径为「追击战法伤害」→ damage_boost 加 skillTypes: ['pursuit']（与发动率过滤一致）。
   */
  dongru_leizhen: {
    id: 'dongru_leizhen',
    name: '动如雷震',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'group',
    targetSide: 'ally',
    groupCount: [2, 3],
    tags: ['damage_boost'],
    output: [
      { kind: 'inflict_status', status: { type: 'trigger_boost', rate: 1, duration: 1, skillTypes: ['pursuit'], additive: true } },
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: 0.4,
          duration: 1,
          direction: 'caused',
          speedScaled: true,
          growthRate: 0.2532,
          skillTypes: ['pursuit'],
        },
      },
    ],
  },
  /**
   * 虎豹督军（曹纯主战法·一类指挥）：官方口径「战斗开始后**首回合**」。
   * 准备阶段只释放并锁定我军群体（有效距离内 2–3 目标，2:1，不结算）；
   * 效果在第 1 回合 `round_start` 后结算：进行攻击的伤害提高 50%，该效果每回合开始时减少 1/8。
   * 8 份衰减时点（用户口径 2026-09-18）：**第 1 回合开始才挂上并计数 8/8** → 第 2 回合 7/8 → … → 第 8 回合 1/8。
   * 官方：指挥 A，有效距离 3（网易技能库 200739；来源 dateyuan/七将主战法调研.md §3.1）。
   * 「受攻击属性影响」成长率 = **0.25/点**（用户实测 2026-09-17：攻击 277.8 → 满层 99%、攻击 266 → 96%；
   * 反解区间 [0.24722, 0.25215)，0.25 = 基值/200 即 +200 攻击翻倍）。
   * 「进行攻击的伤害」沿用既有口径（大赏三军 / 强势 / 冲锋同为不过滤伤害类型）。
   */
  hubao_dujun: {
    id: 'hubao_dujun',
    name: '虎豹督军',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'ally',
    groupCount: [2, 3],
    retainAfterDeath: true,
    settleOnFirstRound: true,
    tags: ['damage_boost'],
    output: [
      {
        kind: 'inflict_status',
        status: { type: 'damage_boost', damageType: 'physical', rate: 0.5, duration: 999, direction: 'caused', attackScaled: true, growthRate: 0.25, decayEighths: 8 },
      },
    ],
  },
  /**
   * 令明负榇（庞德主战法·一类指挥）：战斗开始后前 3 回合，每回合使我军群体（有效距离内 2 目标）
   * 骑兵及步兵攻击造成的伤害提高 6%（同战法累加，满 3 层 18% 停止），持续直到战斗结束；
   * 第 4 回合起进入分兵状态（伤害率 50%），持续直到战斗结束。
   * 官方：指挥 A，有效距离 4（来源 scripts/skill_extra.json + dateyuan 调研）。
   * 「受速度属性影响」成长率未确认 → 留空（split 不给缩放，按基值）。
   * 引擎配套：delayedOutput 新增「非伤害输出」分支（此前只能打伤害），本战法为首个用例。
   */
  lingming_fuchen: {
    id: 'lingming_fuchen',
    name: '令明负榇',
    type: 'command',
    phase: 'prep',
    range: 4,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    retainAfterDeath: true,
    tags: ['damage_boost', 'split'],
    roundRepeat: { startRound: 1, endRound: 3, rate: 1 },
    delayedOutput: {
      atRound: 4,
      targetMode: 'group',
      output: [{ kind: 'inflict_status', status: { type: 'split', duration: 999, rate: 50, speedScaled: true, growthRate: 0.175 } }],
    },
    output: [
      {
        kind: 'inflict_status',
        troopTypes: ['cavalry', 'infantry'],
        status: {
          type: 'damage_boost', damageType: 'physical',
          rate: 0.06,
          duration: 999,
          direction: 'caused',
          stacks: 1,
          maxStacks: 3,
        },
      },
    ],
  },
  /**
   * 怀橘遗亲（陆绩主战法·一类指挥）：每回合开始时，降低自身与我军除大营外友军单体 10 点攻击/防御/谋略，
   * 并提升我军大营 20 点攻击/防御/谋略，均持续至该回合结束。
   * 官方：指挥 C，有效距离 2，目标「我军群体（有效距离内 5 个目标）」——来源 scripts/skill_extra.json。
   * 引擎配套：「按站位筛友军」= positions + targetSide:'ally'（本轮扩展；此前 positions 仅用于敌军落首箭）。
   */
  huai_ju_yiqin: {
    id: 'huai_ju_yiqin',
    name: '怀橘遗亲',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['attack_buff', 'defense_buff', 'strategy_buff'],
    roundStartRepeat: {
      output: [
        {
          kind: 'inflict_status',
          target: 'self',
          applyAll: true,
          status: [
            { type: 'attack_buff', amount: -10, duration: 1 },
            { type: 'defense_buff', amount: -10, duration: 1 },
            { type: 'strategy_buff', amount: -10, duration: 1 },
          ],
        },
        {
          kind: 'inflict_status',
          targetSide: 'ally',
          targetMode: 'random_single',
          positions: ['前锋', '中军'],
          excludeSelf: true,
          applyAll: true,
          status: [
            { type: 'attack_buff', amount: -10, duration: 1 },
            { type: 'defense_buff', amount: -10, duration: 1 },
            { type: 'strategy_buff', amount: -10, duration: 1 },
          ],
        },
        {
          kind: 'inflict_status',
          targetSide: 'ally',
          targetMode: 'all',
          positions: ['大营'],
          applyAll: true,
          status: [
            { type: 'attack_buff', amount: 20, duration: 1 },
            { type: 'defense_buff', amount: 20, duration: 1 },
            { type: 'strategy_buff', amount: 20, duration: 1 },
          ],
        },
      ],
    },
    output: [],
  },
  /**
   * 帝临回光（灵帝主战法·一类指挥）：战斗开始后第 3 回合起，以无法恢复兵力（围困）为代价，
   * 使自身攻击距离 +1、进入分兵状态（伤害率 50%，受谋略属性影响），同时令敌军群体陷入恐慌
   * （每回合损失兵力，伤害率 69%，受谋略属性影响），持续直到战斗结束；恐慌伤害无视规避。
   * 官方：指挥 A，有效距离 5，目标「自己」（来源 scripts/skill_extra.json）。
   * 「受谋略属性影响」的分兵 50% / 恐慌 69% 已按包内接线：
   * 分兵 20060703 intel 75 → 成长 0.375/点；恐慌 20060715 intel 110 → 成长 0.55/点。
   * 恐慌为 DoT（行动时跳伤，不经规避判定，与官方「无视规避」一致）。
   * 引擎配套：新增「攻击距离提高」机制（range_buff 状态 + target.ts attackRangeOf，只放大普攻可达距离，
   * 不影响战法有效距离）。
   */
  diling_huiguang: {
    id: 'diling_huiguang',
    name: '帝临回光',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    retainAfterDeath: true,
    tags: ['siege', 'split', 'panic', 'damage', 'range_buff'],
    delayedOutput: {
      atRound: 3,
      output: [
        // ① 无法恢复兵力（围困）
        { kind: 'inflict_status', target: 'self', status: { type: 'siege', duration: 999 } },
        // ② 攻击距离 +1
        { kind: 'inflict_status', target: 'self', status: { type: 'range_buff', amount: 1, duration: 999 } },
        // ③ 分兵 50%（受谋略，包内 20060703 intel 75 → 成长 0.375/点）
        { kind: 'inflict_status', target: 'self', status: { type: 'split', duration: 999, rate: 50, strategyScaled: true, growthRate: 0.375 } },
        // ④ 敌军群体恐慌 69%（受谋略，包内 20060715 intel 110 → 成长 0.55/点）
        {
          kind: 'inflict_status',
          targetSide: 'enemy',
          targetMode: 'all',
          status: { type: 'panic', duration: 999, rate: 69, growthRate: 0.55 },
        },
      ],
    },
    output: [],
  },
  /**
   * 列营守险（SP姜维主战法·主动）：使我军全体攻击、防御、速度、谋略属性提高 29.2（受谋略属性影响），
   * 持续 2 回合；同时友军全体受到下 3 次伤害时有 50% 几率进入规避状态，免疫该次伤害；
   * 若自身士气高昂时，规避状态的目标变为我军全体。
   * 官方：主动 A，有效距离 4，发动率 40%，目标「我军群体（有效距离内 3 个目标）」、可用兵种弓/步
   * （scripts/skill_extra.json id 200072；挂槽依据 scripts/hero_extra.json「SP姜维 methodName 列营守险」）。
   * 「受谋略属性影响」的四维 29.2 成长率未确认 → 留空（strategyScaled: true 但不给 growthRate → 引擎不缩放、用基值）。
   * 引擎配套：① 概率规避 evade_chance（受击消耗 1 次机会并掷率，命中完全免疫；并入 consumeEvasion 统一入口）
   *           ② morale_branch.by:'caster'（按施法者自身士气整体判定一次，此前仅逐目标判目标士气）
   * 目标口径（用户 2026-09-16 确认）：「友军全体」= **不含施法者自身**（非高昂分支走 excludeSelf: true）；
   * 士气高昂（>100）时目标变为「我军全体」= **含自身**（high 分支不带 excludeSelf）。
   */
  lieying_shouxian: {
    id: 'lieying_shouxian',
    name: '列营守险',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: 3,
    targetSide: 'ally',
    tags: ['attack_buff', 'defense_buff', 'strategy_buff', 'speed_buff', 'evasion'],
    output: [
      // ① 我军全体四维 +29.2（受谋略，成长率 0.115/点；用户实测：谋略 195 → +42.4）
      {
        kind: 'inflict_status',
        applyAll: true,
        status: [
          { type: 'attack_buff', amount: 29.2, duration: 2, strategyScaled: true, growthRate: 0.115 },
          { type: 'defense_buff', amount: 29.2, duration: 2, strategyScaled: true, growthRate: 0.115 },
          { type: 'strategy_buff', amount: 29.2, duration: 2, strategyScaled: true, growthRate: 0.115 },
          { type: 'speed_buff', amount: 29.2, duration: 2, strategyScaled: true, growthRate: 0.115 },
        ],
      },
      // ② 士气分支（按施法者自身）：高昂 → 规避给我军全体；否则友军全体（不含自身）
      {
        kind: 'morale_branch',
        by: 'caster',
        high: [
          {
            kind: 'inflict_status',
            targetSide: 'ally',
            targetMode: 'all',
            status: { type: 'evade_chance', rate: 0.5, charges: 3, duration: 2 },
          },
        ],
        low: [
          {
            kind: 'inflict_status',
            targetSide: 'ally',
            targetMode: 'all',
            excludeSelf: true,
            status: { type: 'evade_chance', rate: 0.5, charges: 3, duration: 2 },
          },
        ],
      },
    ],
  },
  /**
   * 九伐中原（XP姜维主战法·被动）：自身每次发动主动战法后，对敌军群体发动一次攻击（伤害率 90%）
   * 和一次策略攻击（伤害率 90%，受谋略属性影响），本场战斗共计可发动九次；
   * 每回合开始时，自身造成所有伤害提升 5%（受谋略属性影响），可叠加，持续至战斗结束。
   * 官方：被动 A，有效距离 5，目标「敌军群体」，可用兵种弓/步/骑（scripts/skill_extra.json id 200290）。
   * 挂槽依据 dateyuan/hero_growth_verified.json「XP姜维（蜀·骑，hero_id 100806）→ 九伐中原」。
   * 「受谋略属性影响」的策略伤害 90% 与每回合增伤 5% 已按包内接线：
   * 策略伤害成长 0.95/点（21029002 intel 190），每回合增伤成长 0.025/点。
   * 引擎配套：新增被动 `afterActive` 钩子（每次主动战法成功后触发 + maxTriggers 整场次数上限，
   * 计数走 ctx.afterActiveCounters），与二类指挥 after_first_active（仅本回合首次）区分。
   * ⚠️ 「敌军群体」官方未写目标数 → 按惯例取 2 目标（groupCount: 2）。
   */
  jiufa_zhongyuan: {
    id: 'jiufa_zhongyuan',
    name: '九伐中原',
    type: 'passive',
    range: 5,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['damage', 'damage_boost'],
    afterActive: {
      maxTriggers: 9,
      output: [
        { kind: 'physical_damage', rate: 90, targetMode: 'group', groupCount: 2 },
        { kind: 'strategy_damage', rate: 90, strategyScaled: true, growthRate: 0.95, targetMode: 'group', groupCount: 2 },
      ],
    },
    output: [
      // 每回合开始：自身造成所有伤害 +5%（受谋略，成长 0.025/点），可叠加、持续至战斗结束
      {
        kind: 'inflict_status',
        target: 'self',
        status: {
          type: 'damage_boost',
          rate: 0.05,
          duration: 999,
          direction: 'caused',
          stacks: 1,
          strategyScaled: true,
          growthRate: 0.025,
        },
      },
    ],
  },
  /**
   * 巧音唤蝶（大乔主战法·主动）：对敌军群体发动一次策略攻击（伤害率 176%，受谋略属性影响），
   * 并使其陷入燃烧状态——当目标兵力高于初始兵力 50% 时受到一次策略伤害（伤害率 86%，受谋略属性影响），
   * 持续 1 回合；同时使我军群体恢复一定兵力（恢复率 161%，受谋略属性影响），并使其进入休整状态——
   * 当目标兵力低于初始兵力 50% 时恢复一定兵力（恢复率 82%，受谋略属性影响），持续 1 回合。
   * 官方：主动 S，有效距离 5，发动率 35%，目标「敌军群体（有效距离内 2 个目标）」，可用兵种步
   * （scripts/skill_extra.json）。「受谋略属性影响」四项已按包内接线：
   * 策略 176% 成长 1.95、燃烧 86% 成长 0.825、恢复 161% 成长 1.325、休整 82% 成长 0.65。
   * 引擎配套：兵力阈值条件 troopRatio —— 段级（`heal.troopRatio`）与状态级（`burning` / `rest` 的 troopRatio，
   * 在 tickDots / tickRests 跳结算时按携带者当前兵力判定）。
   */
  qiaoyin_huandie: {
    id: 'qiaoyin_huandie',
    name: '巧音唤蝶',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'burning', 'heal', 'rest'],
    output: [
      // ① 敌军群体策略攻击 176%（受谋略，成长 1.95/点）
      { kind: 'strategy_damage', rate: 176, strategyScaled: true, growthRate: 1.95 },
      // ② 燃烧状态（1 回合）：兵力高于初始 50% 时才跳伤 86%（受谋略，成长 0.825/点）
      {
        kind: 'inflict_status',
        status: { type: 'burning', duration: 1, rate: 86, growthRate: 0.825, troopRatio: { above: 50 } },
      },
      // ③ 我军群体恢复 161%（受谋略，成长 1.325/点）
      {
        kind: 'heal',
        rate: 161,
        strategyScaled: true,
        growthRate: 1.325,
        targetSide: 'ally',
        targetMode: 'group',
        groupCount: 2,
      },
      // ④ 休整状态（1 回合）：兵力低于初始 50% 时才跳恢复 82%（受谋略，成长 0.65/点）
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetMode: 'group',
        groupCount: 2,
        status: { type: 'rest', duration: 1, rate: 82, growthRate: 0.65, strategyScaled: true, troopRatio: { below: 50 } },
      },
    ],
  },
  /**
   * 魏武之泽（曹丕主战法）：主动战法，40%，我军群体免疫怯战（cowardice_immune，持续期间无法被施加怯战），
   * 普通攻击与追击战法造成的伤害提高 15%（受谋略，成长率 0.08/点），每回合可两次普攻，持续 2 回合。
   * 官方措辞「普通攻击和追击战法」→ 按 damageClassKey 拆**两条**分类键：
   *   `全域|普通`（damageSource basic）与 `全域|追击`（skillTypes ['pursuit']）——分类键不同 → 各自共存、进同一加算池。
   * 成长率 0.08 = 用户实测反解（谋略 197.6 → 24%；区间 [0.0757, 0.0842)，取窗口内较整值 0.08）。
   * 免疫怯战已建模（cowardice 施加前判定 hasStatus(target,'cowardice_immune') → 拦截并推
   * `cowardice_immune_blocked` 事件；只挡怯战，不动混乱/暴走/犹豫——那是洞察的口径）。
   */
  weiwu_zhi_ze: {
    id: 'weiwu_zhi_ze',
    name: '魏武之泽',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.4,
    targetMode: 'group',
    targetSide: 'ally',
    tags: ['combo', 'damage_boost'],
    output: [
      { kind: 'inflict_status', status: { type: 'cowardice_immune', duration: 2 } },
      { kind: 'inflict_status', status: { type: 'combo', duration: 2 } },
      {
        kind: 'inflict_status',
        status: { type: 'damage_boost', rate: 0.15, duration: 2, direction: 'caused', damageSource: 'basic', strategyScaled: true, growthRate: 0.08 },
      },
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: 0.15,
          duration: 2,
          direction: 'caused',
          skillTypes: ['pursuit'],
          strategyScaled: true,
          growthRate: 0.08,
        },
      },
    ],
  },
  /** 强势（张春华主战法）：主动战法，40%，使敌军群体进行攻击时的伤害降低 48%（受谋略，成长率 0.225/点），并使其陷入犹豫状态，无法发动主动战法，持续 2 回合 */
  qiangshi: {
    id: 'qiangshi',
    name: '强势',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage_boost', 'hesitation'],
    output: [
      { kind: 'inflict_status', status: { type: 'damage_boost', rate: -0.48, duration: 2, direction: 'caused', strategyScaled: true, growthRate: 0.225 } },
      { kind: 'inflict_status', status: { type: 'hesitation', duration: 2 } },
    ],
  },
  /** 怒浪伐敌（蒋钦主战法）：普通攻击后，对攻击目标发动一次袭击 240%（每发动一次发动率提高 10%，可叠加——发动率递增暂未建模） */
  nulang_fadi: {
    id: 'nulang_fadi',
    name: '怒浪伐敌',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.4,
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 240 }],
  },
  /**
   * 诸葛锦囊（诸葛亮主战法·主动 40%）：我军全体减伤 35%（受谋略，成长率 0.25/点）、
   * 增伤 14%（受谋略，成长率 0.1/点），持续 2 回合。
   * 成长率来源：**包内 tb_cfg_skill_detail 为准**（`intel_param / 200`，基值 = `const + 0.4×intel`）——
   *   增伤段 `intel 20 / const 6` → 0.1（基值 14）；减伤段 0.25 亦与包内一致。
   * 早前按单点实测（谋略 373.1 → 增伤仍 14%）曾记 0，现按包内数据修正为 0.1。
   * 先手与「目标已有该效果时额外恢复 150%」已建模（priority / repeatBonus）。
   * ⚠️ 包内机制另含「受到攻击伤害降低」（522），引擎当前只建了策略轨减伤（524），待补。
   */
  zhuge_jinnang: {
    id: 'zhuge_jinnang',
    name: '诸葛锦囊',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.4,
    targetMode: 'group',
    targetSide: 'ally',
    groupCount: 3,
    tags: ['damage_reduce', 'damage_boost', 'heal'],
    output: [
      // ① 受策略攻击伤害降低 35%（受谋略，成长率 0.25）——版本 A 口径：仅策略轨
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.35, duration: 2, strategyScaled: true, growthRate: 0.25, damageType: 'strategy' } },
      // ② 造成攻击/策略伤害提高 14%（受谋略，成长率 0.1 = 包内 intel 20 / 200）
      { kind: 'inflict_status', status: { type: 'damage_boost', rate: 0.14, duration: 2, direction: 'caused', strategyScaled: true, growthRate: 0.1 } },
      // ③ 自身获得先手 2 回合（priority 状态；主动战法授予型，区别于先驱突击的指挥 priorityRounds）
      { kind: 'inflict_status', target: 'self', status: { type: 'priority', duration: 2 } },
    ],
    // ④ 发动时目标已有诸葛锦囊效果 → 额外恢复该目标兵力（恢复率 150%，固定）
    repeatBonus: { output: [{ kind: 'heal', rate: 150, strategyScaled: false, growthRate: 0 }] },
  },
  /** 不动如山（郝昭主战法·回合开始被动）：2026-12 平衡调整后全属性提高 100；自身位于中军/前锋时行动阶段移除所有有害效果 */
  budong_rushan: {
    id: 'budong_rushan',
    name: '不动如山',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['attack_buff', 'defense_buff', 'strategy_buff', 'speed_buff'],
    output: [
      { kind: 'conditional', require: { casterPositions: ['前锋', '中军'] }, outputs: [{ kind: 'remove_debuffs', target: 'self' }] },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: 100, duration: 1 } },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: 100, duration: 1 } },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 100, duration: 1 } },
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: 100, duration: 1 } },
    ],
  },

  // ─── 批量4（v0.6.4）───

  /** 巾帼战阵（关银屏主战法）：主动，使自身造成的攻击伤害提高 40%，并对敌军群体发动一次攻击（伤害率 120%），但无法进行普通攻击（无法普攻暂未建模）。发动率 100% */
  jinguo_zhanzhen: {
    id: 'jinguo_zhanzhen',
    name: '巾帼战阵',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage_boost', 'damage'],
    output: [
      { kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'physical', rate: 0.4, duration: 1, direction: 'caused' }, target: 'self' },
      { kind: 'physical_damage', rate: 120 },
    ],
  },
  /** 白楼独舞（貂蝉·群主战法·一类指挥）：战斗开始后前 3 回合，使敌军群体进行攻击和策略攻击时的伤害降低 26%（受谋略影响）。效果结束后暴走（延迟暴走暂未建模） */
  bailou_duwu: {
    id: 'bailou_duwu',
    name: '白楼独舞',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'enemy',
    priorityRounds: 3,
    retainAfterDeath: true,
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', rate: -0.26, duration: 3, direction: 'caused', strategyScaled: true, growthRate: 0.2 } }],
  },
  /** 汉韵旷野（王昭君主战法·一类指挥）：战斗开始后，使敌军全体进行攻击或策略攻击时，有 40% 几率使伤害降低 30%（受谋略影响）。每回合王昭君行动时几率 +3%（叠加率暂未建模，取基值 40%） */
  hanyun_kuangye: {
    id: 'hanyun_kuangye',
    name: '汉韵旷野',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'enemy',
    retainAfterDeath: true,
    roundRepeat: { startRound: 1, endRound: 8, rate: 0.4 },
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', rate: -0.3, duration: 1, direction: 'caused', strategyScaled: true, growthRate: 0.15 } }],
  },
  /** 双艳（小乔＆大乔主战法）：主动，使敌军群体陷入暴走状态（无差别攻击），攻击距离 -1（攻击距离暂未建模），持续 2 回合 */
  shuangyan: {
    id: 'shuangyan',
    name: '双艳',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['rampage'],
    output: [{ kind: 'inflict_status', status: { type: 'rampage', duration: 2 } }],
  },
  /** 逆谋（董卓主战法·二类指挥·战斗开始一次性）：使自身受到攻击与策略攻击的伤害降低 30%（受攻击影响）。造成攻击伤害时恢复伤害值 50% 兵力（吸血暂未建模） */
  nimou: {
    id: 'nimou',
    name: '逆谋',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    battleStartOnce: true,
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_reduce'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.3, duration: 999, attackScaled: true, growthRate: 0.1 }, target: 'self' }],
  },
  /**
   * 宣威再战（张绣主战法·追击）：发动率 100%。
   * 前 3 回合：普攻后对攻击目标发动一次攻击（伤害率 150%）。
   * 第 4 回合起：普攻后对敌军单体随机发动 1–3 次攻击（伤害率 150%），
   * 每次目标独立判定、无视距离。
   */
  xuanwei_zaizhan: {
    id: 'xuanwei_zaizhan',
    name: '宣威再战',
    type: 'pursuit',
    range: 6,
    triggerRate: 1,
    tags: ['damage'],
    output: [
      { kind: 'physical_damage', rate: 150, endRound: 3 },
      {
        kind: 'physical_damage',
        rate: 150,
        startRound: 4,
        targetMode: 'random_single',
        ignoreRange: true,
        repeats: [1, 3],
      },
    ],
  },

  // ─── 批量5（v0.6.5）───

  /** 红颜铁骑（马云禄主战法·回合开始被动）：战斗开始后，使自身攻击属性提高 50，每回合可进行两次普通攻击 */
  hongyan_tieqi: {
    id: 'hongyan_tieqi',
    name: '红颜铁骑',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['combo', 'attack_buff'],
    output: [
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: 50, duration: 999 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'combo', duration: 1 }, target: 'self' },
    ],
  },
  /** 其疾如风（张辽主战法·一类指挥）：准备阶段释放一次。
   *  两个效果：① 前 3 回合无条件使我军全体速度+41（受谋略，initialOutput）；
   *  ② 第 1~3 回合每回合 70% 判定我军全体是否获得连击（roundRepeat 窗口 1~3，连击持续本回合 duration 1） */
  qiji_rufeng: {
    id: 'qiji_rufeng',
    name: '其疾如风',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    roundRepeat: { startRound: 1, endRound: 3, rate: 0.7 },
    initialOutput: [
      // 速度 +41（受谋略，成长率 0.075/点；用户实测：谋略 153.5 → 46.5、158.4 → 46.9）
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: 41, duration: 3, strategyScaled: true, growthRate: 0.075 } },
    ],
    tags: ['combo', 'speed_buff'],
    output: [{ kind: 'inflict_status', status: { type: 'combo', duration: 1 } }],
  },

  // ─── 批量 6（v0.8）───

  /** 世仇（王异主战法·追击）：普通攻击后，对攻击目标再次发动策略攻击 233%（受谋略），并使其陷入围困状态 2 回合 */
  shichou: {
    id: 'shichou',
    name: '世仇',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.6,
    tags: ['damage', 'siege'],
    output: [
      { kind: 'strategy_damage', rate: 233, strategyScaled: true, growthRate: 2.1 },
      { kind: 'inflict_status', status: { type: 'siege', duration: 2 } },
    ],
  },
  /** 复誓业火（周姬主战法·主动）：使敌军群体受到策略攻击时的伤害提高 16%（受谋略），并对其发动一次火攻 114%（受谋略），同时使其陷入燃烧 114%（受谋略），持续 2 回合/1 回合 */
  fushi_yehuo: {
    id: 'fushi_yehuo',
    name: '复誓业火',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.40,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage', 'burning', 'damage_boost'],
    output: [
      { kind: 'grant_damage_boost', rate: 16, growthRate: 0.075, duration: 2 },
      { kind: 'strategy_damage', rate: 114, strategyScaled: true, growthRate: 0.95 },
      { kind: 'inflict_status', status: { type: 'burning', duration: 1, rate: 114, growthRate: 0.95 } },
    ],
  },
  /** 名士在野（汉·四星司马徽主战法·一类指挥，不挂群五星）：友军全体谋略 +35；每回合 50% 几率受到攻击伤害下降 22%（受谋略，负增伤实现），持续 1 回合 */
  mingshi_zaiye: {
    id: 'mingshi_zaiye',
    name: '名士在野',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    roundRepeat: { startRound: 1, endRound: 8, rate: 0.5 },
    initialOutput: [
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 35, duration: 999 } },
    ],
    tags: ['strategy_buff', 'damage_reduce'],
    output: [{ kind: 'grant_damage_boost', rate: -22, growthRate: 0.125, duration: 1 }],
  },
  /** 未笄难言（董白主战法·主动）：使敌军群体陷入妖术诅咒，每回合损失兵力 108%（受谋略），持续 2 回合；并使敌军群体攻击和策略攻击伤害降低 18%，可叠加至战斗结束 */
  weiji_nanyan: {
    id: 'weiji_nanyan',
    name: '未笄难言',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['sorcery', 'damage_boost'],
    output: [
      { kind: 'inflict_status', status: { type: 'sorcery', duration: 2, rate: 108, growthRate: 1.075 } },
      { kind: 'grant_damage_boost', rate: -18, growthRate: 0, duration: 999, direction: 'caused', stack: true },
    ],
  },

  // ─── 新机制示例战法（v0.7）───

  /** 洞察（C 主动·示例·发动率满级 35%）：使自身进入洞察状态，免疫混乱/犹豫/怯战/暴走，持续 2 回合 */
  insight_skill: {
    id: 'insight_skill',
    name: '洞察',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.35,
    targetMode: 'self',
    tags: ['insight'],
    output: [{ kind: 'inflict_status', status: { type: 'insight', duration: 2 }, target: 'self' }],
  },
  /** 了如指掌（C 主动·发动率满级 35%）：移除敌军群体的有益效果，并使其无法恢复兵力，持续 1 回合 */
  liaoru_zhizhang: {
    id: 'liaoru_zhizhang',
    name: '了如指掌',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['siege'],
    output: [{ kind: 'inflict_status', status: { type: 'siege', duration: 1 } }],
  },
  /** 楚歌四起（A 主动）：1 回合准备，使敌军群体陷入恐慌状态，每回合损失较多兵力（127% 受谋略），持续 2 回合 */
  chuge_siqi: {
    id: 'chuge_siqi',
    name: '楚歌四起',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.50,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['panic'],
    output: [{ kind: 'inflict_status', status: { type: 'panic', duration: 2, rate: 127, growthRate: 1.275 } }],
  },
  /** 焰焚箕轸（A 主动）：1 回合准备，对敌军群体策略攻击 119%（受谋略）+ 燃烧 119%（受谋略），持续 1 回合 */
  yanfen_jizhen: {
    id: 'yanfen_jizhen',
    name: '焰焚箕轸',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.50,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage', 'burning'],
    output: [
      { kind: 'strategy_damage', rate: 119, strategyScaled: true, growthRate: 1.3 },
      { kind: 'inflict_status', status: { type: 'burning', duration: 1, rate: 119, growthRate: 1.3 } },
    ],
  },
  /** 长兵方阵（B 指挥）：前 3 回合（`roundRepeat` 窗口 1~3）使我军群体**每回合各掷一次** 75% 判定，
   *  命中则进入分兵状态（伤害率 60%）。⚠️ 官方文案里的「前 3 回合」是**判定窗口**、不是状态时长：
   *  分兵只覆盖判定成功的那一个回合（`duration: 1` = 只覆盖携带者本次行动，第 4 回合行动开始前清除）。
   *  旧实现写 `duration: 3`，再叠加「目标行动时挂上的状态本次行动结束不递减 + 同源刷新 remaining 取 max」，
   *  实际覆盖到第 5 回合（用户 2026-09-30 报告）。 */
  changbing_fangzhen: {
    id: 'changbing_fangzhen',
    name: '长兵方阵',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'ally',
    retainAfterDeath: true,
    roundRepeat: { startRound: 1, endRound: 3, rate: 0.75 },
    tags: ['split'],
    output: [{ kind: 'inflict_status', status: { type: 'split', duration: 1, rate: 60 } }],
  },
  /** 奇术折冲（A 主动·示例）：使敌军群体陷入妖术状态（116% 受谋略），持续 2 回合 */
  qishu_zhechong: {
    id: 'qishu_zhechong',
    name: '奇术折冲',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.40,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['sorcery'],
    output: [{ kind: 'inflict_status', status: { type: 'sorcery', duration: 2, rate: 116, growthRate: 1.15 } }],
  },

  // ─── 批量 7（v0.9）───

  /** 魏武之世（曹操·魏主战法·一类指挥）：本场战斗中，使敌军全体攻击/防御/谋略/速度属性下降 15%（受谋略影响，基础值锚定谋略 80，成长率 0.045/点），
   *  按目标当前生效属性（含点数增减后）结算百分比；同时使我军全体攻击距离 +1（range_buff，只放大普攻可达距离）。
   *  官方 desc 为两版本拼接（「攻击距离+1」/「主动战法距离+1」，effect 标签同时含「攻击距离提高;战法有效距离提高」），
   *  按 gen_skill_data 的 dedupeDesc 清洗口径取前半 → 攻击距离。 */
  weiwu_zhishi: {
    id: 'weiwu_zhishi',
    name: '魏武之世',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'enemy',
    retainAfterDeath: true,
    tags: ['debuff_attack', 'debuff_defense', 'debuff_strategy', 'debuff_speed', 'range_buff'],
    output: [
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -15, percent: true, duration: 999, strategyScaled: true, growthRate: 0.045 } },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -15, percent: true, duration: 999, strategyScaled: true, growthRate: 0.045 } },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -15, percent: true, duration: 999, strategyScaled: true, growthRate: 0.045 } },
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: -15, percent: true, duration: 999, strategyScaled: true, growthRate: 0.045 } },
      // 我军全体攻击距离 +1（官方 effect 标签「攻击距离提高」）
      { kind: 'inflict_status', targetSide: 'ally', targetMode: 'all', status: { type: 'range_buff', amount: 1, duration: 999 } },
    ],
  },
  /** 驱虎吞狼（荀彧主战法）：对敌军全体发动策略攻击 153%（受谋略），并使其陷入围困状态，持续 2 回合 */
  quhu_tunlang: {
    id: 'quhu_tunlang',
    name: '驱虎吞狼',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.3,
    targetMode: 'all',
    targetSide: 'enemy',
    tags: ['damage', 'siege'],
    output: [
      { kind: 'strategy_damage', rate: 153, strategyScaled: true, growthRate: 1.85 },
      { kind: 'inflict_status', status: { type: 'siege', duration: 2 } },
    ],
  },
  /** 定军扬威（黄忠主战法）：对敌军群体发动一次攻击 120% 并进行挑衅，同时使自身受到攻击伤害降低 25%（受防御影响取基值） */
  dingjun_yangwei: {
    id: 'dingjun_yangwei',
    name: '定军扬威',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage', 'taunt', 'damage_reduce'],
    output: [
      { kind: 'physical_damage', rate: 120 },
      { kind: 'inflict_status', status: { type: 'taunt', duration: 2, targetId: '' } },
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.25, duration: 2, defenseScaled: true, growthRate: 0.175 }, target: 'self' },
    ],
  },
  /**
   * 西乡武功（SP朱儁·汉弓 h553 主战法·指挥 A）：距离 2，我军群体（有效距离内 2 个目标），兵种弓。
   * 满级「战斗前2回合，使我军群体每回合都能优先行动，并使其在第2回合行动前对距离4以内的敌军群体
   *   2人发动一次策略攻击（伤害率191.0%，受谋略属性影响），且下一次受到的伤害大幅降低」；1 级 95.5%。
   * 官方：scripts/skill_extra.json id 200791（指挥 / 距离 2 / 我军群体（有效距离内2个目标）/ 弓）。
   * 成长率：伤害率 191 → **2.075**（dateyuan/谋略战法受谋略成长调研.md §6.2 已确认）。
   *
   * 口径（2026-10-15 用户实测口径修正）：
   *   ① 「**使其**在第2回合行动前…发动一次策略攻击」= 由**被锁定的我军群体各自出手**，每名武将按
   *      **自身**谋略/兵力/增减伤结算 → `strategy_damage.attacker:'recipient'`（守静却敌 XP蒋琬先例）。
   *      旧实现由朱儁自己打出 ⇒ 「效果未调动队友」（用户报告口径）。
   *   ② 「第2回合行动前」= `delayedOutputs[{atRound:2}]`（**不预存**、回合开始实时结算；
   *      匠心不竭 / 守静却敌先例）。旧实现走 `delayedOutput`（准备阶段预存伤害）⇒ 不带增减伤归因、
   *      也不触发「我军全体施加的策略伤害生效时对相邻敌军溅射」的光环（其徐如林）——用户报告的第 1 条同源。
   *   ③ 「使我军群体每回合都能优先行动」= 准备阶段给锁定目标挂 `priority`（duration 2 = 第 1~2 回合）；
   *      朱儁自身的 `priorityRounds: 2` 保留（既有口径）。⚠️ 推定：锁定 2 人未含朱儁时他仍先手。
   *   ④ 伤害段的「距离4以内」用**段级** `range: 4`（战法自身距离 2 是选我军群体用的）。
   *   ⑤ 「且下一次受到的伤害大幅降低」= **攻击 / 策略两条次数型减伤，各 1 次、各降 1000%（极大的值）**：
   *      官方效果组子技能（本战法 id + 10000）里两条槽位各一条 —— effect 522 受到攻击伤害降低、
   *      524 受到策略攻击伤害降低，取值同为 90.0（同值 ⇒ 无属性缩放，两条轨数值相同），
   *      对应官方文案「且下一次受到的伤害大幅降低」；落在被锁定的我军群体身上。
   *      引擎件 `damage_reduce.charges`（磐阵善守「受到首次攻击/策略攻击」同口径先例，两条独立轨）。
   *      ⚠️ 全文案未写「攻击/策略」分轨（只说「下一次受到的伤害」）——此处按包内两条同值槽位与磐阵善守
   *      同款结构落成两条轨；若要改成「一次任意类型」口径，即把两条合并成一条不带 `damageType` 的。
   */
  xixiang_wugong: {
    id: 'xixiang_wugong',
    name: '西乡武功',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    retainAfterDeath: true,
    priorityRounds: 2,
    // ③ 我军群体第 1~2 回合优先行动 + ⑤ 「下一次受到的伤害大幅降低」（攻击 / 策略两条轨，各 1 次）
    initialOutput: [
      { kind: 'inflict_status', status: { type: 'priority', duration: 2 } },
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: HUGE_MODIFIER_RATE, duration: 999, damageType: 'physical', charges: 1 } },
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: HUGE_MODIFIER_RATE, duration: 999, damageType: 'strategy', charges: 1 } },
    ],
    // ①② 第 2 回合行动前：我军群体各自对距离 4 以内的敌军群体 2 人发动一次策略攻击（实时结算）
    delayedOutputs: [
      {
        atRound: 2,
        output: [
          {
            kind: 'strategy_damage',
            rate: 191,
            strategyScaled: true,
            growthRate: 2.075,
            attacker: 'recipient',
            targetMode: 'group',
            groupCount: 2,
            range: 4,
          },
        ],
      },
    ],
    tags: ['damage'],
    output: [],
  },
  /** 国士无双（凌统主战法·一类指挥）：战斗开始后前 3 回合，使自身与友军单体每回合有 90% 几率进入洞察状态（免疫混乱/犹豫/怯战/暴走），同时自身攻击造成的伤害提升 25%（受攻击影响取基值，准备阶段一次性施加） */
  guoshi_wushuang: {
    id: 'guoshi_wushuang',
    name: '国士无双',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'ally',
    retainAfterDeath: true,
    roundRepeat: { startRound: 1, endRound: 3, rate: 0.9 },
    initialOutput: [
      { kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'physical', rate: 0.25, duration: 3, direction: 'caused', attackScaled: true, growthRate: 0.15 }, target: 'self' },
    ],
    tags: ['insight', 'damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'insight', duration: 1 } }],
  },
  /** 黄天当立（张角主战法）：1 回合准备，使敌军全体陷入妖术诅咒，每回合损失兵力 180%（受谋略），持续 2 回合 */
  huangtian_dangli: {
    id: 'huangtian_dangli',
    name: '黄天当立',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'all',
    targetSide: 'enemy',
    tags: ['sorcery'],
    output: [{ kind: 'inflict_status', status: { type: 'sorcery', duration: 2, rate: 180, growthRate: 1.75 } }],
  },

  // ─── 批量 8（v0.10）───

  /** 夔吼象踏（木鹿大王主战法·二类指挥）：战斗中使自身进入分兵状态（伤害率 60%），同时每回合对有效距离 4 以内敌军单体发动一次策略攻击 70.2%（受谋略） */
  kui_xiangta: {
    id: 'kui_xiangta',
    name: '夔吼象踏',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 4,
    triggerRate: 1,
    targetMode: 'random_single',
    tags: ['damage', 'split'],
    output: [
      { kind: 'inflict_status', status: { type: 'split', duration: 1, rate: 60 }, target: 'self' },
      { kind: 'strategy_damage', rate: 70.2, strategyScaled: true, growthRate: 0.69 },
    ],
  },
  /**
   * 烈火焚舟（黄盖主战法·追击）：普通攻击后，使攻击目标陷入燃烧状态（伤害率 150%，受谋略，成长 1.35），持续 2 回合。
   * 目标已处于烈火焚舟的燃烧状态时：立即引爆剩余燃烧伤害（剩余回合数 × 每次燃烧伤害）并移除该燃烧，
   * 再使目标及其相邻敌军陷入伤害率 270%（受谋略，成长 2.26）、持续 1 回合的燃烧状态，
   * 并使其与相邻敌军**士气降低 10**（官方 200251「并使其和相邻的敌军士气降低10.0」；
   * 官方未写可叠加 → 同源重复引爆按仓库口径刷新，`detonate.moraleDrop: 10`）。
   */
  liehuo_fenzhou: {
    id: 'liehuo_fenzhou',
    name: '烈火焚舟',
    type: 'pursuit',
    range: 0,
    triggerRate: 1,
    tags: ['burning'],
    output: [
      {
        kind: 'inflict_status',
        status: { type: 'burning', duration: 2, rate: 150, growthRate: 1.35 },
        detonate: { rate: 270, growthRate: 2.26, duration: 1, adjacent: true, moraleDrop: 10 },
      },
    ],
  },
  /**
   * 将门虎女（张姬主战法·主动·距离 5·35%·敌军群体 2 目标）：对敌军群体发动一次进攻（伤害率 200%），
   * 使其无法恢复兵力（围困）2 回合，并在 1 回合内使其「受到攻击伤害时有 80% 几率引发一次动摇效果（伤害率 60%）」。
   * 第三段 = **受击触发动摇**（`unrest{ onHurt: true, triggerRate: 0.8 }`）：不按行动跳伤、不消耗次数，
   * 携带者每次受到攻击伤害（物理非 DoT）按几率跳 1 次逃兵，窗口（duration 1）到期移除。
   * 取值来源：包内 200094 满级 200% / 动摇 60%（`web/data/skill_desc.json` 同口径）。
   */
  jiangmen_hunv: {
    id: 'jiangmen_hunv',
    name: '将门虎女',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage', 'siege', 'unrest'],
    output: [
      { kind: 'physical_damage', rate: 200 },
      { kind: 'inflict_status', status: { type: 'siege', duration: 2 } },
      {
        kind: 'inflict_status',
        status: { type: 'unrest', duration: 1, rate: 60, onHurt: true, triggerRate: 0.8 },
      },
    ],
  },
  /** 明慧通透（王元姬主战法·主动）：移除友军单体有害效果，并恢复大量兵力（恢复率 168%，受谋略）。「下回合 50% 几率进入洞察」暂未建模 */
  minghui_tongtou: {
    id: 'minghui_tongtou',
    name: '明慧通透',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.6,
    targetMode: 'random_single',
    targetSide: 'ally',
    tags: ['immunity', 'heal'],
    output: [
      { kind: 'remove_debuffs' },
      { kind: 'heal', rate: 168, strategyScaled: true, growthRate: 1.75 },
    ],
  },
  /** 险途暗渡（邓艾主战法·主动）：对敌军群体发动一次攻击（伤害率 160%），并使其陷入动摇状态，每回合产生逃兵（动摇物理 DoT，伤害率 80%），持续 1 回合。士气降低/提升分支暂未建模 */
  xiantu_andu: {
    id: 'xiantu_andu',
    name: '险途暗渡',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.45,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage', 'unrest'],
    output: [
      { kind: 'physical_damage', rate: 160 },
      { kind: 'inflict_status', status: { type: 'unrest', duration: 1, rate: 80 } },
    ],
  },

  // ─── 通用追击战法（批量 u1）───

  /** 怯心夺志（A 追击 30%）：普攻后对攻击目标再次猛攻 200%，并使其犹豫（无法发动主动战法）1 回合 */
  qiexin_duozhi: {
    id: 'qiexin_duozhi',
    name: '怯心夺志',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.3,
    tags: ['damage', 'hesitation'],
    output: [
      { kind: 'physical_damage', rate: 200 },
      { kind: 'inflict_status', status: { type: 'hesitation', duration: 1 } },
    ],
  },
  /** 钝兵挫锐（A 追击 30%）：普攻后对攻击目标再次猛攻 200%，并使其怯战 1 回合 */
  dunbing_cuorui: {
    id: 'dunbing_cuorui',
    name: '钝兵挫锐',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.3,
    tags: ['damage', 'cowardice'],
    output: [
      { kind: 'physical_damage', rate: 200 },
      { kind: 'inflict_status', status: { type: 'cowardice', duration: 1 } },
    ],
  },
  /** 攻心（B 追击）：普攻后对攻击目标再次发动策略攻击 106%，并恢复自身一定兵力（恢复成长 0.75/点） */
  gongxin: {
    id: 'gongxin',
    name: '攻心',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.4,
    tags: ['damage', 'heal'],
    output: [
      { kind: 'strategy_damage', rate: 106, strategyScaled: true, growthRate: 1.075 },
      { kind: 'heal', rate: 60, strategyScaled: true, growthRate: 0.75, target: 'self' },
    ],
  },
  /** 破甲（B 追击）：普攻后对攻击目标再次攻击 165%，并使其防御属性降低 25，持续 2 回合 */
  pojia: {
    id: 'pojia',
    name: '破甲',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.3,
    tags: ['damage', 'debuff_defense'],
    output: [
      { kind: 'physical_damage', rate: 165 },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -25, duration: 2 } },
    ],
  },
  /** 攻其要害（C 追击·发动率满级 35%）：普攻后对攻击目标再次攻击 125% */
  gongqi_yaohai: {
    id: 'gongqi_yaohai',
    name: '攻其要害',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.35,
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 125 }],
  },
  /** 追击（C 追击·发动率满级 50%，官方 25%–50%）：普攻后对攻击目标再次攻击 50% */
  zhuiji: {
    id: 'zhuiji',
    name: '追击',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.5,
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 50 }],
  },
  /** 奇袭（D 追击）：普攻后对攻击目标再次发动策略攻击 121%（受谋略） */
  qixi: {
    id: 'qixi',
    name: '奇袭',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.3,
    tags: ['damage'],
    output: [{ kind: 'strategy_damage', rate: 121, strategyScaled: true, growthRate: 1.2 }],
  },
  /** 浴血（D 追击）：普攻后使攻击目标陷入动摇（物理 DoT，伤害率 75%），持续 2 回合 */
  yuxue: {
    id: 'yuxue',
    name: '浴血',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.4,
    tags: ['unrest'],
    output: [{ kind: 'inflict_status', status: { type: 'unrest', duration: 2, rate: 75 } }],
  },
  /** 重伤（D 追击）：普攻后对攻击目标再次攻击 115%，并使其攻击属性降低 15，持续 2 回合 */
  zhongshang: {
    id: 'zhongshang',
    name: '重伤',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.3,
    tags: ['damage', 'debuff_attack'],
    output: [
      { kind: 'physical_damage', rate: 115 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -15, duration: 2 } },
    ],
  },

  // ─── 通用被动战法（批量 u2）───

  /** 三军齐出（A 被动·round_start）：每回合使自身进入分兵状态（伤害率 70%，90% 几率近似为必中） */
  sanjun_qichu: {
    id: 'sanjun_qichu',
    name: '三军齐出',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['split'],
    output: [{ kind: 'inflict_status', status: { type: 'split', duration: 1, rate: 70 }, target: 'self' }],
  },
  /** 愈战愈勇（A 被动·round_start）：每回合开始时自身攻击伤害提高 10%，可叠加，持续到战斗结束 */
  yuzhan_yuyong: {
    id: 'yuzhan_yuyong',
    name: '愈战愈勇',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'physical', rate: 0.1, duration: 999, direction: 'caused', stack: true }, target: 'self' }],
  },
  /** 擅兵不寡（A 被动·round_start）：每回合恢复兵力（180%，30% 额外 300% 近似为必恢复） */
  shanbing_bugua: {
    id: 'shanbing_bugua',
    name: '擅兵不寡',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['heal'],
    output: [{ kind: 'heal', rate: 180, strategyScaled: false, growthRate: 0, target: 'self' }],
  },
  /** 深谋远虑（A 被动·round_start）：每回合开始时自身策略伤害提高 11%，可叠加，持续到战斗结束 */
  shenmou_yuanlv: {
    id: 'shenmou_yuanlv',
    name: '深谋远虑',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'strategy', rate: 0.11, duration: 999, direction: 'caused', stack: true }, target: 'self' }],
  },
  /** 百战精兵（B 被动·battle_start）：使自身攻击、防御、谋略、速度属性全部提高 32 */
  baizhan_jingbing: {
    id: 'baizhan_jingbing',
    name: '百战精兵',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['buff_attack', 'buff_defense', 'buff_strategy', 'buff_speed'],
    output: [
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: 32, duration: 999 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: 32, duration: 999 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 32, duration: 999 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: 32, duration: 999 }, target: 'self' },
    ],
  },
  /** 坚守兵法（C 被动·battle_start）：使自身防御属性提高 28、成长 0.35/点（受谋略；包内 20062001 const 0 + intel 7000） */
  jianshou_bingfa: {
    id: 'jianshou_bingfa',
    name: '坚守兵法',
    type: 'passive',
    range: 2,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['buff_defense'],
    output: [{ kind: 'inflict_status', status: { type: 'defense_buff', amount: 28, strategyScaled: true, growthRate: 0.35, duration: 999 }, target: 'self' }],
  },
  /** 强攻兵法（C 被动·battle_start）：使自身攻击属性提高 28、成长 0.35/点（受谋略；包内 20061901 const 0 + intel 7000） */
  qianggong_bingfa: {
    id: 'qianggong_bingfa',
    name: '强攻兵法',
    type: 'passive',
    range: 2,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['buff_attack'],
    output: [{ kind: 'inflict_status', status: { type: 'attack_buff', amount: 28, strategyScaled: true, growthRate: 0.35, duration: 999 }, target: 'self' }],
  },
  /** 速战兵法（C 被动·battle_start）：使自身速度属性提高 28、成长 0.35/点（受谋略；包内 20062101 const 0 + intel 7000） */
  suzhan_bingfa: {
    id: 'suzhan_bingfa',
    name: '速战兵法',
    type: 'passive',
    range: 2,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['buff_speed'],
    output: [{ kind: 'inflict_status', status: { type: 'speed_buff', amount: 28, strategyScaled: true, growthRate: 0.35, duration: 999 }, target: 'self' }],
  },
  /** 坚守突击（D 被动·battle_start）：使自身攻击、防御属性提高 24 */
  jianshou_tuji: {
    id: 'jianshou_tuji',
    name: '坚守突击',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['buff_attack', 'buff_defense'],
    output: [
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: 24, duration: 999 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: 24, duration: 999 }, target: 'self' },
    ],
  },
  /** 成竹在胸（D 被动·battle_start）：使自身防御、谋略属性提高 24 */
  chengzhu_zaixiong: {
    id: 'chengzhu_zaixiong',
    name: '成竹在胸',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['buff_defense', 'buff_strategy'],
    output: [
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: 24, duration: 999 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 24, duration: 999 }, target: 'self' },
    ],
  },
  /** 文韬武略（D 被动·battle_start）：使自身攻击、谋略属性提高 24 */
  wentao_wulue: {
    id: 'wentao_wulue',
    name: '文韬武略',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['buff_attack', 'buff_strategy'],
    output: [
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: 24, duration: 999 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 24, duration: 999 }, target: 'self' },
    ],
  },
  /** 疾风突击（D 被动·battle_start）：使自身攻击、速度属性提高 24 */
  jifeng_tuji: {
    id: 'jifeng_tuji',
    name: '疾风突击',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['buff_attack', 'buff_speed'],
    output: [
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: 24, duration: 999 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: 24, duration: 999 }, target: 'self' },
    ],
  },
  /** 运筹帷幄（D 被动·battle_start）：使自身谋略、速度属性提高 24 */
  yunchou_weiwo: {
    id: 'yunchou_weiwo',
    name: '运筹帷幄',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['buff_strategy', 'buff_speed'],
    output: [
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 24, duration: 999 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: 24, duration: 999 }, target: 'self' },
    ],
  },
  /** 速战坚守（D 被动·battle_start）：使自身防御、速度属性提高 24 */
  suzhan_jianshou: {
    id: 'suzhan_jianshou',
    name: '速战坚守',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['buff_defense', 'buff_speed'],
    output: [
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: 24, duration: 999 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: 24, duration: 999 }, target: 'self' },
    ],
  },
  /** 铁壁（D 被动·battle_start）：使自身受到攻击和策略攻击的伤害降低 18% */
  tiebi: {
    id: 'tiebi',
    name: '铁壁',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['damage_reduce'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.18, duration: 999 }, target: 'self' }],
  },

  /**
   * 击势（S 被动·round_start）：每回合行动时两个效果各 65% 独立判定（士气修正）。
   * 攻击伤害提高 50% 持续 1 回合；无视敌方 60% 防御持续 1 回合。
   */
  jishi: {
    id: 'jishi',
    name: '击势',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['damage_boost', 'ignore_def'],
    output: [
      {
        kind: 'inflict_status',
        chance: 0.65,
        status: { type: 'damage_boost', damageType: 'physical', rate: 0.5, duration: 1, direction: 'caused' },
        target: 'self',
      },
      {
        kind: 'inflict_status',
        chance: 0.65,
        status: { type: 'ignore_def', rate: 0.6, duration: 1 },
        target: 'self',
      },
    ],
  },
  /**
   * 兵无常势（A 被动·round_start）：每回合行动时从三组效果中随机获得两种。
   * 恢复 250%；攻/防/谋 +50 持续 1 回合；受到所有伤害降低 40% 持续 1 回合。
   */
  bingwu_changshi: {
    id: 'bingwu_changshi',
    name: '兵无常势',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['heal', 'buff_attack', 'buff_defense', 'buff_strategy', 'damage_reduce'],
    output: [
      {
        kind: 'random_pick',
        count: 2,
        options: [
          [{ kind: 'heal', rate: 250, strategyScaled: false, growthRate: 0, target: 'self' }],
          [
            { kind: 'inflict_status', status: { type: 'attack_buff', amount: 50, duration: 1 }, target: 'self' },
            { kind: 'inflict_status', status: { type: 'defense_buff', amount: 50, duration: 1 }, target: 'self' },
            { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 50, duration: 1 }, target: 'self' },
          ],
          [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.4, duration: 1 }, target: 'self' }],
        ],
      },
    ],
  },

  // ─── 通用主动战法·S/A 级（批量 u3a）───

  /** 一骑当千（S 主动）：1 回合准备，对敌军全体发动一次猛烈攻击（攻击伤害 280%） */
  yiji_dangqian: {
    id: 'yiji_dangqian',
    name: '一骑当千',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.3,
    targetMode: 'all',
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 280 }],
  },
  /**
   * 三术奇谋（S 主动）：1 回合准备，对敌军单体发动 3 次策略攻击 178%，并依次使目标攻击/防御/谋略下降 18，持续 2 回合，每次目标独立判定。
   * 成长率：
   *  - 伤害率 178% → **1.85/点**（大明州 4469 §6.1 完整表，已确认）；
   *  - 属性下降 18.0 → **0.075/点（受谋略）**：用户实测反解（游戏内实读 2026-10-06）——
   *    谋略 299.1 → 34.4、277.1 → 32.8。0.1 位显示口径下两点交集 [0.074835, 0.075080)（唯一整齐值 0.075，
   *    与已确认的其疾如风 速度 +41 同档）。
   * 引擎点数类缩放按整数取整（本库现行口径）→ 结算 −34 / −33（游戏显示 34.4 / 32.8，取整口径另议）。
   */
  sanshu_qimou: {
    id: 'sanshu_qimou',
    name: '三术奇谋',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.5,
    targetMode: 'random_single',
    tags: ['damage', 'debuff_attack', 'debuff_defense', 'debuff_strategy'],
    output: [
      { kind: 'strategy_damage', rate: 178, strategyScaled: true, growthRate: 1.85, targetMode: 'random_single' },
      { kind: 'strategy_damage', rate: 178, strategyScaled: true, growthRate: 1.85, targetMode: 'random_single' },
      { kind: 'strategy_damage', rate: 178, strategyScaled: true, growthRate: 1.85, targetMode: 'random_single' },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -18, duration: 2, strategyScaled: true, growthRate: 0.075 } },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -18, duration: 2, strategyScaled: true, growthRate: 0.075 } },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -18, duration: 2, strategyScaled: true, growthRate: 0.075 } },
    ],
  },
  /** 妖术（S 主动 50%）：1 回合准备，使敌军群体陷入暴走状态（无差别攻击），持续 2 回合 */
  yaoshu: {
    id: 'yaoshu',
    name: '妖术',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.5,
    targetMode: 'group',
    tags: ['rampage'],
    output: [{ kind: 'inflict_status', status: { type: 'rampage', duration: 2 } }],
  },
  /** 伐谋（A 主动）：对敌军单体发动一次猛烈的策略攻击 209%，并使其攻击、谋略属性下降 45，持续 2 回合 */
  famou: {
    id: 'famou',
    name: '伐谋',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.4,
    targetMode: 'random_single',
    tags: ['damage', 'debuff_attack', 'debuff_strategy'],
    output: [
      { kind: 'strategy_damage', rate: 209, strategyScaled: true, growthRate: 2.175 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -45, duration: 2, strategyScaled: true, growthRate: 0.25 } },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -45, duration: 2, strategyScaled: true, growthRate: 0.25 } },
    ],
  },
  /** 折戟强攻（A 主动）：对敌军群体发动一次猛攻 225%，但此后使自身攻击属性降低 50，持续 1 回合 */
  zheji_qianggong: {
    id: 'zheji_qianggong',
    name: '折戟强攻',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.3,
    targetMode: 'group',
    tags: ['damage', 'debuff_attack'],
    output: [
      { kind: 'physical_damage', rate: 225 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -50, percent: true, duration: 1 }, target: 'self' },
    ],
  },
  /** 掎角之势（A 主动）：对敌军单体发动一次攻击 180% 和一次策略攻击 143%，每次攻击目标独立判定 */
  jijiao_zhishi: {
    id: 'jijiao_zhishi',
    name: '掎角之势',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.4,
    targetMode: 'random_single',
    tags: ['damage'],
    output: [
      { kind: 'physical_damage', rate: 180, targetMode: 'random_single' },
      { kind: 'strategy_damage', rate: 143, strategyScaled: true, growthRate: 1.475, targetMode: 'random_single' },
    ],
  },
  /** 敛众定气（A 主动）：移除我军全体的有害效果，立即恢复一定兵力（85%）。50% 几率免疫围困未建模 */
  lianzhong_dingqi: {
    id: 'lianzhong_dingqi',
    name: '敛众定气',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.4,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['immunity', 'heal'],
    output: [
      { kind: 'remove_debuffs' },
      { kind: 'heal', rate: 85, strategyScaled: true, growthRate: 0.75 },
    ],
  },
  /** 筹策绝道（A 主动）：1 回合准备，对敌军群体发动一次策略攻击 250%，并使其谋略、速度属性下降 25，持续 2 回合 */
  chouce_juedao: {
    id: 'chouce_juedao',
    name: '筹策绝道',
    type: 'active',
    prepare: true,
    range: 3,
    triggerRate: 0.5,
    targetMode: 'group',
    tags: ['damage', 'debuff_strategy', 'debuff_speed'],
    output: [
      { kind: 'strategy_damage', rate: 250, strategyScaled: true, growthRate: 2.5 },
      // 谋略 / 速度 −25 受谋略成长 0.11/点（包内 20095302/20095303：const 1620 + intel 2200 ⇒ 值@80 = 25 点、成长 2200/20000）
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -25, strategyScaled: true, growthRate: 0.11, duration: 2 } },
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: -25, strategyScaled: true, growthRate: 0.11, duration: 2 } },
    ],
  },
  /** 落雷（A 主动）：对敌军单体发动策略攻击 148%，并使其陷入混乱状态，持续 1 回合 */
  luolei: {
    id: 'luolei',
    name: '落雷',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'random_single',
    tags: ['damage', 'confusion'],
    output: [
      { kind: 'strategy_damage', rate: 148, strategyScaled: true, growthRate: 1.35 },
      { kind: 'inflict_status', status: { type: 'confusion', duration: 1 } },
    ],
  },
  /** 迷阵（A 主动）：对敌军单体发动策略攻击 155%，并使其陷入暴走状态，持续 1 回合 */
  mizhen: {
    id: 'mizhen',
    name: '迷阵',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'random_single',
    tags: ['damage', 'rampage'],
    output: [
      { kind: 'strategy_damage', rate: 155, strategyScaled: true, growthRate: 1.5 },
      { kind: 'inflict_status', status: { type: 'rampage', duration: 1 } },
    ],
  },
  /** 雄兵破敌（A 主动）：1 回合准备，对敌军群体发动一次攻击 210%，并使其防御、谋略属性降低 65，持续 2 回合 */
  xiongbing_podi: {
    id: 'xiongbing_podi',
    name: '雄兵破敌',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    tags: ['damage', 'debuff_defense', 'debuff_strategy'],
    output: [
      { kind: 'physical_damage', rate: 210 },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -65, duration: 2 } },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -65, duration: 2 } },
    ],
  },
  /** 风声鹤唳（A 主动）：1 回合准备，使敌军群体陷入恐慌（130%），并使其受到策略攻击时的伤害提高 12%，持续 2 回合 */
  fengsheng_heli: {
    id: 'fengsheng_heli',
    name: '风声鹤唳',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'group',
    tags: ['panic', 'damage_boost'],
    output: [
      { kind: 'inflict_status', status: { type: 'panic', duration: 2, rate: 130, growthRate: 1.3 } },
      { kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'strategy', rate: 0.12, duration: 2, strategyScaled: true, growthRate: 0.075 } },
    ],
  },
  /** 危崖困军（B 主动）：1 回合准备，对敌军群体发动一次强力策略攻击 210%，并使其防御属性降低 7.2，持续 2 回合 */
  weiya_kunjun: {
    id: 'weiya_kunjun',
    name: '危崖困军',
    type: 'active',
    prepare: true,
    range: 2,
    triggerRate: 0.5,
    targetMode: 'group',
    tags: ['damage', 'debuff_defense'],
    output: [
      { kind: 'strategy_damage', rate: 210, strategyScaled: true, growthRate: 2.25 },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -7.2, duration: 2, strategyScaled: true, growthRate: 0.09 } },
    ],
  },
  /** 叫阵（B 主动·发动率满级 40%）：挑衅敌军单体使其攻击自身，同时自身防御属性提高 80，谋略属性提高 40，持续 2 回合 */
  jiaozhen: {
    id: 'jiaozhen',
    name: '叫阵',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['taunt', 'buff_defense', 'buff_strategy'],
    output: [
      { kind: 'inflict_status', status: { type: 'taunt', duration: 2, targetId: '' } },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: 80, duration: 2 }, target: 'self' },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 40, duration: 2 }, target: 'self' },
    ],
  },
  /** 增援（B 主动）：1 回合准备，恢复我军群体较多兵力（恢复率 198%，成长率 2.1/点） */
  zengyuan: {
    id: 'zengyuan',
    name: '增援',
    type: 'active',
    prepare: true,
    range: 3,
    triggerRate: 0.45,
    targetMode: 'group',
    targetSide: 'ally',
    tags: ['heal'],
    output: [{ kind: 'heal', rate: 198, strategyScaled: true, growthRate: 2.1 }],
  },
  /** 声东击西（B 主动）：1 回合准备，对敌军群体发动一次强力策略攻击 231% */
  shengdong_jixi: {
    id: 'shengdong_jixi',
    name: '声东击西',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.5,
    targetMode: 'group',
    tags: ['damage'],
    output: [{ kind: 'strategy_damage', rate: 231, strategyScaled: true, growthRate: 2.45 }],
  },
  /** 安抚军心（B 主动·发动率满级 35%）：移除我军群体的有害效果，并立即恢复其一定兵力（恢复率 108%，成长率 0.975/点） */
  anfu_junxin: {
    id: 'anfu_junxin',
    name: '安抚军心',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'group',
    targetSide: 'ally',
    tags: ['immunity', 'heal'],
    output: [
      { kind: 'remove_debuffs' },
      { kind: 'heal', rate: 108, strategyScaled: true, growthRate: 0.975 },
    ],
  },
  /** 斩铁（B 主动）：对敌军单体发动一次攻击 170%，并使其陷入混乱状态，持续 1 回合 */
  zhantie: {
    id: 'zhantie',
    name: '斩铁',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.25,
    targetMode: 'random_single',
    tags: ['damage', 'confusion'],
    output: [
      { kind: 'physical_damage', rate: 170 },
      { kind: 'inflict_status', status: { type: 'confusion', duration: 1 } },
    ],
  },
  /** 枪阵（B 主动）：1 回合准备，对敌军群体发动一次猛攻 175%，并使其防御属性降低 30，持续 2 回合 */
  qiangzhen: {
    id: 'qiangzhen',
    name: '枪阵',
    type: 'active',
    prepare: true,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'group',
    tags: ['damage', 'debuff_defense'],
    output: [
      { kind: 'physical_damage', rate: 175 },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -30, duration: 2 } },
    ],
  },
  /** 水淹七军（B 主动）：1 回合准备，对敌军群体发动一次强力策略攻击 205%，并使其攻击属性降低 10，持续 2 回合 */
  shuiyan_qijun: {
    id: 'shuiyan_qijun',
    name: '水淹七军',
    type: 'active',
    prepare: true,
    range: 3,
    triggerRate: 0.5,
    targetMode: 'group',
    tags: ['damage', 'debuff_attack'],
    output: [
      { kind: 'strategy_damage', rate: 205, strategyScaled: true, growthRate: 2.25 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -10, duration: 2, strategyScaled: true, growthRate: 0.125 } },
    ],
  },
  /** 破胆（B 主动）：对敌军单体发动一次猛攻 214%，并使其攻击属性降低 30，持续 2 回合 */
  podan: {
    id: 'podan',
    name: '破胆',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'random_single',
    tags: ['damage', 'debuff_attack'],
    output: [
      { kind: 'physical_damage', rate: 214 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -30, percent: true, duration: 2 } },
    ],
  },
  /** 破魂（B 主动）：对敌军单体发动一次攻击 180%，并使其陷入暴走状态，持续 1 回合 */
  pohun: {
    id: 'pohun',
    name: '破魂',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.25,
    targetMode: 'random_single',
    tags: ['damage', 'rampage'],
    output: [
      { kind: 'physical_damage', rate: 180 },
      { kind: 'inflict_status', status: { type: 'rampage', duration: 1 } },
    ],
  },
  /** 箭岚（B 主动）：1 回合准备，对敌军群体发动一次猛攻 170%，并使其攻击属性降低 45，持续 2 回合 */
  jianlan: {
    id: 'jianlan',
    name: '箭岚',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    tags: ['damage', 'debuff_attack'],
    output: [
      { kind: 'physical_damage', rate: 170 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -45, duration: 2 } },
    ],
  },
  /** 车悬（B 主动）：1 回合准备，对敌军单体发动一次猛攻 355% */
  chexuan: {
    id: 'chexuan',
    name: '车悬',
    type: 'active',
    prepare: true,
    range: 3,
    triggerRate: 0.4,
    targetMode: 'random_single',
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 355 }],
  },
  /** 连战（B 主动·发动率满级 35%）：使自身可以进行两次普通攻击，持续 1 回合 */
  lianzhan: {
    id: 'lianzhan',
    name: '连战',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.35,
    targetMode: 'self',
    tags: ['combo'],
    output: [{ kind: 'inflict_status', status: { type: 'combo', duration: 1 }, target: 'self' }],
  },

  // ─── 通用主动战法·C/D 级（批量 u3b）───

  /** 伏兵（C 主动）：对敌军单体发动策略攻击 105.2% */
  fubing: {
    id: 'fubing',
    name: '伏兵',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.45,
    targetMode: 'random_single',
    tags: ['damage'],
    output: [{ kind: 'strategy_damage', rate: 105.2, strategyScaled: true, growthRate: 1.015 }],
  },
  /** 佯攻（C 主动·发动率满级 35%）：使敌军单体陷入怯战状态，无法进行普通攻击，持续 2 回合 */
  yanggong: {
    id: 'yanggong',
    name: '佯攻',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'random_single',
    tags: ['cowardice'],
    output: [{ kind: 'inflict_status', status: { type: 'cowardice', duration: 2 } }],
  },
  /** 冲锋（C 主动）：使自身进行攻击时的伤害提高 30%，持续 1 回合，并对敌军单体发动一次攻击 180% */
  chongfeng: {
    id: 'chongfeng',
    name: '冲锋',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.3,
    targetMode: 'random_single',
    tags: ['damage', 'damage_boost'],
    output: [
      { kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'physical', rate: 0.3, duration: 1, direction: 'caused' }, target: 'self' },
      { kind: 'physical_damage', rate: 180 },
    ],
  },
  /** 包扎（C 主动）：恢复我军群体一定兵力（恢复率 98%） */
  baozha: {
    id: 'baozha',
    name: '包扎',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'group',
    targetSide: 'ally',
    tags: ['heal'],
    output: [{ kind: 'heal', rate: 98, strategyScaled: true, growthRate: 0.975 }],
  },
  /** 反计（C 主动·发动率满级 35%）：使敌军单体陷入犹豫状态，无法发动主动战法，持续 2 回合 */
  fanji: {
    id: 'fanji',
    name: '反计',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'random_single',
    tags: ['hesitation'],
    output: [{ kind: 'inflict_status', status: { type: 'hesitation', duration: 2 } }],
  },
  /** 奔袭（C 主动）：对敌军单体发动一次攻击 225% */
  benxi: {
    id: 'benxi',
    name: '奔袭',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.3,
    targetMode: 'random_single',
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 225 }],
  },
  /** 截断（C 主动）：使敌军群体受到攻击的伤害提高 13%（受速度影响，取基值），持续 2 回合 */
  jieduan: {
    id: 'jieduan',
    name: '截断',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'physical', rate: 0.13, duration: 2, speedScaled: true, growthRate: 0.1 } }],
  },
  /** 拒盾（C 主动）：使自身受到攻击和策略攻击的伤害降低 15%（受防御影响，取基值），持续 2 回合 */
  judun: {
    id: 'judun',
    name: '拒盾',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.35,
    targetMode: 'self',
    tags: ['damage_reduce'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.15, duration: 2, defenseScaled: true, growthRate: 0.125 }, target: 'self' }],
  },
  /** 毒泉（C 主动）：1 回合准备，使敌军群体陷入恐慌状态（85%），持续 2 回合 */
  duquan: {
    id: 'duquan',
    name: '毒泉',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.5,
    targetMode: 'group',
    tags: ['panic'],
    output: [{ kind: 'inflict_status', status: { type: 'panic', duration: 2, rate: 85, growthRate: 0.875 } }],
  },
  /** 游击（C 主动）：使敌军单体陷入动摇（物理 DoT 125%），持续 2 回合 */
  youji: {
    id: 'youji',
    name: '游击',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.3,
    targetMode: 'random_single',
    tags: ['unrest'],
    output: [{ kind: 'inflict_status', status: { type: 'unrest', duration: 2, rate: 125 } }],
  },
  /** 溃堤（C 主动）：对敌军群体发动策略攻击 79.8%，并使其攻击属性降低 10，持续 2 回合 */
  kuidi: {
    id: 'kuidi',
    name: '溃堤',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.45,
    targetMode: 'group',
    tags: ['damage', 'debuff_attack'],
    output: [
      { kind: 'strategy_damage', rate: 79.8, strategyScaled: true, growthRate: 0.785 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -10, duration: 2, strategyScaled: true, growthRate: 0.125 } },
    ],
  },
  /** 火箭（C 主动）：1 回合准备，对敌军群体发动策略攻击 69%，并使其陷入燃烧状态（69%），持续 1 回合 */
  huojian: {
    id: 'huojian',
    name: '火箭',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.45,
    targetMode: 'group',
    tags: ['damage', 'burning'],
    output: [
      { kind: 'strategy_damage', rate: 69, strategyScaled: true, growthRate: 0.675 },
      { kind: 'inflict_status', status: { type: 'burning', duration: 1, rate: 69, growthRate: 0.675 } },
    ],
  },
  /** 火辎（C 主动）：1 回合准备，对敌军群体发动策略攻击 75%，并使其陷入燃烧状态（75%），持续 1 回合 */
  huoozi: {
    id: 'huoozi',
    name: '火辎',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.5,
    targetMode: 'group',
    tags: ['damage', 'burning'],
    output: [
      { kind: 'strategy_damage', rate: 75, strategyScaled: true, growthRate: 0.75 },
      { kind: 'inflict_status', status: { type: 'burning', duration: 1, rate: 75, growthRate: 0.75 } },
    ],
  },
  /** 狼烟（C 主动）：使敌军群体陷入恐慌状态（47.6%），持续 2 回合 */
  langyan: {
    id: 'langyan',
    name: '狼烟',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.45,
    targetMode: 'group',
    tags: ['panic'],
    output: [{ kind: 'inflict_status', status: { type: 'panic', duration: 2, rate: 47.6, growthRate: 0.42 } }],
  },
  /** 疑兵（C 主动·发动率满级 35%）：使敌军单体陷入暴走状态，进行无差别攻击，持续 1 回合 */
  yibing: {
    id: 'yibing',
    name: '疑兵',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.35,
    targetMode: 'random_single',
    tags: ['rampage'],
    output: [{ kind: 'inflict_status', status: { type: 'rampage', duration: 1 } }],
  },
  /** 窃兵（C 主动）：对敌军单体发动一次攻击 170%，并借此恢复自身少量兵力（30%） */
  qiebing: {
    id: 'qiebing',
    name: '窃兵',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.25,
    targetMode: 'random_single',
    tags: ['damage', 'heal'],
    output: [
      { kind: 'physical_damage', rate: 170 },
      { kind: 'heal', rate: 30, strategyScaled: false, growthRate: 0, target: 'self' },
    ],
  },
  /** 绝道（C 主动）：对敌军群体发动策略攻击 105%，并使其防御属性降低 6，持续 2 回合 */
  juedao: {
    id: 'juedao',
    name: '绝道',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.45,
    targetMode: 'group',
    tags: ['damage', 'debuff_defense'],
    output: [
      { kind: 'strategy_damage', rate: 105, strategyScaled: true, growthRate: 1.05 },
      // 防御 −6 受谋略成长 0.075/点（包内 20012402：const 0 + intel 1500）
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -6, strategyScaled: true, growthRate: 0.075, duration: 2 } },
    ],
  },
  /** 落石（C 主动）：对敌军群体发动策略攻击 92.2%，并使其防御属性降低 5.2，持续 1 回合 */
  luoshi: {
    id: 'luoshi',
    name: '落石',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.45,
    targetMode: 'group',
    tags: ['damage', 'debuff_defense'],
    output: [
      { kind: 'strategy_damage', rate: 92.2, strategyScaled: true, growthRate: 0.89 },
      // 防御 −5.2 受谋略成长 0.065/点（包内 20012302：const 0 + intel 1300）
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -5.2, strategyScaled: true, growthRate: 0.065, duration: 1 } },
    ],
  },
  /** 规避（C 主动·发动率满级 42%）：使自身进入规避状态，免疫接下来受到的 1 次攻击的伤害 */
  guibi: {
    id: 'guibi',
    name: '规避',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.42,
    targetMode: 'self',
    tags: ['evasion'],
    output: [{ kind: 'grant_evasion', stacks: 1, target: 'self' }],
  },
  /** 设伏（C 主动）：对敌军群体发动一次攻击 145% */
  shefu: {
    id: 'shefu',
    name: '设伏',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.3,
    targetMode: 'group',
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 145 }],
  },
  /** 迫近（C 主动）：使敌军群体进行攻击的伤害降低 15%（受防御影响，取基值），持续 2 回合 */
  pojin: {
    id: 'pojin',
    name: '迫近',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'group',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', rate: -0.15, duration: 2, direction: 'caused', defenseScaled: true, growthRate: 0.125 } }],
  },
  /** 退避（C 主动）：使自身受到攻击和策略攻击的伤害降低 18%（受速度影响，取基值），持续 2 回合 */
  tuibi: {
    id: 'tuibi',
    name: '退避',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.35,
    targetMode: 'self',
    tags: ['damage_reduce'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.18, duration: 2, speedScaled: true, growthRate: 0.15 }, target: 'self' }],
  },
  /** 陷阱（C 主动·发动率满级 35%）：使敌军单体陷入混乱状态，持续 1 回合 */
  xianjing: {
    id: 'xianjing',
    name: '陷阱',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.35,
    targetMode: 'random_single',
    tags: ['confusion'],
    output: [{ kind: 'inflict_status', status: { type: 'confusion', duration: 1 } }],
  },
  /** 雀伏（C 主动）：对敌军单体发动一次策略攻击 165% */
  quefu: {
    id: 'quefu',
    name: '雀伏',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.45,
    targetMode: 'random_single',
    tags: ['damage'],
    output: [{ kind: 'strategy_damage', rate: 165, strategyScaled: true, growthRate: 1.75 }],
  },
  /** 齐射（C 主动）：对敌军群体发动一次攻击 90%，并使其攻击属性降低 16，持续 2 回合 */
  qishe: {
    id: 'qishe',
    name: '齐射',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.25,
    targetMode: 'group',
    tags: ['damage', 'debuff_attack'],
    output: [
      { kind: 'physical_damage', rate: 90 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -16, duration: 2 } },
    ],
  },
  /** 乱击（D 主动）：1 回合准备，对敌军群体发动一次攻击 120%，并使其防御属性降低 15，持续 2 回合 */
  luanji: {
    id: 'luanji',
    name: '乱击',
    type: 'active',
    prepare: true,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'group',
    tags: ['damage', 'debuff_defense'],
    output: [
      { kind: 'physical_damage', rate: 120 },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -15, duration: 2 } },
    ],
  },
  /** 乱阵（D 主动）：使敌军群体进行策略攻击时的伤害降低 15%（受谋略影响，取基值），持续 2 回合 */
  luanzhen: {
    id: 'luanzhen',
    name: '乱阵',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.3,
    targetMode: 'group',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', rate: -0.15, duration: 2, direction: 'caused', strategyScaled: true, growthRate: 0.125 } }],
  },
  /** 假途（D 主动）：使敌军群体受到攻击时的伤害提高 13%（取基值），持续 2 回合 */
  jiatu: {
    id: 'jiatu',
    name: '假途',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.3,
    targetMode: 'group',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'physical', rate: 0.13, duration: 2, strategyScaled: true, growthRate: 0.1 } }],
  },
  /** 劫粮（D 主动）：使敌军群体受到策略攻击时的伤害提高 13%（取基值），持续 2 回合 */
  jieliang: {
    id: 'jieliang',
    name: '劫粮',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.3,
    targetMode: 'group',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'strategy', rate: 0.13, duration: 2, strategyScaled: true, growthRate: 0.1 } }],
  },
  /** 固阵（D 主动）：使自身受到策略攻击的伤害降低 35%，持续 2 回合 */
  guzhen: {
    id: 'guzhen',
    name: '固阵',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.3,
    targetMode: 'self',
    tags: ['damage_reduce'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.35, duration: 2 }, target: 'self' }],
  },
  /** 坚守（D 主动）：使自身受到攻击的伤害降低 35%，持续 2 回合 */
  jianshou: {
    id: 'jianshou',
    name: '坚守',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.3,
    targetMode: 'self',
    tags: ['damage_reduce'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.35, duration: 2 }, target: 'self' }],
  },
  /** 奋起（D 主动）：使自身进行攻击时的伤害提高 35%，持续 2 回合 */
  fenqi: {
    id: 'fenqi',
    name: '奋起',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.3,
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'physical', rate: 0.35, duration: 2, direction: 'caused' }, target: 'self' }],
  },
  /** 威压（D 主动）：使敌军群体进行攻击时的伤害降低 15%（取基值），持续 2 回合 */
  weiya: {
    id: 'weiya',
    name: '威压',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.3,
    targetMode: 'group',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', rate: -0.15, duration: 2, direction: 'caused', strategyScaled: true, growthRate: 0.125 } }],
  },
  /** 强攻（D 主动）：对敌军单体发动一次攻击 105%，并使其防御属性降低 15，持续 2 回合 */
  qianggong: {
    id: 'qianggong',
    name: '强攻',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.25,
    targetMode: 'random_single',
    tags: ['damage', 'debuff_defense'],
    output: [
      { kind: 'physical_damage', rate: 105 },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -15, duration: 2 } },
    ],
  },
  /** 急救（D 主动）：恢复友军单体一定兵力（恢复率 108%） */
  jijiu: {
    id: 'jijiu',
    name: '急救',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'random_single',
    targetSide: 'ally',
    tags: ['heal'],
    output: [{ kind: 'heal', rate: 108, strategyScaled: true, growthRate: 1.1 }],
  },
  /** 横扫（D 主动·发动率满级 30%）：使自身进入分兵状态（伤害率 75%），持续 1 回合 */
  hengsao: {
    id: 'hengsao',
    name: '横扫',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.3,
    targetMode: 'self',
    tags: ['split'],
    output: [{ kind: 'inflict_status', status: { type: 'split', duration: 1, rate: 75 }, target: 'self' }],
  },
  /** 犒劳（D 主动）：使自身进行策略攻击时的伤害提高 35%，持续 2 回合 */
  kaolao: {
    id: 'kaolao',
    name: '犒劳',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.3,
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', damageType: 'strategy', rate: 0.35, duration: 2, direction: 'caused' }, target: 'self' }],
  },
  /** 诱敌（D 主动·发动率满级 35%）：挑衅敌军单体使其攻击自身，并使之攻击属性降低 39，持续 2 回合 */
  youdi: {
    id: 'youdi',
    name: '诱敌',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.35,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['taunt', 'debuff_attack'],
    output: [
      { kind: 'inflict_status', status: { type: 'taunt', duration: 2, targetId: '' } },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -39, strategyScaled: true, growthRate: 0.05, duration: 2 } },
    ],
  },
  /** 谨言（D 主动）：使友军全体受到策略攻击的伤害降低 16%（取基值），持续 2 回合 */
  jinyan: {
    id: 'jinyan',
    name: '谨言',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.3,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage_reduce'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.16, duration: 2, strategyScaled: true, growthRate: 0.1 } }],
  },
  /** 顽抗（D 主动）：移除自身有害效果，并对敌军单体发动一次攻击 80% */
  wankang: {
    id: 'wankang',
    name: '顽抗',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.35,
    targetMode: 'random_single',
    tags: ['immunity', 'damage'],
    output: [
      { kind: 'remove_debuffs', target: 'self' },
      { kind: 'physical_damage', rate: 80 },
    ],
  },
  /** 飞虹（D 主动）：对敌军单体发动一次攻击 110%，并使其攻击属性降低 15，持续 2 回合 */
  feihong: {
    id: 'feihong',
    name: '飞虹',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.25,
    targetMode: 'random_single',
    tags: ['damage', 'debuff_attack'],
    output: [
      { kind: 'physical_damage', rate: 110 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -15, duration: 2 } },
    ],
  },

  // ─── 通用指挥战法（批量 u4）───

  /** 无心恋战（S 一类指挥）：战斗开始后前 3 回合，使敌军群体进行攻击和策略攻击时的伤害降低 30%（受谋略，成长率 0.15/点）。进行伤害降低 = 造成侧增伤负值 */
  wuxin_lianzhan: {
    id: 'wuxin_lianzhan',
    name: '无心恋战',
    type: 'command',
    phase: 'prep',
    range: 4,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage_boost'],
    output: [{ kind: 'inflict_status', status: { type: 'damage_boost', rate: -0.3, duration: 3, direction: 'caused', strategyScaled: true, growthRate: 0.15 } }],
  },

  // ─── 批量 9（v0.11）：主动发动率提升 + 属性吸取 ───

  /** 难知如阴（法正主战法·二类指挥）：每 2 回合使**友军单体**在 1 回合内**主动主战法**发动率提高 120%（trigger_boost，
   *  与基础发动率**直接相加**：35% + 120% → 封顶 100%，即必定发动——用户确认口径，见 boostedBaseRate），
   *  并使其**主战法**有 60% 几率跳过准备（jump_prep）。
   *  **作用范围（2026-10-06 修，包内口径）**：只对目标**主动主战法**生效 —— 包内 `tb_cfg_skill_effect_map` 200828 =
   *  `131;153;581`（581「减少自带战法准备回合」），`scripts/skill_extra.json` effect「发动率提高;减少**主战法**准备回合」，
   *  官方文案「主动**主战法**发动率提高…如该**主战法**需要准备」⇒ `mainSkillOnly: true` + `skillTypes:['active']`；
   *  旧实现两段都无过滤维 → 目标单位全部主动/追击战法都吃增益（bug）。
   *  **目标（2026-10-06 修，包内口径）**：包内 target_description = 友军单体；官方「第3，5，7回合发动时目标调整为友军全体」
   *  ⇒ `targetMode:'random_single'` + `targetModeByRound:{rounds:[3,5,7], mode:'all'}` + `retargetOnAct`（每次触发重选，
   *  不锁定目标）；`excludeSelfTarget`：率土「友军」不含自身（法正主战法是指挥，自吃发动率提升无意义）。旧实现写死 `targetMode:'all'` → 每 2 回合全队都吃。 */
  nanzhi_ruyin: {
    id: 'nanzhi_ruyin',
    name: '难知如阴',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    everyNRounds: 2,
    range: 2,
    triggerRate: 1,
    targetMode: 'random_single',
    targetSide: 'ally',
    retargetOnAct: true,
    excludeSelfTarget: true,
    targetModeByRound: { rounds: [3, 5, 7], mode: 'all' },
    tags: [],
    output: [
      {
        kind: 'inflict_status',
        status: { type: 'trigger_boost', rate: 1.2, duration: 1, additive: true, mainSkillOnly: true, skillTypes: ['active'] },
      },
      { kind: 'inflict_status', status: { type: 'jump_prep', rate: 0.6, duration: 1, turns: 1, mainSkillOnly: true, speedScaled: true, growthRate: 0.15 } },
    ],
  },
  /** 黄天余音（张宁主战法·主动）：吸取敌军单体 26 全属性（受谋略，成长率 0.20/点）并附加于自身与友军单体，持续 1 回合。
   *  先按当前谋略结算吸取/自身，再按补给后的谋略结算队友（输出顺序：敌 → 自身 → 友军）。
   *  敌军随机单体吸四维、友军随机单体加四维（各只选 1 人，applyAll）。 */
  huangtian_yuyin: {
    id: 'huangtian_yuyin',
    name: '黄天余音',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 1,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['attack_buff', 'defense_buff', 'strategy_buff', 'speed_buff'],
    output: [
      {
        kind: 'inflict_status',
        applyAll: true,
        status: [
          { type: 'attack_buff', amount: -26, duration: 1, strategyScaled: true, growthRate: 0.2 },
          { type: 'defense_buff', amount: -26, duration: 1, strategyScaled: true, growthRate: 0.2 },
          { type: 'strategy_buff', amount: -26, duration: 1, strategyScaled: true, growthRate: 0.2 },
          { type: 'speed_buff', amount: -26, duration: 1, strategyScaled: true, growthRate: 0.2 },
        ],
      },
      {
        kind: 'inflict_status',
        target: 'self',
        applyAll: true,
        status: [
          { type: 'attack_buff', amount: 26, duration: 1, strategyScaled: true, growthRate: 0.2 },
          { type: 'defense_buff', amount: 26, duration: 1, strategyScaled: true, growthRate: 0.2 },
          { type: 'speed_buff', amount: 26, duration: 1, strategyScaled: true, growthRate: 0.2 },
          { type: 'strategy_buff', amount: 26, duration: 1, strategyScaled: true, growthRate: 0.2 },
        ],
      },
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetMode: 'random_single',
        excludeSelf: true,
        applyAll: true,
        status: [
          { type: 'attack_buff', amount: 26, duration: 1, strategyScaled: true, growthRate: 0.2 },
          { type: 'defense_buff', amount: 26, duration: 1, strategyScaled: true, growthRate: 0.2 },
          { type: 'strategy_buff', amount: 26, duration: 1, strategyScaled: true, growthRate: 0.2 },
          { type: 'speed_buff', amount: 26, duration: 1, strategyScaled: true, growthRate: 0.2 },
        ],
      },
    ],
  },
  /** 母仪浮梦（何太后主战法·一类指挥）：战斗开始后使我军全体首次受击规避（1 层）；
   *  前 4 回合敌军全体进行攻击/策略攻击时 60% 使本次伤害降低 40%（受谋略，成长率 0.20/点，造成侧负增伤）。
   *  roundRepeat.targetSide='enemy' 与战法 targetSide='ally' 分离锁定目标。 */
  muyi_fumeng: {
    id: 'muyi_fumeng',
    name: '母仪浮梦',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    roundRepeat: { startRound: 1, endRound: 4, rate: 0.6, targetMode: 'all', targetSide: 'enemy' },
    initialOutput: [{ kind: 'grant_evasion', stacks: 1 }],
    tags: ['evasion', 'damage_boost'],
    output: [
      {
        kind: 'inflict_status',
        status: { type: 'damage_boost', rate: -0.4, duration: 1, direction: 'caused', strategyScaled: true, growthRate: 0.2 },
      },
    ],
  },
  /** 盲侯奋勇（夏侯惇主战法·一类指挥）：自身受到伤害后 40% 对有效距离 4 以内敌军群体发动一次攻击（伤害率 60%）。
   *  包内机制码 571「无视兵种相克」：引擎已有兵种相克减伤，故伤害段必须带 `ignoresTroopCounter`。
   *  受击反击走 onHurt，准备阶段不结算 output。 */
  manghou_fenyong: {
    id: 'manghou_fenyong',
    name: '盲侯奋勇',
    type: 'command',
    phase: 'prep',
    range: 4,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    onHurt: { victim: 'self', rate: 0.4, applyTo: 'skill_targets' },
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 60, ignoresTroopCounter: true }],
  },
  /** 裸衣鏖战（许褚主战法·被动）：每回合行动阶段挑衅攻击属性最高的敌军单体（无视距离），
   *  再对该目标造成 1~2 次攻击伤害（伤害率 70%）并使其攻击属性下降 15%，可叠加，持续至战斗结束；
   *  受到该目标伤害时有 50% 几率（受攻击属性影响）对其发动 1~2 次攻击（伤害率 70%）。
   *  成长率 0.025 为「受攻击属性」口径（客户端资源表静态解析：触发率槽 f13+0.4×f12 = 50 字面命中官方 50.0%）。
   *  ⚠️ 同战法另有 2 处「移除效果」内部槽位，官方文案未体现，暂未建模。 */
  luoyi_aozhan: {
    id: 'luoyi_aozhan',
    name: '裸衣鏖战',
    type: 'passive',
    timing: 'round_start',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    onHurt: {
      victim: 'self',
      rate: 0.5,
      rateAttackScaled: true,
      rateGrowthRate: 0.025,
      applyTo: 'source',
      onlyIfSourceTauntsVictim: true,
      output: [{ kind: 'physical_damage', repeats: [1, 2], rate: 70 }],
    },
    tags: ['damage', 'taunt', 'debuff_attack'],
    output: [
      {
        kind: 'inflict_status',
        status: { type: 'taunt', duration: 1, targetId: '' },
        targetPick: 'highest_attack_enemy',
      },
      { kind: 'physical_damage', repeats: [1, 2], rate: 70, targetPick: 'highest_attack' },
      {
        kind: 'inflict_status',
        status: { type: 'attack_buff', amount: -15, percent: true, duration: 999, stack: true },
        targetPick: 'highest_attack_enemy',
      },
    ],
  },
  /**
   * 千机谋变（通用·主动 S）：距离 5，发动率 40%，需准备 1 回合，目标「敌军单体」。
   * 官方：准备 1 回合，对敌军单体发动 4~6 次策略攻击（伤害率 120.0%，受谋略属性影响），每次攻击目标独立判定。
   * 口径：① 4~6 次 = `repeats: [4,6]`（均匀随机）；② 「每次攻击目标独立判定」= 段级带 `targetMode`
   *   使每次 repeats 独立重选目标（见 types.ts `repeats` 注释：「每次独立重选目标（若带 targetMode）」）；
   * ③ 伤害率 120% 受谋略而官方未给成长系数 → `strategyScaled: true` + `growthRate` 缺（按基值不缩放）。
   */
  qianji_moubian: {
    id: 'qianji_moubian',
    name: '千机谋变',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage'],
    output: [
      {
        kind: 'strategy_damage',
        rate: 120,
        repeats: [4, 6],
        targetMode: 'random_single',
        strategyScaled: true,
        growthRate: 1.25,
      },
    ],
  },
  /**
   * 神锋破巧（通用·主动 S）：距离 5，发动率 30%，无准备，目标「敌军单体」。
   * 官方：对敌军单体发动一次猛攻（伤害率 400.0%），并使其谋略属性降低 50%，持续 1 回合。
   * 口径：① 「猛攻」= 攻击伤害 400%（术语表：率土只有攻击伤害 / 谋略伤害两类）；
   *   ② 「谋略属性降低 50%」= `strategy_buff` **百分比负值**（`amount: -50, percent: true`）；
   *   ③ 官方全文未写「受某属性影响」→ 无缩放段。
   */
  shenfeng_poqiao: {
    id: 'shenfeng_poqiao',
    name: '神锋破巧',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.3,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'debuff_strategy'],
    output: [
      { kind: 'physical_damage', rate: 400 },
      {
        kind: 'inflict_status',
        status: { type: 'strategy_buff', amount: -50, percent: true, duration: 1 },
      },
    ],
  },
  /**
   * 形兵列阵（通用·指挥 A）：距离 2，目标「我军全体」。
   * 官方：战斗中，我方出战 3 名武将兵系均不相同时，前锋受到的所有伤害下降 25%，中军获得先手状态，
   *   中军的主动、追击主战法发动率提升 5%，大营攻击距离 +1，大营的伤害提升 50%。
   * 口径：① 「3 名武将兵系均不相同」= `teamTroopDistinct`（既有条件，同「形兵之极」）；
   *   ② 四档不同效果按**站位**分发 = 段级 `positions`（万军取首同款）；
   *   ③ 「中军获得先手」= `priority` 状态（诸葛锦囊先例）；「大营攻击距离 +1」= `range_buff`（帝临回光先例）；
   *   ④ 「发动率提升 5%」= `trigger_boost`（率土口径：与基础发动率**直接相加**）；
   *   ⑤ 官方全文未写「受某属性影响」→ 全部固定值，无缩放段。
   */
  xingbing_liezhen: {
    id: 'xingbing_liezhen',
    name: '形兵列阵',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    teamTroopDistinct: true,
    // 注：'priority' 属 StatusType、不在 EffectTag；tags 只登记冲突判定维
    tags: ['damage_reduce', 'range_buff', 'damage_boost'],
    output: [
      // 前锋：受到的所有伤害下降 25%
      {
        kind: 'inflict_status',
        status: { type: 'damage_reduce', rate: 0.25, duration: 999 },
        targetSide: 'ally',
        positions: ['前锋'],
      },
      // 中军：先手 + 主动、追击主战法发动率提升 5%
      { kind: 'inflict_status', status: { type: 'priority', duration: 999 }, targetSide: 'ally', positions: ['中军'] },
      {
        kind: 'inflict_status',
        status: { type: 'trigger_boost', rate: 0.05, duration: 999, skillTypes: ['active', 'pursuit'] },
        targetSide: 'ally',
        positions: ['中军'],
      },
      // 大营：攻击距离 +1、伤害提升 50%
      {
        kind: 'inflict_status',
        status: { type: 'range_buff', amount: 1, duration: 999 },
        targetSide: 'ally',
        positions: ['大营'],
      },
      {
        kind: 'inflict_status',
        status: { type: 'damage_boost', rate: 0.5, duration: 999, direction: 'caused' },
        targetSide: 'ally',
        positions: ['大营'],
      },
    ],
  },
  /**
   * 未雨绸缪（通用·主动 A）：距离 1，发动率 45%，无准备，目标「自己」。
   * 官方（9.2.2 热更包 tb_cfg_skill 200301 原文）：
   *   下回合开始后 @2@ 回合内，自身下一次造成策略伤害的主动战法发动后可再次发动一次（跳过准备回合），
   *   造成原战法 #subsk_210301_effect_01#（= **50.0%**）的伤害和恢复效果，
   *   该战法造成的伤害无视目标 #subsk_211301_effect_01#（= **30.0%**，受谋略属性影响）的谋略属性。
   * 口径：① 自身 buff 型 → 战法级 `targetMode: 'self'` ＋ 段级 `target: 'self'`；
   *   ② 「2 回合内…下一次」= 标记型状态 `repeat_strategy`（duration 2），在主动战法结算末尾
   *      由 `triggerRepeatStrategy` 消费（准备型战法在 `executePreparedSkill` 处同样挂钩）；
   *   ③ 机制 161「无视敌方属性」**已建模**（2026-10-21 修）：包内 detail 21130101 = `effect_id 161`
   *      `constant_param 18000` + `intel_param 30000`，按 /1000 口径 ⇒ 谋略 80 时 30.0%、
   *      成长 0.15/点（同 击势 60000→60% 的标定）。
   *      数值全部落在 `repeatStrategy` 配置上，引擎（`repeatStrategySpec` / `injectIgnoreStrategy`）
   *      两趟注入：**本次发动**（`executeSkillWithTargets` 执行前）与**再次发动**（`triggerRepeatStrategy`）
   *      的策略伤害都带 `ignoreStrategyPct/ignoreStrategyGrowthRate`，战报在伤害行尾追加
   *      「无视目标 X% 谋略属性」。同段只保留一份比例（取较大者），不做加算。
   */
  weiyu_choumou: {
    id: 'weiyu_choumou',
    name: '未雨绸缪',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.45,
    targetMode: 'self',
    repeatStrategy: { recastRate: 0.5, ignoreStrategyPct: 30, ignoreStrategyGrowthRate: 0.15 },
    tags: [],
    output: [
      { kind: 'inflict_status', status: { type: 'repeat_strategy', duration: 2 }, target: 'self' },
    ],
  },
  /** 陷储立齐（骊姬主战法·一类指挥）：我军全体每回合首次受到伤害后，随机吸取伤害来源的攻击/防御/谋略一种 70 点并附加于自身，持续 2 回合。
   *  70 点不受谋略；施法者阵亡后全队效果仍在（retainAfterDeath）。 */
  xianchu_liqi: {
    id: 'xianchu_liqi',
    name: '陷储立齐',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    onHurt: {
      victim: 'ally',
      oncePerRound: true,
      applyTo: 'steal',
      steal: { amount: 70, duration: 2, stats: ['attack', 'defense', 'strategy'] },
    },
    tags: ['attack_buff', 'defense_buff', 'strategy_buff', 'debuff_attack', 'debuff_defense', 'debuff_strategy'],
    output: [],
  },
  /** 同仇敌忾（鲁肃主战法·被动）：我军全体每次受到伤害后，其距离 1 以内的友军全体（含自己）
   *  受到伤害降低 2.2%、造成所有伤害提升 2.2%（均受谋略），成长率 **0.015/点**。
   *  包内依据（tb_cfg_skill_detail 22300601~04）：四段 effect 531 攻击伤害提高 / 533 策略攻击伤害提高 /
   *  524 受到策略攻击伤害降低 / 522 受到攻击伤害降低，各为 `constant_param 1 + intel_param 3`，
   *  ⇒ 谋略 80 时 1 + 0.4×3 = 2.2%、成长 3/200 = 0.015/点（官方文案按整百分比显示 2.0%，与
   *  `roundRate(2.2)=2` 一致；`add_count_max 7` ⇒ 最多 8 层）。持续至战斗结束，施法者阵亡后仍生效。
   *  ⚠️ 旧值 rate 0.02 / growthRate 0.01 是「调研无条目」时的推定，已按包内修正（2026-10-17）。 */
  tongchou_dikai: {
    id: 'tongchou_dikai',
    name: '同仇敌忾',
    type: 'passive',
    timing: 'battle_start',
    range: 3,
    triggerRate: 1,
    targetMode: 'all',
    retainAfterDeath: true,
    onHurt: { victim: 'ally', applyTo: 'allies_within', withinDistance: 1, maxStacks: 8 },
    tags: ['damage_boost', 'damage_reduce'],
    output: [
      {
        kind: 'inflict_status',
        status: { type: 'damage_boost', rate: 0.022, duration: 999, direction: 'caused', strategyScaled: true, growthRate: 0.015, stacks: 1 },
      },
      {
        kind: 'inflict_status',
        status: { type: 'damage_reduce', rate: 0.022, duration: 999, strategyScaled: true, growthRate: 0.015, stack: true },
      },
    ],
  },
  /** 缓师徐持（沮授主战法·一类指挥）：已行动的敌军受到伤害后，50%（受谋略，成长率 0.125/点·包内 f0=153 槽 f12÷200）
   *  令目标攻/防/谋/速 -20 点，独立判定两次，可叠加至战斗结束。-20 点数不受谋略。 */
  huanshi_xuchi: {
    id: 'huanshi_xuchi',
    name: '缓师徐持',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    onHurt: {
      victim: 'enemy',
      rate: 0.5,
      rateStrategyScaled: true,
      rateGrowthRate: 0.125,
      onlyIfActed: true,
      rolls: 2,
      applyTo: 'victim',
    },
    tags: ['debuff_attack', 'debuff_defense', 'debuff_strategy', 'debuff_speed'],
    output: [
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -20, duration: 999, stack: true } },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -20, duration: 999, stack: true } },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -20, duration: 999, stack: true } },
      { kind: 'inflict_status', status: { type: 'speed_buff', amount: -20, duration: 999, stack: true } },
    ],
  },

  // ─── 休整状态（指挥 / 主动，不同类型共存）───

  /**
   * 重整旗鼓（S 一类指挥）：准备阶段对我军群体 2 目标施加休整，第 5 回合起每回合恢复（140%，成长 1.13）。
   * 挂上时按准备阶段兵力/谋略冻结；施法者阵亡后状态仍在目标身上。
   */
  chongzheng_qigu: {
    id: 'chongzheng_qigu',
    name: '重整旗鼓',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'ally',
    retainAfterDeath: true,
    tags: ['heal'],
    output: [
      { kind: 'inflict_status', status: { type: 'rest', rate: 140, growthRate: 1.13, duration: 999, startRound: 5, strategyScaled: true } },
    ],
  },
  /**
   * 援军秘策（B 一类指挥）：同重整旗鼓窗口，恢复率 103%、成长 0.850。
   */
  yuanjun_mice: {
    id: 'yuanjun_mice',
    name: '援军秘策',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'ally',
    retainAfterDeath: true,
    tags: ['heal'],
    output: [
      { kind: 'inflict_status', status: { type: 'rest', rate: 103, growthRate: 0.85, duration: 999, startRound: 5, strategyScaled: true } },
    ],
  },
  /**
   * 养精蓄锐（B 准备主动）：友军全体休整 2 回合，122%，成长 1.15。
   * 目标栏写「群体 2」、效果写「全体」——按效果全文军。
   */
  yangjing_xurui: {
    id: 'yangjing_xurui',
    name: '养精蓄锐',
    type: 'active',
    prepare: true,
    range: 3,
    triggerRate: 0.45,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['heal'],
    output: [
      { kind: 'inflict_status', status: { type: 'rest', rate: 122, growthRate: 1.15, duration: 2, strategyScaled: true } },
    ],
  },
  /**
   * 休整（D 主动）：友军群体 1–2 目标休整 2 回合，87%。
   * 成长率 §七未列，暂不编造——先按 1.15 占位，与养精蓄锐同量级，待用户改。
   */
  xiuzheng: {
    id: 'xiuzheng',
    name: '休整',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'group',
    targetSide: 'ally',
    groupCount: [1, 2],
    tags: ['heal'],
    output: [
      { kind: 'inflict_status', status: { type: 'rest', rate: 87, growthRate: 0.775, duration: 2, strategyScaled: true } },
    ],
  },
  /**
   * 收拢（D 主动）：友军单体休整 2 回合，82%。成长率同休整，§七未列暂 1.15 占位。
   */
  shoulong: {
    id: 'shoulong',
    name: '收拢',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'random_single',
    targetSide: 'ally',
    tags: ['heal'],
    output: [
      { kind: 'inflict_status', status: { type: 'rest', rate: 82, growthRate: 0.775, duration: 2, strategyScaled: true } },
    ],
  },
  /**
   * 合流（B 主动）：自身 + 友军单体各恢复 131%（成长 1.375/点）。友军段 excludeSelf，避免再打到自己。
   */
  heliu: {
    id: 'heliu',
    name: '合流',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.4,
    targetMode: 'self',
    tags: ['heal'],
    output: [
      { kind: 'heal', rate: 131, strategyScaled: true, growthRate: 1.375, target: 'self' },
      {
        kind: 'heal',
        rate: 131,
        strategyScaled: true,
        growthRate: 1.375,
        targetSide: 'ally',
        targetMode: 'random_single',
        excludeSelf: true,
      },
    ],
  },
  /**
   * 三军之众（S 准备主动）：我军单体恢复 4 次（151%，成长 1.575/点），每次独立随机选目标。
   */
  sanjun_zhizhong: {
    id: 'sanjun_zhizhong',
    name: '三军之众',
    type: 'active',
    prepare: true,
    range: 3,
    triggerRate: 0.45,
    targetMode: 'random_single',
    targetSide: 'ally',
    tags: ['heal'],
    output: [
      { kind: 'heal', rate: 151, strategyScaled: true, growthRate: 1.575, targetSide: 'ally', targetMode: 'random_single' },
      { kind: 'heal', rate: 151, strategyScaled: true, growthRate: 1.575, targetSide: 'ally', targetMode: 'random_single' },
      { kind: 'heal', rate: 151, strategyScaled: true, growthRate: 1.575, targetSide: 'ally', targetMode: 'random_single' },
      { kind: 'heal', rate: 151, strategyScaled: true, growthRate: 1.575, targetSide: 'ally', targetMode: 'random_single' },
    ],
  },
  /**
   * 利兵谋胜（S 准备主动，距离 4）：敌军群体策略 200%（伤害成长 2.250）+ 自身及友军单体恢复 149%（成长 1.175）。
   */
  libing_mousheng: {
    id: 'libing_mousheng',
    name: '利兵谋胜',
    type: 'active',
    prepare: true,
    range: 3,
    triggerRate: 0.5,
    targetMode: 'group',
    tags: ['damage', 'heal'],
    output: [
      { kind: 'strategy_damage', rate: 200, strategyScaled: true, growthRate: 2.25, targetMode: 'group' },
      { kind: 'heal', rate: 149, strategyScaled: true, growthRate: 1.175, target: 'self' },
      {
        kind: 'heal',
        rate: 149,
        strategyScaled: true,
        growthRate: 1.175,
        targetSide: 'ally',
        targetMode: 'random_single',
        excludeSelf: true,
      },
    ],
  },
  /** 青丘媚祸（妲己主战法·一类指挥）：自身受伤后 60% 使距离 4 内随机敌军单体
   *  下次行动陷入暴走（待下次行动再生效，持续到再下一次行动开始前消失，避免永控），
   *  并使其下一次攻击/策略攻击伤害降低 24%（受谋略，成长率 0.15/点；次数计数器，群体一次输出算 1 次）。 */
  qingqiu_meihuo: {
    id: 'qingqiu_meihuo',
    name: '青丘媚祸',
    type: 'command',
    phase: 'prep',
    range: 4,
    triggerRate: 1,
    targetMode: 'random_single',
    targetSide: 'enemy',
    onHurt: { victim: 'self', rate: 0.5, rateStrategyScaled: true, applyTo: 'skill_targets' },
    tags: ['rampage', 'damage_boost'],
    output: [
      { kind: 'inflict_status', status: { type: 'rampage', duration: 1, pendingNextAct: true } },
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: -0.24,
          duration: 999,
          direction: 'caused',
          strategyScaled: true,
          growthRate: 0.15,
          charges: 1,
          chargesStack: true,
        },
      },
    ],
  },
  /** 舍身卫主（典韦主战法·被动）：受到 2 距离内敌军伤害后 60% 对来源发动一次攻击 120%；
   *  位于前锋或中军时，前 3 回合友军受到的攻击伤害在结算前将目标改为典韦。 */
  sheshen_weizhu: {
    id: 'sheshen_weizhu',
    name: '舍身卫主',
    type: 'passive',
    timing: 'battle_start',
    range: 2,
    triggerRate: 1,
    targetMode: 'self',
    onHurt: { victim: 'self', rate: 0.6, applyTo: 'source', sourceMaxDistance: 2 },
    redirectAllyPhysical: { rounds: 3, positions: ['前锋', '中军'] },
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 120 }],
  },
  /**
   * 赏顺伐逆（贾充主战法·被动）：受到恢复效果时 75% 为友军全体恢复 65%（受谋略，成长 0.325）；
   * 受到策略伤害时 75% 对伤害来源策略攻击 180%（受谋略，成长率未知取基值）。
   */
  shangshun_fani: {
    id: 'shangshun_fani',
    name: '赏顺伐逆',
    type: 'passive',
    timing: 'battle_start',
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['heal', 'damage'],
    onHeal: {
      victim: 'self',
      rate: 0.75,
      applyTo: 'allies',
      output: [{ kind: 'heal', rate: 65, strategyScaled: true, growthRate: 0.325 }],
    },
    onHurt: {
      victim: 'self',
      rate: 0.75,
      damageKind: 'strategy',
      applyTo: 'source',
      sourceMaxDistance: 5,
      output: [{ kind: 'strategy_damage', rate: 180, strategyScaled: false, growthRate: 1.5 }],
    },
    output: [],
  },

  // ─── 批量16：运筹决胜（司马师）───

  /**
   * 运筹决胜（司马师主战法·二类指挥）：自身每次试图发动主动战法前判定。
   * 30% 令随机敌军单体暴走 1 回合；50% 对敌军全体处于混乱/暴走的目标发动一次策略攻击 220%（受谋略，成长率 1.585：用户战报 5178 兵 / 谋略 215 / 目标谋略 78 / 增减伤 0 → 849）。
   * 携带两个主动且本回合都进入发动率判定 = 触发两次；准备完成释放时在释放**前**走一次（算一次发动）；
   * 混乱/犹豫无法判定主动、施法者阵亡不触发；释放**不再**算新的发动率判定（令无空悬/兵者诡道不重复计数）。
   */
  yunchou_juesheng: {
    id: 'yunchou_juesheng',
    name: '运筹决胜',
    type: 'command',
    phase: 'round',
    roundTrigger: 'before_active',
    range: 5,
    triggerRate: 1,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['rampage', 'damage'],
    output: [
      {
        kind: 'inflict_status',
        status: { type: 'rampage', duration: 1 },
        chance: 0.3,
        targetSide: 'enemy',
        targetMode: 'random_single',
      },
      {
        kind: 'strategy_damage',
        rate: 220,
        strategyScaled: true,
        growthRate: 1.585,
        chance: 0.5,
        targetMode: 'all',
        requireStatuses: ['confusion', 'rampage'],
      },
    ],
  },

  // ─── 批量17：七步释嫌（曹植）───

  /**
   * 七步释嫌（曹植主战法·二类指挥）：我军全体每次发动普攻、试图发动主动或追击时，
   * 对随机敌军单体施加「下一次造成的伤害降低 6%」（受谋略，成长率 0.008/点），可叠加，
   * 目标造成伤害后清空层数。每累计 7 次对我军群体恢复（135%，成长 1.46/点；二类指挥按实时兵力结算）。
   * 成长率由战报反推：谋略 213 → 生效 329%；兵力 3263 → 477（3088 引擎公式 463，战报 464 差 1 为八舍九入后 floor）。
   */
  qibu_shixian: {
    id: 'qibu_shixian',
    name: '七步释嫌',
    type: 'command',
    phase: 'round',
    roundTrigger: 'ally_act',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage_boost', 'heal'],
    allyActEvery: {
      count: 7,
      output: [{ kind: 'heal', rate: 135, strategyScaled: true, growthRate: 1.46, targetSide: 'ally', targetMode: 'group' }],
    },
    output: [
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: -0.06,
          duration: 999,
          direction: 'caused',
          charges: 1,
          chargesStack: true,
          stacks: 1,
          strategyScaled: true,
          growthRate: 0.008,
        },
        targetSide: 'enemy',
        targetMode: 'random_single',
      },
    ],
  },

  // ─── 批量19：谋谟帷幄（贾诩）／持玺兴兵（卫子夫）───

  /**
   * 谋谟帷幄（贾诩主战法·二类指挥 S）：我军全体（含施法者自己）每次试图发动主动战法前，
   * 由施法者按 60% 判定，命中则对敌军单体发动一次策略攻击（171%，受谋略，**成长率 1.825/点** 已实测确认）。
   * 同时当**本次发动者**兵力低于其初始兵力 60% 时，其每回合首次试图发动主动时会额外发动一次
   * 策略攻击（76%，受谋略）——追加段独立判定，沿用同一 60%。
   * 「每回合首次」按「回合 × 战法 × 施法者 × 发动者」去重（oncePerRoundPerTarget）。
   * 引擎配套机制：roundTrigger 'ally_before_active' + extraByTroopRatio。
   * 成长率来源：用户实测 4 点（330 谋略/7228 兵/+42%/目标 302.1 → 1111 等）反解区间 [1.819, 1.826)，
   * 与《谋略战法受谋略成长调研.md》§6.2 大明州表「谋谟帷幄 171 / 1.825」逐位一致。
   * ⚠️ 未确认：①追加 76% 段受谋略成长率（暂 0，取基值）；②伤害按**触发者自身**谋略缩放
   *   （实测：330 谋略的队友触发按 330 算、贾诩自身按 319.7 算），引擎现按施法者缩放 → 待 mechanic 树改。
   */
  moumou_weiwo: {
    id: 'moumou_weiwo',
    name: '谋谟帷幄',
    type: 'command',
    phase: 'round',
    roundTrigger: 'ally_before_active',
    oncePerRoundPerTarget: true,
    range: 5,
    triggerRate: 1,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage'],
    extraByTroopRatio: {
      cond: { below: 60 },
      output: [
        { kind: 'strategy_damage', rate: 76, strategyScaled: true, growthRate: 0.7, targetMode: 'random_single', chance: 0.6 },
      ],
    },
    output: [
      { kind: 'strategy_damage', rate: 171, strategyScaled: true, growthRate: 1.825, targetMode: 'random_single', chance: 0.6 },
    ],
  },

  /**
   * 持玺兴兵（卫子夫主战法·指挥 A）：友军全体（含自己）受到伤害后，若其兵力低于初始兵力 50%，
   * 为其恢复兵力（200%，受谋略）并提升其攻击、谋略属性 30 点，同时**施法者自身**攻击、谋略各下降 30 点，
   * 持续至战斗结束（duration 999）；该效果整场共可触发 3 次。
   * 官方未写「受谋略属性影响」的具体成长率 → 留空（strategyScaled 标记在、growthRate 取 0，按基值不缩放）。
   * 引擎配套机制：onHurt.troopRatio（受伤者兵力阈值）+ onHurt.maxTriggers（整场次数上限）+ onHurt.selfOutput（施法者自身落点）。
   */
  chixi_xingbing: {
    id: 'chixi_xingbing',
    name: '持玺兴兵',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['heal', 'buff_attack', 'buff_strategy', 'debuff_attack', 'debuff_strategy'],
    onHurt: {
      victim: 'ally',
      troopRatio: { below: 50 },
      maxTriggers: 3,
      applyTo: 'victim',
      output: [
        { kind: 'heal', rate: 200, strategyScaled: true, growthRate: 2.25 },
        { kind: 'inflict_status', status: { type: 'attack_buff', amount: 30, duration: 999 } },
        { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 30, duration: 999 } },
      ],
      selfOutput: [
        { kind: 'inflict_status', status: { type: 'attack_buff', amount: -30, duration: 999 } },
        { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -30, duration: 999 } },
      ],
    },
    output: [],
  },

  // ─── 批量18：怀德畏威（司马昭）───

  /**
   * 怀德畏威（司马昭主战法·主动 S）：40% / 距离 5。
   * 令谋略最低的友军单体对敌军随机单体发动一次攻击 160%（借友军面板兵力与增伤，creditToId 归司马昭）；
   * 自身对敌军群体 2 目标策略攻击 160%（受谋略，成长率 1.75：战报 兵力5905/谋略222/目标谋略78 → 有效率408%，引擎 851 / 战报 850）；
   * 两段目标重合则该敌军混乱 1 回合。无存活友军时跳过攻击段，策略照打。
   */
  huaide_weiwei: {
    id: 'huaide_weiwei',
    name: '怀德畏威',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'group',
    targetSide: 'enemy',
    groupCount: 2,
    tags: ['damage', 'confusion'],
    output: [
      {
        kind: 'physical_damage',
        rate: 160,
        targetMode: 'random_single',
        attacker: 'lowest_strategy_ally',
      },
      {
        kind: 'strategy_damage',
        rate: 160,
        strategyScaled: true,
        growthRate: 1.75,
        targetMode: 'group',
        groupCount: 2,
      },
      {
        kind: 'inflict_status',
        status: { type: 'confusion', duration: 1 },
        onlyIfOverlapPrevious: true,
      },
    ],
  },

  // ─── 拆解通用补录（现有机制可做，不含受谋略缩放）───

  /**
   * 穷追猛打（B 一类指挥）：第 4 回合起共 4 回合，我军群体（距离 3 内 2 目标）
   * 每回合 60% 获得连击（持续本回合）。窗口与措手不及同为 roundRepeat.startRound。
   */
  qiongzui_mengda: {
    id: 'qiongzui_mengda',
    name: '穷追猛打',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'ally',
    retainAfterDeath: true,
    roundRepeat: { startRound: 4, endRound: 7, rate: 0.6 },
    tags: ['combo'],
    output: [{ kind: 'inflict_status', status: { type: 'combo', duration: 1 } }],
  },
  /**
   * 激昂（C 被动·round_start）：每回合 30% 使自身造成的攻击和策略伤害提高 60%，持续 1 回合。
   * 输出级 chance 与击势相同，士气修正后判定。
   */
  ji_ang: {
    id: 'ji_ang',
    name: '激昂',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'round_start',
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [
      {
        kind: 'inflict_status',
        chance: 0.3,
        status: { type: 'damage_boost', rate: 0.6, duration: 1, direction: 'caused' },
        target: 'self',
      },
    ],
  },
  /**
   * 疾击其后（A 追击 35%）：普攻后随机对敌军单体发动 2 次攻击（80%~140%），
   * 每次目标与伤害率独立判定。两段各带 targetMode:'random_single'，避免 repeats 首段打普攻目标。
   */
  jiji_qihou: {
    id: 'jiji_qihou',
    name: '疾击其后',
    type: 'pursuit',
    range: 6,
    triggerRate: 0.35,
    tags: ['damage'],
    output: [
      { kind: 'physical_damage', rate: [80, 140], targetMode: 'random_single', ignoreRange: true },
      { kind: 'physical_damage', rate: [80, 140], targetMode: 'random_single', ignoreRange: true },
    ],
  },
  /**
   * 扬威（B 追击 35%）：对普攻目标猛攻 160%，并使自身下一次攻击伤害提高 20%（charges:1）。
   */
  yangwei: {
    id: 'yangwei',
    name: '扬威',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.35,
    tags: ['damage', 'damage_boost'],
    output: [
      { kind: 'physical_damage', rate: 160 },
      {
        kind: 'inflict_status',
        status: { type: 'damage_boost', damageType: 'physical', rate: 0.2, duration: 999, direction: 'caused', charges: 1 },
        target: 'self',
      },
    ],
  },

  // ─── 拆解通用 B+ 第一阶段受击链路 ───

  /** 回马（B 被动）：自身受到普通攻击时反击（伤害率 60%）。必中、不限距离。只吃普攻。 */
  huima: {
    id: 'huima',
    name: '回马',
    type: 'passive',
    triggerRate: 1,
    timing: 'battle_start',
    range: 1,
    targetMode: 'self',
    tags: ['damage'],
    onHurt: { victim: 'self', damageSource: 'basic', applyTo: 'source', output: [{ kind: 'physical_damage', rate: 60 }] },
    output: [],
  },

  /** 空城（B 一类指挥）：前 2 回合受击 70% 当场规避免疫当次。第 3 回合起钩子不跑。 */
  kongcheng: {
    id: 'kongcheng',
    name: '空城',
    type: 'command',
    phase: 'prep',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['evasion'],
    onHurt: {
      victim: 'self',
      timing: 'before_damage',
      endRound: 2,
      rate: 0.7,
      applyTo: 'victim',
      output: [{ kind: 'grant_evasion', stacks: 1, target: 'self' }],
    },
    output: [],
  },

  /**
   * 攻其不备（S 一类指挥）：锁敌军 2 目标；其每次受到攻击伤害后 taken +11.6%，最多 5 层。策略/DoT 不叠。
   * 受速度影响：基值 11.6%（速度 80）、成长 0.02/点 —— 等价官方客户端配置 `10% + 0.02×速度`。
   * 依据（2026-09-18 反解，见《速度战法受速度成长调研.md》）：官方描述 11.6%@速80 +
   * 2024-06-19 调整（100 速单层 6%→12%、200 速前后差 4%）+ 客户端配置表
   * `intel_param=4 / constant_param=10 / attri_type=4(速度) / value_add_max=5`。
   */
  gongqi_bubei: {
    id: 'gongqi_bubei',
    name: '攻其不备',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage_boost'],
    onHurt: {
      victim: 'locked',
      damageKind: 'physical',
      applyTo: 'victim',
      maxStacks: 5,
      output: [{
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: 0.116,
          duration: 999,
          direction: 'taken',
          speedScaled: true,
          growthRate: 0.02,
          stacks: 1,
        },
      }],
    },
    output: [],
  },

  /** 健卒不殆（A 被动）：受普攻反击 40%；受所有伤害 50% 使本次伤害降低 50%（独立判定，走士气）。 */
  jianzu_budai: {
    id: 'jianzu_budai',
    name: '健卒不殆',
    type: 'passive',
    triggerRate: 1,
    timing: 'battle_start',
    range: 1,
    targetMode: 'self',
    tags: ['damage', 'damage_reduce'],
    onHurt: [
      { victim: 'self', damageSource: 'basic', applyTo: 'source', output: [{ kind: 'physical_damage', rate: 40 }] },
      { victim: 'self', timing: 'before_damage', rate: 0.5, thisHitReduce: 0.5, applyTo: 'victim' },
    ],
    output: [],
  },

  /** 反击之策（B 一类指挥）：前 3 回合 round_start 对锁定友军逐个 75% 挂本回合反击（伤害率 100%）。 */
  fanji_zhice: {
    id: 'fanji_zhice',
    name: '反击之策',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    tags: ['damage'],
    roundStartRepeat: {
      startRound: 1,
      endRound: 3,
      output: [{ kind: 'inflict_status', chance: 0.75, status: { type: 'counter', rate: 100, duration: 1 } }],
    },
    output: [],
  },

  /** 以诱待来（A 被动）：受击 50% 挑衅来源 1 回合（官方字面 duration 1 = 来源接下来 1 次行动）；
   *  来源挑衅自己时恢复 150%（不受谋略）。 */
  yiyou_dailai: {
    id: 'yiyou_dailai',
    name: '以诱待来',
    type: 'passive',
    triggerRate: 1,
    timing: 'battle_start',
    range: 5,
    targetMode: 'self',
    tags: ['taunt', 'heal'],
    onHurt: [
      {
        victim: 'self',
        rate: 0.5,
        applyTo: 'source',
        output: [{ kind: 'inflict_status', status: { type: 'taunt', duration: 1, targetId: '' } }],
      },
      {
        victim: 'self',
        onlyIfSourceTauntsVictim: true,
        applyTo: 'victim',
        output: [{ kind: 'heal', rate: 150, strategyScaled: false, growthRate: 0, target: 'self' }],
      },
    ],
    output: [],
  },

  /** 先声夺人（A 被动）：前 3 回合行动时三段各 60% 独立判定：连击、分兵 70%、敌军单体攻击 110%。 */
  xiansheng_duoren: {
    id: 'xiansheng_duoren',
    name: '先声夺人',
    type: 'passive',
    triggerRate: 1,
    timing: 'round_start',
    range: 5,
    targetMode: 'self',
    endRound: 3,
    tags: ['combo', 'split', 'damage'],
    output: [
      { kind: 'inflict_status', chance: 0.6, status: { type: 'combo', duration: 1 }, target: 'self' },
      { kind: 'inflict_status', chance: 0.6, status: { type: 'split', rate: 70, duration: 1 }, target: 'self' },
      { kind: 'physical_damage', chance: 0.6, rate: 110, targetMode: 'random_single' },
    ],
  },

  // ─── 拆解通用 B+ 第二阶段兵种阵型 ───

  /**
   * 方圆（B 一类指挥）：战斗中使我军全体步兵普攻造成伤害降低 20%，主动、追击战法伤害提高 16.8%（受防御基值，无成长率）。
   */
  fangyuan: {
    id: 'fangyuan',
    name: '方圆',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 3,
    targetSide: 'ally',
    tags: ['damage_boost'],
    output: [
      {
        kind: 'inflict_status',
        troopTypes: ['infantry'],
        status: { type: 'damage_boost', rate: -0.2, duration: 999, direction: 'caused', damageSource: 'basic' },
      },
      {
        kind: 'inflict_status',
        troopTypes: ['infantry'],
        status: {
          type: 'damage_boost',
          rate: 0.168,
          duration: 999,
          direction: 'caused',
          damageSource: 'skill',
          skillTypes: ['active', 'pursuit'],
          defenseScaled: true,
          // 包内 20071602（主动 322）/ 20071603（追击 325）：const 10 + intel 17(防御) ⇒ 16.8%、成长 17/200 = 0.085
          growthRate: 0.085,
        },
      },
    ],
  },
  /**
   * 疏数（B 一类指挥）：仅弓+骑阵容生效。弓兵防御 +50，骑兵每回合 40% 对距离 3 敌军单体代打攻击 100%。基值无成长率。
   */
  shushu: {
    id: 'shushu',
    name: '疏数',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 3,
    targetSide: 'ally',
    tags: ['buff_defense', 'damage'],
    teamTroopFilter: ['archer', 'cavalry'],
    output: [
      {
        kind: 'inflict_status',
        troopTypes: ['archer'],
        status: { type: 'defense_buff', amount: 50, duration: 999 },
      },
    ],
    roundStartRepeat: {
      output: [
        {
          kind: 'physical_damage',
          rate: 100,
          attacker: 'recipient',
          troopTypes: ['cavalry'],
          chance: 0.4,
          range: 3,
          targetMode: 'random_single',
        },
      ],
    },
  },
  /**
   * 衡轭（B 一类指挥）：仅骑+步阵容生效。骑兵谋略 +50，步兵普攻造成伤害提升 50%。基值无成长率。
   */
  henge: {
    id: 'henge',
    name: '衡轭',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 3,
    targetSide: 'ally',
    tags: ['buff_strategy', 'damage_boost'],
    teamTroopFilter: ['cavalry', 'infantry'],
    output: [
      {
        kind: 'inflict_status',
        troopTypes: ['cavalry'],
        status: { type: 'strategy_buff', amount: 50, duration: 999 },
      },
      {
        kind: 'inflict_status',
        troopTypes: ['infantry'],
        status: { type: 'damage_boost', rate: 0.5, duration: 999, direction: 'caused', damageSource: 'basic' },
      },
    ],
  },
  /**
   * 锋矢（B 一类指挥）：我军全体骑兵普攻造成伤害降低 25%，发动主动战法伤害提高 18%（受速度基值，无成长率；不含追击）。
   */
  fengshi: {
    id: 'fengshi',
    name: '锋矢',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 3,
    targetSide: 'ally',
    tags: ['damage_boost'],
    output: [
      {
        kind: 'inflict_status',
        troopTypes: ['cavalry'],
        status: { type: 'damage_boost', rate: -0.25, duration: 999, direction: 'caused', damageSource: 'basic' },
      },
      {
        kind: 'inflict_status',
        troopTypes: ['cavalry'],
        status: {
          type: 'damage_boost',
          rate: 0.18,
          duration: 999,
          direction: 'caused',
          damageSource: 'skill',
          skillTypes: ['active'],
          speedScaled: true,
          // 包内 20071801（主动 322）：const 10 + intel 20(速度) ⇒ 18%、成长 20/200 = 0.10（与速度成长调研表一致）
          growthRate: 0.1,
        },
      },
    ],
  },
  /**
   * 鱼鳞（B 一类指挥）：仅步+弓阵容生效。步兵防御 +50，弓兵受策略伤害降低 35%。基值无成长率。
   */
  yulin: {
    id: 'yulin',
    name: '鱼鳞',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 3,
    targetSide: 'ally',
    tags: ['buff_defense', 'damage_boost'],
    teamTroopFilter: ['infantry', 'archer'],
    output: [
      {
        kind: 'inflict_status',
        troopTypes: ['infantry'],
        status: { type: 'defense_buff', amount: 50, duration: 999 },
      },
      {
        kind: 'inflict_status',
        troopTypes: ['archer'],
        status: { type: 'damage_boost', rate: -0.35, duration: 999, direction: 'taken', damageType: 'strategy' },
      },
    ],
  },
  /**
   * 鹤翼（B 一类指挥）：第 1/3/5/7 回合弓兵分兵 49%（受谋略基值，无成长率），同时普攻造成伤害降低 20%，持续 1 回合。
   */
  heyi: {
    id: 'heyi',
    name: '鹤翼',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 3,
    targetSide: 'ally',
    tags: ['split', 'damage_boost'],
    output: [],
    roundStartRepeat: {
      oddRounds: true,
      output: [
        {
          kind: 'inflict_status',
          troopTypes: ['archer'],
          status: { type: 'split', rate: 49, duration: 1, strategyScaled: true, growthRate: 0.175 },
        },
        {
          kind: 'inflict_status',
          troopTypes: ['archer'],
          status: { type: 'damage_boost', rate: -0.2, duration: 1, direction: 'caused', damageSource: 'basic' },
        },
      ],
    },
  },
  /**
   * 白刃（A 一类指挥）：前 3 回合敌我全体策略造成伤害降低 35%；我军骑/步防御 +45；第 4 回合起骑/步攻击 +45 持续 3 回合。基值无成长率。
   */
  bairen: {
    id: 'bairen',
    name: '白刃',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 3,
    targetSide: 'ally',
    tags: ['damage_boost', 'buff_defense', 'buff_attack'],
    output: [
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetMode: 'all',
        status: { type: 'damage_boost', rate: -0.35, duration: 3, direction: 'caused', damageType: 'strategy' },
      },
      {
        kind: 'inflict_status',
        targetSide: 'enemy',
        targetMode: 'all',
        status: { type: 'damage_boost', rate: -0.35, duration: 3, direction: 'caused', damageType: 'strategy' },
      },
      {
        kind: 'inflict_status',
        troopTypes: ['cavalry', 'infantry'],
        status: { type: 'defense_buff', amount: 45, duration: 3 },
      },
    ],
    roundStartRepeat: {
      startRound: 4,
      endRound: 4,
      output: [
        {
          kind: 'inflict_status',
          troopTypes: ['cavalry', 'infantry'],
          status: { type: 'attack_buff', amount: 45, duration: 3 },
        },
      ],
    },
  },
  /**
   * 全军突击（A 主动 35% 距离 4）：移除我军骑/步有害效果，对敌军单体攻击 145%，并使骑/步接下来 2 次攻击伤害提高 28%（受谋略基值，无成长率）。
   */
  quanjun_tuji: {
    id: 'quanjun_tuji',
    name: '全军突击',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: 3,
    targetSide: 'ally',
    tags: ['immunity', 'damage', 'damage_boost'],
    output: [
      { kind: 'remove_debuffs', troopTypes: ['cavalry', 'infantry'] },
      // 段级目标按包内 `tb_cfg_skill_detail` 20073112：effect 301 / `target_type=0`（默认=敌方）/ `attack_max=1`（单体）
      // —— 战法级 targetSide 是「我军群体3」，若不写段级 enemy，解析模型会把它当成「打友军的伤害段」整段丢掉。
      { kind: 'physical_damage', rate: 145, targetMode: 'random_single', targetSide: 'enemy' },
      {
        kind: 'inflict_status',
        troopTypes: ['cavalry', 'infantry'],
        status: { type: 'damage_boost', damageType: 'physical', rate: 0.28, duration: 999, direction: 'caused', charges: 2, strategyScaled: true, growthRate: 0.1 },
      },
    ],
  },
  /**
   * 飒沓如星（B 主动 40% 距离 2）：友军群体 2 中骑兵普攻造成伤害提升 36%（受谋略基值，无成长率）持续 2 回合，下 2 次普攻分兵 55%（不受谋略）。
   */
  sata_ruxing: {
    id: 'sata_ruxing',
    name: '飒沓如星',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    tags: ['damage_boost', 'split'],
    output: [
      {
        kind: 'inflict_status',
        troopTypes: ['cavalry'],
        status: {
          type: 'damage_boost',
          rate: 0.36, growthRate: 0.2,
          duration: 2,
          direction: 'caused',
          damageSource: 'basic',
          strategyScaled: true,
        },
      },
      {
        kind: 'inflict_status',
        troopTypes: ['cavalry'],
        status: { type: 'split', rate: 55, duration: 999, charges: 2 },
      },
    ],
  },
  /**
   * 落首箭（沙摩柯 h524·准备主动 40% 距离 5）：前半口径。对敌军随机单体攻击 300%，并对大营再攻 180% + 混乱 1–2 回合（无受击增伤）。
   */
  luoshou_jian: {
    id: 'luoshou_jian',
    name: '落首箭',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'confusion'],
    output: [
      { kind: 'physical_damage', rate: 300 },
      { kind: 'positional_physical_damage', positions: ['大营'], rate: 180, source: 'self' },
      { kind: 'inflict_status', positions: ['大营'], status: { type: 'confusion', duration: [1, 2] } },
    ],
  },
  /**
   * 长坂之吼（张飞 h22·准备主动 75% 距离 4）：前半口径。2 回合准备，敌军群体 2–3 目标攻击 450%，无视兵种相克（非三次单体）。
   */
  changban_zhihou: {
    id: 'changban_zhihou',
    name: '长坂之吼',
    type: 'active',
    prepare: true,
    prepareTurns: 2,
    range: 4,
    triggerRate: 0.75,
    targetMode: 'group',
    groupCount: [2, 3],
    tags: ['damage'],
    output: [
      {
        kind: 'conditional',
        require: { enemyAllHaveStatuses: ['hesitation'] },
        outputs: [{ kind: 'physical_damage', rate: 550, ignoresTroopCounter: true, ignoresEvasion: true }],
      },
      {
        kind: 'conditional',
        unless: { enemyAllHaveStatuses: ['hesitation'] },
        outputs: [{ kind: 'physical_damage', rate: 450, ignoresTroopCounter: true }],
      },
    ],
  },
  /**
   * 烽火覆周（褒姒 h376·主动·发动率满级 100%，官方 50%–100%·距离 5）：火攻 95% 受谋略但无 growthRate（取基值）；连锁 60% 每次 −20%。
   */
  fenghuo_fuzhou: {
    id: 'fenghuo_fuzhou',
    name: '烽火覆周',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 1,
    targetMode: 'random_single',
    tags: ['damage'],
    output: [{
      kind: 'strategy_damage',
      rate: 95,
      strategyScaled: true,
      growthRate: 1.0,
      chain: { chance: 0.6, decay: 0.2 },
    }],
  },
  /**
   * 虎步关右（夏侯渊 h435·主动 120% 距离 1）：前半口径。自身首次攻击伤害 +70% 受速度但无 growthRate（取基值），charges 1（无主动战法叠层）。
   */
  hubu_guanyou: {
    id: 'hubu_guanyou',
    name: '虎步关右',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 1.2,
    targetMode: 'self',
    targetSide: 'ally',
    tags: ['damage_boost'],
    output: [{
      kind: 'inflict_status',
      target: 'self',
      status: {
        type: 'damage_boost',
        rate: 0.7,
        duration: 999,
        direction: 'caused',
        charges: 1,
        speedScaled: true,
        growthRate: 0.15,
        damageType: 'physical',
      },
    }],
  },
  /**
   * 火兽冲锋（祝融夫人 h494·被动）：开战普攻造成伤害 +80%；每回合行动阶段 50% 对敌军单体攻击 160% 且下一次普攻 +160%（charges 1）。
   */
  huoshou_chongfeng: {
    id: 'huoshou_chongfeng',
    name: '火兽冲锋',
    type: 'passive',
    timing: 'battle_start',
    range: 4,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage', 'damage_boost'],
    output: [{
      kind: 'inflict_status',
      target: 'self',
      status: {
        type: 'damage_boost',
        rate: 0.8,
        duration: 999,
        direction: 'caused',
        damageSource: 'basic',
      },
    }],
    roundStartRepeat: {
      output: [{
        kind: 'chance_group',
        chance: 0.5,
        outputs: [
          { kind: 'physical_damage', rate: 160, targetMode: 'random_single' },
          {
            kind: 'inflict_status',
            target: 'self',
            status: {
              type: 'damage_boost',
              rate: 1.6,
              duration: 999,
              direction: 'caused',
              charges: 1,
              damageSource: 'basic',
            },
          },
        ],
      }],
    },
  },
  /**
   * 文德椒房（郭皇后 h655·二类指挥）：每回合首次主动实际释放后，我军群体 2 策略造成伤害 +10% 受谋略但无 growthRate（取基值），最多 3 层。
   */
  wende_jiaofang: {
    id: 'wende_jiaofang',
    name: '文德椒房',
    type: 'command',
    phase: 'round',
    roundTrigger: 'after_first_active',
    range: 2,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    tags: ['damage_boost'],
    output: [{
      kind: 'inflict_status',
      status: {
        type: 'damage_boost',
        rate: 0.1, growthRate: 0.05,
        duration: 999,
        direction: 'caused',
        damageType: 'strategy',
        strategyScaled: true,
        stacks: 1,
        maxStacks: 3,
      },
    }],
  },
  /**
   * 万箭齐发（A 主动 35% 距离 5）：敌军群体 2 攻击 150%；目标策略造成伤害 −50%（受攻击，无成长率）持续 1 回合
   * （官方字面 duration 1；新口径下 action-end 递减，1 = 目标接下来 1 次行动）。
   */
  wanjian_qifa: {
    id: 'wanjian_qifa',
    name: '万箭齐发',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'damage_boost'],
    output: [
      { kind: 'physical_damage', rate: 150 },
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: -0.5,
          duration: 1,
          direction: 'caused',
          damageType: 'strategy',
          attackScaled: true,
          // 包内 20071402（机制 534）：const 36 + intel 35(攻击) ⇒ 50%、成长 35/200 = 0.175
          growthRate: 0.175,
        },
      },
    ],
  },
  /**
   * 文伐（B 追击·发动率满级 40%，官方 20%–40%）：对攻击目标策略 228%（受谋略 2.1%/点），再使其下一次受到策略攻击伤害 +20%（taken charges 1，无成长率）。
   */
  wenfa: {
    id: 'wenfa',
    name: '文伐',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.4,
    tags: ['damage', 'damage_boost'],
    output: [
      { kind: 'strategy_damage', rate: 228, strategyScaled: true, growthRate: 2.1 },
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: 0.2,
          duration: 999,
          direction: 'taken',
          damageType: 'strategy',
          charges: 1,
        },
      },
    ],
  },
  /**
   * 不攻（S 二类指挥）：携带者行动时（单将行动的指挥区）——自身整场怯战 + 策略造成 +25%，
   * 并对有效距离 5 以内敌军单体策略 83%（满级基值，无成长率）。
   */
  bugong: {
    id: 'bugong',
    name: '不攻',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['cowardice', 'damage_boost', 'damage'],
    output: [
      { kind: 'inflict_status', status: { type: 'cowardice', duration: 999 } },
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: 0.25,
          duration: 999,
          direction: 'caused',
          damageType: 'strategy',
        },
      },
      {
        kind: 'strategy_damage',
        rate: 83,
        strategyScaled: true,
        growthRate: 0.725,
        targetMode: 'random_single',
        range: 5,
      },
    ],
  },
  /**
   * 恃强淬锋（A 被动）：受策略伤害 −30%（受攻击，无成长率）五份衰减；回合开始或每次造成攻击伤害 +3.4%/层（受攻击，无成长率），最多 12 层至战斗结束。
   */
  shiqiang_cuifeng: {
    id: 'shiqiang_cuifeng',
    name: '恃强淬锋',
    type: 'passive',
    triggerRate: 1,
    timing: 'battle_start',
    range: 5,
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: -0.3,
          duration: 999,
          direction: 'taken',
          damageType: 'strategy',
          attackScaled: true,
          // 包内子战法 21029901（机制 524）：const 22 + intel 20(攻击) ⇒ 30%、成长 20/200 = 0.10
          growthRate: 0.1,
          decayFifths: 5,
        },
      },
    ],
    selfPhysBoost: {
      perStack: 0.034,
      maxStacks: 12,
      duration: 999,
      attackScaled: true,
      // 包内子战法 21029902（机制 531，value_add_max 12 = 叠 12 层）：const 3 + intel 1(攻击) ⇒ 3.4%、成长 1/200 = 0.005
      growthRate: 0.005,
      onRoundStart: true,
      onDealPhysical: true,
    },
  },

  // ─── 拆解通用 B+ 第四阶段：距离 +1 与特殊目标选择（10 个）───

  /**
   * 远攻秘策（B 一类指挥·距离 3·目标自己）：
   * ① 自身攻击 +20、谋略 +20、**攻击距离 +1**（整场常驻）；
   * ② 友军全体在战斗开始后前 3 回合也获得同样增益（**不含自身**——描述「也获得」，
   *    自身已由 ① 常驻；用户 2026-09-19 确认友军段 excludeSelf）。
   * 引擎配套：**无需新机制**（`range_buff` = 攻击距离 buff，`attackRangeOf` 已读；
   *   attack_buff / strategy_buff 点数额已有）。
   * 数值为官方满级点数（skill_extra 200210：攻击 20 / 谋略 20 / 距离 +1），无「受属性影响」→ 不缩放。
   */
  yuangong_mice: {
    id: 'yuangong_mice',
    name: '远攻秘策',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['attack_buff', 'strategy_buff', 'range_buff'],
    output: [
      { kind: 'inflict_status', target: 'self', status: { type: 'attack_buff', amount: 20, duration: 999 } },
      { kind: 'inflict_status', target: 'self', status: { type: 'strategy_buff', amount: 20, duration: 999 } },
      { kind: 'inflict_status', target: 'self', status: { type: 'range_buff', amount: 1, duration: 999 } },
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetMode: 'all',
        excludeSelf: true,
        applyAll: true,
        status: [
          { type: 'attack_buff', amount: 20, duration: 3 },
          { type: 'strategy_buff', amount: 20, duration: 3 },
          { type: 'range_buff', amount: 1, duration: 3 },
        ],
      },
    ],
  },
  /**
   * 远攻之策（C 一类指挥·距离 2·我军群体 2 目标）：
   * 前 3 回合我军群体攻击 +20；每回合有几率**攻击距离 +1**（满级 100% → 必定，1 级 50%）持续本回合。
   * 实现：攻击 +20 准备阶段 duration 3；距离 +1 走 `roundStartRepeat`（第 1~3 回合回合开始必定施加
   *   `range_buff` duration 1——回合末 tick 掉，下回合重新刷，不叠层）。
   * 引擎配套：**无需新机制**（roundStartRepeat + range_buff 已有，同其疾如风/鱼鳞口径）。
   */
  yuangong_zhiche: {
    id: 'yuangong_zhiche',
    name: '远攻之策',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    tags: ['attack_buff', 'range_buff'],
    output: [
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: 20, duration: 3 } },
    ],
    roundStartRepeat: {
      startRound: 1,
      endRound: 3,
      output: [
        { kind: 'inflict_status', status: { type: 'range_buff', amount: 1, duration: 1 } },
      ],
    },
  },
  /**
   * 远攻奇略（C 被动·距离 1·目标自己）：
   * 自身攻击距离 +1（整场常驻）+ 进行策略攻击时伤害 +15%（固定值，无「受属性影响」→ 不缩放）。
   * 引擎配套：**无需新机制**（battle_start 被动 output + range_buff + damage_boost caused/strategy）。
   */
  yuangong_qilue: {
    id: 'yuangong_qilue',
    name: '远攻奇略',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['range_buff', 'damage_boost'],
    output: [
      { kind: 'inflict_status', target: 'self', status: { type: 'range_buff', amount: 1, duration: 999 } },
      {
        kind: 'inflict_status',
        target: 'self',
        status: { type: 'damage_boost', rate: 0.15, duration: 999, direction: 'caused', damageType: 'strategy' },
      },
    ],
  },
  /**
   * 远攻强化（C 被动·距离 1·目标自己）：
   * 自身攻击距离 +1（整场常驻）+ 攻击属性 +15 点。
   * 引擎配套：**无需新机制**（range_buff + attack_buff）。
   */
  yuangong_qianghua: {
    id: 'yuangong_qianghua',
    name: '远攻强化',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['range_buff', 'attack_buff'],
    output: [
      { kind: 'inflict_status', target: 'self', status: { type: 'range_buff', amount: 1, duration: 999 } },
      { kind: 'inflict_status', target: 'self', status: { type: 'attack_buff', amount: 15, duration: 999 } },
    ],
  },
  /**
   * 近攻（C 主动·距离 3·30%·敌军单体）：对战法有效距离内**最近**的敌军攻击 200%（固定率，不缩放）。
   * 引擎配套：**无需新机制**——`skillTargets` 新增显式 `nearest` 模式 = 有效距离内最近
   *   （inRange 按距离升序取 [0]）。注意：旧 `targetMode:'single'` 是「最近优先」退役名，
   *   `tests/listing.test.ts` 明文禁止登记表再出现；「最近」必须显式写 `nearest`。
   */
  jingong: {
    id: 'jingong',
    name: '近攻',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.3,
    targetMode: 'nearest',
    targetSide: 'enemy',
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 200 }],
  },
  /**
   * 远射（C 准备主动·距离 3·35%·敌军单体）：对战法有效距离内**最远**的敌军攻击 255%。
   * 引擎配套：**新增 `farthest` 目标模式**（target.ts：inRange 升序取末位；远射 / 连环段1 共用）。
   */
  yuanshe: {
    id: 'yuanshe',
    name: '远射',
    type: 'active',
    prepare: true,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'farthest',
    targetSide: 'enemy',
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 255 }],
  },
  /**
   * 连环（B 准备主动·距离 4·45%·敌军单体）：
   * 段1：对战法有效距离内**最远**敌军单体策略攻击 132%（受谋略）；
   * 段2：**再度**对有效距离内随机敌军单体策略攻击 198%（受谋略）——独立重选、可与段1 同目标（用户确认）。
   * 成长率：两段官方均未给 → `strategyScaled` 标记在、`growthRate` 留空（按基值），
   *   已登记 `docs/成长率待补名单.md` §三，待 `derive_growth_rate.mjs` 反解后统一补。
   */
  lianhuan: {
    id: 'lianhuan',
    name: '连环',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.45,
    targetMode: 'farthest',
    targetSide: 'enemy',
    tags: ['damage'],
    output: [
      { kind: 'strategy_damage', rate: 132, strategyScaled: true, growthRate: 1.4 },
      { kind: 'strategy_damage', rate: 198, strategyScaled: true, growthRate: 2.1, targetMode: 'random_single' },
    ],
  },
  /**
   * 兼弱攻昧（A 主动·距离 4·35%·敌军单体）：
   * 段1：对**有效距离内**生效防御最低的敌军攻击 200%；
   * 段2：对**有效距离内**生效谋略最低的敌军策略攻击 159%（受谋略，成长率未确认 → 留空按基值）。
   * 用户 2026-09-19 确认：两段都只在战法有效距离内选人；各自独立选取、可命中同一目标。
   * 引擎配套：**新增伤害段 `targetPick: '*_in_range'`**（`DamageTargetPick`；
   *   `physical_damage` / `strategy_damage` 共用，按 `unitsInSkillRange` + effectiveStat 取最低）。
   */
  jianruo_gongmei: {
    id: 'jianruo_gongmei',
    name: '兼弱攻昧',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    // 外层 targetMode 仅占位（官方目标「敌军单体」= 距离内随机）；两段的实际目标由各自 targetPick 覆盖
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage'],
    output: [
      { kind: 'physical_damage', rate: 200, targetPick: 'lowest_defense_in_range' },
      { kind: 'strategy_damage', rate: 159, strategyScaled: true, growthRate: 1.55, targetPick: 'lowest_strategy_in_range' },
    ],
  },
  /**
   * 始计（S 二类指挥·距离 5·目标自己）：
   * 战斗前 4 回合、**自身行动时**（用户确认走 `roundTrigger:'on_act'`，非回合开始）：
   *  ① 我军大营 下一次攻击或策略攻击伤害 +20%（受谋略，**成长率 0.15/点**：谋略 80→20%、100→23%、250→45%）；
   *  ② 敌方**兵力最多**单体 下一次攻击或策略攻击**造成**的伤害 −30%（受谋略，**成长率 0.25/点**：谋略 80→30%、100→35%、250→72%；造成侧 direction:'caused'，不是受到侧）；
   * ⚠️ 成长率权威值见《谋略战法受谋略成长调研.md》§调查表「始计 20.0 / 30.0 → 0.15 / 0.25（已验证）」。两段**必须**同时带
   *   `strategyScaled: true` **与** `growthRate` —— 缺 `growthRate` 会落进 `action.ts` 的缩放 else 分支、永远按基值施加（本战法曾经的 bug）。
   *  ③ 自身受到攻击或策略攻击伤害后，于本回合内进入**洞察**（免疫混乱/犹豫/怯战/暴走/挑衅）。
   * 实现：**整次判定**都限制在前 4 回合 —— `actRounds:[1,2,3,4]`（`currentRound ∉ actRounds` 时整次跳过、
   *   不再发「发动【始计】」日志，用户 2026-10-20 报障「第七回合还在施加」）+ 段窗口 `onActSegments`
   *   (`startRound:1,endRound:4`) + ③ 受击窗口 `onHurt.endRound:4`；主 `output` 为空（二类指挥 on_act 仍会
   *   锁 [自身] 目标并触发本段）；① 用 `positions:['大营']` + targetSide:'ally' 选我方大营；
   *   ② 用 `targetPick:'highest_troops_enemy'`（**新增**，按当前兵力取最高，无视距离）+ charges:1（用后即消）；
   *   ③ 用 `onHurt{ victim:'self', applyTo:'victim' }` → insight duration 1（回合末 tick 掉 = 本回合内）。
   * ⚠️ 只有 `onActSegments` 的窗口不够：二类指挥主段每回合都判定，窗口外仍会打出「发动」日志
   *   （战报第 7 回合「发动【始计】」正是这个），故必须同时加 `actRounds`。
   * 注：`charges` 次数型 damage_boost 同源重复施加是**不刷新不叠加**（inflictStatus 2124 行），
   *   故每回合重挂安全。
   */
  shiji: {
    id: 'shiji',
    name: '始计',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    // 前 4 回合：窗口外的回合整次跳过（不发 skill_trigger / skill_cast）
    actRounds: [1, 2, 3, 4],
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_boost', 'insight'],
    output: [],
    onActSegments: [
      {
        startRound: 1,
        endRound: 4,
        output: [
          {
            kind: 'inflict_status',
            targetSide: 'ally',
            positions: ['大营'],
            status: {
              type: 'damage_boost',
              rate: 0.2,
              growthRate: 0.15,
              duration: 999,
              direction: 'caused',
              charges: 1,
              strategyScaled: true,
            },
          },
          {
            kind: 'inflict_status',
            targetSide: 'enemy',
            targetMode: 'all',
            targetPick: 'highest_troops_enemy',
            status: {
              type: 'damage_boost',
              rate: -0.3,
              growthRate: 0.25,
              duration: 999,
              direction: 'caused',
              charges: 1,
              strategyScaled: true,
            },
          },
        ],
      },
    ],
    onHurt: {
      victim: 'self',
      applyTo: 'victim',
      // 整段限前 4 回合（与 actRounds 同窗口）：第 5 回合起不再进入洞察
      endRound: 4,
      output: [
        { kind: 'inflict_status', target: 'self', status: { type: 'insight', duration: 1 } },
      ],
    },
  },
  /**
   * 铁戟金戈（B 准备主动·距离 4·35%·敌军群体 2-3 目标）：
   * 每次释放 **50/50 随机**：2 目标 330% 或 3 目标 225%（用户 2026-09-19 口径，非「按存活数自动选」）。
   * 实现：`random_pick count:1` 两组互斥输出（各带 `targetMode:'group'` + groupCount 2/3 独立重选目标）；
   *   外层 `targetMode:'all'` 仅占位（不消耗 RNG，实际目标与目标数由内层段重选）。
   *   （不用 `groupCount:[2,3]`：那会随机目标数但伤害率固定，无法「2目标配 330% / 3目标配 225%」。）
   * 边界：有效距离内不足 3 人时，3 目标组按实际人数取满（skillTargets 截断）。
   * 引擎配套：**无需新机制**（random_pick + 段级 targetMode/groupCount 已有）。
   */
  tieji_jinge: {
    id: 'tieji_jinge',
    name: '铁戟金戈',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.35,
    // 外层仅占位（敌军群体候选）；实际 2/3 目标由内层 random_pick 段重选
    targetMode: 'all',
    targetSide: 'enemy',
    tags: ['damage'],
    output: [
      {
        kind: 'random_pick',
        count: 1,
        options: [
          [{ kind: 'physical_damage', rate: 330, targetMode: 'group', groupCount: 2 }],
          [{ kind: 'physical_damage', rate: 225, targetMode: 'group', groupCount: 3 }],
        ],
      },
    ],
  },

  // ─── 拆解通用 B+ 第五阶段：士气组（5 个）───

  /**
   * 望风而降（A 主动·距离 5·40%·敌军单体）：
   * ① 对敌军单体发动 **2 次**策略攻击（伤害率 108%，受谋略，成长率未确认 → 留空按基值）；
   * ② 50% 几率使其陷入恐慌（伤害率 98%，受谋略，成长率未确认 → 0 = 不缩放），持续 1 回合；
   *    **若目标士气低于自身，则此几率提升至 100%**。
   * 官方：scripts/skill_extra.json id 200982（1 级 54% / 49%）。
   * 注：`scripts/_classified.json` 里本战法的 effectDesc 是旧版（漏了「并有 50% 几率…提升至 100%」），
   *   本次已按 extra 满级原文同步。
   * 引擎配套：
   *   ①「2 次」= 两段相同 `strategy_damage`（strategy_damage 无 repeats，两段各自独立结算，语义等价）；
   *   ② `morale_branch.compareTo:'caster'`（**本次新增**）：逐目标与施法者当前生效士气比较——
   *      目标士气**严格低于**自身走 low（必定恐慌），**不低于**（含相等）走 high（50% 几率）；
   *   ③ 主动战法的输出级 `chance`（**本次扩展**：原仅被动/指挥生效）——士气修正，失败跳过本段；
   *      用户 2026-09-19 口径：「凡是几率类的基本都吃士气加成」。
   * 用户确认：「低于自身」= 严格小于（相等走 50% 分支）；恐慌「持续 1 回合」= DoT duration 1（焰焚箕轸口径）。
   */
  wangfeng_erjiang: {
    id: 'wangfeng_erjiang',
    name: '望风而降',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'panic'],
    output: [
      { kind: 'strategy_damage', rate: 108, strategyScaled: true, growthRate: 1.0 },
      { kind: 'strategy_damage', rate: 108, strategyScaled: true, growthRate: 1.0 },
      {
        kind: 'morale_branch',
        compareTo: 'caster',
        by: 'target',
        // 目标士气 ≥ 自身：50% 几率恐慌（士气修正后判定）；目标士气 < 自身：必定恐慌
        high: [
          { kind: 'inflict_status', chance: 0.5, status: { type: 'panic', duration: 1, rate: 98, growthRate: 0 } },
        ],
        low: [{ kind: 'inflict_status', status: { type: 'panic', duration: 1, rate: 98, growthRate: 0 } }],
      },
    ],
  },
  /**
   * 激水之疾（A 主动·距离 4·35%·敌军群体 2 目标）：
   * 对敌军群体发动一次策略攻击（伤害率 180%，受谋略，成长率未确认 → 留空按基值）；
   * **若目标士气低于自身**，则使其谋略属性降低 20（受谋略，成长率未确认 → 留空按基值），持续 1 回合。
   * 官方 id 200992（1 级 90% / −10）。
   * 引擎配套：`morale_branch.compareTo:'caster'` 逐目标判定；high 段为空数组（不低于自身则不打 debuff）。
   * 用户确认：「持续 1 回合」= duration 2（辕门射戟 / 举抑臧否口径，覆盖目标下一个行动回合）。
   */
  jishui_zhiji: {
    id: 'jishui_zhiji',
    name: '激水之疾',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'debuff_strategy'],
    output: [
      { kind: 'strategy_damage', rate: 180, strategyScaled: true, growthRate: 1.5 },
      {
        kind: 'morale_branch',
        compareTo: 'caster',
        by: 'target',
        high: [],
        low: [
          {
            kind: 'inflict_status',
            // 包内 20099202（机制 203）：const 20 / intel 0 ⇒ 文案「谋略属性降低 20.0」**不带**受属性影响，固定值
            status: { type: 'strategy_buff', amount: -20, duration: 2 },
          },
        ],
      },
    ],
  },
  /**
   * 蓄盈待竭（B 主动·距离 4·35%·敌军单体）：
   * 随机选择敌军单体：其士气**低于**自身 → 对该敌军发动一次攻击（伤害率 200%）；
   * **否则**（不低于，含相等）→ 提升自身攻击、防御、谋略属性 60，持续 2 回合。
   * 官方 id 200995（1 级 100% / +30）；无「受属性影响」→ 固定值不缩放。
   * 引擎配套：`morale_branch.compareTo:'caster'`
   *   （low = 目标士气 < 自身 → 攻击；high = 不低于 → 自身三维修正，段内 `target:'self'` 落回施法者）。
   * 用户确认：随机敌军单体按战法有效距离 4 内均匀随机（`targetMode:'random_single'`）。
   */
  xuying_daijie: {
    id: 'xuying_daijie',
    name: '蓄盈待竭',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'attack_buff', 'defense_buff', 'strategy_buff'],
    output: [
      {
        kind: 'morale_branch',
        compareTo: 'caster',
        by: 'target',
        high: [
          { kind: 'inflict_status', target: 'self', status: { type: 'attack_buff', amount: 60, duration: 2 } },
          { kind: 'inflict_status', target: 'self', status: { type: 'defense_buff', amount: 60, duration: 2 } },
          { kind: 'inflict_status', target: 'self', status: { type: 'strategy_buff', amount: 60, duration: 2 } },
        ],
        low: [{ kind: 'physical_damage', rate: 200 }],
      },
    ],
  },
  /**
   * 胜负先征（A 被动·距离 1·目标自己）：
   * 每回合自身行动时按**自身士气**分支（用户确认档位：>100 高昂 / =100 一般 / <100 低落）：
   *  - 高昂 → 自身造成的主动、追击战法伤害 +40%，持续 1 回合；
   *  - 一般/低落 → 自身受到伤害时恢复一定兵力（恢复率 75%，受谋略，成长率未确认 → 0 = 不缩放），持续 1 回合。
   * 官方 id 200981（1 级 20% / 37.5%）。
   * 引擎配套：**无需新机制**——被动 `timing:'round_start'`（每回合行动阶段、主动/普攻之前）
   *   + `morale_branch`（compareTo 缺省 'threshold'、by:'caster'、threshold 100）
   *   + `grant_first_aid`（受击触发恢复：触发率 100%、duration 1）。
   * 时序：本段在自身行动**前**施加 → 「持续 1 回合」= duration 1 恰好覆盖本回合（回合末 tick 掉），
   *   与「行动中施加给他人」的 duration 2 口径（辕门射戟）不同。
   */
  shengfu_xianzheng: {
    id: 'shengfu_xianzheng',
    name: '胜负先征',
    type: 'passive',
    timing: 'round_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_boost', 'first_aid', 'heal'],
    output: [
      {
        kind: 'morale_branch',
        by: 'caster',
        threshold: 100,
        high: [
          {
            kind: 'inflict_status',
            status: {
              type: 'damage_boost',
              rate: 0.4,
              duration: 1,
              direction: 'caused',
              skillTypes: ['active', 'pursuit'],
            },
          },
        ],
        low: [
          { kind: 'grant_first_aid', target: 'self', rate: 100, healRate: 75, healGrowthRate: 0, duration: 1 },
        ],
      },
    ],
  },
  /**
   * 及锋而试（S 主动·距离 5·35%·敌军群体 2 目标）：
   * 对敌军群体发动一次攻击（伤害率 120%）并使其士气降低 10（整场常驻、同战法累加）；
   * **每次发动后伤害率增加 40.0%**，不封顶、整场累计。
   * 官方 id 200979（1 级 60% / −5）。
   * 引擎配套：**新增 `BaseSkill.damageRatePerCast`**（本次成功发动后计数 +1，结算时
   *   实际率 = 输出段 rate + 40 × 此前发动次数；计数走既有 `ctx.skillCastCounters`）。
   * 士气降低复用 `morale_boost` 负值状态（心战为上先例：整场常驻、同战法累加、正负相反共存）。
   * 用户确认：不封顶（第 N 次发动 = 120 + 40×(N-1)）。
   */
  jifeng_ershi: {
    id: 'jifeng_ershi',
    name: '及锋而试',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    damageRatePerCast: 40,
    tags: ['damage', 'morale_boost'],
    output: [
      { kind: 'physical_damage', rate: 120 },
      { kind: 'inflict_status', status: { type: 'morale_boost', amount: -10, duration: 999 } },
    ],
  },

  // ─── 拆解通用 B+ 第六阶段：受击链路收尾（5 个）───

  /**
   * 垒实迎击（S 被动·距离 1·目标自己）：
   * ① 受到**普通攻击**伤害时，50% 使自身恢复兵力（恢复率 200%，受谋略，成长率未确认 → 0 = 不缩放）；
   * ② 50% 移除自身**由主动及追击战法带来的负面**效果；
   * ③ 50% 使自身进入规避状态（免疫下 1 次受到的伤害）；
   * ④ 同时当自身位于中军及前锋时，每回合开始 50% **援护友军全体**，持续 1 回合。
   * 官方：scripts/skill_extra.json id 200900（1 级 25% / 100%）。
   * 用户 2026-09-19 确认：①②③ 三个 50% **各自独立判定**（同一场受击可同时奶 + 解负面 + 规避）。
   * 引擎配套：
   *   - ①②③ 走 `onHurt` 数组（三段各自独立判定；`damageSource:'basic'` 只吃普攻）；
   *   - ② 复用 `remove_by_source_skill_type` + **新增 `debuffsOnly`**（辞后定朝口径是有害+有益都移除，
   *     垒实迎击只要移除负面）；
   *   - ③ 复用 `grant_evasion`；④ 复用 `cover` 状态（普攻改由 cover 持有者承受）+ 段级 `casterPositions`；
   *   - ④ 的 50% 走输出级 `chance`（士气修正）；
   *   - ④ 每回合开始走被动 `roundStartRepeat`（行动阶段、主动/普攻之前），duration 1 恰覆盖本回合。
   */
  leishi_yingji: {
    id: 'leishi_yingji',
    name: '垒实迎击',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['heal', 'evasion', 'immunity', 'cover'],
    output: [],
    onHurt: [
      {
        victim: 'self',
        rate: 0.5,
        damageSource: 'basic',
        applyTo: 'victim',
        output: [{ kind: 'heal', rate: 200, strategyScaled: true, growthRate: 0, target: 'self' }],
      },
      {
        victim: 'self',
        rate: 0.5,
        damageSource: 'basic',
        applyTo: 'victim',
        output: [
          {
            kind: 'remove_by_source_skill_type',
            target: 'self',
            skillTypes: ['active', 'pursuit'],
            debuffsOnly: true,
          },
        ],
      },
      {
        victim: 'self',
        rate: 0.5,
        damageSource: 'basic',
        applyTo: 'victim',
        output: [{ kind: 'grant_evasion', stacks: 1, target: 'self' }],
      },
    ],
    roundStartRepeat: {
      output: [
        {
          kind: 'inflict_status',
          target: 'self',
          casterPositions: ['中军', '前锋'],
          chance: 0.5,
          status: { type: 'cover', duration: 1 },
        },
      ],
    },
  },
  /**
   * 百战无怯（S 被动·距离 1·目标自己）：
   * 自身位于中军或前锋时，战斗开始即获得 3 层「受到的攻击伤害与策略伤害降低 20%/层」（最多 3 层）；
   * 造成伤害后 +1 层；**每回合开始**、以及**受到攻击或策略攻击伤害后**，失去 1 层并恢复兵力（恢复率 200%，
   * 受谋略，成长率未确认 → 0 = 不缩放）。
   * 官方：scripts/skill_extra.json id 200252（1 级 10% / 100%）。
   * 用户 2026-09-19 确认：**0 层时既不掉层也不回血**（掉层与恢复绑定）。
   * 引擎配套：**新增 `PassiveSkill.stacksReduceHeal`**（层数体系）——
   *   开局满层挂一个 `damage_reduce`（rate = perStack × 层数）；
   *   `applyDamage` 内：造成方 +1 层、受击方 −1 层（掉层才走 `heal`）；
   *   `tickRoundStartStatuses` 每回合开始对所有单位 −1 层（掉层才回血）。
   * 位置条件走 `BaseSkill.casterPositions`（整次生效；含开局挂层与所有钩子）。
   * 注：DoT 跳伤也走 `applyDamage(strategy)` → 同样触发掉层回血（「受到策略攻击伤害」口径内）。
   */
  baizhan_wuqie: {
    id: 'baizhan_wuqie',
    name: '百战无怯',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    casterPositions: ['中军', '前锋'],
    tags: ['damage_reduce', 'heal'],
    output: [],
    stacksReduceHeal: {
      perStack: 0.2,
      maxStacks: 3,
      healRate: 200,
      healGrowthRate: 0,
    },
  },
  /**
   * 疾风迅雷（B 一类指挥·距离 1·目标自己）：
   * 战斗中能够**优先行动**；第 3 回合起，当**自身普通攻击命中目标后**有 40% 几率使其混乱，持续 1 回合。
   * 官方：scripts/skill_extra.json id 200646（1 级 20%）。
   * 用户 2026-09-19 确认：「普通攻击命中后」仅指**携带者自身**的普攻（非我军全体）。
   * 引擎配套：
   *   - 全程先手复用 `CommandSkill.priorityRounds: 999`（先驱突击同字段）；
   *   - **新增 `BaseSkill.onBasicHit`**：`dealAttack` 命中并实际结算后（被规避不触发）按 rate 经士气修正判定，
   *     命中则对**该普攻目标**执行 output；
   *   - 「持续 1 回合」按行动中施加给他人口径 → duration 2（辕门射戟 / 举抑臧否）。
   *   - 注：EffectTag 无「先手」项（同举抑臧否），故 tags 只标混乱。
   */
  jifeng_xunlei: {
    id: 'jifeng_xunlei',
    name: '疾风迅雷',
    type: 'command',
    phase: 'prep',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    priorityRounds: 999,
    tags: ['confusion'],
    output: [],
    onBasicHit: {
      rate: 0.4,
      startRound: 3,
      output: [{ kind: 'inflict_status', status: { type: 'confusion', duration: 2 } }],
    },
  },
  /**
   * 反击（D 主动·距离 1·发动 25%–30%·目标自己）：使自身受到普通攻击时能进行反击（伤害率 75%），持续 2 回合。
   * 官方：scripts/skill_extra.json id 200221（1 级 37.5%）；发动率区间按仓库口径取**上界 30%**。
   * 引擎配套：**无需新机制** —— `counter` 状态已实现（反击之策 / 一夫当关；`settleCounterOnHurt`）。
   * 「持续 2 回合」按用户 2026-09-19 确认取 **duration 3**（行动中给自身施加，覆盖后续两个完整行动回合）。
   */
  fanji_counter: {
    id: 'fanji_counter',
    name: '反击',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.3,
    targetMode: 'self',
    tags: ['counter'],
    output: [{ kind: 'inflict_status', status: { type: 'counter', duration: 3, rate: 75 } }],
  },
  /**
   * 诱敌深入（A 一类指挥·距离 5·目标自己）：
   * 战斗开始后第 3 回合起，自身在我军全体每回合首次受到伤害后，有 50% 几率对**伤害来源**
   * 造成一次策略攻击（伤害率 136%，受谋略，成长率未确认 → 留空按基值）。
   * 官方：scripts/skill_extra.json id 201008（1 级 68%）。
   * 用户 2026-09-19 确认：「每回合首次」= **每名友军各自每回合首次**（复用 `onHurt.oncePerRound` 语义）。
   * 引擎配套：**无需新机制** —— `onHurt`（`victim:'ally'` 含施法者自身 / `startRound:3` / `oncePerRound` /
   *   `applyTo:'source'`）+ 既有 `strategy_damage`。
   * 注：按一类指挥默认口径，施法者阵亡后本效果停止（未写 `retainAfterDeath`）。
   */
  youdi_shenru: {
    id: 'youdi_shenru',
    name: '诱敌深入',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage'],
    output: [],
    onHurt: {
      victim: 'ally',
      rate: 0.5,
      startRound: 3,
      oncePerRound: true,
      applyTo: 'source',
      output: [{ kind: 'strategy_damage', rate: 136, strategyScaled: true, growthRate: 1.0 }],
    },
  },

  // ─── 拆解通用 B+ 第七阶段：移除敌军有益（4）+ 援护（3）───

  /**
   * 看破（D 主动·距离 3·发动 30%–40%·敌军单体）：
   * 移除敌军单体的**有益效果**，并使其防御属性下降 10，持续 1 回合。
   * 官方：scripts/skill_extra.json id 200218（1 级 5%）；发动率区间按仓库口径取**上界 40%**。
   * 引擎配套：**新增输出 `remove_buffs`**——移除**有益**状态（`isBeneficialStatus` 判定），
   *   且按用户 2026-09-19 口径做**来源优先级过滤**（被动 > 指挥 > 主动 = 追击）：
   *   看破是主动，只能清「主动/追击」带来的有益效果（大赏三军等指挥光环、被动增益清不掉）。
   * 防御 −10 无「受属性影响」→ 固定；「持续 1 回合」按行动中施加口径 duration 2。
   */
  kanpo: {
    id: 'kanpo',
    name: '看破',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.4,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['debuff_defense'],
    output: [
      { kind: 'remove_buffs' },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -10, duration: 2 } },
    ],
  },
  /**
   * 索敌（D 主动·距离 3·35%·敌军群体 2 目标）：
   * 移除敌军群体的有益效果，并对其发动一次攻击（伤害率 75%）。
   * 官方 id 200735（1 级 37.5%）。
   * 官方文本顺序「先移除、后攻击」→ output 顺序一致（移除后本次攻击不再吃到目标增益）。
   */
  suodi: {
    id: 'suodi',
    name: '索敌',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage'],
    output: [{ kind: 'remove_buffs' }, { kind: 'physical_damage', rate: 75 }],
  },
  /**
   * 驱逐（D 追击·40%·攻击目标）：
   * 普通攻击后，对攻击目标再次发动策略攻击（伤害率 110%，受谋略，成长率未确认 → 留空按基值），
   * 并移除其有益效果。
   * 官方 id 200131（1 级 55%）；官方文本顺序「先伤害、后移除」→ output 顺序一致。
   */
  quzhu: {
    id: 'quzhu',
    name: '驱逐',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.4,
    tags: ['damage'],
    output: [
      { kind: 'strategy_damage', rate: 110, strategyScaled: true, growthRate: 1.0 },
      { kind: 'remove_buffs' },
    ],
  },
  /**
   * 火积（B 追击·45%·攻击目标·弓）：
   * 普通攻击后，使攻击目标**立即受到燃烧伤害**（伤害率 192%，受谋略，成长率未确认 → 留空按基值），
   * 并移除其有益效果。
   * 官方 id 200722（1 级 96%）。
   * 用户 2026-09-19 确认：「立即受到」= **当场结算、不挂状态**，但走**燃烧（DoT）公式**
   *   （新增 `strategy_damage.dotFormula`：兵力基础 ×1/3、谋略基础 ×0.25，并以 `dotType:'burning'`
   *   参与「被施加的燃烧伤害提升」等过滤）。
   */
  huoji: {
    id: 'huoji',
    name: '火积',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.45,
    tags: ['damage', 'burning'],
    output: [
      { kind: 'strategy_damage', rate: 192, strategyScaled: true, growthRate: 1.9, dotFormula: true },
      { kind: 'remove_buffs' },
    ],
  },
  /**
   * 援护（D 主动·距离 2·发动 30%–45%·友军单体）：
   * 援护友军单体，为其抵挡普通攻击，持续 2 回合。
   * 官方 id 200238；发动率区间按仓库口径取**上界 45%**。
   * 引擎配套：**新增输出 `grant_cover`** —— `cover` 挂在施法者自身（保护者），
   *   `protectId` 记录被保护的友军（战法有效距离内随机 1 名、不含自身）；
   *   `findCoverGuard` 据此只代受该友军的普攻（「援护友军全体」仍不填 protectId，走既有口径）。
   * 「持续 2 回合」按行动中施加口径 duration 3（同反击）。
   */
  yuanhu: {
    id: 'yuanhu',
    name: '援护',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.45,
    targetMode: 'self',
    tags: ['cover'],
    output: [{ kind: 'grant_cover', duration: 3 }],
  },
  /**
   * 移花接木（C 主动·距离 2·发动 30%–40%·目标自己）：
   * 移除自身有害效果，防御属性提升 50，并援护友军全体（为其抵挡普通攻击），持续 2 回合。
   * 官方 id 200239（1 级 防御 +25）；发动率区间按仓库口径取**上界 40%**。
   * 引擎配套：**无需新机制** —— `remove_debuffs` + `defense_buff` + 既有 `cover`（挂自身 = 保护者，
   *   不填 protectId = 援护友军全体）。
   * 「持续 2 回合」按行动中施加口径 duration 3（防御提升同）。
   */
  yihuajiemu: {
    id: 'yihuajiemu',
    name: '移花接木',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.4,
    targetMode: 'self',
    tags: ['immunity', 'defense_buff', 'cover'],
    output: [
      { kind: 'remove_debuffs', target: 'self' },
      { kind: 'inflict_status', target: 'self', status: { type: 'defense_buff', amount: 50, duration: 3 } },
      { kind: 'inflict_status', target: 'self', status: { type: 'cover', duration: 3 } },
    ],
  },
  /**
   * 一夫当关（A 一类指挥·距离 3·目标自己）：
   * 战斗开始后前 2 回合，援护友军全体，使自身受到**攻击**伤害降低 50%（受防御属性影响）；
   * **仅对自身处于前锋位置时生效**。
   * 官方 id 200674（1 级 25%）。
   * 成长率（包内自证，2026-10-19 用户口径「成长率从包内拿」）：
   *   子技能 detail `21067401`（effect 522「受到攻击伤害降低」，attri_type 2 = 防御）——
   *   `constant_param 20` + `intel_param 75` → 满级值 = 20 + 0.4×75 = **50%**（防御 80），
   *   成长率 = intel_param ÷ 200 = **0.375 / 点防御** → 防御 200 时 20 + 75×1.2 = 95%；
   *   `init_effect_ratio 50` = 1 级 25%（与官方 1 级 25% 一致），`available_round 2` = 前 2 回合。
   * 引擎配套：`damage_reduce.defense_scaled`（受防御缩放，公式同受谋略、属性换生效防御）；
   *   援护友军全体复用既有 `cover` 口径（挂自身）；站位条件走 skill 级 `casterPositions:['前锋']`。
   * 「前 2 回合」= 准备阶段施加 duration 2（appliedRound 0，回合末递减）。
   */
  yifudangguan: {
    id: 'yifudangguan',
    name: '一夫当关',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'self',
    casterPositions: ['前锋'],
    tags: ['cover', 'damage_reduce'],
    output: [
      { kind: 'inflict_status', target: 'self', status: { type: 'cover', duration: 2 } },
      {
        kind: 'inflict_status',
        target: 'self',
        status: {
          type: 'damage_reduce',
          rate: 0.5,
          duration: 2,
          defenseScaled: true,
          growthRate: 0.375,
          damageType: 'physical',
        },
      },
    ],
  },

  // ─── 拆解通用 B+ 第八阶段：兵力比例 / 闪击（B 级 2 个）───

  /**
   * 亡命一搏（B 主动·距离 3·25%·敌军群体 2 目标）：
   * 对敌军群体发动一次猛击（伤害率 160%）；当**自身兵力低于初始兵力 25%** 时，伤害率变为 460%。
   * 官方：scripts/skill_extra.json id 200996（1 级 80% / 230%）。
   * 引擎配套：**新增 `physical_damage.rateBySelfTroopRatio`**（按施法者当前兵力比例替换本段伤害率；
   *   `troopRatioMatches` 口径：`below` = 比例**低于**该值才满足）。
   * 无「受属性影响」→ 两档伤害率均固定，不缩放。
   */
  wangming_yibo: {
    id: 'wangming_yibo',
    name: '亡命一搏',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.25,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage'],
    output: [
      {
        kind: 'physical_damage',
        rate: 160,
        rateBySelfTroopRatio: { cond: { below: 25 }, rate: 460 },
      },
    ],
  },
  /**
   * 闪击（B 主动·距离 4·50%·敌军群体 2 目标）：
   * 对敌军群体发动一次攻击（伤害率 50%），并使**敌军单体**进行下一次攻击的伤害大幅度降低。
   * 官方 id 200690（1 级 25%）；「大幅度降低」官方未给数值 → 用户 2026-09-19 口径：
   *   按辕门射戟同款「伤害降至引擎下限 10%」建模（`damage_boost caused -HUGE_MODIFIER_RATE`（−1000%） → buffMult 下限 10%）。
   * 引擎配套：**无需新机制** —— 既有 `damage_boost` + `attackOnly`（仅「进行攻击」：普攻/物理主动/追击）
   *   + `charges: 1`（下次攻击打出后消耗）；debuff 目标为敌军单体（`targetSide:'enemy'` + `random_single`，
   *   独立于本次攻击的 2 个目标）。
   */
  shanji: {
    id: 'shanji',
    name: '闪击',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.5,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'damage_boost'],
    output: [
      { kind: 'physical_damage', rate: 50 },
      {
        kind: 'inflict_status',
        targetSide: 'enemy',
        targetMode: 'random_single',
        status: {
          type: 'damage_boost',
          rate: -HUGE_MODIFIER_RATE,
          duration: 999,
          direction: 'caused',
          attackOnly: true,
          charges: 1,
        },
      },
    ],
  },

  // ─── 拆解通用 B+ 第九阶段：兵力阈值 / 恢复次数（A 级 2 个）───

  /**
   * 甚陷不惧（A 被动·距离 1·目标自己）：
   * 当自身兵力**首次**低于初始兵力的 90%、70%、50%、30% 时，使自身**下次行动时**武将主战法发动率
   * 提高 50%（仅对可造成攻击伤害或策略伤害的战法生效）。
   * 官方：scripts/skill_extra.json id 200941（1 级 25%）。
   * 用户 2026-09-19 确认：该效果**消耗于自身下次行动**（行动结束清除，不按回合递减）。
   * 引擎配套：① **新增 `PassiveSkill.troopThresholdBuff`**（受击实际扣兵后逐档检查、每档去重；
   *   同一次结算跨越多档只结算一次）；② `trigger_boost` 新增 `mainSkillOnly`（只对携带者主战法）、
   *   `damageSkillsOnly`（输出含物理/策略伤害段）、`expireAfterOwnAct`（行动末清除）；
   *   ③ `General.mainSkillId`（原先只有 mainSkillName，无法按 id 过滤，本次补上并由 hero-utils 注入）。
   */
  shenxian_bujv: {
    id: 'shenxian_bujv',
    name: '甚陷不惧',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [],
    troopThresholdBuff: {
      thresholds: [90, 70, 50, 30],
      output: [
        {
          kind: 'inflict_status',
          target: 'self',
          status: {
            type: 'trigger_boost',
            rate: 0.5,
            duration: 999,
            mainSkillOnly: true,
            damageSkillsOnly: true,
            expireAfterOwnAct: true,
          },
        },
      ],
    },
  },
  /**
   * 胜敌益强（A 被动·距离 1·目标自己）：
   * 每回合行动时使自身恢复 1 次兵力（恢复率 120%，受防御属性影响）；
   * 第 2、4、6 回合起恢复次数提升至 2、3、4 次，持续到战斗结束。
   * 官方 id 200261（1 级 60%）。
   * 引擎配套：① **新增 `PassiveSkill.recoverEachRound`**（按回合取次数、逐次结算；围困拦截）；
   *   ② `heal` 新增 `defenseScaled`（受防御缩放；成长率未确认 → 留空按基值 120%，必填字段给 0）。
   */
  shengdi_yiqiang: {
    id: 'shengdi_yiqiang',
    name: '胜敌益强',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['heal'],
    output: [],
    recoverEachRound: {
      tiers: [
        { startRound: 1, times: 1 },
        { startRound: 2, times: 2 },
        { startRound: 4, times: 3 },
        { startRound: 6, times: 4 },
      ],
      rate: 120,
      growthRate: 0.3,
      defenseScaled: true,
    },
  },

  // ─── 拆解通用 B+ 第十阶段：追击链路（S/A 2 个）───

  /**
   * 乘胜追击（S 追击·发动 25%–35%·攻击目标）：
   * 普通攻击后对攻击目标发动一次攻击（伤害率 150%）；每次发动攻击后有 **60% 概率**对攻击目标再次发动攻击
   * （伤害率 100%），此概率每次降低 20%（60→40→20→0），战法结束后概率重置。
   * 官方：scripts/skill_extra.json id 200980（1 级 75% / 50%）；发动率区间按仓库口径取**上界 35%**
   * （与「温酒斩将 20–35 → 0.35」同口径）。
   * 引擎配套：① 复用既有 `physical_damage.chain`（`chance` + `decay`，按士气修正逐次判定、成功重打同一段）；
   *   **新增 `chain.sameTarget`**（乘胜追击是「对攻击目标」，既有连锁默认按战法距离随机单体）；
   *   ② 首次额外攻击（60%）用输出级 `chance: 0.6`（**本次把输出级 chance 扩展到追击战法**），
   *   连锁从 40% 起递减（60 → 40 → 20 → 0），与原描述「每次发动攻击后有 60% 概率…每次降低 20%」一致。
   * 无「受属性影响」→ 150% / 100% 均固定，不缩放。
   */
  chengsheng_zhuiji: {
    id: 'chengsheng_zhuiji',
    name: '乘胜追击',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.35,
    tags: ['damage'],
    output: [
      { kind: 'physical_damage', rate: 150 },
      {
        kind: 'physical_damage',
        rate: 100,
        chance: 0.6,
        chain: { chance: 0.4, decay: 0.2, sameTarget: true },
      },
    ],
  },
  /**
   * 势无虚动（A 被动·距离 1·目标自己）：
   * 自身**每次试图发动追击战法时**：① 使下一次造成伤害无视规避；② 下一次发动追击战法造成伤害提升 40%，
   * 最多叠加 3 次（伤害提升效果在下一次追击打出后清空）。
   * 官方 id 200949（1 级 20%）。
   * 用户 2026-09-19 确认：② 为**消耗制**——层数累加（最多 3 层），下一次追击实际打出后清空全部层数。
   * 引擎配套：**新增 `BaseSkill.onPursuitAttempt`**（进入追击发动率判定前，无论结果，逐战法执行 output）。
   *   ① 复用既有 `ignore_evasion`（消耗制：下次造成伤害时移除）；
   *   ② 复用 `damage_boost`（`direction:'caused'` + `skillTypes:['pursuit']` + `stacks/maxStacks:3`
   *   + `charges:1` + `chargesStack:true`）：每次试图发动 +1 层并累加 rate，追击打出消耗 charges 即整条移除。
   *   ⚠️ 消耗点 = **追击战法「发动」**（`triggerPursuitSkill` 里 `consumePursuitBoostOnCast`，在
   *   `executeSkillOutputs` 之后），不是「伤害分支打出」：2026-10-18 报障 —— 黄盖 100% 发动【烈火焚舟】
   *   的 output 只有 `inflict_status`（挂燃烧，无直接伤害段），伤害分支永不执行 → 层数只涨不清
   *   （第 2 次判定即「提高 80%」）。有伤害段的追击已在 `consumeAttackCharges` 扣过，兜底不重复扣。
   */
  shiwu_xudong: {
    id: 'shiwu_xudong',
    name: '势无虚动',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [],
    onPursuitAttempt: {
      output: [
        { kind: 'inflict_status', target: 'self', status: { type: 'ignore_evasion', duration: 999 } },
        {
          kind: 'inflict_status',
          target: 'self',
          status: {
            type: 'damage_boost',
            rate: 0.4,
            duration: 999,
            direction: 'caused',
            skillTypes: ['pursuit'],
            stacks: 1,
            maxStacks: 3,
            charges: 1,
            chargesStack: true,
          },
        },
      ],
    },
  },

  // ─── 拆解通用 B+ 第十一阶段：叠层钩子（B/A 2 个）───

  /**
   * 以直报怨（B 一类指挥·距离 5·目标自己）：
   * ① 每回合自身首次造成伤害后，使**目标单体**造成的所有伤害降低 10%；
   * ② 自身首次受到伤害后，使**我军单体**受到的所有伤害降低 10%；
   * 以上效果可叠加 6 次，持续直到战斗结束。
   * 官方：scripts/skill_extra.json id 200935（1 级 5%）。
   * 引擎配套：① **新增 `BaseSkill.dealFirstPerRound`**（每回合首次造成伤害后钩子，按「回合×战法×施法者」
   *   去重，对**本次伤害目标**结算 output）；② 受伤侧复用既有 `onHurt{ victim:'self', oncePerRound:true }`
   *   + 输出段 `targetSide:'ally', targetMode:'random_single'`（「我军单体」= 随机友军，含自身）。
   * 数值为固定 10%、无「受属性影响」→ 不缩放；叠加用 `stacks/maxStacks:6`（同源重复施加累加）。
   */
  yizhibaoyuan: {
    id: 'yizhibaoyuan',
    name: '以直报怨',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [],
    dealFirstPerRound: {
      output: [
        {
          kind: 'inflict_status',
          status: {
            type: 'damage_boost',
            rate: -0.1,
            duration: 999,
            direction: 'caused',
            stacks: 1,
            maxStacks: 6,
          },
        },
      ],
    },
    onHurt: {
      victim: 'self',
      oncePerRound: true,
      applyTo: 'victim',
      output: [
        {
          kind: 'inflict_status',
          targetSide: 'ally',
          targetMode: 'random_single',
          status: {
            type: 'damage_boost',
            rate: -0.1,
            duration: 999,
            direction: 'taken',
            stacks: 1,
            maxStacks: 6,
          },
        },
      ],
    },
  },
  /**
   * 久战熟谋（A 一类指挥·距离 3·友军群体 2 目标）：
   * 使友军群体**每造成一次策略伤害后**，其策略伤害提高 5%（受谋略属性影响），最多叠加 5 次。
   * 官方 id 200959（1 级 2.5%）。
   * 引擎配套：**新增 `BaseSkill.allyDealStack`** —— 准备阶段把状态挂到锁定友军身上，
   *   此后该单位每次造成匹配伤害（`damageType:'strategy'`）时同源再施加一次（叠层/上限由 `maxStacks:5` 控制）。
   * 受谋略缩放但成长率未确认 → `growthRate` 留空（基值 5%；初始施加与叠层都按基值，待成长率确认后统一补）。
   */
  jiuzhan_shumou: {
    id: 'jiuzhan_shumou',
    name: '久战熟谋',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    tags: ['damage_boost'],
    output: [],
    allyDealStack: {
      damageType: 'strategy',
      status: {
        type: 'damage_boost',
        rate: 0.05,
        duration: 999,
        direction: 'caused',
        damageType: 'strategy',
        strategyScaled: true,
        growthRate: 0.025,
        stacks: 1,
        maxStacks: 5,
      },
    },
  },

  // ─── 拆解通用 B+ 第十二阶段：行动后叠层（A 级 2 个）───

  /**
   * 乘间击隙（A 一类指挥·距离 4·目标自己）：
   * 自身每发动**主动主战法**后，使自身造成的**攻击伤害提升 15%**，最多叠加 3 次；
   * 该效果每叠加 3 次后，对敌军群体发动 1 次攻击（伤害率 240%），发动后攻击伤害提升效果消失。
   * 官方：scripts/skill_extra.json id 200259（1 级 7.5% / 120%）。
   * 引擎配套：**新增 `CommandSkill.afterMainActiveStacks`** —— 携带者主动主战法发动后同源叠层
   *   （`status` + `maxStacks`），满层执行 `triggerOutput`（段内自带 `targetMode` 重选敌军群体）后清空状态。
   *   叠层次数记在 `ctx.mainActiveCastCounters`（独立于增伤状态）：与**指挥**增伤（始计 20% 等）判
   *   「数值取较高」被拒时，层照叠、3 层照出伤（用户 2026-10-19 报障口径，原话「会和指挥增伤冲突但是
   *   不会影响叠层，满足条件仍旧叠层，三层时出伤并清空层数」）；被动 / 主动型增伤不同域，互不冲突
   *   （关银屏可同时携带 击势 + 乘间击隙，两条增伤并存且乘间击隙正常出伤）。
   * 无「受属性影响」→ 15% / 240% 固定，不缩放。
   */
  chengjian_jixi: {
    id: 'chengjian_jixi',
    name: '乘间击隙',
    type: 'command',
    phase: 'prep',
    range: 4,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_boost', 'damage'],
    output: [],
    afterMainActiveStacks: {
      maxStacks: 3,
      status: {
        type: 'damage_boost',
        rate: 0.15,
        duration: 999,
        direction: 'caused',
        attackOnly: true,
        stacks: 1,
        maxStacks: 3,
      },
      triggerOutput: [
        // 官方「对敌军群体发动 1 次**攻击**（伤害率 240%）」→ asAttack：3 层 45% 的 attackOnly 增伤自吃
        { kind: 'physical_damage', rate: 240, targetMode: 'group', groupCount: 3, asAttack: true },
      ],
    },
  },
  /**
   * 勠力同心（A 一类指挥·距离 2·我军全体）：
   * 我方**大营**每次发动主动战法或追击战法后，**前锋和中军**下次行动阶段主动和追击战法造成的伤害
   * 提升 40%，此效果可额外叠加 1 次（最多 2 层）。
   * 官方 id 200967（1 级 20%）。
   * 引擎配套：**新增 `CommandSkill.dapingCastBuff`** —— 「成功发动主动/追击战法后」钩子里判定
   *   `actorPositions:['大营']`，给 `targetPositions:['前锋','中军']` 的友军同源叠层（`maxStacks:2`）。
   *   「下次行动阶段」按行动中施加给他人口径取 duration 2（覆盖其下一次行动；辕门射戟/反击同口径）。
   * 无「受属性影响」→ 40% 固定，不缩放。
   */
  luli_tongxin: {
    id: 'luli_tongxin',
    name: '勠力同心',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [],
    dapingCastBuff: {
      actorPositions: ['大营'],
      targetPositions: ['前锋', '中军'],
      atActorActStart: true,
      status: {
        type: 'damage_boost',
        rate: 0.4,
        duration: 2,
        direction: 'caused',
        skillTypes: ['active', 'pursuit'],
        stacks: 1,
        maxStacks: 2,
      },
    },
  },

  // ─── 拆解通用 B+ 第十三阶段：准备战法时机（B 级 2 个）───

  /**
   * 谋定后动（B 被动·距离 2·目标自己）：
   * ① 每当发动**需要准备的主战法**时，100% 使自身进入洞察状态（免疫混乱/犹豫/怯战/暴走/挑衅），持续 2 回合；
   * ② 当自身发动主动战法后，100% 使我军群体攻击、防御、谋略属性提高 55，持续 2 回合。
   * 官方：scripts/skill_extra.json id 200767（1 级 50% / +27.5）。
   * 引擎配套：① **新增 `BaseSkill.onPrepareStart`**（进入准备时判定/生效——用户 2026-09-19 确认时点；
   *   `mainSkillOnly` 只对主战法生效）；② 「发动主动战法后」部分复用既有 `PassiveSkill.afterActive`
   *   （每次成功发动主动战法后触发，准备战法释放也算；输出段 `targetSide:'ally'` 覆盖我军群体）。
   * 无「受属性影响」→ 洞察 2 回合 / +55 固定，不缩放。
   */
  mouding_houdong: {
    id: 'mouding_houdong',
    name: '谋定后动',
    type: 'passive',
    timing: 'battle_start',
    range: 2,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['insight', 'buff_attack', 'buff_defense', 'buff_strategy'],
    output: [],
    onPrepareStart: {
      mainSkillOnly: true,
      output: [
        { kind: 'inflict_status', target: 'self', status: { type: 'insight', duration: 2 } },
      ],
    },
    afterActive: {
      output: [
        { kind: 'inflict_status', targetSide: 'ally', targetMode: 'all', status: { type: 'attack_buff', amount: 55, duration: 2 } },
        { kind: 'inflict_status', targetSide: 'ally', targetMode: 'all', status: { type: 'defense_buff', amount: 55, duration: 2 } },
        { kind: 'inflict_status', targetSide: 'ally', targetMode: 'all', status: { type: 'strategy_buff', amount: 55, duration: 2 } },
      ],
    },
  },
  /**
   * 胜兵求战（B 一类指挥·距离 2·目标自己）：
   * ① 战斗中每当自身发动**需要准备的主战法**时，有 80% 几率跳过 1 回合准备时间；
   * ② 任意友军发动主动战法后，自身下一个主动战法造成的伤害提高 15%，此效果最多叠加 3 次。
   * 官方 id 200754（1 级 40% / 7.5%）。
   * 引擎配套：① 准备阶段给自身挂 `jump_prep{turns:1, mainSkillOnly:true}`（`triggerActiveSkill` 对每次发动
   *   的**主战法**按 rate 掷骰——`mainSkillOnly` 过滤掉装配的准备主动，与官方「需要准备的**主战法**」一致）；
   *   **`turns:1` = 只跳过 1 个准备回合**（包内子战法 21175401 effect 581 `constant_param = 1`）——
   *   2 回合准备的主战法（张飞【长坂之吼】`prepareTurns:2`）命中后仍需准备 1 回合，绝不直接释放
   *   （用户 2026-11-05 报障「跳过了全部准备回合」根因即此处原先按「跳过全部」实现）；
   *   ② **新增 `BaseSkill.allyActiveCastStack`**（任意友军成功发动主动战法后给携带者自身同源叠层；
   *   「任意友军」按率土口径**不含自己**——只有其余 2 名队友发动主动才叠层，自己发动主动不叠
   *   （用户 2026-10-30 口径：描述「任意友军施放主动战法」不包括其自身）。
   * ② 的「下一个主动战法」为消耗制：`charges:1` + `chargesStack:true` + `maxStacks:3`（同势无虚动的追击版）。
   */
  shengbing_qiuzhan: {
    id: 'shengbing_qiuzhan',
    name: '胜兵求战',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_boost'],
    output: [
      { kind: 'inflict_status', target: 'self', status: { type: 'jump_prep', duration: 999, rate: 0.8, turns: 1, mainSkillOnly: true } },
    ],
    allyActiveCastStack: {
      status: {
        type: 'damage_boost',
        rate: 0.15,
        duration: 999,
        direction: 'caused',
        skillTypes: ['active'],
        stacks: 1,
        maxStacks: 3,
        charges: 1,
        chargesStack: true,
      },
    },
  },

  // ─── 拆解通用 B+ 第十四阶段：指挥时机（S 级 2 个）───

  /**
   * 众谋不懈（S 二类指挥·距离 5·敌军单体）：
   * 战斗中，每当自身**试图发动主动及追击战法前**，有 40% 几率对距离 5 以内的敌军单体发动一次策略攻击
   * （伤害率 194%，受谋略属性影响）。
   * 官方：scripts/skill_extra.json id 200800（1 级 97%；官方文本两处条件几率均为 40%）。
   * 引擎配套：① 主动侧复用既有 `roundTrigger:'before_active'`（每次试图发动主动战法前逐段按 `chance`
   *   判定，运筹决胜同链路）；② 追击侧复用 p10 新增的 `BaseSkill.onPursuitAttempt`，段内用
   *   `chance_group{chance:0.4}` 承载「40% 几率」（before_active 走独立链路、不走通用 chance 闸门）。
   * 受谋略缩放，成长 1.925/点（21180001 intel 385）；主动与追击两段共用 194%。
   */
  zhongmou_buxie: {
    id: 'zhongmou_buxie',
    name: '众谋不懈',
    type: 'command',
    phase: 'round',
    roundTrigger: 'before_active',
    range: 5,
    triggerRate: 1,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage'],
    output: [
      { kind: 'strategy_damage', rate: 194, strategyScaled: true, growthRate: 1.925, chance: 0.4, targetMode: 'random_single' },
    ],
    onPursuitAttempt: {
      output: [
        {
          kind: 'chance_group',
          chance: 0.4,
          outputs: [{ kind: 'strategy_damage', rate: 194, strategyScaled: true, growthRate: 1.925, targetMode: 'random_single' }],
        },
      ],
    },
  },
  /**
   * 反计之策（S 一类指挥·距离 4·敌军群体 2 目标）：
   * 战斗开始后前 3 回合，使敌军群体**发动主动战法时造成的伤害大幅下降**；
   * 并在**首回合**有 100% 几率使其陷入犹豫状态，无法发动主动战法。
   * 官方 id 200220（1 级 50%；「大幅下降」官方未给数值）。
   * 引擎配套：**无需新机制** —— ① 主动伤害大幅下降按用户 2026-09-19 口径取辕门射戟同款
   *   「伤害降至引擎下限 10%」（`damage_boost caused -HUGE_MODIFIER_RATE`（−1000%） + `skillTypes:['active']`，duration 3 = 前 3 回合）；
   *   ② 首回合犹豫（满级 100%）= `hesitation` duration 1（准备阶段施加、回合末递减掉）。
   */
  fanji_zhence: {
    id: 'fanji_zhence',
    name: '反计之策',
    type: 'command',
    phase: 'prep',
    range: 4,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage_boost', 'hesitation'],
    output: [
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: -HUGE_MODIFIER_RATE,
          duration: 3,
          direction: 'caused',
          skillTypes: ['active'],
        },
      },
      { kind: 'inflict_status', status: { type: 'hesitation', duration: 1 } },
    ],
  },

  // ─── 拆解通用 B+ 第十五阶段：延迟结算（A 级 1 个）───

  /**
   * 翕处还张（A 准备主动·距离 5·40%·敌军群体 2-3 目标）：
   * 1 回合准备，对敌军群体发动一次策略攻击（伤害率 132%，受谋略，成长率未确认 → 留空按基值），
   * 并使敌军群体 **1-2 目标**「**下一次造成伤害后**，再受到一次策略伤害」（伤害率 165%，受谋略，同上）。
   * 官方：scripts/skill_extra.json id 200917（1 级 66% / 82.5%）。
   * 引擎配套：**新增输出 `mark_deal_punish`** —— 给 1~2 名敌军挂「出手反噬」标记（目标独立于主段攻击，
   *   `groupCount:[1,2]`），标记持有者**下一次造成伤害**（实际扣兵 > 0，任意来源）时由本战法施法者
   *   对其打出一次策略伤害（按触发时双方生效属性/增减伤实时计算），随后标记消耗；
   *   标记队列走 `ctx.dealPunishMarks`（不新增状态类型，避免状态冲突/驱散口径牵连）。
   */
  xichu_haizhang: {
    id: 'xichu_haizhang',
    name: '翕处还张',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: [2, 3],
    targetSide: 'enemy',
    tags: ['damage'],
    output: [
      { kind: 'strategy_damage', rate: 132, strategyScaled: true, growthRate: 1.275 },
      { kind: 'mark_deal_punish', rate: 165, strategyScaled: true, growthRate: 1.625, groupCount: [1, 2] },
    ],
  },

  // ─── 拆解通用 B+ 第十六阶段：延迟结算（A 级 1 个 · 道行险阻）───

  /**
   * 道行险阻（A 主动·距离 4·40%·敌军单体）：
   * 使敌军单体防御属性降低 50（**受攻击属性影响**）、谋略属性降低 50（**受谋略属性影响**），持续 1 回合；
   * 同时在**目标下一次行动前**对其发动一次策略攻击（伤害率 150%，受谋略）和一次攻击（伤害率 150%）。
   * 官方：scripts/skill_extra.json id 200684（1 级 25% / 75%）。
   * 引擎配套：① **新增输出 `schedule_strike`** —— 把后续段排入 `ctx.pendingStrikes`，
   *   目标下次行动开始前由原施法者结算（`triggerPendingStrikes` 接在 `tickStatusesOnActStart` 之后）；
   *   ② 属性 buff 新增 **`attackScaled`**（受攻击缩放；原先只有 strategyScaled），
   *   `inflict_status` 缩放分支按 `attackScaled ? 生效攻击 : 生效谋略` 取属性。
   * 「持续 1 回合」按行动中施加给他人口径 duration 2（辕门射戟）。两段「受属性影响」的成长率均未确认
   * → `growthRate` 留空（基值 50 / 150%），登记《成长率待补名单》§三。
   */
  daoxing_xianzu: {
    id: 'daoxing_xianzu',
    name: '道行险阻',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['debuff_defense', 'debuff_strategy', 'damage'],
    output: [
      // 包内 20068401 / 20068402：const 2600 + intel 6000 ⇒ 50 点；点数类成长 = 6000/20000 = 0.30/点
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: -50, duration: 2, attackScaled: true, growthRate: 0.3 } },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -50, duration: 2, strategyScaled: true, growthRate: 0.3 } },
      {
        kind: 'schedule_strike',
        output: [
          { kind: 'strategy_damage', rate: 150, strategyScaled: true, growthRate: 1.575 },
          { kind: 'physical_damage', rate: 150 },
        ],
      },
    ],
  },

  // ─── 拆解通用 B+ 第十七阶段：每回合递增几率 / 逐段独立判定 / 全体+S 级准备（2 个）───

  /**
   * 鸟云山兵（A 指挥·距离 2·一类指挥·我军群体〔有效距离内 2 个目标〕）：
   * 战斗开始后，我军群体每回合行动时有 30% 几率使自身受到的攻击和策略攻击降低 60%，
   * 持续 1 回合，**两个效果独立判断**，该效果生效几率每回合提升 10%。
   * 官方：scripts/skill_extra.json id 200883（1 级 30% / 30%，满级 30% / 60%）。
   * 引擎配套：`roundRepeat` 新增 ①`rateIncrementPerRound`（每回合几率递增，先加算再走士气，封顶 100%）；
   *   ②`independentRolls`（对 `skill.output` 每段各掷一次、命中段单独结算 = 「两个效果独立判断」）。
   * 生效对象为**携带者自身**（我军群体 2 目标各自行动时独立判定）→ roundRepeat 沿用战法目标池
   * （准备阶段锁定的 2 名友军，`targetSide:'ally'` + `targetMode:'group'`）。
   * 「持续 1 回合」按**自身行动时施加**口径 duration 1（覆盖其下一次行动之前，即整段被攻击窗口）。
   */
  niaoyun_shanbing: {
    id: 'niaoyun_shanbing',
    name: '鸟云山兵',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    tags: ['damage_reduce'],
    roundRepeat: {
      startRound: 1,
      endRound: 8, // 第 1 回合 30% → 每回合 +10% → 第 8 回合 100%（封顶 100%）
      rate: 0.4,
      rateIncrementPerRound: 0.1,
      independentRolls: true,
    },
    output: [
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.8, duration: 1, damageType: 'physical' } },
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.8, duration: 1, damageType: 'strategy' } },
    ],
  },

  /**
   * 十面埋伏（S 主动·1 回合准备·距离 5·40%）：对敌军全体发动一次策略攻击（伤害率 130%，受谋略属性影响），
   * 并随机使敌军群体 1-2 目标**造成的所有伤害大幅度降低**，持续 1 回合。
   * 官方：scripts/skill_extra.json id 200715（1 级 65%，满级 130%）；
   * targetShow 写「敌军群体（有效距离内 3 个目标）」，但满级 desc 明确伤害段为**敌军全体**（距离 5 已覆盖全场）
   * → 战法目标取 `'all'`，减伤段用输出级 `targetMode:'group'` + `groupCount:[1,2]` 另选 1-2 目标
   * （全主诿异既有先例）。
   * 「大幅度降低」无官方数值 → 沿用用户口径 `caused -HUGE_MODIFIER_RATE`（−1000%）（`buffMult` 下限 10%，Web 显示「造成的伤害大幅降低」）；
   * 减伤对象为敌军、在自身行动中施加 → 「持续 1 回合」按 duration 2（辕门射戟口径）。
   * 策略伤害 130% 受谋略缩放，官方未给成长率 → `growthRate` 留空（登记《成长率待补名单》§三）。
   */
  shimian_maifu: {
    id: 'shimian_maifu',
    name: '十面埋伏',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'all',
    targetSide: 'enemy',
    tags: ['damage', 'damage_boost'],
    output: [
      { kind: 'strategy_damage', rate: 130, strategyScaled: true, growthRate: 1.375 },
      {
        kind: 'inflict_status',
        targetSide: 'enemy',
        targetMode: 'group',
        groupCount: [1, 2],
        status: { type: 'damage_boost', rate: -HUGE_MODIFIER_RATE, duration: 2, direction: 'caused' },
      },
    ],
  },

  // ─── 拆解通用 B+ 第十八阶段：阵营条件 / 战法距离 / 普攻后围困（A 级 1 个 · 合纵连横）───

  /**
   * 合纵连横（A 指挥·距离 3·一类指挥·我军全体）：我方出战 3 名武将**阵营均不相同**时——
   * ① 我军全体武将**战法距离 +1**；② 对**非自身阵营**的武将造成攻击与策略伤害提升 10%；
   * ③ 对非自身阵营的武将**普通攻击后** 40% 几率使目标陷入围困，持续 1 回合。
   * 官方：scripts/skill_extra.json id 200964（1 级 5% / 20%，满级 10% / 40%）。
   * 引擎配套（4 项）：
   *   ① `BaseSkill.teamFactionDistinct` —— 阵营条件整次开关（与 `teamTroopFilter` 同判定点）；
   *   ② 新状态 `skill_range_buff` + `target.ts skillRangeOf` —— 战法选目标距离上限加算
   *      （`skillTargets` / `unitsInSkillRange` 均生效；普攻距离仍走 `range_buff` / `attackRangeOf`，互不影响）；
   *   ③ `damage_boost.targetFactionNotSelf` —— 增伤过滤维，按**携带者阵营 vs 受击者阵营**实时判定
   *      （同阵营则该增伤不生效；与全域增伤是同名不同轨，不判同源累加）；
   *   ④ `inflict_status.targetFactionNotSelf`（段级阵营过滤）+ `BaseSkill.basicHitProc`
   *      —— 第三个效果作用于**我军全体**（非携带者本人），故不能用只认携带者自身的 `onBasicHit`：
   *      准备阶段按锁定友军逐单位注册到 `ctx.basicHitProcs`，任一被注册友军普攻命中后按 40% 判定。
   * 「持续 1 回合」的围困在自身行动中施加给他人口径 → duration 2（辕门射戟 / 举抑臧否口径）；
   * 战法距离 +1 与增伤为「战斗中」常驻 → duration 999。
   * 阵营条件（3 将互不相同）读**部署名单**（不论 alive），战斗中不再复查。
   */
  hezong_lianheng: {
    id: 'hezong_lianheng',
    name: '合纵连横',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    teamFactionDistinct: true,
    tags: ['range_buff', 'damage_boost', 'siege'],
    output: [
      { kind: 'inflict_status', status: { type: 'skill_range_buff', amount: 1, duration: 999 } },
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: 0.1,
          duration: 999,
          direction: 'caused',
          targetFactionNotSelf: true,
        },
      },
    ],
    basicHitProc: {
      rate: 0.4,
      targetFactionNotSelf: true,
      output: [{ kind: 'inflict_status', targetFactionNotSelf: true, status: { type: 'siege', duration: 2 } }],
    },
  },

  // ─── 拆解通用 B+ 第十九阶段：女将组合 / 段级站位 / 受击规避（B 级 1 个 · 美人计）───

  /**
   * 美人计（B 指挥·距离 5·一类指挥·我军全体）：**正式回合开始后**，我方 3 名武将均为女武将时——
   * ① 大营造成的所有伤害提升 14%；② 中军每回合行动前随机使敌军单体**男武将**「下一次攻击或策略攻击
   * 造成的伤害降低 60%」；③ 前 4 回合前锋**首次**受到伤害时进入规避状态，免疫该次伤害。
   * 官方：scripts/skill_extra.json id 200853（1 级 7% / 30%）。
   * 引擎配套（4 项）：
   *   ① `BaseSkill.teamGenderFilter: 'female'` —— 我军出战 3 将全为女将，否则整次不生效
   *      （与 `teamFactionDistinct` 同判定点；无性别数据者不匹配）；
   *   ② `delayedOutputs: [{ atRound: 1 }]` —— 官方口径「**正式回合开始后**」（非准备阶段）：
   *      大营增伤在第 1 回合回合开始、单位行动之前对锁定友军结算（匠心不竭既有链路），
   *      段级新增 `inflict_status.requirePositions: ['大营']` 限定站位；
   *   ③ `roundRepeat` + `onlyPositions: ['中军']`（p17 既有）—— 「中军每回合行动前」判定：
   *      准备阶段锁定我军全体，判定只落在中军身上；`requireGender:'male'` 段在**随机选人之前**
   *      预过滤敌军（否则会先随机到女将再被过滤掉而整段落空）；
   *      减伤为「**下一次**攻击或策略攻击」→ `damage_boost caused −60%` + `charges:1`（青丘媚祸先例）；
   *   ④ `onHurt{ timing:'before_damage', victim:'locked', victimPositions:['前锋'] }` + `grant_evasion`：
   *      「首次受到伤害时进入规避状态，免疫该次伤害」＝ 受击前授予 1 层规避并当场消耗（applyDamage 既有链路），
   *      `startRound:1 / endRound:4` ＝ 前 4 回合，`maxTriggers:1` ＝ 仅首次。
   */
  meiren_ji: {
    id: 'meiren_ji',
    name: '美人计',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    teamGenderFilter: 'female',
    tags: ['damage_boost', 'evasion'],
    // ③ 中军每回合行动前：随机敌军单体男将「下一次攻击或策略攻击造成伤害降低 60%」
    output: [
      {
        kind: 'inflict_status',
        targetSide: 'enemy',
        targetMode: 'random_single',
        requireGender: 'male',
        status: { type: 'damage_boost', rate: -0.6, duration: 999, direction: 'caused', charges: 1 },
      },
    ],
    roundRepeat: { startRound: 1, endRound: 8, rate: 1, onlyPositions: ['中军'] },
    // ② 正式回合开始后（第 1 回合开始、单位行动前）：大营造成的所有伤害提升 14%（整场）
    delayedOutputs: [
      {
        atRound: 1,
        output: [
          {
            kind: 'inflict_status',
            requirePositions: ['大营'],
            status: { type: 'damage_boost', rate: 0.14, duration: 999, direction: 'caused' },
          },
        ],
      },
    ],
    // ④ 前 4 回合前锋首次受到伤害 → 进入规避状态并免疫该次伤害
    onHurt: {
      victim: 'locked',
      victimPositions: ['前锋'],
      timing: 'before_damage',
      startRound: 1,
      endRound: 4,
      maxTriggers: 1,
      applyTo: 'victim',
      output: [{ kind: 'grant_evasion', stacks: 1, target: 'self' }],
    },
  },

  // ─── 批量31：下架武将清单 §1.2「补 1 个机制」逐个实现 ───

  /**
   * 计定山越（诸葛恪 h522·吴弓·主动 B）：1 回合准备，发动率 40%，距离 4，敌军群体 2 目标。
   * ① 使敌军群体陷入恐慌状态（伤害率 134%，受谋略属性影响），每回合损失兵力，持续 2 回合；
   * ② 若敌军群体士气一般或低落，额外使其陷入围困状态（无法恢复兵力）；
   * ③ 使自身和友军单体恢复一定兵力（恢复率 98%，受谋略属性影响）。
   * 官方：主动 B、发动率 40%、距离 4、目标「敌军群体（有效距离内 2 个目标）」、可用兵种弓
   * （scripts/skill_extra.json id 200762；满级 / 1 级描述：恐慌 134%/67%、恢复 98%/49%）。
   * 「受谋略属性影响」的恐慌 134% 与恢复 98% 已按包内接线：
   *   恐慌成长 1.5/点、恢复成长 1.15/点（DoT / heal 的 growthRate 为必填字段）。
   * 目标口径：「自身和友军单体」= 自身 + 1 名友军单体（不含自身），与奇佐鬼谋 / 合流同口径
   *   （self 段 + targetSide:'ally' + random_single + excludeSelf）。
   * 引擎配套：**无需新机制** —— ② 走既有 `morale_branch`（by:'target'、threshold 100：
   *   士气 >100 高昂走 high（本战法为空），一般（=100）/ 低落（<100）走 low），
   *   「士气一般或低落」即「非高昂」，故以 100 为阈值逐目标判定；③ 走既有 heal。
   */
  jiding_shanyue: {
    id: 'jiding_shanyue',
    name: '计定山越',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['panic', 'siege', 'heal'],
    output: [
      // ① 恐慌 DoT：134%（受谋略，成长率留空），持续 2 回合
      { kind: 'inflict_status', status: { type: 'panic', duration: 2, rate: 134, growthRate: 1.5 } },
      // ② 士气一般或低落（≤100）→ 追加围困 2 回合（恐慌 / 围困共用官方那句「持续 2 回合」）
      {
        kind: 'morale_branch',
        threshold: 100,
        by: 'target',
        high: [],
        low: [{ kind: 'inflict_status', status: { type: 'siege', duration: 2 } }],
      },
      // ③ 自身恢复 98%（受谋略，成长率留空）
      { kind: 'heal', rate: 98, strategyScaled: true, growthRate: 1.15, target: 'self' },
      // ④ 友军单体恢复 98%（不含自身；单体 = 距离内均匀随机）
      {
        kind: 'heal',
        rate: 98,
        strategyScaled: true,
        growthRate: 1.15,
        targetSide: 'ally',
        targetMode: 'random_single',
        excludeSelf: true,
      },
    ],
  },

  /**
   * 威震河朔（袁绍·群弓 h670·主动 A）：发动率 70%，距离 5，敌军群体（有效距离内 2 个目标）。
   * ① 对敌军群体发动一次攻击（伤害率 200%）；
   * ② 使自身与友军单体的主动战法伤害提升 20%（受攻击属性影响），持续 2 回合；
   * ③ 此战法每发动一次，其发动率降低 10%。
   * 官方：主动 A / 70% / 距离 5 / 敌军群体 2 / 弓（scripts/skill_extra.json id 200947）。
   * 官网该条为「攻击版 + 策略版」两段拼接，按仓库口径**只用前半**（攻击 200% + 受**攻击** 20%），
   * 与 web/data/heroes.json h670 清洗后描述一致（策略版 240% / 受谋略 24% 不实现）。
   * 受攻击的 20% 成长率未确认 → 留空（attackScaled: true 且不给 growthRate → 不缩放、用基值）。
   * 引擎配套：**新增 `triggerRateDecayPerCast`（主动战法发动率递减）** —— 每次成功发动后基础发动率
   * −0.1（可叠、最低 0），结算顺序 = 基础率 − 递减 + trigger_boost → × 士气；计数走 ctx.skillCastCounters。
   * 其余（群体攻击 / 「自身 + 友军单体」/ damage_boost 的 skillTypes 过滤）均为既有能力。
   */
  weizhen_heshuo: {
    id: 'weizhen_heshuo',
    name: '威震河朔',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.8,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'damage_boost'],
    triggerRateDecayPerCast: 0.1,
    output: [
      // ① 敌军群体 2 目标：攻击 200%
      { kind: 'physical_damage', rate: 240 },
      // ② 自身：造成主动战法伤害 +20%（受攻击，成长率留空），2 回合
      {
        kind: 'inflict_status',
        targetSide: 'self',
        status: {
          type: 'damage_boost',
          rate: 0.3, growthRate: 0.125,
          duration: 2,
          direction: 'caused',
          skillTypes: ['active'],
          attackScaled: true,
        },
      },
      // ③ 友军单体（不含自身）：同款 +20%（与②同句同受攻击缩放 → growthRate 同 0.125）
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetMode: 'random_single',
        excludeSelf: true,
        status: {
          type: 'damage_boost',
          rate: 0.3, growthRate: 0.125,
          duration: 2,
          direction: 'caused',
          skillTypes: ['active'],
          attackScaled: true,
        },
      },
    ],
  },

  /**
   * 匠心不竭（黄月英·蜀步 h20·指挥 A）：距离 6，敌军全体。
   * 战斗开始后，使敌军全体从第 1、3、5 回合开始，逐渐陷入恐慌（伤害率 34%）、燃烧（41%）、妖术（44%）
   * （均受谋略属性影响），每回合开始时损失一定兵力，持续直到战斗结束；所造成的伤害无视规避。
   * 官方：scripts/skill_extra.json id 200020（满级 34%/41%/44%，1 级 17%/20.5%/22%）；
   * targetShow「敌军群体（有效距离内 3 个目标）」——率土一队 3 人，与描述「敌军全体」等价，按 `all` 取目标
   * （同黄天当立 / 白衣渡江的全体口径）。
   * 成长率：「受谋略属性影响」三段均未确认 → 留空（DoT 的 growthRate 为必填字段，给 0 = 不缩放、用基值）。
   * 引擎配套：**新增 `CommandSkill.delayedOutputs`（一类指挥多次分段延迟施加）** ——
   *   第 atRound 回合开始、单位行动前，对准备阶段锁定的目标（存活者）执行该条目 output。
   * 无视规避：引擎 DoT 伤害不走规避判定（规避只作用于攻击伤害），自动满足。
   */
  jiangxin_bujie: {
    id: 'jiangxin_bujie',
    name: '匠心不竭',
    type: 'command',
    phase: 'prep',
    range: 6,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'enemy',
    tags: ['panic', 'burning', 'sorcery'],
    output: [],
    delayedOutputs: [
      // 第 1 回合起：恐慌 34%（受谋略，成长率留空），至战斗结束
      {
        atRound: 1,
        output: [{ kind: 'inflict_status', status: { type: 'panic', duration: 999, rate: 34, growthRate: 0.1 } }],
      },
      // 第 3 回合起：燃烧 41%
      {
        atRound: 3,
        output: [{ kind: 'inflict_status', status: { type: 'burning', duration: 999, rate: 41, growthRate: 0.125 } }],
      },
      // 第 5 回合起：妖术 44%
      {
        atRound: 5,
        output: [{ kind: 'inflict_status', status: { type: 'sorcery', duration: 999, rate: 44, growthRate: 0.15 } }],
      },
    ],
  },

  /**
   * 全主诿异（孙鲁班·吴弓 h654·主动 B）：发动率 40%，距离 5。
   * ① 使敌军全体被施加的燃烧、恐慌和妖术诅咒伤害提升 20%（受谋略属性影响），持续 3 回合；
   * ② 同时对敌军群体 1-2 目标额外发动 1 次策略攻击（伤害率 197%，受谋略属性影响）。
   * 官方：scripts/skill_extra.json id 200937（满级 20% / 197%，1 级 10% / 98.5%）；
   * 「敌军全体」与「敌军群体 1-2 目标」是两个不同目标池 → 战法目标取伤害段的 groupCount [1,2]，
   * ① 用输出级 targetSide:'enemy' + targetMode:'all' 重选全体。
   * 成长率：两处「受谋略属性影响」均未确认 → 留空（strategyScaled 在、不给 growthRate → 按基值不缩放）。
   * 引擎配套：**新增 `damage_boost.dotTypes` 过滤维**（DoT 类型 = 燃烧 / 恐慌 / 妖术诅咒 / 妖术 / 引燃）——
   *   DoT 挂上时结算把 `dotType` 写进 DamageHitContext，`statusMatchesHit` 据此过滤；
   *   其余（输出级重选目标 / groupCount 区间 [1,2]）均既有（辕门射戟先例）。
   */
  quanzhu_weiyi: {
    id: 'quanzhu_weiyi',
    name: '全主诿异',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: [1, 2],
    targetSide: 'enemy',
    tags: ['damage', 'damage_boost'],
    output: [
      // ① 敌军全体：被施加的燃烧 / 恐慌 / 妖术诅咒伤害 +20%（受谋略，成长率留空），3 回合
      {
        kind: 'inflict_status',
        targetSide: 'enemy',
        targetMode: 'all',
        status: {
          type: 'damage_boost',
          rate: 0.2, growthRate: 0.125,
          duration: 3,
          direction: 'taken',
          dotTypes: ['burning', 'panic', 'curse'],
          strategyScaled: true,
        },
      },
      // ② 敌军群体 1-2 目标：额外策略攻击 197%（受谋略，成长率留空）
      { kind: 'strategy_damage', rate: 197, growthRate: 1.9, strategyScaled: true },
    ],
  },

  /**
   * 举贤决机（荀彧·魏步 h794·指挥 S）：距离 5，敌我全体。
   * 首回合起，我军全体在被成功施加属性**提升**效果前，有 40% 几率使其恢复一定兵力（恢复率 60%，受谋略）；
   * 敌军全体在被成功施加属性**下降**效果前，有 40% 几率对其造成一次策略伤害（伤害率 100%，受谋略）；
   * 每种属性单独计算。
   * 官方：scripts/skill_extra.json id 200269（满级 60% / 100%，1 级 30% / 50%）。
   * 成长率：两处「受谋略属性影响」均未确认 → 留空（heal 的 growthRate 为必填 → 给 0；策略伤害不给 growthRate）。
   * 引擎配套：**新增 `CommandSkill.onAttrChange`（属性升降「之前」判定）** —— inflictStatus 内、属性状态
   *   成功施加之前（冲突判定之前）对「侧别 + 升降方向」匹配的规则各判一次，命中则对**被施加者**结算 output；
   *   每条属性（攻/防/谋/速）各自独立判定（一维一个状态）+ 士气修正（一类指挥生效几率）。
   * targetSide 取 'ally'：官方 targetShow 为「敌我全体」，引擎 targetSide 只能单侧，取友军侧用于目标登记与战报展示；
   * 实际两条规则覆盖双向（我军提升 → 恢复；敌军下降 → 策略伤害）。
   */
  juxian_jueji: {
    id: 'juxian_jueji',
    name: '举贤决机',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['heal', 'damage'],
    output: [],
    onAttrChange: [
      // 我军全体被施加属性提升（攻/防/谋/速各判一次）→ 40% 恢复 60%（受谋略，成长 0.6/点）
      {
        victim: 'ally',
        sign: 'up',
        rate: 0.4,
        output: [{ kind: 'heal', rate: 60, strategyScaled: true, growthRate: 0.6 }],
      },
      // 敌军全体被施加属性下降 → 40% 一次策略伤害 100%（受谋略，成长 1.0/点）
      {
        victim: 'enemy',
        sign: 'down',
        rate: 0.4,
        output: [{ kind: 'strategy_damage', rate: 100, strategyScaled: true, growthRate: 1.0 }],
      },
    ],
  },

  /**
   * 忠克猛烈（陈到·蜀步 h793·主动 S）：发动率 50%，距离 5，敌军单体。
   * 本战法造成的伤害无视兵种相克及目标的防御属性；对敌军单体发动 1 次攻击（伤害率 300%），
   * 并使其陷入犹豫状态（无法发动主动战法）持续 1 回合；直到陈到下回合行动前，目标每受到 1 次
   * 攻击伤害，陈到对其发动 1 次攻击（伤害率 120%），期间最多可触发 2 次。
   * 官方：scripts/skill_extra.json id 200268（1 级 150% / 60%）。
   * 全文无「受 XX 属性影响」→ **无成长率留空问题，不需要下架登记**（本批首个可上架武将）。
   * 引擎配套（2 项）：
   *  ① `physical_damage.ignoresDefense`（无视目标防御属性，防御按 0 计）；
   *  ② 新状态 `retaliate`（受击追加攻击标记）：携带者每受 1 次攻击伤害 → 标记施法者追加 1 次攻击
   *     （同口径：无视兵种相克 + 无视防御），最多 maxTriggers 次；窗口「直到施法者下回合行动前」
   *     由施法者行动时 `expireRetaliateOnCasterAct` 清除。
   * 口径：犹豫「持续1回合」按仓库同措辞先例（樊渊泅囚 / 怯心夺志「犹豫 1 回合」）取 duration 1
   *   ——即本回合内尚未行动的目标会被封住（若目标本回合已行动，则其下回合行动前到期）。
   */
  zhongke_menglie: {
    id: 'zhongke_menglie',
    name: '忠克猛烈',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.5,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'hesitation', 'retaliate'],
    output: [
      // ① 无视兵种相克 + 无视目标防御的 300% 攻击
      { kind: 'physical_damage', rate: 300, ignoresTroopCounter: true, ignoresDefense: true },
      // ② 犹豫 1 回合
      { kind: 'inflict_status', status: { type: 'hesitation', duration: 1 } },
      // ③ 受击追加攻击标记：每受 1 次攻击伤害 → 追加 1 次 120%，最多 2 次（窗口由施法者行动清除）
      { kind: 'inflict_status', status: { type: 'retaliate', duration: 999, rate: 120, maxTriggers: 2 } },
    ],
  },

  /**
   * 霸王渡江（孙策·吴骑 h450·被动 A）：距离 5，敌军单体。
   * 每回合有 40% 的几率对有效距离 5 以内的敌军单体发动三次猛烈攻击（伤害率 150%），每次攻击目标独立判定；
   * 本场战斗中自身无法发动主动战法；每次攻击造成伤害后可使霸王渡江发动率提升 3%，该效果可叠加 5 次。
   * 官方：scripts/skill_extra.json id 200771（官网两版本拼接 → 按仓库口径**只用前半**：3%/层；
   * 后半的 5%/层 不实现，与 web/data/heroes.json h450 清洗后描述一致）。
   * 全文无「受 XX 属性影响」→ 无成长率留空问题、不登记下架（**孙策上架**）。
   * 引擎配套：**新增 `chanceBoostPerDamage`（按造成伤害次数递增 chance_group 基础率）** ——
   *   每造成 1 次伤害（实际扣兵 > 0）计 1 层（上限 maxStacks），chance_group 基础率 = chance + increment×层数
   *   （再走士气）；计数走 ctx.skillDamageCounters（整场累计）。其余（被动 roundStartRepeat 每回合判定 /
   *   chance_group / repeats 多段独立选目标 / 自身犹豫）均既有（火兽冲锋 + 宣威再战先例）。
   */
  bawang_dujiang: {
    id: 'bawang_dujiang',
    name: '霸王渡江',
    type: 'passive',
    triggerRate: 1,
    timing: 'battle_start',
    range: 5,
    targetMode: 'self',
    tags: ['damage', 'hesitation'],
    chanceBoostPerDamage: { increment: 0.03, maxStacks: 5 },
    output: [
      // 本场战斗中自身无法发动主动战法（犹豫；被动/指挥不受影响）
      { kind: 'inflict_status', status: { type: 'hesitation', duration: 999 } },
    ],
    roundStartRepeat: {
      output: [
        {
          kind: 'chance_group',
          chance: 0.4,
          outputs: [{ kind: 'physical_damage', rate: 150, targetMode: 'random_single', repeats: 3 }],
        },
      ],
    },
  },

  /**
   * 人公将军（张梁·群步 h557·指挥 B）：距离 3，我军全体 / 我军群体（官方 targetShow「我军群体（有效距离内 3 个目标）」）。
   * 战斗前 4 回合：使我军全体防御属性提高 60；使我军前锋、中军受到普通攻击时会进行反击（伤害率 75%）；
   * 在此期间，敌方武将存在妖术效果时造成的攻击伤害降低 20%。
   * 官方：scripts/skill_extra.json id 200795（指挥 B / 距离 3 / 我军群体 3 目标 / 步；
   * 满级 60 防御 + 反击 75% + 减伤 20%，1 级 30 / 37.5% / 10%）。
   * 全文无「受 XX 属性影响」→ 无成长率留空问题、不登记下架（**张梁上架**）。
   * 解包 effect「攻击伤害降低」= 敌方**造成**的攻击伤害降低（damage_boost direction caused），
   *   不是受到侧 damage_reduce。`requireSelfStatus:'sorcery'` 按携带者当前状态实时判定。
   * 其余全部既有：一类指挥（准备阶段施加一次）/ 防御属性点数 buff / `counter` 反击资格（受普攻实际扣兵后反击来源）/
   *   inflict_status 的 positions 站位筛选（怀橘遗亲先例）。
   */
  rengong_jiangjun: {
    id: 'rengong_jiangjun',
    name: '人公将军',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['defense_buff', 'counter', 'damage_boost'],
    output: [
      // ① 前 4 回合：我军全体防御 +60
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: 60, duration: 4 } },
      // ② 前 4 回合：我军前锋 / 中军 受普攻时反击 75%
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        positions: ['前锋', '中军'],
        status: { type: 'counter', duration: 4, rate: 75 },
      },
      // ③ 前 4 回合：带「妖术」的敌军造成的攻击伤害 −20%（造成侧，按携带者当前是否有妖术实时判定）
      {
        kind: 'inflict_status',
        targetSide: 'enemy',
        targetMode: 'all',
        status: {
          type: 'damage_boost',
          rate: -0.2,
          duration: 4,
          direction: 'caused',
          damageType: 'physical',
          requireSelfStatus: 'sorcery',
        },
      },
    ],
  },

  /**
   * 四世三公（袁绍·汉步 h6·主动 B）：发动率 35%，距离 5，敌军单体。
   * ① 使我军全体分别对距离 5 以内的敌军单体发动一次攻击（伤害率 150%），每次目标独立判定；
   * ② 额外使我军攻击属性最高单体，对敌军防御最低单体发动一次攻击（伤害率 160%）。
   * 官方：scripts/skill_extra.json id 200006（主动 B / 35% / 距离 5 / 敌军单体 / 步；1 级 75% / 80%）；
   * 官网描述为两段拼接（前半重复两次）→ 清洗后取前半 + 额外段，与 web/data/heroes.json h6 一致。
   * 全文无「受 XX 属性影响」→ 无成长率留空问题、不登记下架（**袁绍·汉上架**）。
   * 引擎配套（2 个选目标/选代打者开关，均挂在既有 `attacker:'recipient'` 代打路径上）：
   *  ① `physical_damage.attackerPick: 'highest_attack'`（只由我军攻击属性最高者出手）；
   *  ② `physical_damage.targetPick: 'lowest_defense'`（直接取存活敌军中防御最低者，无视距离）。
   * ① 段用 `attacker:'recipient'` + `targetMode:'random_single'`（我军全体各打一次、各自独立选目标）。
   */
  sishisan_gong: {
    id: 'sishisan_gong',
    name: '四世三公',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage'],
    output: [
      // ① 我军全体各自对距离 5 内敌军单体发动一次攻击 150%（每次独立选目标）
      {
        kind: 'physical_damage',
        rate: 150,
        attacker: 'recipient',
        targetMode: 'random_single',
        range: 5,
      },
      // ② 我军攻击属性最高单体 → 敌军防御最低单体，攻击 160%
      {
        kind: 'physical_damage',
        rate: 160,
        attacker: 'recipient',
        attackerPick: 'highest_attack',
        targetPick: 'lowest_defense',
      },
    ],
  },

  /**
   * 其徐如林（司马懿·晋步 h807·指挥 S）：距离 5，我军全体。
   * 我军全体在正式回合后施加的策略伤害，在生效时会对目标相邻的敌军额外造成一次策略伤害
   * （伤害率为原伤害率的 15%），此比例每回合结束时额外提升 5%，可叠加，持续至战斗结束。
   * 官方：scripts/skill_extra.json id 200282（指挥 S / 距离 5 / 我军全体 / 弓步骑；1 级 7.5% / 2.5%）。
   * 成长率（已确认）：base = 15 → **0.075**，perRound = 5 → **0.025**（两段斜率比 = 基值比 3:1，
   *   同属一个乘性因子 `0.6 + 谋略/200`）。据此为 `strategyAdjacentBonus` 增设 `perRoundGrowthRate`
   *   —— 原只有单个 growthRate，会被同时套到两段上、把 perRound 放大 3 倍。
   * 引擎配套：**新增 `CommandSkill.strategyAdjacentBonus`（策略伤害相邻跳伤光环）** ——
   *   本侧单位造成**策略伤害输出段**生效后，对目标同侧相邻单位额外结算一次策略伤害
   *   （伤害率 = 原伤害率 × (baseRate + perRound × (当前回合 − 1))）；额外伤害沿用原伤害造成者的
   *   攻击/兵力/增减伤口径，事件 skillId 记为其徐如林，直接构造 damage 事件（不递归触发本光环）。
   *   覆盖范围：策略伤害输出段；DoT 跳伤 / 分兵 / 引燃暂不触发（如需再补）。
   */
  qixu_rulin: {
    id: 'qixu_rulin',
    name: '其徐如林',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage'],
    output: [],
    strategyAdjacentBonus: {
      baseRate: 15,
      perRound: 5,
      strategyScaled: true,
      growthRate: 0.075,
      perRoundGrowthRate: 0.025,
    },
  },

  /**
   * 徽言龙凤（司马徽·群步 h811·指挥 S）：距离 5，友军全体。
   * 友军全体共计造成 6 次伤害后，使友军全体获得：士气提升 10（受谋略属性影响）；
   * 每回合行动时造成的所有伤害提升 7%（受谋略属性影响），可叠加；
   * 每回合行动时有 60% 的几率对随机敌军单体造成 1 次攻击伤害（伤害率 150%）或策略攻击伤害
   * （伤害率 120%，受谋略属性影响），由攻击或谋略属性中较高的属性决定。
   * 官方：scripts/skill_extra.json id 200294（指挥 S / 距离 5 / 友军全体 / 弓步骑；
   * 1 级 士气 5 / 增伤 3.5% / 攻击 100% / 策略 60%）。
   * 成长率（包内 tb_cfg_skill_detail 自证）：
   *  · 士气 21229401 effect 113：intel 10 / const 6 / init 50 → 值@80 = 10、成长率 0.05/点（已接线）；
   *  · 增伤 21229402 effect 531：intel 10 / const 3 → 值@80 = 7%、成长率 0.05/点（已接线）；
   *  · 策略伤害 21329402 effect 302：intel 100 / const 80 → 值@80 = 120%、成长率 0.5/点（已接线，
   *    走 `recipientDamageByHigherStat.strategyGrowthRate`，按代打者自身谋略缩放；攻击轨 150% 无成长）。
   * 引擎配套：
   *  ① **新增 `CommandSkill.teamDamageThreshold`（全队累计伤害门槛）** —— 本侧累计造成 N 次伤害后激活，
   *     立即结算激活段 output，并**启用**该战法的 roundStartRepeat（激活前不执行）；
   *  ② **新增 `physical_damage.recipientDamageByHigherStat`（代打伤害按代打者属性孰高定轨）** ——
   *     配合既有 `attacker:'recipient'` + `chance`（逐代打者各判一次）实现「每回合每个友军各 60% 一次，
   *     由该友军自己攻击/谋略孰高决定打攻击还是策略」。
   * 口径：③ 的 60% 由 recipient 路径**逐友军**各判一次（每回合每人一次）；伤害取该友军自己的面板。
   */
  huiyan_longfeng: {
    id: 'huiyan_longfeng',
    name: '徽言龙凤',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['morale_boost', 'damage_boost', 'damage'],
    output: [],
    teamDamageThreshold: {
      count: 6,
      // 激活瞬间：友军全体士气 +10（受谋略，包内 intel 10 → 成长 0.05/点）
      output: [{
        kind: 'inflict_status',
        targetSide: 'ally',
        targetMode: 'all',
        excludeSelf: true,
        status: { type: 'morale_boost', amount: 10, duration: 999, strategyScaled: true, growthRate: 0.05 },
      }],
    },
    roundStartRepeat: {
      output: [
        // 每回合行动时：造成所有伤害 +7%（受谋略，成长率留空），可叠加
        {
          kind: 'inflict_status',
          targetSide: 'ally',
          targetMode: 'all',
          excludeSelf: true,
          status: {
            type: 'damage_boost',
            rate: 0.07, growthRate: 0.05,
            duration: 1,
            direction: 'caused',
            strategyScaled: true,
            stacks: 1,
          },
        },
        // 每回合行动时：每名友军各 60% → 随机敌军单体，按自身攻击/谋略孰高打攻击 150% 或策略 120%
        {
          kind: 'physical_damage',
          rate: 0,
          attacker: 'recipient',
          excludeSelf: true,
          recipientDamageByHigherStat: {
            attackRate: 150,
            strategyRate: 120,
            strategyGrowthRate: 0.5,
          },
          chance: 0.6,
          targetMode: 'random_single',
          range: 5,
        },
      ],
    },
  },

  // ─── 批量32：下架武将清单 §1.2「补 1 个机制」（7 处歧义已由用户逐条确认）───
  /**
   * 破凰（司马懿·魏步 h472·主动 A·距离 5·45%·敌军单体）：
   * ① 立即引发**敌军全体**由破凰带来的剩余妖术效果（受击触发妖术的剩余次数逐次打出后移除）；
   * ② 对敌军单体发动一次策略攻击（155%，受谋略属性影响）；
   * ③ 使其每受到伤害时额外引发一次妖术伤害（130%，受谋略属性影响），最多生效 3 次，持续 3 回合。
   * 官方：scripts/skill_extra.json id 200080（满级 155%/130%，1 级 77.5%/65%）。
   * 描述为两版拼接：第一版目标「敌军单体」/ 第二版「敌军兵力最低的单体」
   *   → 用户确认取**第一版**（「兵力最低」需特殊目标选择机制，本战法不引入）。
   * 口径确认（用户）：「剩余妖术」= **本战法自身**此前施加的条件妖术的剩余次数——
   *   第 1 回合无存量 → ① 空转，直接 ②③；之后每次发动先引爆上一轮留下的剩余次数
   *   （例：剩余 3 次 → 连打 3 次妖术伤害并移除），再 ②③ 施加新的条件妖术。
   * 成长率：155% 与 130% 两段「受谋略属性影响」均未确认 → 155% 留空（基值不缩放）、
   *   130% 给 0（DoT growthRate 为必填字段）→ 登记 OFFLINE_MAIN_SKILLS（司马懿下架）。
   * 引擎配套：**`sorcery` 状态新增 `onHurt` / `charges`（受击触发妖术 + 次数上限）**，
   *   **新增输出段 `detonate_sorcery_marks`（引爆敌军全体由本战法施加的受击触发妖术剩余次数）**。
   */
  po_huang: {
    id: 'po_huang',
    name: '破凰',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.45,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'sorcery'],
    output: [
      // ① 引爆敌军全体上由本战法留下的条件妖术（无存量时空转）
      { kind: 'detonate_sorcery_marks' },
      // ② 策略攻击 155%（受谋略未确认 → 基值不缩放）
      { kind: 'strategy_damage', rate: 155, growthRate: 1.75, strategyScaled: true },
      // ③ 条件妖术：受击触发一次妖术伤害 130%（受谋略未确认 → 基值），最多 3 次、持续 3 回合
      {
        kind: 'inflict_status',
        status: { type: 'sorcery', duration: 3, rate: 130, growthRate: 1.5, onHurt: true, charges: 3 },
      },
    ],
  },
  /**
   * 侵掠如火（甘宁·吴步 h34·被动 A）：距离 1，目标自己。
   * ① 在战斗中可以优先行动；
   * ② 攻击类主动战法发动率提升 20.0%；
   * ③ 进行攻击时有 30.0% 的几率使本次攻击伤害提高 50.0%。
   * 官方：scripts/skill_extra.json id 200034（被动 A / 距离 1 / 自己 / 兵种步；1 级 10% / 25%）。
   * 成长率：三段均无「受…属性影响」→ 无待确认成长率，**甘宁上架**（不登记 OFFLINE_MAIN_SKILLS）。
   * 口径（用户确认）：
   *  - ③「进行攻击」= 普通攻击 / 物理主动战法 / 追击战法；不含分兵溅射、反击、指挥代打（奇兵拒北）与 DoT；
   *  - ③ 按「每个伤害对象各掷一次」，官方未写受士气影响（属效果几率、非战法发动率）→ 固定 30%，不走 moraleTriggerRate。
   * 引擎配套：
   *  ① `PassiveSkill.priorityRounds`（被动先手，原 `priorityRounds` 仅指挥战法支持），combat.buildPriorityOrder 同步识别；
   *  ② `trigger_boost.attackSkillsOnly`（只提升「攻击类」战法发动率 = 输出段含物理伤害，含 chance_group / random_pick 内层）；
   *  ③ `PassiveSkill.attackProcBoost`（进行攻击时概率增伤，见 action.attackProcBoostOf / isAttackHitForProc）。
   */
  qinlue_ruhuo: {
    id: 'qinlue_ruhuo',
    name: '侵掠如火',
    type: 'passive',
    range: 1,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['damage_boost'],
    // ① 全程先手（duration ≥ 999 / priorityRounds 999 = 战斗结束约定）
    priorityRounds: 999,
    // ③ 进行攻击时 30% 几率本次攻击伤害 +50%
    attackProcBoost: { chance: 0.3, rate: 0.5 },
    output: [
      // ② 攻击类主动战法发动率 +20%（全程；只对输出含物理伤害的主动战法生效）
      {
        kind: 'inflict_status',
        target: 'self',
        status: {
          type: 'trigger_boost',
          rate: 0.2,
          duration: 999,
          skillTypes: ['active'],
          attackSkillsOnly: true,
        },
      },
    ],
  },
  /**
   * 三军夺帅（杜预·晋弓 h705·被动 S）：距离 5，目标自己。
   * 自身每成功发动普通攻击、主动及追击战法后，随机二选一（用户确认「或」= 每次触发 50/50）：
   *  ① 对距离 5 以内敌军单体发动一次攻击（180%）并使自身攻击属性提高 10；
   *  ② 对敌军群体 2 目标发动一次策略攻击（100%，受谋略属性影响）并使目标谋略属性降低 5；
   * 属性变化可叠加，持续到战斗结束。
   * 官方：scripts/skill_extra.json id 200987（被动 S / 距离 5 / 自己 / 兵种弓；1 级 90% / 10 / 50% / 5）。
   * 成长率：仅 ②「受谋略属性影响」→ 未确认，按基值（strategyScaled 在、growthRate 缺）→ 登记 OFFLINE_MAIN_SKILLS（杜预下架）。
   * 引擎配套：
   *  ① `PassiveSkill.afterAct`（成功发动普攻 / 主动 / 追击后触发，三种来源统一钩子）；
   *  ② 复用既有 `random_pick`（count:1 + 两组 options）= 50/50 随机二选一；
   *  ③ `inflict_status.sameTargetsAsLastDamage`（谋略 −5 打在 ② 策略段的同一批目标上，不重选）。
   */
  sanjun_duoshuai: {
    id: 'sanjun_duoshuai',
    name: '三军夺帅',
    type: 'passive',
    range: 5,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['damage', 'attack_buff', 'debuff_strategy'],
    output: [],
    afterAct: {
      output: [
        {
          kind: 'random_pick',
          count: 1,
          options: [
            // ① 距离 5 以内敌军单体攻击 180% + 自身攻击 +10（同战法重复触发累加、持续到战斗结束）
            [
              { kind: 'physical_damage', rate: 220, targetMode: 'random_single' },
              {
                kind: 'inflict_status',
                target: 'self',
                status: { type: 'attack_buff', amount: 10, duration: 999, stack: true },
              },
            ],
            // ② 敌军群体 2 目标策略攻击 100%（受谋略）+ 目标谋略 −5（同一批目标）
            [
              {
                kind: 'strategy_damage',
                rate: 120, growthRate: 0.5,
                strategyScaled: true,
                targetMode: 'group',
                groupCount: 2,
              },
              {
                kind: 'inflict_status',
                sameTargetsAsLastDamage: true,
                status: { type: 'strategy_buff', amount: -5, duration: 999, stack: true },
              },
            ],
          ],
        },
      ],
    },
  },
  /**
   * 奉令护蜀（马岱·蜀骑 h615·被动 A）：距离 2，目标自己。
   * 战斗中，任意友军发动普通攻击、主动战法、追击战法后，马岱的下 1 次普通攻击造成的伤害提升 35.0%
   * （受攻击属性影响），下 1 次受到的所有伤害降低 20.0%（受防御属性影响），以上效果可叠加 5 次。
   * 官方：scripts/skill_extra.json id 200865（被动 A / 距离 2 / 自己 / 兵种骑；1 级 17.5% / 10.0%）。
   * 口径（用户 2026-10-19 修正，原话「二者分开计算」）：叠层上限 5 层（两段共用同一个**叠层来源**：
   *   任意友军每次成功发动普攻 / 主动 / 追击 → 增伤层与减伤层**各 +1**），但两段**计数器独立**——
   *   下 1 次普通攻击吃 每层增伤 × 增伤层数 并**只清增伤层**；下 1 次受到伤害吃 每层减伤 × 减伤层数
   *   并**只清减伤层**；两段互不消耗，都归零才移除状态。
   *   （旧实现两段共用一个计数器、先触发者清空全部 → 普攻会顺带吃掉减伤层、受击也顺带吃掉增伤层，
   *   实战里马岱常常「吃不到增伤」也「吃不到减伤」。）
   * 口径（用户确认）：「任意友军」**不含马岱自身**——官方对含己场景用「我军全体」
   *   （皇裔流离），此处措辞刻意区分；若按含己实现，马岱每次普攻会「先清空再被自己补 1 层」。
   *   切换成本：`triggerAllyActStacks` 里去掉 `if (holder === actor) continue;` 一行。
   * 成长率（包内自证，2026-10-13 已登记 listing.ts）：子技能 `21086501`（effect 321，attri_type 1 = 攻击）
   *   19 + 0.4×40 = 35%，成长 40÷200 = **0.2 / 点攻击**；`21086502` / `21086503`
   *   （effect 522 受攻击伤害降低 / 524 受策略伤害降低，attri_type 2 = 防御）10 + 0.4×25 = 20%，
   *   成长 25÷200 = **0.125 / 点防御**；`add_count_max 4` = 「可叠加 5 次」。
   * 引擎配套：`PassiveSkill.allyActStacks`（友军成功发动后叠层）+ 状态 `pending_stacks`
   *   （`boostStacks` / `reduceStacks` 两个独立计数器，触发后各自清空）。
   */
  fengling_hushu: {
    id: 'fengling_hushu',
    name: '奉令护蜀',
    type: 'passive',
    range: 2,
    triggerRate: 1,
    timing: 'battle_start',
    targetMode: 'self',
    tags: ['damage_boost', 'damage_reduce'],
    output: [],
    allyActStacks: {
      maxStacks: 5,
      boostRate: 0.35, boostGrowthRate: 0.2, reduceGrowthRate: 0.125,
      boostAttackScaled: true,
      reduceRate: 0.2,
      reduceDefenseScaled: true,
    },
  },
  /**
   * 地公将军（张宝·群弓 h562·主动 B）：距离 4，40%，敌军群体（有效距离内 2 个目标）。
   * 对敌军群体发动策略攻击（136%，受谋略属性影响），并吸取其 24.0 的防御、谋略属性并附加于友军群体
   * （受谋略属性影响），若有目标存在妖术效果，则额外附加属性至自身，持续 2 回合。
   * 官方：scripts/skill_extra.json id 200796（主动 B / 距离 4 / 敌军群体2 / 兵种弓；1 级 68% / 12）。
   * 口径（用户确认）：
   *  - 「友军群体」= 有效距离内 2 个目标（与敌方目标数同口径）；
   *  - 「妖术效果」= sorcery（妖术）| curse（妖术诅咒）。
   * 口径（本次推定，待复核）：友军段 `excludeSelf`——原文「**额外**附加属性至自身」表明自身不在
   *   「友军群体」之内（否则第 ④ 段无从「额外」）。
   * 成长率：136% 与 24.0 两处「受谋略属性影响」均未确认 → 按基值（strategyScaled 在、growthRate 缺）
   *   → 登记 OFFLINE_MAIN_SKILLS（张宝下架）。
   * 引擎配套：**新增 `inflict_status.requireAnyPrevDamageTargetStatus`**（整段开关：上一段伤害的命中目标中
   *   存在带指定状态之一者才结算）——承载「若有目标存在妖术效果」条件分支；
   *   敌军段复用 `sameTargetsAsLastDamage`（吸取打在本段策略伤害的同一批目标上）。
   */
  digong_jiangjun: {
    id: 'digong_jiangjun',
    name: '地公将军',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'defense_buff', 'strategy_buff', 'debuff_defense', 'debuff_strategy'],
    output: [
      // ① 策略攻击 136%（受谋略未确认 → 基值）
      { kind: 'strategy_damage', rate: 136, growthRate: 1.45, strategyScaled: true, targetMode: 'group', groupCount: 2 },
      // ② 吸取：敌军**同一批目标** −24 防御 / −24 谋略（applyAll = 同目标同时施加两条）
      {
        kind: 'inflict_status',
        sameTargetsAsLastDamage: true,
        applyAll: true,
        status: [
          { type: 'defense_buff', amount: -24, growthRate: 0.175, duration: 2, strategyScaled: true },
          { type: 'strategy_buff', amount: -24, growthRate: 0.175, duration: 2, strategyScaled: true },
        ],
      },
      // ③ 附加于友军群体（有效距离内 2 目标，不含自身）＋24 防御 / ＋24 谋略
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetMode: 'group',
        groupCount: 2,
        excludeSelf: true,
        applyAll: true,
        status: [
          // 包内 20079614/20079626（机制 102）：const 1000 + intel 3500 ⇒ 24 点、成长 3500/20000 = 0.175
          { type: 'defense_buff', amount: 24, duration: 2, strategyScaled: true, growthRate: 0.175 },
          { type: 'strategy_buff', amount: 24, duration: 2, strategyScaled: true, growthRate: 0.175 },
        ],
      },
      // ④ 若有目标存在妖术效果 → 额外附加属性至自身
      {
        kind: 'inflict_status',
        target: 'self',
        applyAll: true,
        requireAnyPrevDamageTargetStatus: ['sorcery', 'curse'],
        status: [
          // 包内 20079615/20079627（机制 103）：同 ③，成长 0.175
          { type: 'defense_buff', amount: 24, duration: 2, strategyScaled: true, growthRate: 0.175 },
          { type: 'strategy_buff', amount: 24, duration: 2, strategyScaled: true, growthRate: 0.175 },
        ],
      },
    ],
  },
  /**
   * 西陵克晋（陆抗·吴步 h574·指挥 S）：距离 4，目标自己，每回合 50% 几率。
   * 战斗中，每回合有 50.0% 的几率使我军当前攻击属性最高的武将对距离 4 以内的敌军发动一次攻击（180%），
   * 我军当前谋略属性最高的武将对距离 4 以内的敌军发动一次策略攻击（180%，受谋略属性影响），并各自恢复一定兵力。
   * 官方：scripts/skill_extra.json id 200824（指挥 S / 距离 4 / 自己 / 兵种步；1 级 90%）。
   * 官方攻略（stzb.163.com/strategy/zfxq/2019/10/09/21006_836478.html，17173 转载同文）补充口径：
   *  - 属于 **Ⅱ 类指挥战法**、「战斗中执行效果类」→ 每回合行动时判定（混乱/犹豫不阻止执行）→ `phase:'round'`；
   *  - 伤害由**被施加效果的友军（代打者）自身属性**决定，并吃代打者自己的增伤（如马超【血溅黄沙】+120%）；
   *  - 恢复为**立即型急救**：与任何恢复类战法不冲突，「恢复量与任何属性无关，仅由武将执行时的自身兵力决定，
   *    9000 兵力时单口最大恢复量在 300 左右」。
   * 口径（本次认定，待复核）：官方技能文本只有**一处**「每回合有 50.0% 的几率使 …，…」（攻略分列 1./2. 只是列举）
   *   → 50% 由二类指挥自身 `triggerRate` 承载（走士气），两段同时结算，**不再叠 chance_group**；
   *   若实际为两段各自独立 50%，改动 = 把两段包进 chance_group(chance .5)。
   * 恢复率：官方技能文本**未给**恢复率 → 取基值 100%（无缩放），恢复量 = calcHealAmount(代打者当前兵力, 100)；
   *   9000 兵力 = 216。⚠️ 与攻略「9000 兵力约 300」有差距，已记入 OFFLINE 说明待复核。
   * 成长率：谋略攻击 180% 段「受谋略属性影响」按既有 growthRate 1.25/点结算（官方未单独给成长率，沿用调研表）。
   * 引擎配套：`physical_damage.attacker` 新增 `'highest_attack_ally'`、`strategy_damage.attacker` 新增
   *   `'highest_strategy_ally'`（我军当前攻击 / 谋略最高者代打，**含施法者自身**——官方「也有可能施加给陆抗自己」），
   *   两段新增 `healSource`（代打者按自身当前兵力立即恢复，heal 事件归属施法者）。
   */
  xiling_kejin: {
    id: 'xiling_kejin',
    name: '西陵克晋',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 4,
    triggerRate: 1,
    // 二类指挥的固定 50% 发动率走 dynamicTriggerRate（CommandSkill.triggerRate 定型为 1；increment 0 = 恒定）
    dynamicTriggerRate: { base: 0.5, increment: 0 },
    targetMode: 'self',
    tags: ['damage', 'heal'],
    output: [
      // ① 攻击最高友军（含自身）代打 180% + 按自身当前兵力恢复
      {
        kind: 'physical_damage',
        rate: 180,
        attacker: 'highest_attack_ally',
        targetMode: 'random_single',
        healSource: { rate: 100 },
      },
      // ② 谋略最高友军（含自身）代打策略 180%（受谋略未确认 → 基值）+ 按自身当前兵力恢复
      {
        kind: 'strategy_damage',
        rate: 180, growthRate: 1.25,
        strategyScaled: true,
        attacker: 'highest_strategy_ally',
        targetMode: 'random_single',
        healSource: { rate: 100 },
      },
    ],
  },
  /**
   * 缚父临危（吕姬·群步 h634·主动 B）：距离 4，35%，敌军群体（有效距离内 2 个目标）。
   * 对敌军群体发动一次攻击（210%），并使自身及友军攻击属性最高的单体下两次攻击造成的伤害提升 30.0%。
   * 同时使友军中吕布下一次造成的伤害无视规避。
   * 官方：scripts/skill_extra.json id 200902（主动 B / 距离 4 / 敌军群体2 / 兵种步；1 级 105% / 15%）。
   * 口径（用户确认）：
   *  - 「攻击」= 普通攻击 / 物理主动战法 / 追击战法（同侵掠如火，不含分兵溅射 / 反击 / 指挥代打 / DoT）；
   *  - 「无视规避」覆盖**任意伤害类型**（攻击与策略都算）；
   *  - 「友军中吕布」按**武将名**匹配，两张卡（h3 汉骑 / h479 群弓 SP 吕布）都算；队里无吕布则该句空转。
   * 成长率：210% 与 30% 两段均无「受…属性影响」→ 无待确认成长率，**吕姬上架**（不登记 OFFLINE）。
   * 引擎配套：
   *  ① `inflict_status.targetPick`：`'highest_attack_ally'`（我军攻击最高单体，含施法者自身）/
   *     `'ally_named'`（配合 targetPickName 按武将名匹配）；
   *  ② `damage_boost.attackOnly`（仅「进行攻击」，复用侵掠如火建立的 isAttackHitForProc 口径）
   *     + `charges: 2`（下**两**次攻击，由既有 consumeAttackCharges 逐次消耗）；
   *  ③ 新状态 `ignore_evasion`：下一次造成伤害无视规避，在所有伤害路径的统一入口 consumeEvasion 内消耗。
   */
  fufu_linwei: {
    id: 'fufu_linwei',
    name: '缚父临危',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'damage_boost'],
    output: [
      // ① 对敌军群体（有效距离内 2 目标）发动一次攻击 210%
      { kind: 'physical_damage', rate: 210, targetMode: 'group', groupCount: 2 },
      // ② 自身及友军攻击属性最高的单体：下两次「进行攻击」造成的伤害 +30%
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetPick: 'highest_attack_ally',
        status: {
          type: 'damage_boost', damageType: 'physical',
          rate: 0.3,
          duration: 999,
          direction: 'caused',
          charges: 2,
          attackOnly: true,
        },
      },
      // ③ 友军中吕布：下一次造成的伤害无视规避（按名匹配，两张吕布卡都算）
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetPick: 'ally_named',
        targetPickName: '吕布',
        status: { type: 'ignore_evasion', duration: 999 },
      },
    ],
  },
  /**
   * 连环计（王允·汉弓 h693·主动 A）：距离 4，敌军单体，官方发动率 20%-30%（**取上界 30% = 满级口径**，
   * 同浑水摸鱼 25-35→35 / 妖术 30-50→50 / 九锡黄龙 25-35→35 的既有惯例）。
   * 对敌军单体施加连环计，**依次发动**下列战法：对连环计目标发动一次「伐谋」；
   * 若连环计目标谋略低于自身，则对随机敌军单体发动一次「迷阵」；
   * 若连环计目标处于暴走状态，则对随机敌军单体发动一次「落雷」。每个战法的效果与原战法在同等级下效果相同。
   * 官方：scripts/skill_extra.json id 200714（主动 A / 距离 4 / 敌军单体 / 兵种弓）。
   * 入档判断：**上架**——三段效果全部借用已注册战法（伐谋 209%/2.175、迷阵 155%/1.5、落雷 148%/1.35，
   *   成长率均已确认），本战法自身无数值待定。
   * 引擎配套：**新增 `BaseSkill.chainSkills`（战法链）** —— 依序执行其他已注册战法的 `output`，
   *   每步条件在**该步执行时**求值（伐谋先降主目标谋略 → 影响迷阵判定；迷阵命中主目标时挂暴走 → 影响落雷判定）；
   *   被引用战法的 triggerRate 不参与判定（本战法已掷过发动率）。
   */
  lianhuanji: {
    id: 'lianhuanji',
    name: '连环计',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.3,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'rampage', 'confusion', 'debuff_attack', 'debuff_strategy'],
    output: [],
    chainSkills: [
      // ① 对连环计目标发动一次「伐谋」（策略 209% 受谋略 + 攻/谋 −45 两回合）
      { skillId: 'famou' },
      // ② 若连环计目标谋略低于自身 → 对随机敌军单体发动「迷阵」（策略 155% + 暴走 1 回合）
      { skillId: 'mizhen', targetMode: 'random_single', requireTargetStrategyBelowSelf: true },
      // ③ 若连环计目标处于暴走状态 → 对随机敌军单体发动「落雷」（策略 148% + 混乱 1 回合）
      { skillId: 'luolei', targetMode: 'random_single', requireTargetStatus: 'rampage' },
    ],
  },
  /**
   * 率尔方雅（胡芳·晋步 h797·主动 A）：距离 5，发动率 40%，敌我群体（有效距离内 3 个目标）。
   * 对自身以外的随机 3 名武将造成一次攻击伤害（伤害率 10.0%）；若目标为友军，则使其造成的所有伤害
   * 提升 22.0%（受谋略属性影响）持续 1 回合，并使其立即对敌军群体发动一次攻击（伤害率 180.0%）或
   * 策略攻击（伤害率 180.0%，受谋略属性影响），伤害类型由该武将自身攻击和谋略较高值决定；
   * 若目标为敌军，则使其随机陷入犹豫、混乱、暴走、怯战状态中的一种，持续 1 回合。
   * 官方：scripts/skill_extra.json id 200273（主动 A / 距离 5 / 敌我群体3 / 兵种弓步骑 / 发动率 40%；
   *   1 级 10% / 增伤 11% / 90%）。
   * 入档判断：22% 增伤与 180% 策略段均「受谋略属性影响」，已按包内接线：
   *   增伤成长 0.075/点、策略段成长 1.1/点（21127301 intel 220）。
   * 引擎配套：
   *   ① `BaseSkill.targetPool:'mixed'`（敌我同池随机 N，排除施法者自身）；
   *   ② `SkillOutput.lockedSide`（段级按阵营过滤**锁定目标**，不重选池）——同一批 3 个目标里，
   *      友军走「增伤 + 代打」、敌军走「随机控制」；
   *   ③ 友军代打复用 `attacker:'recipient'` + `recipientDamageByHigherStat`（徽言龙凤口径：
   *      攻击 > 谋略 → 攻击伤害，否则策略伤害），选敌复用 `targetMode:'group'`（敌军群体 2 目标）。
   */
  lv_er_fang_ya: {
    id: 'lv_er_fang_ya',
    name: '率尔方雅',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: 3,
    targetPool: 'mixed',
    tags: ['damage', 'damage_boost', 'hesitation', 'confusion', 'rampage', 'cowardice'],
    output: [
      // ① 对自身以外随机 3 名武将（敌我同池）各造成一次攻击伤害 10%
      { kind: 'physical_damage', rate: 10 },
      // ② 友军：造成的所有伤害 +22%（受谋略，成长 0.075/点）1 回合
      {
        kind: 'inflict_status',
        lockedSide: 'ally',
        status: {
          type: 'damage_boost',
          rate: 0.22, growthRate: 0.075,
          direction: 'caused',
          strategyScaled: true,
          duration: 1,
        },
      },
      // ③ 友军：立即对敌军群体（有效距离内 2 目标）发动一次攻击 / 策略攻击 180%，
      //    伤害类型由该武将自身攻击与谋略孰高决定（代打者属性、吃代打者自身增减伤）
      {
        kind: 'physical_damage',
        rate: 0, // 由 recipientDamageByHigherStat 定轨（攻击 180% / 策略 180%），本字段忽略
        attacker: 'recipient',
        lockedSide: 'ally',
        recipientDamageByHigherStat: { attackRate: 180, strategyRate: 180, strategyGrowthRate: 1.1 },
        targetMode: 'group',
        groupCount: 2,
      },
      // ④ 敌军：随机陷入犹豫 / 混乱 / 暴走 / 怯战之一，持续 1 回合
      {
        kind: 'inflict_status',
        lockedSide: 'enemy',
        status: [
          { type: 'hesitation', duration: 1 },
          { type: 'confusion', duration: 1 },
          { type: 'rampage', duration: 1 },
          { type: 'cowardice', duration: 1 },
        ],
      },
    ],
  },
  /**
   * 鸾凤和鸣（小乔·吴弓 h687·指挥 A）：距离 3，我军全体。
   * 战斗中，自身每回合首次发动主动战法后，使我军群体 2 目标恢复一定兵力（恢复率 85.0%，受谋略属性影响）；
   * 每回合自身行动时，使我军全体 3 目标造成的下一次随机目标的控制效果（混乱、犹豫、暴走、怯战）额外对一个目标生效。
   * 官方：scripts/skill_extra.json id 200960（指挥 A / 距离 3 / 我军全体 / 兵种弓；1 级 42.5%）。
   * 入档判断：**下架** —— 85% 恢复率「受谋略属性影响」而官方未给成长系数 → 按基值不缩放 +
   *   登记 OFFLINE_MAIN_SKILLS，待反解确认后移出。
   * 引擎配套：
   *   ① 新状态 `control_spread`（控制效果 +1 目标）：消耗制标记，携带者打出控制（混乱/犹豫/暴走/怯战）时
   *      额外对 1 个「距离内、未在本段目标池内」的随机敌军生效（段级在 executeSkillOutputs 的 inflict_status
   *      分支统一处理，覆盖主动/追击/指挥各来源的控制段），随后消耗；
   *   ② `CommandSkill.afterFirstActiveOutput`：与 `roundTrigger` 解耦的「本回合首次主动战法成功释放后」附加段
   *      —— 本战法主判定走 on_act（②「每回合自身行动时」），① 的恢复段走该附加钩子。
   */
  luanfeng_heming: {
    id: 'luanfeng_heming',
    name: '鸾凤和鸣',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 3,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['heal'],
    output: [
      // ② 每回合自身行动时：我军全体获得「下一次造成的控制效果额外 +1 目标」（消耗制）
      { kind: 'inflict_status', status: { type: 'control_spread', duration: 999 } },
    ],
    afterFirstActiveOutput: [
      // ① 自身每回合首次发动主动战法后：我军群体 2 目标恢复 85%（受谋略；成长率未确认 → 0 基值不缩放）
      {
        kind: 'heal',
        rate: 85,
        strategyScaled: true,
        growthRate: 0.8,
        targetSide: 'ally',
        targetMode: 'group',
        groupCount: 2,
      },
    ],
  },
  /**
   * 赐剑长驱（刘禅·蜀步 h689·指挥 A）：距离 3，官方目标「友军全体」。
   * 战斗中自身无法释放主动战法或进行普通攻击，令友军全体每回合首次成功释放主动战法后，
   * 有 40.0% 几率（受谋略属性影响）再次发动（跳过所有准备回合），造成原战法 50.0% 的伤害和恢复效果。
   * 官方：scripts/skill_extra.json id 200962（指挥 A / 距离 3 / 友军全体 / 兵种步；1 级 发动率 20% / 效果 25%）。
   * 入档判断：**下架** —— 再次发动几率 40%「受谋略属性影响」而官方未给成长系数 → 按基值不缩放 +
   *   登记 OFFLINE_MAIN_SKILLS，待反解确认后移出。
   * 引擎配套：
   *   ① 自身封禁用既有控制状态（犹豫 = 无法主动、怯战 = 无法普攻），准备阶段对自身施加 duration 999
   *      （与官方效果标签「犹豫(自身);怯战(自身)」一致；可被移除有害效果类战法净化）；
   *   ② `CommandSkill.allyRecast`（友军每回合首次成功主动后按几率再次发动同一战法、跳过准备、按 factor 缩放
   *      伤害与恢复）——监听入口 triggerAllyRecastCommands，由主动战法成功释放点调用（含准备战法释放）。
   * 口径说明（本次新机制）：官方目标列写的「友军全体」是**监听范围**，本战法自身 output 只作用于自身，
   *   故 targetMode:'self'；再次发动的 50% 只缩放「战法自身 output 的伤害/恢复段」（战法链等元机制段不缩放）。
   */
  cijian_changqu: {
    id: 'cijian_changqu',
    name: '赐剑长驱',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['hesitation', 'cowardice'],
    output: [
      // 自身无法释放主动战法（犹豫）/ 无法进行普通攻击（怯战）：整场常驻
      { kind: 'inflict_status', status: { type: 'hesitation', duration: 999 } },
      { kind: 'inflict_status', status: { type: 'cowardice', duration: 999 } },
    ],
    // 友军全体每回合首次成功释放主动战法后：40%（受谋略，成长率未确认 → 基值）再次发动，伤害/恢复 ×50%
    allyRecast: { rate: 40, growthRate: 0.1, factor: 0.5 },
  },
  /**
   * 僭号天子（袁术·群步 h790·指挥 S）：距离 3，我军全体。
   * 战斗开始后获得玉玺：我军全体受到的所有伤害的 32.0%（受防御属性影响）由玉玺承担；
   * 第二回合起，每回合开始时玉玺对袁术造成其上一回合承担的所有伤害，袁术仅受到来自玉玺伤害的 50%，
   * 该比例每回合上升 10%。
   * 官方：scripts/skill_extra.json id 200262（指挥 S / 距离 3 / 我军全体 / 兵种步；1 级 16%）。
   * 入档判断：**下架** —— 32%「受防御属性影响」而官方未给成长系数 → 按基值不缩放 +
   *   登记 OFFLINE_MAIN_SKILLS，待反解确认后移出。
   * 引擎配套（新机制「伤害承担/转移（玉玺）」）：
   *   ① `CommandSkill.sealTransfer` + `ctx.sealLedgers`：准备阶段注册账本；`applyDamage` 里我军受击时
   *      按「32% 受持有者生效防御缩放」把伤害转入账本（本回合不从受击者扣兵）；
   *   ② `tickRoundStartStatuses` 每回合开始时（第 2 回合起）对持有者结算
   *      「上一回合承担量 × 本回合承担比例」，比例 50% 起每回合 +10%（封顶 100%），账本清零；
   *      结算伤害走 `applyDamage`（策略、无视规避的定值伤害），但置 `ctx.sealResolving`
   *      使玉玺伤害不再被玉玺自己转移（防自循环）；
   *   ③ 结转走独立事件 `seal_settle`（不计入杀伤统计——这是玉玺对自己人的结转，不是施法者的杀伤），
   *      report.ts 单独渲染。
   * 口径推定（本次新机制，待用户复核）：
   *   - 「该比例每回合上升 10%」= 袁术**承担比例** 50% → 60% → … 每回合 +10%，**封顶 100%**（不会超过结转量）；
   *   - 「我军全体受到的所有伤害」含袁术自身受到的伤害，但**不含玉玺结转给他自己的那一次**；
   *   - 「受防御属性影响」取袁术（施法者）当期生效防御；成长率未确认 → 基值 32%。
   */
  jianhao_tianzi: {
    id: 'jianhao_tianzi',
    name: '僭号天子',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage'],
    output: [],
    // 玉玺：我方全体受击的 32%（受防御，成长率未确认 → 基值）转入账本，每回合开始结转给自身
    sealTransfer: { rate: 32, growthRate: 0.05 },
  },
  /**
   * 伏波扬砂（马腾·群骑 h785·指挥 S）：距离 5，我军全体。
   * 使我军全体普通攻击伤害提升 25.0%（受攻击属性影响）。当友军全体发动普通攻击时，造成的伤害
   * 共计提升幅度每达到 40%，马腾获得 1 层【扬砂】效果，最多叠加 20 层；马腾发动普通攻击后，
   * 将消耗 4 层【扬砂】效果进入连击状态，额外发动一次普通攻击，此效果将重复触发直到不足 4 层。
   * 官方：scripts/skill_extra.json id 200255（指挥 S / 距离 5 / 我军全体 / 兵种骑；1 级 12.5%）。
   * 入档判断：**下架** —— 25%「受攻击属性影响」而官方未给成长系数 → 按基值不缩放 +
   *   登记 OFFLINE_MAIN_SKILLS，待反解确认后移出。
   * 引擎配套（新机制「层数累计 + 消耗触发」`stacksConsume`）：
   *   ① 普攻增伤段：`damage_boost` direction:'caused' + `damageSource:'basic'`（只作用于普通攻击）
   *      + `attackScaled`（受攻击，成长率未确认 → 基值 25%），整场常驻施加给我军全体；
   *   ② 层数累计：`dealAttack` 命中后把该次普攻的**增减伤净幅度**（`buffMult(...) − 1` ×100 个百分点，
   *      总增伤 − 总减伤，含兵种克制）累入 `ctx.stacksConsumeCounters`；每满 40 扣 40 并 +1 层（上限 20）；
   *   ③ 消耗触发：`actUnit` 普攻阶段后，马腾每 4 层换一次额外普通攻击，重复触发至不足 4 层
   *      （额外普攻同样累计层数；单次行动上限 20 次防失控）。
   * 口径（**用户 2026-09-19 口述**）：「伤害共计提升幅度」= 该次普攻的**总增伤与总减伤净合计**（百分点），
   *   用变量累计、每满 40% 扣 40% 得 1 层（余数保留）。
   */
  fuboyangsha: {
    id: 'fuboyangsha',
    name: '伏波扬砂',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage_boost', 'combo'],
    output: [
      // 我军全体：普通攻击伤害 +25%（受攻击，成长率未确认 → 基值），整场常驻
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: 0.25, growthRate: 0.125,
          duration: 999,
          direction: 'caused',
          attackScaled: true,
          damageSource: 'basic',
        },
      },
    ],
    // 【扬砂】：每次普攻按「增减伤净幅度」累计，每满 40% 得 1 层（上限 20）；普攻后每 4 层换 1 次额外普攻
    stacksConsume: { threshold: 40, maxStacks: 20, consumePerAttack: 4 },
  },
  /**
   * 潜谋远计（羊祜·晋步 h709·指挥 S）：距离 5，官方目标「自己」。
   * 战斗中前 4 回合自身受到伤害时，有 60.0% 几率使自身恢复一定兵力（恢复率 100.0%，受谋略属性影响）
   * 并使谋略属性和防御属性提高 15.0，可叠加，持续至战斗结束；第 5 回合起，每回合行动时，
   * 对谋略低于自身的敌军全体有 60.0% 几率造成一次策略攻击（伤害率 140.0%，受谋略属性影响）。
   * 仅对自身处于前锋或中军位置时生效。
   * 官方：scripts/skill_extra.json id 200991（指挥 S / 距离 5 / 自己 / 兵种步；1 级 恢复 50% / 属性 7.5 / 伤害 70%）。
   * 入档判断：**下架** —— 恢复率 100% / 策略伤害 140% / 属性 +15 均「受谋略属性影响」而官方未给成长系数 →
   *   按基值不缩放 + 登记 OFFLINE_MAIN_SKILLS，待反解确认后移出。
   * 引擎配套：
   *   ① `BaseSkill.casterPositions`（整次生效的站位条件：仅前锋/中军；准备阶段与受击监听/被动入口统一判定）；
   *   ② `strategy_damage.requireTargetStrategyBelowSelf`（「谋略低于自身」逐目标过滤，按**生效谋略**比较）；
   *   ③ 前 4 回合受击段复用既有 `onHurt`（victim:'self' + endRound:4 + applyTo:'victim' + output）——
   *      60% 受击判定、恢复（受谋略）+ 谋略/防御各 +15（可叠加至战斗结束）；
   *   ④ 第 5 回合起「每回合行动时」段走 `roundStartRepeat`（startRound:5）——沿用徽言龙凤既有口径
   *      （官方「每回合行动时」在引擎里以回合前结算实现）；60% 走输出级 `chance`（士气修正后逐段判定）。
   */
  qianmou_yuanji: {
    id: 'qianmou_yuanji',
    name: '潜谋远计',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'enemy',
    casterPositions: ['前锋', '中军'],
    tags: ['heal', 'strategy_buff', 'defense_buff', 'damage'],
    // 前 4 回合自身受击 60%：恢复 + 谋略/防御 +15（可叠加，持续至战斗结束）
    onHurt: {
      victim: 'self',
      rate: 0.6,
      endRound: 4,
      applyTo: 'victim',
      output: [
        { kind: 'heal', rate: 100, strategyScaled: true, growthRate: 0.8, target: 'self' },
        {
          kind: 'inflict_status',
          status: { type: 'strategy_buff', amount: 15, duration: 999, strategyScaled: true, growthRate: 0, stack: true },
        },
        {
          kind: 'inflict_status',
          status: { type: 'defense_buff', amount: 15, duration: 999, strategyScaled: true, growthRate: 0, stack: true },
        },
      ],
    },
    output: [],
    // 第 5 回合起每回合行动时：对谋略低于自身的敌军全体 60% 造成策略攻击 140%（受谋略）
    roundStartRepeat: {
      startRound: 5,
      output: [
        {
          kind: 'strategy_damage',
          rate: 140,
          strategyScaled: true,
          growthRate: 1.4,
          chance: 0.6,
          requireTargetStrategyBelowSelf: true,
        },
      ],
    },
  },
  /**
   * 心战为上（马谡·蜀骑 h799·指挥 A）：距离 5，我军全体。
   * 使我军全体每对敌军造成一次伤害时，伤害目标士气降低 5 点，我军全体累计可触发 9 次；
   * 使我军全体对敌军造成攻击伤害后，借此恢复相当于伤害值 50.0%（受谋略属性影响）的兵力。
   * 官方：scripts/skill_extra.json id 200275（指挥 A / 距离 5 / 我军全体 / 兵种弓步骑；1 级 25%）。
   * 入档判断：**下架** —— 攻心恢复率 50%「受谋略属性影响」而官方未给成长系数 → 按基值不缩放 +
   *   登记 OFFLINE_MAIN_SKILLS，待反解确认后移出。
   * 引擎配套（新机制「攻心 + 士气降低」）：
   *   ① `CommandSkill.healOnDamage` + `ctx.healOnDamageTriggers`：`applyDamage` 内我军对敌军造成实际伤害后，
   *      使伤害目标士气 −5（走 `morale_boost` **负值**状态，整场常驻、同战法累加），全队累计最多 9 次；
   *      **累加口径：用户 2026-09-19 确认可叠加（9 次 → −45）**——本条是「同源重复施加默认刷新」的
   *      显式特例：施加模板带 `CreateStatus.stack: true`（`63b401d` 引入的显式叠层标记），
   *      不是特判保留；官方原文未写「可叠加/层数」，故此处按用户确认显式标注（全仓唯一此类特例）；
   *   ② 同一次伤害若为**攻击伤害**（physical），造成伤害者按 50%（受施法者谋略缩放）恢复本次伤害值对应的兵力
   *      （heal 事件归属施法者，计入战报恢复统计）；
   *   ③ 士气正负共存：`morale_boost` 纳入「正负相反不冲突、各自共存」口径（士气提高 vs 士气降低由
   *      effectiveMorale 相加得净士气）。
   */
  xinzhan_weishang: {
    id: 'xinzhan_weishang',
    name: '心战为上',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['heal'],
    output: [],
    // 攻心（攻击伤害后按 50% 恢复，受谋略）+ 士气降低（每次伤害使目标 −5，全队累计 9 次）。
    // 士气降低为**显式可叠加**（用户 2026-09-19 确认，9 次 → −45）：施加模板带 `stack: true`
    // （见 action.ts `triggerHealOnDamageCommands`），故同源重复施加走「显式叠层 → 数值累加」分支；
    // 官方未写「可叠加」，此为唯一例外特例，其余未标 stack 的战法仍为刷新不叠加。
    healOnDamage: { moraleReduce: 5, maxTriggers: 9, healRate: 50, growthRate: 0.2 },
  },
  /**
   * 举抑臧否（许劭·汉弓 h770·指挥 A）：距离 5，官方目标「敌友单体」。
   * 每回合自身行动时随机选取攻击、防御、谋略三种属性之一：使该属性最低的敌军单体对应属性降低 20.0
   * （受谋略属性影响），并有 60.0% 几率获得犹豫、怯战、围困中的 1 种效果，持续 1 回合；
   * 使该属性最高的友军单体对应属性提升 20.0（受谋略属性影响），并有 60.0% 几率获得先手、洞察、
   * 无视规避中的 1 种效果，持续 1 回合。
   * 官方：scripts/skill_extra.json id 200242（指挥 A / 距离 5 / 敌友单体 / 兵种弓；1 级 属性 10 / 30%）。
   * 入档判断：**下架** —— 属性 ±20「受谋略属性影响」而官方未给成长系数 → 按基值不缩放 +
   *   登记 OFFLINE_MAIN_SKILLS，待反解确认后移出。
   * 引擎配套：
   *   ① 随机属性选取复用 `random_pick`（3 组各 1 注，逐组结算）；
   *   ② `inflict_status.targetPick` 扩展 `'highest_{attack|defense|strategy}_ally'` /
   *      `'lowest_{attack|defense|strategy}_enemy'`（按生效属性取最高 / 最低单体，敌侧**无视距离**）；
   *   ③ 两处 60% 走输出级 `chance`（逐段士气修正判定），控制/先手/洞察/无视规避均为既有状态。
   */
  juyizangfou: {
    id: 'juyizangfou',
    name: '举抑臧否',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 5,
    triggerRate: 1,
    targetMode: 'self', // 目标由各段 targetPick 指定（敌军最低 / 友军最高）
    // 注：官方效果列还有「先手(预备)」「无视规避」，EffectTag 无对应项故不进 tags（效果本身已建模）
    tags: ['debuff_attack', 'debuff_defense', 'debuff_strategy', 'buff_attack', 'buff_defense', 'buff_strategy', 'hesitation', 'cowardice', 'siege', 'insight'],
    output: [
      {
        kind: 'random_pick',
        count: 1,
        options: [juyizangfouOption('attack'), juyizangfouOption('defense'), juyizangfouOption('strategy')],
      },
    ],
  },
  /**
   * 辞后定朝（阴丽华·汉弓 h742·指挥 A）：距离 3，我军全体。
   * 战斗前 3 回合，自身行动时有 90.0% 几率移除自身受到的由指挥、主动、追击战法带来的有害和有益效果；
   * 第 4 回合开始，使友军全体中男性武将攻击和防御属性提升 40.0（受谋略属性影响），
   * 女性武将谋略和防御属性提升 40.0（受谋略属性影响）。
   * 官方：scripts/skill_extra.json id 201007（指挥 A / 距离 3 / 我军全体 / 兵种弓步；1 级 45% / 属性 20）。
   * 入档判断：**下架** —— 属性 +40「受谋略属性影响」而官方未给成长系数 → 按基值不缩放 +
   *   登记 OFFLINE_MAIN_SKILLS，待反解确认后移出。
   * 引擎配套：
   *   ① `CommandSkill.onActSegments`（行动时分段：窗口 + 独立几率 + once）承载「前 3 回合」与「第 4 回合起」两段；
   *   ② 新输出段 `remove_by_source_skill_type`（移除指定来源战法类型施加的状态，有害+有益都移除）；
   *   ③ 新过滤 `inflict_status.requireGender`（男性 / 女性分支）；
   *   ④ 性别数据：`General.gender` ← `web/data/hero_meta.json`（`scripts/sync_hero_meta.mjs` 按官方 sex 补全 161 条）。
   * 口径：②「第 4 回合开始」= 整场一次的光环（`once: true`）——逐回合重复会把同源属性 buff 累加，与官方「提升 40」不符。
   */
  cihou_dingchao: {
    id: 'cihou_dingchao',
    name: '辞后定朝',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 3,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['immunity', 'buff_attack', 'buff_defense', 'buff_strategy'],
    output: [],
    onActSegments: [
      // ① 前 3 回合自身行动时 90%：移除自身受到的（指挥 / 主动 / 追击来源）有害与有益效果
      {
        startRound: 1,
        endRound: 3,
        rate: 0.9,
        output: [
          {
            kind: 'remove_by_source_skill_type',
            target: 'self',
            skillTypes: ['command', 'active', 'pursuit'],
          },
        ],
      },
      // ② 第 4 回合开始（整场一次）：男性 攻击/防御 +40；女性 谋略/防御 +40（受谋略，成长率未确认 → 0）
      {
        startRound: 4,
        once: true,
        output: [
          {
            kind: 'inflict_status',
            targetSide: 'ally',
            targetMode: 'all',
            requireGender: 'male',
            status: { type: 'attack_buff', amount: 40, duration: 999, strategyScaled: true, growthRate: 0.225 },
          },
          {
            kind: 'inflict_status',
            targetSide: 'ally',
            targetMode: 'all',
            requireGender: 'male',
            status: { type: 'defense_buff', amount: 40, duration: 999, strategyScaled: true, growthRate: 0.225 },
          },
          {
            kind: 'inflict_status',
            targetSide: 'ally',
            targetMode: 'all',
            requireGender: 'female',
            status: { type: 'strategy_buff', amount: 40, duration: 999, strategyScaled: true, growthRate: 0.225 },
          },
          {
            kind: 'inflict_status',
            targetSide: 'ally',
            targetMode: 'all',
            requireGender: 'female',
            status: { type: 'defense_buff', amount: 40, duration: 999, strategyScaled: true, growthRate: 0.225 },
          },
        ],
      },
    ],
  },
  /**
   * 将门有将（XP关兴＆张苞·蜀步 h653·被动 A）：距离 1，目标自己。
   * 每回合自身行动时有 30.0% 的概率获得以下效果（每个效果独立判断）：
   * ① 获得连击效果，持续 1 回合；② 获得分兵效果（伤害率 100.0%），持续 1 回合；
   * 此概率每回合结束时提高 10.0%（可累加，官方未给上限）。
   * 官方：scripts/skill_extra.json id 200933（被动 A / 距离 1 / 自己 / 兵种步；1 级 15% / 分兵 50% / 每回合 +5%）。
   * 来源：https://stzb.163.com/m/skilllist/200933.html
   * 入档判断：**上架** —— 三个数值（30% / 每回合 +10% / 分兵 100%）官方均给确定值，且无「受属性影响」段。
   * 引擎配套（新机制 `BaseSkill.roundRampingChance`）：输出段未显式给 `chance` 时，基础率改为
   *   `min(1, base + increment × (当前回合 − 1))`（再走士气修正），逐段**独立**判定、各自发 `skill_trigger`；
   *   连击 / 分兵均为既有状态（`duration: 1`；连击/分兵走第 2 组「下次行动前递减」口径 ——
   *   在本次行动内后续的普攻阶段生效，下一次行动开始时清除，不溢出到下一回合）。
   */
  jiangmen_youjiang: {
    id: 'jiangmen_youjiang',
    name: '将门有将',
    type: 'passive',
    triggerRate: 1,
    timing: 'round_start',
    range: 1,
    targetMode: 'self',
    tags: ['combo', 'split'],
    output: [
      { kind: 'inflict_status', target: 'self', status: { type: 'combo', duration: 1 } },
      { kind: 'inflict_status', target: 'self', status: { type: 'split', rate: 100, duration: 1 } },
    ],
    // 官方口径：30% 起、每回合结束时 +10%（可累加、官方未给上限 → 概率封顶 100%）
    roundRampingChance: { base: 0.3, increment: 0.1 },
  },
  /**
   * 二夫之勇（颜良＆文丑·群骑 h495·主动 B）：距离 4，敌军群体（有效距离内 2 个目标），发动率 35%。
   * 对敌军群体发动一次攻击（伤害率 140.0%），并使其发动主动战法造成的伤害降低 50.0%、
   * 受到主动战法的伤害提高 25.0%，持续 2 回合。
   * 官方：scripts/skill_extra.json id 200736（主动 B / 距离 4 / 敌军群体（2 目标）/ 兵种骑；
   *   1 级 伤害 70% / 主动降伤 25% / 受主动增伤 12.5%）。来源 https://stzb.163.com/m/skilllist/200736.html
   * 入档判断：**上架** —— 伤害率与两条增减伤均为确定值、无「受属性影响」段（不登记 OFFLINE_MAIN_SKILLS）。
   * 引擎配套（全部既有）：
   *   ① 攻击段：`physical_damage` rate 140，沿用战法 `targetMode:'group'` + `groupCount: 2`（有效距离内 2 目标）；
   *   ② 两段增减伤复用既有 `damage_boost` + `skillTypes:['active']` 过滤（只作用于**主动战法**造成的伤害）——
   *      方向 'caused'（使目标的主动战法**造成**伤害 −50%）与 'taken'（使目标**受到**主动战法伤害 +25%）；
   *   ③ 两条状态用 `sameTargetsAsLastDamage` 打在 ① 的同一批 2 个命中目标上（不重选池）；
   *      同战法同过滤维**异方向**不冲突（各自独立共存，与「正负相反不冲突」同口径）。
   * 持续时间口径：官方「持续 2 回合」= duration **2**（新口径：行动中施加在携带者行动结束后递减，
   *   duration 即字面回合数 = 目标接下来 N 次行动；与 强势 / 地公将军 / 密谋定蜀 同口径）。
   */
  erfu_zhiyong: {
    id: 'erfu_zhiyong',
    name: '二夫之勇',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'damage_boost'],
    output: [
      { kind: 'physical_damage', rate: 140 },
      // 使目标的**主动战法造成**伤害 −50%（caused），持续 2 回合
      {
        kind: 'inflict_status',
        sameTargetsAsLastDamage: true,
        status: {
          type: 'damage_boost',
          rate: -0.5,
          duration: 2,
          direction: 'caused',
          skillTypes: ['active'],
        },
      },
      // 使目标**受到主动战法**的伤害 +25%（taken），持续 2 回合
      {
        kind: 'inflict_status',
        sameTargetsAsLastDamage: true,
        status: {
          type: 'damage_boost',
          rate: 0.25,
          duration: 2,
          direction: 'taken',
          skillTypes: ['active'],
        },
      },
    ],
  },
  /**
   * 雪奋短兵（XP丁奉·吴步 h788·被动 A）：距离 5，目标自己。
   * 自身受到伤害时有 50.0% 概率进入规避状态，每回合结束时使自身攻击距离 −1；攻击距离小于等于 1 时，
   * 不再触发攻击距离下降及规避效果，同时每回合自身行动时，对攻击距离内的敌军单体造成 2 次攻击伤害
   * （伤害率 60.0%），有 70.0% 几率使攻击距离外的敌军群体进入动摇状态，行动时损失一定兵力
   * （伤害率 180.0%），持续 1 回合。
   * 官方：scripts/skill_extra.json id 200258（被动 A / 距离 5 / 自己 / 兵种步；
   *   1 级 规避 25% / 攻击 30% / 动摇 35%・90%）。来源 https://stzb.163.com/m/skilllist/200258.html
   * 入档判断：**下架** —— 动摇段（DoT 180%）官方全文未写「受某属性影响」但亦未给成长系数，
   *   与仓库动摇先例（youji / yuxue「描述未写受谋略，成长 1.0 未确认」）同口径 → 按基值不缩放
   *   （growthRate 0，DoT 必填字段）+ 登记 OFFLINE_MAIN_SKILLS，待成长率确认后移出。
   * 引擎配套（本批新机制「运行时攻击距离递减」）：
   *   ① `PassiveSkill.rangeDecayPerRound`：回合结束若 `attackRangeOf(自身) > min` 则施加一条
   *      `range_buff`（−perRound、持续至战斗结束、同战法累加）→ 普攻可达距离随回合收缩（战法有效距离不变）；
   *      到 ≤ min 停止（官方「攻击距离小于等于 1 时，不再触发攻击距离下降」）；
   *   ② `OnHurtConfig.casterAttackRangeAbove`：「受击 50% 规避」只在攻击距离 > 1 期间判定
   *      （复用既有 `grant_evasion` 层数式规避，受击时消耗 1 层免疫该次伤害）；
   *   ③ `roundStartRepeat.requireAttackRangeAtMost`：短兵段（2 次攻击 + 动摇）按运行时攻击距离 ≤1 开关，
   *      不写死回合窗口；
   *   ④ `inflict_status.targetOutsideAttackRange`：动摇只打「攻击距离外」的敌军（距离 > 自身攻击距离）。
   * 口径：攻击距离 = 3（面板）→ 第 1、2 回合末各 −1 → 第 3 回合起 = 1 进入短兵段；
   *   「2 次攻击」= 两条独立 `physical_damage`（rate 60、段级 `range: 1` 按攻击距离内单体选靶）；
   *   「动摇」= 独立物理 DoT `unrest`（与险途暗渡 / 游击 / 浴血 / 汜水关同口径），「持续 1 回合」= duration 1。
   *   官方效果列另有「攻击距离降低」标签——EffectTag 无负向距离项，故不进 tags（效果本身已建模）。
   */
  xuefen_duanbing: {
    id: 'xuefen_duanbing',
    name: '雪奋短兵',
    type: 'passive',
    triggerRate: 1,
    timing: 'battle_start', // 受击登记走 battle_start；短兵段在 roundStartRepeat（行动阶段）
    range: 5,
    targetMode: 'self',
    tags: ['evasion', 'damage', 'unrest'],
    output: [],
    // ① 受到伤害时 50% 进入规避（仅攻击距离 > 1 期间；攻击距离 ≤1 后不再触发）
    onHurt: {
      victim: 'self',
      rate: 0.5,
      casterAttackRangeAbove: 1,
      applyTo: 'victim',
      output: [{ kind: 'grant_evasion', stacks: 1 }],
    },
    // ② 每回合结束攻击距离 −1，降到 1 停止
    rangeDecayPerRound: { perRound: 1, min: 1 },
    // ③ 短兵段：攻击距离 ≤1 后，每回合行动时 2 次攻击 + 70% 攻击距离外敌军群体动摇
    roundStartRepeat: {
      requireAttackRangeAtMost: 1,
      output: [
        { kind: 'physical_damage', rate: 60, targetMode: 'random_single', range: 1 },
        { kind: 'physical_damage', rate: 60, targetMode: 'random_single', range: 1 },
        {
          kind: 'inflict_status',
          chance: 0.7,
          targetOutsideAttackRange: true,
          status: { type: 'unrest', duration: 1, rate: 180 },
        },
      ],
    },
  },
  /**
   * 蛮王御众（XP孟获·群步 h815·被动 A）：距离 5，目标自己。
   * 令自身受到的所有伤害降低 30.0%（受防御属性影响），前 2 回合援护友军全体；自身每受到 5 次伤害，
   * 则使友军攻击最高单体有 60.0% 几率对敌军群体发动一次攻击（伤害率 120.0%）。
   * 官方：scripts/skill_extra.json id 200297（被动 A / 距离 5 / 自己 / 兵种弓步骑；
   *   1 级 减伤 15% / 攻击 30%・60%）。来源 https://stzb.163.com/m/skilllist/200297.html
   * 入档判断：**上架**。减伤成长 0.1 已由包内确认；友军攻击最高不含自身；减伤拆攻击 / 谋略两段。
   * 引擎配套：
   *   ① 减伤段复用既有 `damage_reduce`；**新增 `damage_reduce.defenseScaled`**（受防御缩放，公式同受谋略，
   *      属性换生效防御；`growthRate` 缺省时不缩放、用基值）；
   *   ② 援护段：官方「援护」=「为其抵挡普通攻击」，与疮痍累身同口径 —— `cover` 挂在施法者自身
   *      （applyDamage 的 basic 分支把友军普攻改由持 cover 者承受），duration 2 = 前 2 回合；
   *   ③ **新机制 `PassiveSkill.hurtEvery`（{ hits, output }）**：自身每受到 `hits` 次伤害（整场累计、
   *      走 `ctx.hurtEveryCounters`）触发一次 output；攻击段用 `physical_damage.attacker:'highest_attack_ally'`
   *      借我军攻击最高单体出手（复用西陵克晋的代打口径，杀伤统计 creditToId 归孟获），
   *      段级 `chance: 0.6` 走士气修正判定，`targetMode:'group'` + groupCount 2 = 敌军群体 2 目标。
   * 口径：
   *   ④ 「友军攻击最高单体」不含施法者自身（`attackerExcludeSelf`）。没有其他友军则本段不发动。
   *   ⑤ 兵种分支：友军二级兵种为蛮兵/藤甲兵/象兵时，该友军吃自身减伤的一半（攻击、谋略各 15%、成长 0.05、
   *      受防御、3 回合），对其援护改为 4 回合；攻击最高者恰是这三兵种时，代打改为必定且伤害率 +120。
   *   ⑥ 减伤拆成攻击、谋略两段，各 30%（受防御，成长 0.1）。
   */
  manwang_yuzhong: {
    id: 'manwang_yuzhong',
    name: '蛮王御众',
    type: 'passive',
    triggerRate: 1,
    timing: 'battle_start',
    range: 5,
    targetMode: 'self',
    tags: ['damage_reduce', 'cover', 'damage'],
    output: [
      // ① 受到攻击 / 谋略伤害各降低 30%（受防御，成长 0.1）
      {
        kind: 'inflict_status',
        target: 'self',
        status: { type: 'damage_reduce', rate: 0.3, growthRate: 0.1, duration: 999, defenseScaled: true, damageType: 'physical' },
      },
      {
        kind: 'inflict_status',
        target: 'self',
        status: { type: 'damage_reduce', rate: 0.3, growthRate: 0.1, duration: 999, defenseScaled: true, damageType: 'strategy' },
      },
      // ② 前 2 回合援护友军全体（官方口径「为其抵挡普通攻击」；cover 挂自身 = 自己代为承受）
      { kind: 'inflict_status', target: 'self', status: { type: 'cover', duration: 2 } },
    ],
    // ③ 自身每受到 5 次伤害：友军攻击最高单体 60% 几率对敌军群体（2 目标）发动一次攻击（伤害率 120%）
    hurtEvery: {
      hits: 5,
      output: [
        {
          kind: 'physical_damage',
          attacker: 'highest_attack_ally',
          attackerExcludeSelf: true,
          rate: 120,
          targetMode: 'group',
          groupCount: 2,
          chance: 0.6,
        },
      ],
    },
  },
  /**
   * 知人待士（汉·刘备 h803·指挥 A·Ⅱ 类）：距离 5，目标我军单体。
   * 每回合行动时，有 45.0% 几率触发以下两种效果，两者独立判断：
   *  ① 可使我军兵力最低单体恢复一定兵力（恢复率 120.0%，受谋略属性影响）并使其受到所有伤害
   *     减少 15.0%（受谋略属性影响），持续 1 回合；
   *  ② 可使自身对敌军兵力最低单体发动一次策略攻击（伤害率 120.0%，受谋略属性影响），
   *     并使我军攻击属性最高单体对敌军单体发动一次攻击（伤害率 100.0%）。
   * 官方：scripts/skill_extra.json id 200286（指挥 A / 距离 5 / 我军单体 / 兵种弓步骑；
   *   1 级 恢复 60% / 减伤 7.5% / 策略 60% / 代打 50%）。来源 https://stzb.163.com/m/skilllist/200286.html
   * 类型口径：Ⅱ 类指挥（「每回合行动时」判定，被混乱 / 犹豫仍执行）→ `phase:'round'` + `roundTrigger:'on_act'`。
   * 「两者独立判断」= 两个效果**各自**按 45% 独立判定（同将门有将「每个效果独立判断」的仓库口径：逐段独立
   *   roll）→ 两段各用 `chance_group(chance 0.45)` 承载，各自发一条 `skill_trigger`（baseRate 45、走士气修正）；
   *   指挥自身 `triggerRate: 1`（= 每回合必然进入两段判定），未再叠 dynamicTriggerRate。
   * 成长率来源 = 包内 `tb_cfg_skill_detail`（2026-11 复核；值@80 = const + 0.4×intel、百分比成长 = intel/200）：
   *   恢复段 `21028601`（effect 401）const 56 / intel 160 ⇒ **120% / 0.8 每点谋略**；
   *   减伤段 `21028602`（effect 522 受攻击伤害降低）+ `21028603`（effect 524 受策略攻击伤害降低）
   *     const 3 / intel 30 ⇒ **15% / 0.15 每点谋略**，`available_round 1`；
   *   策略伤害段 `21128601`（effect 302）const 56 / intel 160 ⇒ **120% / 0.8 每点谋略**；
   *   代打段 `21128612`（派生子战法 212286，intel 0）⇒ **100% 固定、不缩放**。
   *   包内把「受到所有伤害减少 15%」拆成 522/524 两行，引擎用单条通用 `damage_reduce` 承载（数值同源）。
   *   已按此上架（不在 `listing.OFFLINE_MAIN_SKILLS`）。
   * 引擎配套：
   *   ① `heal.targetPick: 'lowest_troops_ally'`（我军**当前兵力最低**的存活单体，含施法者自身）；
   *   ② `heal.attachStatus`：恢复的同时对**同一目标**追加状态（「并使其受到所有伤害减少 15%」），
   *      在该目标恢复结算后按同一 `t` 施加、不重选池（避免恢复改变兵力排序后减伤挂错人）；
   *   ③ `DamageTargetPick` 新增 `'lowest_troops_in_range'`（战法有效距离内当前兵力最低的敌军，
   *      用于效果②的策略攻击；与 `highest_troops_enemy` 同为按当前兵力比较）；
   *   ④ 代打段复用西陵克晋的 `physical_damage.attacker:'highest_attack_ally'`（我军攻击最高，含自身；
   *      杀伤统计 creditToId 归刘备）。
   * 口径（本次认定 · 待复核）：效果②代打段的目标官方只写「敌军单体」（未写兵力最低）→ 按**距离内随机单体**
   *   （`targetMode:'random_single'`，同西陵克晋）；持续 1 回合 = `duration: 1`（官方字面回合数）。
   */
  zhiren_daishi: {
    id: 'zhiren_daishi',
    name: '知人待士',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['heal', 'damage_reduce', 'damage'],
    output: [
      // 效果①：我军兵力最低单体恢复 120%（受谋略）+ 受到所有伤害减少 15%（受谋略）1 回合
      {
        kind: 'chance_group',
        chance: 0.45,
        outputs: [
          {
            kind: 'heal',
            rate: 120,
            strategyScaled: true,
            growthRate: 0.8,
            targetSide: 'ally',
            targetPick: 'lowest_troops_ally',
            attachStatus: { type: 'damage_reduce', rate: 0.15, growthRate: 0.15, duration: 1, strategyScaled: true },
          },
        ],
      },
      // 效果②：自身策略攻击敌军兵力最低单体 120%（受谋略）+ 我军攻击最高单体代打敌军单体 100%
      {
        kind: 'chance_group',
        chance: 0.45,
        outputs: [
          {
            kind: 'strategy_damage',
            rate: 120, growthRate: 0.8,
            strategyScaled: true,
            targetPick: 'lowest_troops_in_range',
          },
          {
            kind: 'physical_damage',
            rate: 100,
            attacker: 'highest_attack_ally',
            targetMode: 'random_single',
          },
        ],
      },
    ],
  },
  /**
   * 胡笳离愁（SP蔡文姬·汉步 h102011·主动 B）：距离 2，发动率 40%，目标我军群体（有效距离内 2 个目标）。
   * 恢复我军群体较多兵力（恢复率 157.0%，受谋略属性影响），并使其进入休整状态，每回合再度恢复大量兵力
   * （恢复率 206.0%，受谋略属性影响），持续 1 回合。
   * 官方：scripts/skill_extra.json id 200004（主动 B / 距离 2 / 我军群体（有效距离内2个目标）/ 兵种步骑；
   *   1 级 恢复 78.5% / 休整 103.0%）。来源 https://stzb.163.com/m/skilllist/200004.html
   * 入档判断：**下架** —— 恢复与休整两段均「受谋略属性影响」而官方未给成长系数 → 按仓库批次口径
   *   「按基值不缩放」（`strategyScaled` 保留、`growthRate` 给 0）→ 登记 OFFLINE_MAIN_SKILLS，
   *   待 `scripts/derive_growth_rate.mjs` 反解后移出。
   * 引擎配套（全部既有，零引擎改动）：
   *   ① 单段 `heal`（targetSide:'ally' + targetMode:'group' + groupCount:2）= 官方「我军群体 2 目标」，
   *      三段同一批目标：`attachStatus` 由 15a54f1（知人待士）新增，在 heal 结算后对**同一目标**施加休整
   *      （不重选池，避免第二次独立选靶换人）；
   *   ② `rest` 状态：挂上时按施法者兵力/谋略冻结每次恢复值，携带者行动时（`tickRests`）跳恢复并 remaining −1
   *      → 「持续 1 回合」= duration 1（最多再触发 1 次，触发后移除）。
   * 官方 effect 标签 `急救;休整`：本战法无受击触发段，`急救` 即「立即恢复」语义（由 heal 段承载），
   *   不进 tags；`rest` 进 tags。
   * 口径（策略 A · 用户 2026-09-19 已确认）：官方现页 > 本地旧数据；本战法无两版拼接；
   *   targetShow 与描述冲突以描述为准（本战法一致）；官方未给数值的段不实现（无此段）。
   */
  hujia_lichou: {
    id: 'hujia_lichou',
    name: '胡笳离愁',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    tags: ['heal', 'rest'],
    output: [
      // 恢复我军群体 2 目标 157%（受谋略，成长未确认 → growthRate 0 = 基值），
      // 并对**同一批目标**续挂休整：每回合再恢复 206%（同样按基值不缩放），持续 1 回合
      {
        kind: 'heal',
        rate: 157,
        strategyScaled: true,
        growthRate: 1.525,
        targetSide: 'ally',
        targetMode: 'group',
        groupCount: 2,
        attachStatus: { type: 'rest', rate: 206, growthRate: 1.875, strategyScaled: true, duration: 1 },
      },
    ],
  },
  /**
   * 断首何怒（严颜 h631·蜀·骑·被动 S·距离 1·目标自己）。
   * 满级：战斗中，自身受到伤害后有 60.0% 的几率使伤害来源的下一次攻击和策略攻击伤害下降
   *   42.0%（受防御属性影响）。同时每回合行动时使自身受到的所有伤害降低 80.0%，
   *   每当受到攻击或策略攻击伤害后，减伤效果将降低 1/5。
   * 1 级：受击后 60% / 21.0%；每回合 40.0% 全伤害降低（衰减同为 1/5）。
   * 官方：scripts/skill_extra.json id 200899（被动 S / 距离 1 / 目标自己 / 兵种骑；
   *   effect 标签 受到攻击伤害降低;受到策略攻击伤害降低;攻击伤害降低;策略攻击伤害降低）。
   *   来源 https://stzb.163.com/m/skilllist/200899.html
   * 口径（策略 A，用户 2026-09-20 指定，勿再询问）：
   *   ① 42%「受防御属性影响」而官方未给成长系数 → `defenseScaled: true` 标记保留、
   *      `growthRate` 缺（`damage_boost.growthRate` 可选，缺省不缩放用基值）→ 登记
   *      OFFLINE_MAIN_SKILLS（武将下架，上架池保持 77）。
   *   ② 「降低 1/5」按仓库既有 `decayFifths` 线性口径：80% → 64% → 48% → 32% → 16% → 移除
   *      （受击实际扣兵后 −1 份）。
   *   ③ 「每回合行动时使自身受到的所有伤害降低 80%」= **每回合行动时刷新回满额 80%**
   *      （含份数重置，见引擎改动）——推定，最可辩护解读。
   *   ④ 「使伤害来源的下一次攻击和策略攻击伤害下降 42%」= 对来源挂 `damage_boost`
   *      （`direction:'caused'`、`rate:-0.42`、`charges:1`）——下一次造成**任意伤害**即消耗（推定）。
   *   ⑤ 减伤段无「受属性影响」→ 80% 固定不缩放。
   * 引擎配套：**新增「衰减类状态同源重挂 = 刷新」**（`action.ts` `inflictStatus`）——
   *   旧实现同源重挂只替换 `rate`/`remaining`，残留 `fifths` 会把「每回合刷新回 80%」打回；
   *   现同源刷新（含同类型取较高胜者）遇 `decayFifths`/`decayEighths` 时一并重置份数与满额率。
   *   既有一次性施加的衰减类战法（疮痍累身 / 恃强淬锋 / 谋议宏图）不受影响。
   */
  duanshou_henu: {
    id: 'duanshou_henu',
    name: '断首何怒',
    type: 'passive',
    triggerRate: 1,
    timing: 'battle_start',
    range: 1,
    targetMode: 'self',
    tags: ['damage_boost', 'damage_reduce'],
    output: [],
    // ① 自身受到伤害后 60%：使伤害来源的下一次造成的攻击/策略伤害 −42%（受防御，成长未确认 → 基值）
    onHurt: {
      victim: 'self',
      rate: 0.6,
      applyTo: 'source',
      output: [
        { kind: 'inflict_status', status: { type: 'damage_boost', rate: -0.42, duration: 999, direction: 'caused', defenseScaled: true, growthRate: 0.25, charges: 1 } },
      ],
    },
    // ② 每回合行动时（出手前）刷新自身「受到所有伤害 −80%」；每受攻击/策略伤害后按 1/5 衰减（decayFifths 5）
    roundStartRepeat: {
      output: [
        { kind: 'inflict_status', target: 'self', status: { type: 'damage_reduce', rate: 0.8, duration: 999, decayFifths: 5 } },
      ],
    },
  },

  // ─── 批量39：武将 36（孙坚·汉弓）───

  /**
   * 勇挚刚毅（孙坚·汉弓 h805 主战法）：被动 S，距离 5，目标自己。
   * 满级：自身受到攻击伤害后，有 60.0% 几率对敌军单体发动一次攻击（伤害率 100.0%）；
   *   自身受到策略攻击伤害后，有 40.0% 几率对敌军群体发动一次攻击（伤害率 80.0%）；
   *   当自身兵力首次低于初始兵力的 90%、80%、70% 和 60% 时，造成的攻击伤害提升 5.0%（受攻击属性影响）、
   *   受到恢复效果提升 5.0%（受防御属性影响），此效果最多叠加 4 次。
   * 1 级：受击反伤 60% / 50%、40% / 40%；每档提升 2.5%（1 级同为 4 档）。
   * 官方：scripts/skill_extra.json id 200288（被动 S / 距离 5 / 目标自己 / 兵种弓；
   *   effect 标签 攻击伤害;攻击伤害提高;受到恢复效果提高）。
   *   来源 https://stzb.163.com/m/skilllist/200288.html
   *
   * 口径（策略 A，2026-09-20，逐条推定）：
   *   ① 「造成的攻击伤害提升 5.0%（受攻击属性影响）」= `damage_boost`
   *      （`direction:'caused'`、`damageType:'physical'`、`attackScaled:true`、`stack:true`）；
   *      官方未给成长系数 → `growthRate` 缺（缺省不缩放、用基值）。
   *   ② 「受到恢复效果提升 5.0%（受防御属性影响）」= **新状态 `heal_boost`**
   *      （`defenseScaled:true`、`stack:true`，`growthRate` 缺 → 基值）；
   *      加成在 `recoverTroops`（全引擎恢复唯一收口）统一结算，主动 heal / 休整 rest /
   *      持续急救 first_aid / 每回合恢复 recoverEachRound / 代打 healSource 全部受益。
   *   ③ 4 个兵力阈值「首次低于 90/80/70/60%」按**逐档各触发一次、共 4 层**（官方「首次低于」
   *      + 「最多叠加 4 次」最可辩护解读）→ 复用 `PassiveSkill.troopThresholdBuff`（已实现逐档去重）。
   *   ④ 「敌军群体」未写目标数 → 按 **2 目标**（`targetMode:'group'` + `groupCount:2`，仓库惯例）——**推定**。
   *   ⑤ ①② 两段「受属性影响」而官方未给成长系数 → 登记 `src/data/listing.ts` 的 `OFFLINE_MAIN_SKILLS`
   *      （武将下架，上架池保持 77，待 scripts/derive_growth_rate.mjs 反解）。
   */
  yongzhi_gangyi: {
    id: 'yongzhi_gangyi',
    name: '勇挚刚毅',
    type: 'passive',
    triggerRate: 1,
    timing: 'battle_start',
    range: 5,
    targetMode: 'self',
    tags: ['damage', 'damage_boost', 'heal'],
    output: [],
    // ① 受攻击伤害后 60% → 敌军单体一次攻击 100%（自带 targetMode 重选敌军单体）
    // ② 受策略攻击伤害后 40% → 敌军群体 2 目标一次攻击 80%（groupCount 2 为推定）
    onHurt: [
      { victim: 'self', rate: 0.6, damageKind: 'physical', applyTo: 'skill_targets', output: [{ kind: 'physical_damage', rate: 100, targetMode: 'random_single' }] },
      { victim: 'self', rate: 0.4, damageKind: 'strategy', applyTo: 'skill_targets', output: [{ kind: 'physical_damage', rate: 80, targetMode: 'group', groupCount: 2 }] },
    ],
    // ③ 兵力首次低于 90/80/70/60% 逐档触发：每档各 +5% 攻击伤害（受攻击，基值）+5% 受到恢复（受防御，基值）
    // 注：`troopThresholdBuff.thresholds` 为**百分数**（引擎按 `兵力/初始兵力×100` 比较，见 action.triggerTroopThresholdBuff；
    // 先例甚陷不惧 `[90,70,50,30]`），故此处写 [90,80,70,60] 而非小数。
    troopThresholdBuff: {
      thresholds: [90, 80, 70, 60],
      output: [
        { kind: 'inflict_status', target: 'self', status: { type: 'damage_boost', rate: 0.05, growthRate: 0.025, duration: 999, direction: 'caused', damageType: 'physical', attackScaled: true, stack: true } },
        { kind: 'inflict_status', target: 'self', status: { type: 'heal_boost', rate: 0.05, growthRate: 0.025, duration: 999, defenseScaled: true, stack: true } },
      ],
    },
  },
  /**
   * 奇门遁甲（XP左慈·群骑 h802 主战法）：主动 A，距离 5，目标自己，发动率 65%。
   * 满级 = 1 级（无等级数值差）：「使自身随机发动除自身外的敌我全体所有主动战法中的 1 个，跳过全部准备回合」。
   * 官方：scripts/skill_extra.json id 200279（主动 A / 距离 5 / 目标自己；`effect` 标签为空字符串，
   *   发动几率区间 30%-65%）。
   *   来源 https://stzb.163.com/m/skilllist/200279.html
   *
   * 口径（策略 A，2026-09-20，逐条推定）：
   *   ① 官方 `effect` 为空 → 本战法**无固有 effect 标签**，`tags: []`
   *      （被复制战法的效果不参与本战法的冲突判定）。
   *   ② 无「受属性影响」段、无数值缺口 → **上架**（不登记 OFFLINE_MAIN_SKILLS）。
   *   ③ 候选池 = 除自身外**敌我全体存活单位**的主动战法（`activeSkillIds`，同一战法去重；
   *      只收注册表里 `type === 'active'` 的，含准备型主动）。
   *   ④ 「跳过全部准备回合」= 直接执行被复制战法的 `output`（不进入准备、不掷其 `triggerRate`）；
   *      被复制战法各段自身的 `chance` / `chance_group` 照常判定。
   *   ⑤ 无候选（场上除左慈外没有任何主动战法）时本战法**空转**（不抛错、不发被复制战法的事件）。
   *   ⑥ 发动率官方区间 30%-65% → 仓库口径**取上界** = 0.65（已查证确认）。
   *
   * `output: []` + `copyRandomActive` 承载全部效果；官方「跳过全部准备回合」由直接执行 output 实现。
   */
  qimen_dunjia: {
    id: 'qimen_dunjia',
    name: '奇门遁甲',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.65,
    targetMode: 'self',
    tags: [],
    copyRandomActive: true,
    output: [],
  },
  /**
   * 定军绝战（SP夏侯渊·魏骑 h102002 主战法）：主动 B，距离 3，目标敌军单体，官方发动几率栏 120%。
   * 满级：对敌军单体发动一次攻击（伤害率 140.0%）；1 级：伤害率 70.0%。
   * 官方：scripts/skill_extra.json id 200705（主动 B / 距离 3 / 敌军单体 / 兵种骑；effect 标签 攻击伤害）。
   *   来源 https://stzb.163.com/m/skilllist/200705.html
   *
   * 口径（策略 A，2026-09-20，照仓库既有先例）：
   *   ① 官方发动几率栏 120%（>100%）→ 照**虎步关右（h435，同为官方 120%）**先例按 `triggerRate: 1.2` 实装；
   *      判定走 `moraleTriggerRate` 封顶 100%（实际必定发动），`skill_trigger` 事件仍带 baseRate 120。
   *   ② 「敌军单体」= `targetSide:'enemy'` + `targetMode:'random_single'`
   *      （率土「敌军单体」为距离内均匀随机，仓库口径）。
   *   ③ 无「受属性影响」段、无数值缺口 → **上架**（不登记 OFFLINE_MAIN_SKILLS，上架池 78 → 79）。
   *   ④ SP 卡 iconId 冲突按策略 A ⑤：沿用 web/data/portrait_map.json 口径（= 102002），不改画像数据。
   */
  dingjun_juezhan: {
    id: 'dingjun_juezhan',
    name: '定军绝战',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 1.2, // 官方发动几率栏 120%（>100%，同虎步关右先例；判定封顶 100% 必定发动）
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage'],
    output: [{ kind: 'physical_damage', rate: 140 }],
  },
  /**
   * 破阵强袭（SP徐庶·蜀骑 h534 主战法）：追击 A，官方有效距离栏「--」（追击战法不适用），官方发动几率栏 120%。
   * 满级：普通攻击后，对攻击目标再次发动策略攻击（伤害率 130.0%，受谋略属性影响），并有 50.0% 的几率
   *   使距离 3 以内随机敌军单体陷入暴走状态，持续 1 回合；此战法首次发动后，每次造成伤害时都使自身
   *   策略攻击的伤害提高 5.0%，可叠加 6 次。
   * 1 级：策略伤害 65.0% / 暴走 50.0% / 增伤 2.5%（同为可叠 6 次）。
   *   （注：`scripts/skill_extra.json` 的 `desc(level1)` 该处记 25%，与官方现页「1 级同为 50%」不一致 →
   *    生成的 skill_desc.json desc1 仍随本地官方快照写 25%；本战法按**满级值**实装，数值不受影响，待复核。）
   * 官方：scripts/skill_extra.json id 200785（追击 A / 距离 -- / 攻击目标 / 兵种骑；
   *   effect 标签 策略攻击伤害;策略攻击伤害提高;暴走）。来源 https://stzb.163.com/m/skilllist/200785.html
   *
   * 口径（策略 A，2026-09-20，照仓库既有先例；推定处已标注）：
   *   ① 官方有效距离「--」（追击战法不适用）→ 不适用普攻距离语义；但本战法需要「距离 3 以内随机敌军单体」
   *      选池 → 用**战法级 `range: 3`**（inflict_status 段只认 `skill.range`；追击主段目标仍是普攻目标，
   *      不受影响——`triggerPursuitSkill` 以 `[hitTarget]` 为战法整体目标）。
   *   ② 官方发动几率栏 120%（>100%）→ 照**虎步关右 / 定军绝战（83fc972）**先例按 `triggerRate: 1.2`；
   *      判定走 `moraleTriggerRate` 封顶 100%（实际必定发动），`skill_trigger` 事件仍带 baseRate 120。
   *   ③ 策略伤害 130%「受谋略属性影响」而官方未给成长系数 → `strategyScaled: true`、`growthRate` 缺
   *      （按基值不缩放）→ 登记 `src/data/listing.ts` 的 OFFLINE_MAIN_SKILLS → **武将下架**。
   *   ④ 暴走段：段级 `chance: 0.5` + `targetSide:'enemy'` + `targetMode:'random_single'`（距离 3 内随机
   *      敌军，`skill.range: 3` 生效）；`status:{type:'rampage', duration:1}` 按**行动中施加通用口径**
   *      （第 2 组：目标下一次行动期内生效，行动开始前递减）；**不加** `pendingNextAct`——那是
   *      「待下次行动才生效」的青丘媚祸口径。
   *   ⑤ 增伤段（本战法 output 的**最后一段**）：「此战法首次发动后，每次造成伤害时都使自身策略攻击的
   *      伤害提高 5.0%，可叠加 6 次」→ 每次追击发动即再施加一次 `damage_boost`
   *      （`direction:'caused'` + `damageType:'strategy'` + `stack:true` + `maxStacks:6` + `duration:999`），
   *      同源显式叠层累加 +5%、到 6 层停止（`maxStacks` 语义见 wende_jiaofang 先例）。段序保证
   *      **首次发动那一击不吃加成**（伤害段在前、增伤段在后），后续每次发动吃已累计层数——与官方
   *      「首次发动后…每次造成伤害时提高」一致（推定）。
   *      ⚠️ 引擎坑（已实测）：`maxStacks` 封顶读 `sameSource.stacks`，只写 `stack: true` 而不给 `stacks`
   *      时该层数计数不会被初始化/递增（每层都当第 1 层 → rate 无限累加、封顶失效：实测第 7 次发动
   *      rate = 0.35 > 0.30）→ 必须同时给 `stacks: 1`（文德椒房同款层数计数字段）才真正封顶 6 层。
   */
  pozhen_qiangxi: {
    id: 'pozhen_qiangxi',
    name: '破阵强袭',
    type: 'pursuit',
    range: 3, // 官方「--」（追击战法不适用）：追击主段不受影响，仅用于暴走段「距离 3 以内」选池
    triggerRate: 1.2, // 官方 120%（>100%，同虎步关右 / 定军绝战先例；判定封顶 100% 必定发动）
    tags: ['damage', 'rampage', 'damage_boost'],
    output: [
      // ① 追击主段：对普攻目标再次发动策略攻击 130%（受谋略属性影响，成长率官方未给 → 按基值不缩放）
      { kind: 'strategy_damage', rate: 130, growthRate: 1.1, strategyScaled: true },
      // ② 50% 使距离 3 以内随机敌军单体暴走 1 回合（战法级 range 生效）
      { kind: 'inflict_status', chance: 0.5, targetSide: 'enemy', targetMode: 'random_single', status: { type: 'rampage', duration: 1 } },
      // ③ 每次发动后自身策略伤害 +5%（同源显式叠层累加，满 6 层封顶；首次那一击在段②之前结算故不吃加成）
      { kind: 'inflict_status', target: 'self', status: { type: 'damage_boost', rate: 0.05, duration: 999, direction: 'caused', damageType: 'strategy', stack: true, stacks: 1, maxStacks: 6 } },
    ],
  },
  /**
   * 万军取首（XP黄忠·蜀弓 h810 主战法）：追击 S，官方有效距离栏「--」（追击战法不适用），发动率 40%。
   * 满级：普通攻击后，对攻击目标再次发动猛烈攻击（伤害率 160.0%），第四回合起，会额外对 5 距离内敌军
   *   单体发动一次攻击（伤害率 100.0%），同时有 50.0% 几率额外对敌方大营再发动一次猛烈攻击（伤害率 160.0%）。
   * 1 级：160% → 80% / 100% → 50% / 160% → 80%（三段同比例减半）。
   * 官方：scripts/skill_extra.json id 200292（追击 S / 距离 -- / 攻击目标 / 兵种弓步骑；
   *   effect 标签 攻击伤害）。来源 https://stzb.163.com/m/skilllist/200292.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 追击主段沿用**本战法整体目标 `[hitTarget]`**（普攻目标），不受距离约束——追击战法不适用普攻距离语义
   *      （官方有效距离栏「--」）。战法级 `range: 5` 与第二段段级 `range: 5` 一致（不改变主段选靶）。
   *   ② 「第四回合起，会额外对 5 距离内敌军单体发动一次攻击（100%）」→ **每次追击触发都追加**
   *      （段级 `startRound: 4` + `targetMode:'random_single'` + 段级 `range: 5`），**不是「每回合一次」**——
   *      官方未写「每回合」，句法属追击效果列举（**推定**）。
   *   ③ 「同时有 50.0% 几率额外对敌方大营再发动一次猛烈攻击（160%）」→ 独立段 `chance: 0.5` +
   *      `positions: ['大营']`（引擎件「伤害段站位定向」：直接锁定敌方大营站位的存活敌军，不按
   *      targetMode 重选）；**敌方大营已阵亡 → 池为空 → 该段空转**（主段 / 追加段照常结算）。
   *   ④ 三段均无「受属性影响」→ 不缩放、无数值缺口 → **上架**（不登记 OFFLINE_MAIN_SKILLS）。
   */
  wanjun_qushou: {
    id: 'wanjun_qushou',
    name: '万军取首',
    type: 'pursuit',
    range: 6, // 官方「--」：追击主段不受约束；与第二段段级 range 5 一致
    triggerRate: 0.4, // 官方 40%
    tags: ['damage'],
    output: [
      // ① 追击主段：对普攻目标再次发动猛烈攻击 160%
      { kind: 'physical_damage', rate: 160 },
      // ② 第 4 回合起每次触发追加：5 距离内随机敌军单体 100%（段级 range 5）
      { kind: 'physical_damage', rate: 100, startRound: 4, targetMode: 'random_single', range: 5 },
      // ③ 50% 额外对敌方大营再发动一次猛烈攻击 160%（站位定向；大营阵亡则空转）
      { kind: 'physical_damage', rate: 160, chance: 0.5, positions: ['大营'] },
    ],
  },
  /**
   * 兵行巧变（张郃·群骑 h593 主战法）：主动 A（1 回合准备），距离 4，发动率 40%。
   * 满级（官方原文为**两版拼接**——仓库 dedupe 口径取**前半 v1**，见 scripts/gen_skill_data.mjs dedupeDesc）：
   *   1 回合准备，对敌军群体 2 目标发动一次攻击（伤害率 260.0%），使其攻击、防御、谋略属性下降 40.0
   *   （受攻击属性影响），同时我军群体攻击、防御、谋略属性提升 40.0，持续 2 回合；
   *   或对敌军全体 3 目标发动一次攻击（伤害率 200.0%），并使其攻击、防御、谋略属性下降 80.0
   *   （受攻击属性影响），持续 2 回合。
   *   （v2 差异：缺「我军群体属性提升」句、结尾写「3 回合」——**不采用**；社区来源均支持 2 回合。）
   * 1 级：攻击 130.0% / 属性 −20 与 +20；分支 B 攻击 100.0% / 属性 −40。
   * 官方：scripts/skill_extra.json id 200849（主动 / 距离 4 / 敌军群体（有效距离内 2-3 个目标）/ 兵种骑；
   *   effect 标签 攻击伤害;攻击属性降低;防御属性降低;谋略属性降低;攻击属性提高;防御属性提高;谋略属性提高）。
   *   来源 https://stzb.163.com/m/skilllist/200849.html
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 官方两版拼接 → 取**前半 v1**（策略 A ②；`desc` 与 `desc(level1)` 两处均含拼接，取前半）。
   *   ② 分支 A / 分支 B 之间的「或」官方未说明判定方式 → **50/50 随机**（复用既有 `random_pick`
   *      count:1 + 两组 options；同「三军夺帅 或=50/50 随机」同类推定）——**推定**。
   *   ③ 属性下降段「受攻击属性影响」官方未给成长系数 → `attackScaled: true` + `growthRate` 缺
   *      （按基值不缩放）→ 登记 `src/data/listing.ts` 的 `OFFLINE_MAIN_SKILLS` → **武将下架**
   *      （上架池保持 80，待 scripts/derive_growth_rate.mjs 反解）。
   *   ④ 「我军群体」属性提升 = 我军全体（`targetSide:'ally'` + `targetMode:'all'`）；40 点未标受属性影响
   *      → 固定值不缩放。
   *   ⑤ 减益段用 `sameTargetsAsLastDamage: true`（打在攻击段同一批命中目标上，不重选池——二夫之勇先例）；
   *      多条属性用 `status: CreateStatus[]` + `applyAll: true`（黄天余音四维先例）。
   *   ⑥ 持续 2 回合 = `duration: 2`（2026-09-20 口径：duration = 官方字面回合数）。
   * 引擎配套：**零引擎改动**（`random_pick` + 段级 targetMode/groupCount + `sameTargetsAsLastDamage`
   *   + status 数组 `applyAll` 均已存在）。
   * 注：外层 `targetMode:'all'` / `targetSide:'enemy'` 仅占位（不消耗 RNG；实际目标与目标数由内层
   *   random_pick 各分支的段级 targetMode / targetSide 重选——铁戟金戈同款写法）。
   */
  bingxing_qiaobian: {
    id: 'bingxing_qiaobian',
    name: '兵行巧变',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.4,
    // 外层仅占位（不消耗 RNG）；实际 2/3 目标与敌我属性段由内层 random_pick 分支重选
    targetMode: 'all',
    targetSide: 'enemy',
    tags: [
      'damage',
      'debuff_attack',
      'debuff_defense',
      'debuff_strategy',
      'attack_buff',
      'defense_buff',
      'strategy_buff',
    ],
    output: [
      {
        kind: 'random_pick',
        count: 1,
        options: [
          // 分支 A：敌军群体 2 目标
          [
            { kind: 'physical_damage', rate: 260, targetMode: 'group', groupCount: 2 },
            {
              kind: 'inflict_status',
              targetSide: 'enemy',
              sameTargetsAsLastDamage: true,
              applyAll: true,
              status: [
                { type: 'attack_buff', amount: -40, growthRate: 0.125, duration: 2, attackScaled: true },
                { type: 'defense_buff', amount: -40, growthRate: 0.125, duration: 2, attackScaled: true },
                { type: 'strategy_buff', amount: -40, growthRate: 0.125, duration: 2, attackScaled: true },
              ],
            },
            {
              kind: 'inflict_status',
              targetSide: 'ally',
              targetMode: 'all',
              applyAll: true,
              status: [
                { type: 'attack_buff', amount: 40, duration: 2 },
                { type: 'defense_buff', amount: 40, duration: 2 },
                { type: 'strategy_buff', amount: 40, duration: 2 },
              ],
            },
          ],
          // 分支 B：敌军全体 3 目标
          [
            { kind: 'physical_damage', rate: 200, targetMode: 'all' },
            {
              kind: 'inflict_status',
              targetSide: 'enemy',
              sameTargetsAsLastDamage: true,
              applyAll: true,
              status: [
                { type: 'attack_buff', amount: -80, growthRate: 0.25, duration: 2, attackScaled: true },
                { type: 'defense_buff', amount: -80, growthRate: 0.25, duration: 2, attackScaled: true },
                { type: 'strategy_buff', amount: -80, growthRate: 0.25, duration: 2, attackScaled: true },
              ],
            },
          ],
        ],
      },
    ],
  },
  /**
   * 竭忠尽智（张昭·吴弓 h648 主战法）：主动 B，距离 2，发动率 45%，目标我军群体（有效距离内 2-3 个目标）。
   * 满级：以自身与友军攻击属性最低的武将下一次行动时进入怯战状态为代价，使我军群体受到的攻击伤害
   *   降低 20.0%（受谋略属性影响），该效果可以叠加 1 次，持续 2 回合；并使我军群体下 2 次造成的
   *   策略伤害提高 30.0%（受谋略属性影响）。
   * 1 级：减伤 10.0% / 增伤 15.0%（同为可叠加 1 次 / 下 2 次）。
   * 官方：scripts/skill_extra.json id 200928（主动 / 距离 2 / 我军群体（有效距离内 2-3 个目标）/ 兵种弓；
   *   effect 标签 怯战(预备);受到攻击伤害降低;策略攻击伤害提高）。
   *   来源 https://stzb.163.com/m/skilllist/200928.html
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 「自身与友军攻击属性最低的武将」= **自身 + 友军全体**里攻击最低者（可能选中张昭自己）→
   *      `inflict_status.targetPick:'lowest_attack_ally'`（举抑臧否既有 targetPick 先例；**推定**）。
   *   ② 「该效果可以叠加 1 次」= 最多 **2 层**（20% → 40%）——最可辩护的字面解读（**推定**）。
   *   ③ 「下 2 次造成的策略伤害提高 30%」的 2 次按**每个目标各自 2 次**（`charges: 2`）——**推定**。
   *   ④ 「持续 2 回合」作用于减伤段 → `duration: 2`；策略增伤段按次数计（`duration: 999` + `charges: 2`）。
   *   ⑤ 「我军群体（有效距离内 2-3 个目标）」= `targetMode:'group'` + `groupCount: [2,3]`
   *      （select_type=34：2 目标 2/3、3 目标 1/3，权重表见 `src/engine/target.ts` 的 `GROUP_COUNT_WEIGHTS`）。
   *   ⑥ 减伤 20% / 增伤 30% 均「受谋略属性影响」而官方未给成长系数 → `strategyScaled: true` + `growthRate` 缺
   *      （按基值不缩放）→ 登记 `src/data/listing.ts` 的 `OFFLINE_MAIN_SKILLS` → **武将下架**（上架池保持 80）。
   *   ⑦ 「怯战(预备)」= 官方 effect 标签即为**预备型** → 用 `pendingNextAct`（引擎件②）。
   * 引擎配套（本次两件，见 action.ts）：
   *   - ① `damage_reduce.maxStacks`：同战法同过滤维叠层上限（「叠加 1 次」= 2 层，达到后不再加 rate）；
   *   - ② `cowardice.pendingNextAct`：下一次行动时才生效的怯战（避免当次行动即被封普攻）。
   */
  jiezhong_jinzhi: {
    id: 'jiezhong_jinzhi',
    name: '竭忠尽智',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.45,
    targetMode: 'group',
    groupCount: [2, 3],
    targetSide: 'ally',
    tags: ['damage_reduce', 'damage_boost', 'cowardice'],
    output: [
      // 代价：自身+友军攻击最低者 下一次行动时进入怯战（pendingNextAct）
      { kind: 'inflict_status', targetSide: 'ally', targetPick: 'lowest_attack_ally', status: { type: 'cowardice', duration: 1, pendingNextAct: true } },
      // 我军全体受到攻击伤害 −30%（受谋略）可叠 1 次（2 层），持续 2 回合
      { kind: 'inflict_status', targetSide: 'ally', targetMode: 'all', status: { type: 'damage_reduce', rate: 0.3, growthRate: 0.1, duration: 2, damageType: 'physical', strategyScaled: true, stack: true, maxStacks: 2 } },
      // 我军全体下 2 次造成策略伤害 +30%（受谋略）
      { kind: 'inflict_status', targetSide: 'ally', targetMode: 'all', status: { type: 'damage_boost', rate: 0.3, growthRate: 0.225, duration: 999, direction: 'caused', damageType: 'strategy', charges: 2, strategyScaled: true } },
    ],
  },
  /**
   * 银龙孤胆（SP赵云·蜀步 h102001/sp_zhaoyun 主战法）：主动 A（1 回合准备），距离 5，发动率 40%。
   * 满级：1 回合准备，对随机敌军单体发动 7 次攻击（首次伤害率 80.0%），每次目标独立判定，
   *   每次伤害率都递增 7%。
   * 1 级：首次伤害率 40.0%（递增仍写 7%，官方未给递增公式）。
   * 官方：scripts/skill_extra.json id 200704（主动 / 距离 5 / 敌军单体 / 兵种步；
   *   effect 标签 攻击伤害）。
   *   来源 https://stzb.163.com/m/skilllist/200704.html
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 「每次伤害率都递增 7%」= 每次 **+7 个百分点**（80 / 87 / 94 / 101 / 108 / 115 / 122）；
   *      1 级 40% 与之差半 → 支持绝对递增而非乘算（**推定**，官方未给递增公式）。
   *   ② 「对随机敌军单体…每次目标独立判定」= `repeats: 7` + `targetMode:'random_single'`
   *      （既有 repeats 语义：每次独立重选目标）。
   *   ③ 无「受属性影响」段、无数值缺口 → **上架**（不登记 OFFLINE_MAIN_SKILLS）。
   *   ④ 兵种按官方口径 = 步（官方 skill soldierType / _official_hero hero_type=2 / 社区三路均步；
   *      web/data/heroes.json 旧值 cavalry 为本地旧数据）→ 数据源头 scripts/build_heroes_seed.mjs 同步 infantry。
   *   ⑤ 小头像 sp_zhaoyun_s.jpg 缺失（官方 card_small 404）→ 本次不做（登记待补）。
   * 引擎配套：`physical_damage.ratePerRepeat`（逐次递增伤害率，百分点；第 i 次 = rate + i×ratePerRepeat）。
   */
  yinlong_gudan: {
    id: 'yinlong_gudan',
    name: '银龙孤胆',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.4,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage'],
    output: [
      { kind: 'physical_damage', rate: 80, repeats: 7, targetMode: 'random_single', ratePerRepeat: 7 },
    ],
  },
  /**
   * 明其虚实（诸葛亮·蜀弓 h496 主战法）：指挥 S（一类指挥 prep），距离 5，发动率 --（指挥固定生效）。
   * 满级：战斗中，使敌军全体的谋略降低 6.0%，此效果每回合叠加一次；并在前 2 回合，
   *   使敌军群体陷入犹豫状态，无法发动主动战法。
   * 1 级：谋略降低 3.0%（叠层与犹豫窗口同）。
   * 官方：scripts/skill_extra.json id 200737（指挥 / 距离 5 / 敌军群体（有效距离内 2 个目标）/ 兵种弓；
   *   effect 标签 犹豫(预备);谋略属性降低）。
   *   来源 https://stzb.163.com/m/skilllist/200737.html
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 满级原文为两版拼接（前段「前 2 回合」/ 后段「前 3 回合」）→ 取**前半**（前 2 回合，
   *      与仓库既有 dedupe 口径及 web/data/heroes.json 一致）。
   *   ② 谋略降低 6% = **百分比**（`strategy_buff` + `amount:-6` + `percent:true`）→ 按目标当前生效谋略结算
   *      （魏武之世 −15% 先例；百分比按 1% 粒度八舍九入）。
   *   ③ 「每回合叠加一次」官方未给上限 → 用**同源显式叠层**（`stack: true`）逐回合累加（−6% → −12% → …，
   *      **推定：官方未给叠加上限**）。
   *   ④ 「前 2 回合犹豫」→ `initialOutput`（一类指挥准备阶段一次性，不参与 roundRepeat）施加 hesitation，
   *      `duration: 2`（准备阶段施加 → 回合末 tickStatuses 递减 → 覆盖第 1~2 回合）。
   *   ⑤ 目标拆分：谋略降低打**敌军全体**（战法 `targetMode:'all'` + `targetSide:'enemy'` → 准备阶段锁定全体 3 人）；
   *      犹豫段打**敌军群体 2 目标**——段级 `targetSide:'enemy'` + `targetMode:'group'` + `groupCount:2`
   *      （注：`inflict_status` 的段级 `targetMode` 仅在同时给 `targetSide` 时才重选池，
   *      否则沿用战法整体目标；见 action.ts executeSkillOutputs。group 缺省 2 目标，此处显式写出）。
   *   ⑥ 无「受属性影响」段、无数值缺口 → **上架**（不登记 OFFLINE_MAIN_SKILLS）。
   * 引擎配套：**零引擎改动**——复用 initialOutput（其疾如风）、roundRepeat 预备负面（战必断金）、
   *   percent 属性增减（魏武之世）、CreateStatus.stack 显式叠层（疮痍累身等）。
   */
  mingqi_xushi: {
    id: 'mingqi_xushi',
    name: '明其虚实',
    type: 'command',
    phase: 'prep', // 一类指挥：「战斗中…每回合叠加」→ 战斗开始后生效
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'enemy',
    tags: ['strategy_buff', 'hesitation'],
    // 前 2 回合：敌军群体（有效距离内 2 目标）陷入犹豫（准备阶段一次性施加，回合末递减）
    initialOutput: [
      // 段级 targetSide/targetMode 使犹豫只打「重选的敌军群体 2 目标」，不沿用战法整体的敌军全体 3 目标
      { kind: 'inflict_status', targetSide: 'enemy', targetMode: 'group', groupCount: 2, status: { type: 'hesitation', duration: 2 } },
    ],
    // 每回合叠加一次：目标行动时按 rate 判定并结算 output（落在**行动者本人**上，每个敌军每回合各叠 1 次）
    roundRepeat: { startRound: 1, endRound: 8, rate: 1 },
    output: [
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -6, percent: true, duration: 999, stack: true } },
    ],
  },

  /**
   * 守静却敌（XP蒋琬·蜀步 h800 主战法）：指挥 A（一类指挥 prep），距离 5，目标我军全体，发动率 --。
   * 满级「使我军全体受到的恢复效果提升 10.0%（受谋略属性影响）；在第六回合、第八回合开始时，使我军全体
   *   对随机敌军单体造成一次策略伤害（伤害率 100.0%，受谋略属性影响），每当我军武将受到一次恢复效果，
   *   使受到恢复的武将造成【守静却敌】的策略伤害时，伤害提升 10.0%（受谋略属性影响），至多叠加 15 次」；
   * 1 级：恢复提升 5.0% / 策略伤害 50.0% / 每层提升 5.0%（层数上限同为 15 次）。
   * 官方：scripts/skill_extra.json id 200277（指挥 / 距离 5 / 我军全体；effect 标签 受到恢复效果提高;
   *   策略攻击伤害提高;策略攻击伤害）。来源 https://stzb.163.com/m/skilllist/200277.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 一类指挥：「使我军全体受到的恢复效果提升 10%」= 准备阶段一次性挂 `heal_boost`（duration 999 整场）；
   *   ② 「第六回合、第八回合开始时」→ `delayedOutputs[{atRound:6},{atRound:8}]`（匠心不竭先例）；
   *   ③ 「使我军全体对随机敌军单体造成一次策略伤害」= **每名我军武将各自出手一次**（推定：与末句
   *      「使受到恢复的武将造成【守静却敌】的策略伤害时」对齐——每名武将各自持有层数、各自结算），
   *      走新引擎件 `strategy_damage.attacker:'recipient'`（每名友军按自身属性/增减伤、目标逐人独立重选）；
   *   ④ 「每当我军武将受到一次恢复效果」= **任意恢复来源**（主动奶 / 休整 / 持续急救 / 代打恢复，推定），
   *      由既有 `onHeal` 钩子在 `recoverTroops` 收口判定，新引擎件 `applyTo:'victim'` 使状态只落在
   *      **被恢复的那名武将**身上；层数 = 同源 `damage_boost` 叠加（stacks/maxStacks 15）；
   *   ⑤ 「造成【守静却敌】的策略伤害时」= 只提升本战法自己的伤害 → 新引擎件 `damage_boost.skillIds`；
   *   ⑥ 三处「受谋略属性影响」的成长系数官方未给 → 一律**基值不缩放**（strategyScaled 在、growthRate 不写）
   *      → 登记 `OFFLINE_MAIN_SKILLS`（蒋琬下架，待反解成长率）；
   *   ⑦ 一类指挥效果施法者阵亡后仍生效 → `retainAfterDeath: true`（延迟伤害与受恢复叠层都保留，推定）。
   */
  shoujing_quedi: {
    id: 'shoujing_quedi',
    name: '守静却敌',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    // 一类指挥：施法者阵亡后恢复提升与延迟伤害仍生效（延迟清算 / 受恢复叠层都由该标记放行）
    retainAfterDeath: true,
    tags: ['heal', 'damage_boost', 'damage'],
    // ① 我军全体「受到恢复效果提升 10%」（受谋略，成长率未确认 → 基值），整场常驻
    initialOutput: [
      { kind: 'inflict_status', status: { type: 'heal_boost', rate: 0.15, growthRate: 0.05, duration: 999, strategyScaled: true } },
    ],
    // ② 每当我军武将受到一次恢复效果 → 对被恢复者叠 1 层「造成本战法策略伤害 +10%」（受谋略，上限 15 层）
    onHeal: {
      victim: 'ally',
      applyTo: 'victim',
      output: [
        {
          kind: 'inflict_status',
          status: {
            type: 'damage_boost',
            rate: 0.1,
            duration: 999,
            direction: 'caused',
            damageType: 'strategy',
            skillIds: ['shoujing_quedi'],
            stacks: 1,
            maxStacks: 15,
            strategyScaled: true,
            // 包内 20027702/20027703（机制 125，value_add_max 15 = 上限 15 层）：const 6 + intel 10 ⇒ 10%、成长 10/200 = 0.05
            growthRate: 0.05,
          },
        },
      ],
    },
    // ③ 第二、四、六、八回合开始时：我军全体各自对随机敌军单体造成一次策略伤害（150%，受谋略）
    delayedOutputs: [
      {
        atRound: 2,
        output: [
          { kind: 'strategy_damage', rate: 150, growthRate: 0.7, strategyScaled: true, attacker: 'recipient', targetMode: 'random_single' },
        ],
      },
      {
        atRound: 4,
        output: [
          { kind: 'strategy_damage', rate: 150, growthRate: 0.7, strategyScaled: true, attacker: 'recipient', targetMode: 'random_single' },
        ],
      },
      {
        atRound: 6,
        output: [
          { kind: 'strategy_damage', rate: 150, growthRate: 0.7, strategyScaled: true, attacker: 'recipient', targetMode: 'random_single' },
        ],
      },
      {
        atRound: 8,
        output: [
          { kind: 'strategy_damage', rate: 150, growthRate: 0.7, strategyScaled: true, attacker: 'recipient', targetMode: 'random_single' },
        ],
      },
    ],
    output: [],
  },

  /**
   * 持刀从武（XP周仓·蜀步 h691 主战法）：被动 A（`round_start`：自身每回合行动时），距离 5，敌军单体。
   * 满级「自身每回合行动时，每次有 75.0% 概率对友军大营上次行动阶段造成伤害的目标发动一次攻击
   *   （伤害率 100.0%），重复三次，每次目标独立判定。当该攻击目标处于控制状态时，对同一目标的
   *   伤害率每次递增 20.0%」；1 级：伤害率 50.0%（概率 75% 与递增 20% 同值）。
   * 官方：scripts/skill_extra.json id 200965（被动 / 距离 5 / 敌军单体 / 兵种步；effect 攻击伤害）。
   *   来源 https://stzb.163.com/m/skilllist/200965.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 新引擎件 `PassiveSkill.lastActStrike`：attempts 3 × chance 75%（逐次独立判定、士气修正）
   *      + rate 100（攻击伤害，按自身攻击属性结算）+ ratePerRepeatOnControl 20；
   *   ② 「友军大营上次行动阶段造成伤害的目标」= 新引擎件 `ctx.lastActDamageTargets` 记忆：
   *      `actUnit` 期间记账、`endUnitAct` 落账，只记**该单位本人在其行动阶段内**实际扣兵的伤害
   *      （DoT 跳伤 / 反击 / 指挥延迟等不计入）；取记忆池中仍存活的敌军。
   *      池为空（大营本局尚未造成伤害 / 目标已阵亡）时整段空转——官方未写兜底，**推定**；
   *   ③ 「每次目标独立判定」= 每次判定成功后从记忆池独立随机抽 1 人；
   *   ④ 「当该攻击目标处于控制状态时，对同一目标的伤害率每次递增 20.0%」= 本次行动内对该**同一目标**
   *      已打出的次数 × 20（首次 100% / 第 2 次 120% / 第 3 次 140%；目标不在控制状态则不递增）；
   *      计数**不跨回合、不跨行动**（每次行动重新起算），**推定**；
   *   ⑤ 控制状态 = 混乱 / 暴走 / 怯战 / 犹豫（引擎 `CONTROL_STATUS_TYPES`，按当前生效状态实时判定）；
   *   ⑥ 无「受属性影响」段、无数值缺口 → **上架**（不登记 OFFLINE_MAIN_SKILLS）。
   */
  chidao_congwu: {
    id: 'chidao_congwu',
    name: '持刀从武',
    type: 'passive',
    timing: 'round_start',
    range: 5,
    triggerRate: 1,
    // 官方目标行为「敌军单体」，但本战法全部攻击由 lastActStrike 钩子按记忆池自行选靶
    // （PassiveSkill.targetMode 类型仅 'self' | 'all'；同西陵克晋以 'self' 占位，通用 output 路径不走）
    targetMode: 'self',
    tags: ['damage'],
    output: [],
    lastActStrike: { attempts: 3, chance: 0.75, rate: 100, ratePerRepeatOnControl: 20 },
  },

  /**
   * 计谕废立（李儒·群弓 h604 主战法）：主动 A（无准备），距离 5，发动率 30%，目标随机敌军单体。
   * 满级「对敌方单体发动 2 次策略攻击（伤害率 140.0%，受谋略属性影响），并使其分别陷入恐慌和燃烧
   *   状态（伤害率 156.0%，受谋略属性影响），持续 2 回合，2 次目标独立判定」；
   * 1 级：策略攻击 70.0% / 恐慌燃烧 78.0%。
   * 官方：scripts/skill_extra.json id 200857（主动 / 距离 5 / 敌军单体 / 兵种弓；effect 策略攻击伤害;
   *   恐慌;燃烧）。来源 https://stzb.163.com/m/skilllist/200857.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注；**零引擎改动**，全部复用既有件）：
   *   ① 「2 次策略攻击…2 次目标独立判定」= **两个独立伤害段**，各自 `targetMode:'random_single'`
   *      重选敌军单体（同一战法内两段各自 roll 目标，可命中同一人，推定）；
   *   ② 「并使其分别陷入恐慌和燃烧」= 每次攻击的**命中目标**各获得恐慌 + 燃烧（两种状态同挂，
   *      「分别」为列举口径，推定）；落点走既有 `inflict_status.sameTargetsAsLastDamage`
   *      （上一段伤害的命中目标，三军夺帅 / 地公将军先例）——因此状态段紧跟各自的伤害段；
   *   ③ 「伤害率 156%」= **每次跳伤率**（与密谋定蜀 恐慌 143%、火势风威 燃烧等既有 DoT 口径一致，
   *      非「2 回合合计率」，推定）；持续 2 回合 → DoT 在目标后两次行动时各跳 1 次；
   *   ④ 策略攻击与 DoT 两处「受谋略属性影响」的成长系数官方未给 → 一律**基值不缩放**
   *      （strategyScaled 在、DoT growthRate 0）→ 登记 OFFLINE_MAIN_SKILLS（李儒下架）。
   */
  jiyu_fuili: {
    id: 'jiyu_fuili',
    name: '计谕废立',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.3,
    targetMode: 'random_single',
    tags: ['damage', 'panic', 'burning'],
    output: [
      // ① 第 1 次策略攻击（140%，受谋略）→ 其命中目标获得恐慌 + 燃烧（156%/跳，2 回合）
      { kind: 'strategy_damage', rate: 140, growthRate: 1.3, strategyScaled: true, targetMode: 'random_single' },
      { kind: 'inflict_status', sameTargetsAsLastDamage: true, status: { type: 'panic', duration: 2, rate: 156, growthRate: 1.45 } },
      { kind: 'inflict_status', sameTargetsAsLastDamage: true, status: { type: 'burning', duration: 2, rate: 156, growthRate: 0 } },
      // ② 第 2 次策略攻击（独立重选目标）→ 同样恐慌 + 燃烧
      { kind: 'strategy_damage', rate: 140, strategyScaled: true, growthRate: 1.3, targetMode: 'random_single' },
      { kind: 'inflict_status', sameTargetsAsLastDamage: true, status: { type: 'panic', duration: 2, rate: 156, growthRate: 0 } },
      { kind: 'inflict_status', sameTargetsAsLastDamage: true, status: { type: 'burning', duration: 2, rate: 156, growthRate: 0 } },
    ],
  },

  /**
   * 中宫追玺（步皇后·吴步 h497 主战法）：指挥 C（一类指挥 prep），距离 2，我军全体，发动率 --。
   * 满级「战斗开始后，使我军全体受到的所有伤害降低 60.0%，每当受到攻击或策略攻击的伤害后，
   *   其对此类型伤害的减伤效果将降低 1/5」；1 级：减伤 30.0%（衰减同为 1/5）。
   * 官方：scripts/skill_extra.json id 200738（指挥 / 距离 2 / 我军群体（有效距离内 3 个目标）；
   *   effect 受到攻击伤害降低;受到策略攻击伤害降低；zfQuality=C）。
   *   来源 https://stzb.163.com/m/skilllist/200738.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注；**零引擎改动**）：
   *   ① 目标口径：官方「目标」栏写「我军群体（有效距离内 3 个目标）」而描述写「我军全体」——
   *      策略 A ③（冲突以描述为准）→ 战法整体 `targetMode:'all' + targetSide:'ally'`（三人队即全体）；
   *   ② 「减少 60%」无「受…属性影响」标注 → 固定值，**无成长率缺口 → 上架**；
   *   ③ 「攻击 / 策略攻击」两类型各自独立衰减 → 两条 `damage_reduce` 轨（`damageType:'physical'` /
   *      `'strategy'`），同源同过滤维判定，互不干扰（疮痍累身双轨先例）；
   *   ④ 「减伤效果降低 1/5」= 既有 `decayFifths: 5` 口径：每次**匹配类型**受击且实际扣兵后 −1 份，
   *      `rate = baseRate × 剩余份数 / 5`（**按初始值线性**递减 60→48→36→24→12→0，与疮痍累身 /
   *      恃强淬锋同口径；官方未写基准，此为按仓库先例的推定）；
   *   ⑤ duration 999 = 持续至战斗结束（减伤轨只在受击时衰减）。
   */
  zhonggong_zhuixi: {
    id: 'zhonggong_zhuixi',
    name: '中宫追玺',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage_reduce'],
    output: [
      // ③ 物理伤害减伤轨（60%，受击 −1/5）
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.6, duration: 999, damageType: 'physical', decayFifths: 5 } },
      // ③ 策略伤害减伤轨（60%，受击 −1/5）
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.6, duration: 999, damageType: 'strategy', decayFifths: 5 } },
    ],
  },

  /**
   * 抚民励德（XP刘表·汉弓 h675 主战法）：指挥 S（二类指挥：第 2/4/6 回合自身行动时判定），
   * 距离 3，我军全体，发动率 --。
   * 满级「第 2、4、6 回合自身行动时，使我军全体谋略、防御属性提升 80.0，并且受到的所有伤害减少
   *   20.0%（受谋略属性影响），持续 2 回合。武将每次造成伤害时，自身该效果降低 1/4。
   *   每次施加可刷新由抚民励德带来的属性与减伤效果」；1 级：属性 +40.0 / 减伤 10.0%。
   * 官方：scripts/skill_extra.json id 200952（指挥 / 距离 3 / 我军全体 / 兵种弓；effect 防御属性提高;
   *   谋略属性提高;受到攻击伤害降低;受到策略攻击伤害降低）。来源 https://stzb.163.com/m/skilllist/200952.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 「第 2、4、6 回合自身行动时」→ 二类指挥 `roundTrigger:'on_act'` + 新引擎件 `actRounds:[2,4,6]`
   *      （只在列出的回合判定）；
   *   ② 减伤段口径：官方 desc 写「受到的所有伤害减少 20.0%」而 effect 标签拆攻/策两段 →
   *      按 **desc 全伤害单段**实现（`damage_reduce` 不限 `damageType`；标签视为分类展示，推定）；
   *   ③ 属性点数段（谋略/防御 +80）官方未标「受…属性影响」→ 固定点数、不缩放；
   *   ④ 「每次造成伤害时自身该效果降低 1/4」→ 新引擎件 `decayOnDeal: 4`：携带者**每次造成伤害**
   *      （实际扣兵 > 0）后，其自身该三件套（谋略/防御/减伤）各 −1 份，
   *      amount/rate = 满额 × 剩余份数 / 4（80→60→40→20→0；60%/45%/30%/15%/0）；
   *      按**每次伤害事件**计 1 份（多目标战法逐目标各计 1 次）——与既有受击衰减 decayFifths 对称，推定；
   *   ⑤ 「每次施加可刷新」→ 同源重挂走默认刷新（数值替换 + remaining 取 max），并由
   *      `refreshDecayCounters` 把份数重置回 4/4（衰减类状态刷新重置口径，断首何怒先例）；
   *   ⑥ 减伤段「受谋略属性影响」成长系数官方未给 → 基值不缩放（strategyScaled 在、不写 growthRate）
   *      → 登记 OFFLINE_MAIN_SKILLS（刘表下架）。
   */
  fumin_lide: {
    id: 'fumin_lide',
    name: '抚民励德',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    // ① 只在第 2、4、6 回合自身行动时判定
    actRounds: [2, 4, 6],
    range: 3,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['strategy_buff', 'defense_buff', 'damage_reduce'],
    output: [
      // 我军全体：谋略 +80 / 防御 +80（固定点数）——每次造成伤害各 −1/4 份
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: 80, duration: 2, decayOnDeal: 4 } },
      { kind: 'inflict_status', status: { type: 'defense_buff', amount: 80, duration: 2, decayOnDeal: 4 } },
      // 受到的所有伤害减少 20%（受谋略，成长率未确认 → 基值）——每次造成伤害 −1/4 份
      { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.2, growthRate: 0.1, duration: 2, strategyScaled: true, decayOnDeal: 4 } },
    ],
  },

  /**
   * 疲兵沮意（XP陆逊·吴弓 h791 主战法）：指挥 S（一类指挥 prep），距离 5，我军群体（三选二），
   * 发动率 --。
   * 满级「每回合开始时，为我军群体叠加 2 层避锐效果，在其受到伤害前，消耗 1 层避锐效果令该次伤害
   *   降低 10.0%（受谋略属性影响），避锐效果生效后有 50% 几率令敌军单体陷入燃烧状态（伤害率 150.0%，
   *   受谋略属性影响），持续 1 回合，并使其后续受到疲兵沮意的燃烧伤害伤害率提升 80.0%，可叠加至战斗结束」；
   * 1 级：避锐 5.0% / 燃烧 75.0% / 递增 40.0%（每回合仍 +2 层、50% 相同）。
   * 官方：scripts/skill_extra.json id 200264（指挥 / 距离 5 / 我军群体 / 兵种弓；effect 受到攻击伤害降低;
   *   受到策略攻击伤害降低;燃烧）。来源 https://stzb.163.com/m/skilllist/200264.html
   *
   * 口径（用户 2026-10-14 确认）：
   *   ① 我军群体 = 三选二（`groupCount: 2`，距离内均匀抽，含自身不强制自己）；
   *   ② 每回合开始叠加 2 层避锐（`roundStartRepeat`，无概率，不吃士气）；避锐 10% 成长 0.1；
   *   ③ 士气只乘避锐生效后的 50%（`avoidOnConsume.chance`）；燃烧 150% 成长 1.5，递增 80% 固定。
   */
  pibing_juyi: {
    id: 'pibing_juyi',
    name: '疲兵沮意',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    tags: ['damage_reduce', 'burning'],
    // 每回合开始：为我军群体叠加 2 层避锐（每层 −10%，成长 0.1；本段无概率，不吃士气）
    // 2026-10-16 修正：层数**刷新为 2**（maxStacks 2，不跨回合累加）—— 客户端机制表里避锐是
    // 「每回合给 2 层 + 受击消耗 1 层」的消耗式层数，累加会让减伤变成常驻；
    // 减伤分攻击/策略两档（客户端是两个独立机制位：受攻击伤害降低 / 受策略攻击伤害降低）
    roundStartRepeat: {
      output: [
        {
          kind: 'inflict_status',
          status: {
            type: 'avoid_charge',
            stacks: 2,
            maxStacks: 2,
            perStackRate: 0.1,
            perStackRateStrategy: 0.1,
            growthRate: 0.1,
            duration: 999,
            strategyScaled: true,
          },
        },
      ],
    },
    // ③ 避锐生效（消耗 1 层）后 50%：随机敌军单体燃烧 150% + 该目标后续受到本战法燃烧伤害 +80%（可叠加）
    avoidOnConsume: {
      chance: 0.5,
      output: [
        { kind: 'inflict_status', status: { type: 'burning', duration: 1, rate: 150, growthRate: 1.5 } },
        {
          kind: 'inflict_status',
          status: {
            type: 'damage_boost',
            rate: 0.8,
            duration: 999,
            direction: 'taken',
            dotTypes: ['burning'],
            skillIds: ['pibing_juyi'],
            stack: true,
          },
        },
      ],
    },
    output: [],
  },

  /**
   * 将出关西（华雄·群骑 h647 主战法）：主动 A（无准备），距离 4，发动率 35%，目标随机敌军单体。
   * 满级「对随机敌军单体发动 2-4 次攻击（伤害率 250.0%），每次伤害率减少 40.0%。首次攻击造成的伤害
   *   无视规避，并使该目标无法恢复兵力，持续 2 回合」；1 级：伤害率 125.0%、每次减少 20.0%。
   * 官方：scripts/skill_extra.json id 200927（主动 / 距离 4 / 敌军单体 / 兵种骑；effect 无视规避;
   *   攻击伤害;不可回复兵力）。来源 https://stzb.163.com/m/skilllist/200927.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 官方 desc 两版本拼接（v1「2-4 次」/ v2「2-5 次」）→ 按仓库 dedupe 口径取**前半 2-4 次**
   *      （`repeats:[2,4]`，每次次数独立随机），web/data/heroes.json 亦为 2-4；
   *   ② 「对随机敌军单体发动 2-4 次攻击…首次攻击…并使该目标」的「该目标」为单数 → 目标**选一次**、
   *      2-4 次攻击打同一目标（战法整体 `targetMode:'random_single'` 锁定，伤害段不重选，推定）；
   *   ③ 「每次伤害率减少 40.0%」= **按初始值线性**逐次 −40（250→210→170→130，与银龙孤胆递增同口径，
   *      官方未写递减基准，推定）；
   *   ④ 「首次攻击造成的伤害无视规避」→ 新引擎件 `physical_damage.ignoresEvasionFirstRepeat`：
   *      第 1 次攻击不判定/不消耗目标规避，第 2 次起照常判定（推定：后续攻击仍会被规避拦下）；
   *   ⑤ 「无法恢复兵力，持续 2 回合」→ 既有 `siege`（围困）状态，用 `sameTargetsAsLastDamage`
   *      挂在本次伤害的同一目标上（全部 repeats 打同一目标，故等同于该目标）；
   *   ⑥ 无「受属性影响」段、无数值缺口 → **上架**（不登记 OFFLINE_MAIN_SKILLS）。
   */
  jiangchu_guanxi: {
    id: 'jiangchu_guanxi',
    name: '将出关西',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'random_single',
    tags: ['damage', 'siege'],
    output: [
      // ② 2-4 次攻击同一目标，每次伤害率 −40；④ 首次攻击无视规避
      {
        kind: 'physical_damage',
        rate: 250,
        repeats: [2, 4],
        ratePerRepeat: -40,
        ignoresEvasionFirstRepeat: true,
      },
      // ⑤ 无法恢复兵力（围困）2 回合，挂在该目标上
      { kind: 'inflict_status', sameTargetsAsLastDamage: true, status: { type: 'siege', duration: 2 } },
    ],
  },

  /**
   * 京观垒冢（皇甫嵩·汉步 h630 主战法）：被动 S（battle_start 登记型），距离 1，目标自己。
   * 满级「自身造成伤害时，有 70.0% 几率对目标额外发动一次攻击（伤害率 200.0%）或策略攻击
   *   （伤害率 200.0%）」；1 级：伤害率 100.0%（概率 70% 不变）。
   * 官方：scripts/skill_extra.json id 200898（被动 / 距离 1 / 目标自己 / 兵种步；effect 攻击伤害）。
   *   来源 https://stzb.163.com/m/skilllist/200898.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 新引擎件 `PassiveSkill.dealExtraStrike`：携带者每次造成伤害（实际扣兵 > 0）后按 chance 判定
   *      （走士气修正，同 actLayer / first_aid 口径，**推定**；`ctx.resolvingDealStrike` 保证追加打击
   *      自身不再回灌本钩子，防无限递归）；命中则对**同一目标**（原伤害目标，不重选）结算 output；
   *   ② 「攻击…或策略攻击」的「或」官方未给判定方式 → 按**每次触发 50/50 随机**（`random_pick`
   *      count 1、两组各一条；三军夺帅「或」= 50/50 的用户确认先例，**推定**）；
   *   ③ 两段伤害率 200.0% 官方均未标「受…属性影响」→ 固定倍率不缩放
   *      （策略段 `strategyScaled:false`）→ 无成长率缺口 → **上架**。
   */
  jingguan_leizhong: {
    id: 'jingguan_leizhong',
    name: '京观垒冢',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage'],
    output: [],
    dealExtraStrike: {
      chance: 0.7,
      output: [
        {
          kind: 'random_pick',
          count: 1,
          options: [
            [{ kind: 'physical_damage', rate: 200 }],
            [{ kind: 'strategy_damage', rate: 200, strategyScaled: false }],
          ],
        },
      ],
    },
  },

  /**
   * 统军畏慎（徐晃·魏骑 h645 主战法）：指挥 S（一类指挥 prep），距离 2，我军全体，发动率 --。
   * 满级「战斗开始后，我军全体每回合有 80.0% 几率攻击或策略攻击造成的伤害提高 25.0%（受谋略属性影响），
   *   此几率每回合降低 10%；每回合有 30.0% 几率造成伤害时无视敌方 60.0% 防御或谋略属性，此几率每回合
   *   提升 10%。武将获得伤害提高效果与无视目标属性效果的类型由自身攻击与谋略中较高的属性决定」；
   * 1 级：伤害提高 12.5% / 无视 30.0%（两条概率序列同：80%−10% / 30%+10%）。
   * 官方：scripts/skill_extra.json id 200915（指挥 / 距离 2 / 目标自己 / 兵种骑；effect 攻击伤害提高;
   *   策略攻击伤害提高;无视敌方属性）。来源 https://stzb.163.com/m/skilllist/200915.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 两版拼接（前段「80.0% 几率」/ 后段「100.0% 几率」，其余数值完全相同）→ 按仓库 dedupe 口径与
   *      web/data/heroes.json 取**前半 80%** 版；
   *   ② 「每回合有 X% 几率…此几率每回合降低/提升 10%」→ 新引擎件 `inflict_status.roundRampingChance`
   *      段级覆盖（base + increment×(回合−1)，clamp 0~1）：A 段 80%→70%→…→0%、B 段 30%→40%→…→100%；
   *      几率判定走士气修正（段级 chance 既有口径）；
   *   ③ 「伤害提高效果与无视目标属性效果的类型由自身攻击与谋略中较高的属性决定」→ 新引擎件
   *      `inflict_status.byHigherStatStatus`：逐目标按**生效攻击 vs 生效谋略**二选一
   *      （攻击 > 谋略 → 攻击轨；否则策略轨）；
   *   ④ A 段 = `damage_boost` direction:'caused' + damageType physical/strategy（25%，受谋略成长率未确认
   *      → 基值）；B 段 = `ignore_def` 60%：物理轨折减目标防御（既有）、策略轨折减策略伤害用的目标谋略
   *      （新引擎件 `ignore_def.damageType:'strategy'` + `strategyTargetStrategy`）——两条轨互不串味；
   *   ⑤ 两段 duration 1（该回合生效；官方「每回合有 X% 几率」= 本回合），**推定**；
   *   ⑥ A 段「受谋略属性影响」成长系数未给 → 基值不缩放 → 登记 OFFLINE_MAIN_SKILLS（徐晃下架）。
   */
  tongjun_weishen: {
    id: 'tongjun_weishen',
    name: '统军畏慎',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage_boost', 'ignore_def'],
    output: [],
    // 每回合回合前（单位行动前）判定两条段：各自概率随回合递减/递增
    roundStartRepeat: {
      output: [
        {
          // A：80% 起每回合 −10% → 造成（攻击/策略）伤害提高 25%（受谋略未确认 → 基值）
          kind: 'inflict_status',
          // status 为类型必填占位：本段实际用 byHigherStatStatus 逐目标二选一（引擎优先取后者）
          status: { type: 'damage_boost', rate: 0.25, growthRate: 0.125, duration: 1, direction: 'caused', damageType: 'strategy', strategyScaled: true },
          roundRampingChance: { base: 0.8, increment: -0.1 },
          byHigherStatStatus: {
            attack: { type: 'damage_boost', rate: 0.25, growthRate: 0.125, duration: 1, direction: 'caused', damageType: 'physical', strategyScaled: true },
            strategy: { type: 'damage_boost', rate: 0.25, growthRate: 0.125, duration: 1, direction: 'caused', damageType: 'strategy', strategyScaled: true },
          },
        },
        {
          // B：30% 起每回合 +10% → 造成伤害时无视敌方 60% 防御（攻击轨）/ 谋略（策略轨）
          kind: 'inflict_status',
          // status 为类型必填占位：本段实际用 byHigherStatStatus 逐目标二选一（引擎优先取后者）
          status: { type: 'ignore_def', rate: 0.6, duration: 1, damageType: 'strategy' },
          roundRampingChance: { base: 0.3, increment: 0.1 },
          byHigherStatStatus: {
            attack: { type: 'ignore_def', rate: 0.6, duration: 1, damageType: 'physical' },
            strategy: { type: 'ignore_def', rate: 0.6, duration: 1, damageType: 'strategy' },
          },
        },
      ],
    },
  },

  /**
   * 登锋陷阵（高顺·群骑 h656 主战法）：被动 A（battle_start 登记型），距离 1，目标自己。
   * 满级「战斗中使自身处于洞察状态，当自身兵力首次低于初始兵力的 90%、70%、50% 和 30% 时，
   *   进入规避状态，免疫下 1 次伤害，使自身下次行动时所有攻击类主动战法发动率提高 120.0%」；
   * 1 级：发动率提高 60.0%（洞察/规避/四档阈值同）。
   * 官方：scripts/skill_extra.json id 200939（被动 / 距离 1 / 目标自己 / 兵种骑；effect 洞察;
   *   发动率提高;规避(预备)）。来源 https://stzb.163.com/m/skilllist/200939.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注；**零引擎改动**）：
   *   ① 官方原文两版拼接（前段只有「发动率提高」；后段为**前半的超集**：多「进入规避状态，免疫下 1 次
   *      伤害」）→ 按仓库 dedupe 口径「后半是前半超集取后半」→ 实现**含规避**版（与官方 effect 标签
   *      「规避(预备)」一致）；本地旧数据/heroes.json 为前段版本，属本地旧数据（策略 A ①）；
   *   ② 「战斗中使自身处于洞察状态」官方未写持续回合 → `insight` duration 999（整场，**推定**）；
   *   ③ 「免疫下 1 次伤害」= 既有层数式必挡 `grant_evasion` stacks 1（雪奋短兵先例）；
   *   ④ 四档兵力首次跨越 → 既有 `PassiveSkill.troopThresholdBuff` thresholds [90,70,50,30]
   *      （甚陷不惧先例；每档去重、同一次结算跨越多档只结算一次）；
   *   ⑤ 「下次行动时所有攻击类主动战法发动率提高 120%」= 既有 `trigger_boost`
   *      rate 1.2 + skillTypes ['active']（仅主动）+ attackSkillsOnly（输出含物理伤害）+ `expireAfterOwnAct`
   *      （下次行动末清除，甚陷不惧用户确认口径）；发动率**加法**结算（引擎缺省，超过 100% 封顶必发）；
   *   ⑥ 无数值缺口（120%/四档阈值/洞察均官方给定）→ **上架**。
   */
  dengfeng_xianzhen: {
    id: 'dengfeng_xianzhen',
    name: '登锋陷阵',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['insight', 'evasion', 'trigger_boost'],
    output: [
      // ② 战斗中使自身处于洞察状态（整场；被动/指挥不受影响）
      { kind: 'inflict_status', status: { type: 'insight', duration: 999 } },
    ],
    // ④ 兵力首次低于 90/70/50/30% 逐档：③ 免疫下 1 次伤害 + ⑤ 下次行动攻击类主动战法发动率 +120%
    troopThresholdBuff: {
      thresholds: [90, 70, 50, 30],
      output: [
        { kind: 'grant_evasion', stacks: 1, target: 'self' },
        {
          kind: 'inflict_status',
          target: 'self',
          status: {
            type: 'trigger_boost',
            rate: 1.2,
            duration: 999,
            skillTypes: ['active'],
            attackSkillsOnly: true,
            expireAfterOwnAct: true,
          },
        },
      ],
    },
  },

  /**
   * 藤甲突击（兀突骨·群步 h519 主战法）：被动 B（battle_start 登记型），距离 1，目标自己。
   * 满级「不受敌方指挥战法的影响，同时每回合首次发动主动战法后，对距离 4 以内敌军群体发动一次攻击
   *   （伤害率 100.0%），并使其下一次造成的攻击或策略攻击伤害降低 50.0%」；1 级：伤害率 50.0%、
   *   伤害降低 25.0%。
   * 官方：scripts/skill_extra.json id 200756（被动 / 距离 1 / 目标自己 / 兵种步；effect 不受指挥战法影响;
   *   攻击伤害;攻击伤害降低;策略攻击伤害降低）。来源 https://stzb.163.com/m/skilllist/200756.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 官方 desc 两版拼接（v1「每回合首次发动主动战法后」/ v2「每回合发动主动战法时」）→ 按仓库
   *      dedupe 口径取**前半 v1**（web/data/heroes.json 亦为 v1）；
   *   ② 「不受敌方指挥战法的影响」→ 新引擎件 `PassiveSkill.commandImmune`：
   *      敌方指挥战法施加的状态在 `inflictStatus` 整段拦截（发 `command_immune_blocked`）、
   *      指挥战法的伤害段（物理 / 策略 / 位置）逐目标跳过；**友方指挥**与主动/追击/被动战法不受影响；
   *   ③ 「每回合首次发动主动战法后」→ 既有被动钩子 `afterActive` + 新字段 `oncePerRound`（按
   *      `${回合}:${战法}:${单位}` 去重）；
   *   ④ 「对距离 4 以内敌军群体发动一次攻击」= `physical_damage` rate 100 + 段级 `range:4` +
   *      `targetMode:'group'`（群体 = 2 目标，推定）；
   *   ⑤ 「使其下一次造成的攻击或策略攻击伤害降低 50.0%」= `damage_boost` direction:'caused' rate −0.5
   *      + `charges:1`（次数型，由携带者下一次造成伤害时消耗，缚父临危同款写法），落点 =
   *      本次攻击的命中目标（`sameTargetsAsLastDamage`）；
   *   ⑥ 无「受属性影响」段、无数值缺口 → **上架**。
   */
  tengjia_tuji: {
    id: 'tengjia_tuji',
    name: '藤甲突击',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage', 'damage_boost'],
    // ① 不受敌方指挥战法的影响（状态 + 伤害段全拦截）
    commandImmune: true,
    output: [],
    // ③ 每回合首次发动主动战法后：④ 距离 4 内敌军群体一次攻击 + ⑤ 其下一次造成伤害 −50%
    afterActive: {
      oncePerRound: true,
      output: [
        { kind: 'physical_damage', rate: 100, targetMode: 'group', groupCount: 2, range: 4 },
        {
          kind: 'inflict_status',
          sameTargetsAsLastDamage: true,
          status: { type: 'damage_boost', rate: -0.5, duration: 999, direction: 'caused', charges: 1 },
        },
      ],
    },
  },

  /**
   * 佐命晋武（裴秀·晋步 h801 主战法）：指挥 A（一类指挥 prep），距离 5，我军全体，发动率 --。
   * 满级「战斗开始后，我军全体士气提升时，造成的所有伤害提升 4.8%（受谋略属性影响），持续至战斗结束，
   *   此效果最多叠加 8 次；每回合结束时，为我军兵力最低单体恢复 2 次兵力（恢复率 100.0%，受谋略属性影响），
   *   每次目标独立判定」；1 级：伤害提升 2.4% / 恢复率 50.0%（叠加上限同为 8 次）。
   * 官方：scripts/skill_extra.json id 200278（指挥 / 距离 5 / 我军全体 / 兵种弓步骑；effect 攻击伤害提高;
   *   策略攻击伤害提高;急救）。来源 https://stzb.163.com/m/skilllist/200278.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 「我军全体士气提升时」→ 新引擎件 `CommandSkill.onMoraleRaise`：**本侧任意单位**被施加正士气提升
   *      （morale_boost amount > 0）后，由存活携带者对我军全体存活单位结算 output；每次触发叠 1 层、
   *      上限 8 层（`damage_boost` stacks 1 + maxStacks 8；官方明写「最多叠加 8 次」→ 显式叠层；
   *      触发粒度取「每次士气提升事件」而非每点士气，**推定**）；
   *   ② 「造成的所有伤害提升 4.8%（受谋略）」= `damage_boost` direction:'caused'（不限伤害类型）+
   *      strategyScaled（成长率未确认 → 基值 4.8%）；
   *   ③ 「每回合结束时」→ 新引擎件 `CommandSkill.roundEndOutput`（回合结束、状态 tick 之前对锁定目标结算，
   *      见 combat.ts `triggerRoundEndCommands`）；
   *   ④ 「为我军兵力最低单体恢复 2 次兵力…每次目标独立判定」= 两条 `heal` 段，各带
   *      `targetPick:'lowest_troops_ally'`（每次独立重选当前兵力最低友军，知人待士先例）；
   *      「2 次」= 两段各恢复一次（非同一目标连发两次），**推定**；
   *   ⑤ 两处「受谋略属性影响」成长系数官方未给 → 基值不缩放 → 登记 OFFLINE_MAIN_SKILLS（裴秀下架）。
   */
  zuoming_jinwu: {
    id: 'zuoming_jinwu',
    name: '佐命晋武',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage_boost', 'heal'],
    // ① 我军全体士气提升时：我军全体造成伤害 +4.8%（受谋略未确认 → 基值），最多叠 8 层
    onMoraleRaise: {
      output: [
        {
          kind: 'inflict_status',
          status: {
            type: 'damage_boost',
            rate: 0.048, growthRate: 0.035,
            duration: 999,
            direction: 'caused',
            strategyScaled: true,
            stacks: 1,
            maxStacks: 8,
          },
        },
      ],
    },
    // ③④ 每回合结束：为我军兵力最低单体恢复 2 次兵力（每次独立选靶；恢复率 100% 受谋略未确认 → 基值）
    roundEndOutput: [
      { kind: 'heal', rate: 100, strategyScaled: true, growthRate: 0.3, targetPick: 'lowest_troops_ally' },
      { kind: 'heal', rate: 100, strategyScaled: true, growthRate: 0.3, targetPick: 'lowest_troops_ally' },
    ],
    output: [],
  },

  /**
   * 审时定计（XP程昱·魏弓 h787 主战法）：指挥 S（一类指挥 prep），距离 5，敌军全体，发动率 --。
   * 满级「战斗开始后，敌军全体被施加特殊负面效果前，程昱有 50.0% 概率使其本回合受到所有伤害提升 30.0%
   *   （受谋略属性影响）并恢复我军单体一定兵力（恢复率 65.0%，受谋略属性影响）；战斗开始后，我军全体
   *   被施加挑衅、围困以及控制效果时，有 50.0% 概率抵御该负面效果，使其无法施加」；
   * 1 级：25.0% / 15.0% / 恢复 32.5%。
   * 官方：scripts/skill_extra.json id 200257（指挥 / 距离 5 / 敌军全体 / 兵种弓；effect 受到攻击伤害提高;
   *   受到策略攻击伤害提高;急救）。来源 https://stzb.163.com/m/skilllist/200257.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 段一「特殊负面效果」官方未定义 → 取**本法自身列举**的清单：挑衅 / 围困 / 控制四类
   *      （`SPECIAL_DEBUFF_TYPES`，**推定**）；触发点为 `inflictStatus` 内、该状态落库**之前**，
   *      敌方（携带者同侧视角）单位被施加且命中改判时，对**该敌方单位**结算 output；
   *      **2026-10-26 用户裁定补入六类持续伤害（恐慌 / 燃烧 / 妖术 / 妖术诅咒 / 引燃 / 动摇）**：
   *      DoT 的伤害在施加时就冻结（`computeDotTickDamage`），判定必须发生在落库之前，
   *      否则庞统【密谋定蜀】这类纯 DoT 永远吃不到 +30%（用户报障原话）；动摇虽是物理 DoT 也是
   *      「被施加的负面效果」，同列。数值型增益 / 减伤（`damage_reduce` / `damage_boost`）仍不在清单内。
   *   ② 段一输出 = `damage_boost` direction:'taken'（本回合受到所有伤害 +30%，duration 1，**推定**）
   *      + 恢复我军单体（`heal` 65% 受谋略未确认 → 基值；目标口径官方未写 → **我军随机单体**，
   *      `targetSide:'ally' + targetMode:'random_single'`，**推定**）；
   *   ③ 段二「抵御」= 新引擎件 `CommandSkill.debuffResist`：我军被施加挑衅/围困/控制时按 50% 判定，
   *      命中则整段取消（不落状态/不刷新/不叠加；推 `status_resisted` 事件）；
   *      ⚠️ **一类指挥的预备 / 延迟判定**不在抵御范围（用户口径）：战必断金 / 措手不及 / 白衣渡江的预备怯战、
   *      帝临回光延迟围困等直接跳过判定；一类指挥即时段与后续触发（合纵连横普攻后围困）仍可抵御；
   *   ④ 两段判定均走士气修正并逐次发 skill_trigger（actLayer / first_aid 口径，**推定**）；
   *   ⑤ 「50.0%」两段同值；受谋略两处成长系数未给 → 基值不缩放 → 登记 OFFLINE_MAIN_SKILLS（程昱下架）。
   */
  shenshi_dingji: {
    id: 'shenshi_dingji',
    name: '审时定计',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'enemy',
    tags: ['damage_boost', 'heal'],
    output: [],
    // ① 敌方被施加特殊负面（挑衅/围困/控制四类 + 六类持续伤害）前：50% → ② 本回合受到伤害 +30% + 恢复我军单体
    specialDebuffBefore: {
      rate: 0.5,
      output: [
        { kind: 'inflict_status', status: { type: 'damage_boost', rate: 0.3, duration: 1, direction: 'taken', untilRoundEnd: true, strategyScaled: true, growthRate: 0.15 } },
        { kind: 'heal', rate: 65, strategyScaled: true, growthRate: 0.45, targetSide: 'ally', targetMode: 'random_single' },
      ],
    },
    // ③ 我军全体被施加挑衅/围困/控制时：50% 抵御（整段取消）
    debuffResist: {
      rate: 0.5,
      statuses: ['taunt', 'siege', 'confusion', 'rampage', 'cowardice', 'hesitation'],
    },
  },

  /**
   * 敛微穷极（刘徽·晋弓 h814 主战法）：指挥 S（一类指挥 prep），距离 5，友军全体，发动率 --。
   * 满级「战斗开始后，令友军全体造成的策略伤害提升 40.0%（受谋略属性影响），每回合结束时降低 1/6。
   *   同时友军全体造成策略伤害时，令其伤害率在原基础的 80.0%-150.0%（上限受谋略属性影响）范围随机浮动，
   *   浮动范围每回合收敛 1/6，最终第六回合收敛至 115.0%（受谋略属性影响），持续到战斗结束」；
   * 1 级：提升 20.0% / 区间 40.0%-75.0% / 收敛至 57.5%。
   * 官方：scripts/skill_extra.json id 200296（指挥 / 距离 5 / 友军全体 / 兵种弓步骑；effect 策略攻击伤害提高）。
   *   来源 https://stzb.163.com/m/skilllist/200296.html
   *
   * 口径（策略 A，2026-09-20 初版；**2026-10-23 改按包内真值**）：
   *   ① 「造成策略伤害提升 40%，每回合结束时降低 1/6」= `damage_boost` direction:'caused'
   *      damageType:'strategy' + `decayRoundParts: 6`（每回合结束 −1 份，rate = 满额 × 剩余/6：
   *      40%→33.3%→26.7%→20%→13.3%→6.7%→0；包内 20029601 的 value_add_max = −6 自证）；
   *      包内 20029601 真值：intel_param 35 / constant_param 26 → 值 = 26 + 0.4×35 = **40.0%**、
   *      成长 = 35/200 = **0.175/点谋略**（与引擎 growthRate 完全一致）。
   *   ② 「伤害率在原基础 80.0%-150.0% 范围随机浮动，每回合收敛 1/6，第六回合收敛至 115.0%」→
   *      状态 `strategy_flux` 的**逐回合 6 档区间**（`steps`，见下）。**包内给了每一档的真值**，
   *      不再用「线性收敛」推定：
   *        · 机制 82「伤害率波动上限」detail 20029602：intel 30 / const 138 → 150.0%，成长 0.15/点；
   *        · 机制 83「伤害率波动下限」detail 20029603：intel **0** / const 80 → 80.0%，**不随谋略**
   *          （与官方「(上限受谋略属性影响)」只标上限一致）；
   *        · 收敛链 = 子技能 20029613~17（effect 122）逐回合挂 effect 125 傀儡档：
   *          上限 20029621~25（29/131、28/124、27/118、26/111、25/105）→ 142.6 / 135.2 / 128.8 / 121.4 / 115.0；
   *          下限 20029631~35（5/85、10/90、15/95、20/100、25/105）→ 87 / 94 / 101 / 108 / 115。
   *          换算同 ①：值 = const + 0.4×intel、成长 = intel/200。
   *      第 1 回合满载区间（与官方 80.0%-150.0% 对齐），第 6 回合起两位端点都落在 115.0%。
   *   ③ 受谋略缩放：**施加阶段**按施法者生效谋略逐档 `scaledValue(值, 成长, 谋略)`（与 damage_boost 受谋略
   *      同口径），结果冻结进 Status。例：满级刘徽谋略 ≈ 180 → 第 1 回合 80.0%~165.0%、第 6 回合 127.5%。
   *   ④ 浮动作用于**所有策略伤害**：`strategy_damage` 段按本回合系数结算；谋略类 DoT（恐慌 / 燃烧 / 妖术 /
   *      诅咒 / 引燃）在挂上时同样乘系数并冻结（动摇是物理 DoT，不参与）。用户 2026-10-24 报障
   *      「刘徽会增幅策略伤害的伤害率，但黄盖的燃烧伤害率一直没有变化」——旧口径「DoT 不参与」作废。
   *   ⑤ 成长系数已由包内补齐 → **不登记下架**（原 2026-09-20 的「按基值 + 下架」结论作废）。
   */
  lianwei_qiongji: {
    id: 'lianwei_qiongji',
    name: '敛微穷极',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage_boost'],
    output: [],
    // 准备阶段一次性：友军全体（a）策略增伤 40% 每回合 −1/6；（b）策略伤害浮动逐回合 6 档（包内真值）
    initialOutput: [
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: 0.4, growthRate: 0.175,
          duration: 999,
          direction: 'caused',
          damageType: 'strategy',
          strategyScaled: true,
          decayRoundParts: 6,
        },
      },
      {
        kind: 'inflict_status',
        status: {
          type: 'strategy_flux',
          // [下限, 上限]（谋略 80 的满级值）+ 各档成长率（上限 0.15→0.125 收敛，下限 0→0.125 收敛）
          steps: [
            { low: 80, high: 150, lowGrowthRate: 0, highGrowthRate: 0.15 },
            { low: 87, high: 142.6, lowGrowthRate: 0.025, highGrowthRate: 0.145 },
            { low: 94, high: 135.2, lowGrowthRate: 0.05, highGrowthRate: 0.14 },
            { low: 101, high: 128.8, lowGrowthRate: 0.075, highGrowthRate: 0.135 },
            { low: 108, high: 121.4, lowGrowthRate: 0.1, highGrowthRate: 0.13 },
            { low: 115, high: 115, lowGrowthRate: 0.125, highGrowthRate: 0.125 },
          ],
          duration: 999,
        },
      },
    ],
  },

  /**
   * 衔命建功（XP周瑜·吴步 h784 主战法）：指挥 S（一类指挥 prep），距离 5，敌军全体，发动率 --。
   * 满级「敌军全体每回合首次受到持续性伤害时，周瑜有 50.0% 几率对其发动一次策略攻击（伤害率 140.0%，
   *   受谋略属性影响）；第 3 回合起，敌军武将陷入持续性伤害时，立即额外引发一次该持续性伤害」；
   * 1 级：策略攻击 70.0%（50% 与「额外引发一次」同）。
   * 官方：scripts/skill_extra.json id 200254（指挥 / 距离 5 / 敌军全体 / 兵种步；effect 策略攻击伤害）。
   *   来源 https://stzb.163.com/m/skilllist/200254.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 「敌军每回合首次受到持续性伤害时」→ 新引擎件 `CommandSkill.onDotReceived`：敌方单位本回合
   *      **首次**吃到 DoT 伤害（含 DoT 跳伤 / 引燃 / 引爆，**推定**）后按 50% 判定（士气修正，逐次发
   *      skill_trigger）；命中则对该敌方单位结算 output = 一次策略攻击 140%（受谋略成长率未确认 → 基值）；
   *      去重键 `${回合}:${战法}:${单位}`（「每回合首次」按**目标**计、跨来源不重置，**推定**）；
   *   ② 「第 3 回合起，敌军武将陷入持续性伤害时，立即额外引发一次该持续性伤害」→ 新引擎件
   *      `CommandSkill.extraTickOnDotApply: { startRound: 3 }`：DoT 状态挂上后立即 `dealDotDamage`
   *      额外跳 1 次（= 原 DoT 的一次跳伤，官方未给系数，**推定**）；
   *   ③ 两段都只对**敌方**单位生效（携带者同侧视角的反向），且需要携带者存活（二类/监听口径）；
   *   ④ 「受谋略属性影响」成长系数官方未给 → 基值不缩放 → 登记 OFFLINE_MAIN_SKILLS（XP周瑜下架）。
   */
  xianming_jiangong: {
    id: 'xianming_jiangong',
    name: '衔命建功',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'enemy',
    tags: ['damage'],
    output: [],
    // ① 敌军每回合首次吃 DoT：50% → 对其发动一次策略攻击 140%（受谋略未确认 → 基值）
    onDotReceived: {
      rate: 0.5,
      output: [{ kind: 'strategy_damage', rate: 140, growthRate: 0.8, strategyScaled: true }],
    },
    // ② 第 3 回合起：敌军陷入持续伤害时立即额外引发一次该伤害
    extraTickOnDotApply: { startRound: 3 },
  },

  /**
   * 言出必克（XP王朗·魏弓 h652 主战法）：指挥 B（一类指挥 prep；另每回合行动时判定），距离 2，
   * 我军全体，发动率 --。
   * 满级「正式回合开始后，使我军全体受到的策略攻击伤害降低 40.0%（受谋略属性影响），每次受到策略攻击
   *   伤害后，减伤效果降低 1/8。同时，每回合行动时，有 60.0% 的概率为友军全体分摊一次 50% 受到的策略伤害」；
   * 1 级：减伤 20.0% / 30% 概率（分摊率与 1/8 衰减同）。
   * 官方：scripts/skill_extra.json id 200934（指挥 / 距离 2 / 我军全体 / 兵种弓；effect 受到策略攻击伤害降低;
   *   伤害分摊）。来源 https://stzb.163.com/m/skilllist/200934.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 「受到的策略攻击伤害降低 40%，每次受到策略攻击伤害后降低 1/8」= `damage_reduce`
   *      （damageType:'strategy' + strategyScaled，成长率未确认 → 基值）+ 既有 `decayFifths: 8`
   *      （按**初始值线性** −1/8：40→35→30→25→20→15→10→5→0；官方未写基准，同疮痍累身口径，**推定**）；
   *   ② 「每回合行动时 60% 为友军全体分摊一次 50% 受到的策略伤害」= `onActSegments`（阴丽华先例：
   *      行动时分段 + 几率）→ 命中则给自己挂 `damage_share`（rate 0.5 / damageKind:'strategy' /
   *      `charges: 1` = 「分摊一次」/ scope 缺省 = 同侧全体）；同战法重复激活 = 分摊次数累加（**推定**）；
   *   ③ 新引擎件 `damage_share`（分摊）：同侧任一友军受到匹配伤害时，携带者按 rate 立即承担
   *      （自身扣兵、受击者少扣，推 `share_damage` 事件）；「分摊后受击主体仍承担剩余 50%」按
   *      官方字面「分摊」解读（待拍板项的**推定**）；分摊出去的伤害不再被二次分摊（防递归）；
   *      承担部分按**结算后数值**直接扣兵（不重复走伤害公式，故承担者自身减伤不再二次生效，**推定**）；
   *   ④ 「每回合行动时」= 一类指挥的 `onActSegments`（新增 `triggerOnActSegmentsForPrepCommands`：
   *      prep 阶段指挥同样在每个回合自身行动时执行行动时分段）；
   *   ⑤ 减伤「受谋略属性影响」成长系数未给 → 基值不缩放 → 登记 OFFLINE_MAIN_SKILLS（XP王朗下架）。
   */
  yanchu_bike: {
    id: 'yanchu_bike',
    name: '言出必克',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage_reduce'],
    output: [],
    // ① 正式回合开始后：我军全体策略减伤 40%（受谋略未确认 → 基值），每次受策略伤害 −1/8
    initialOutput: [
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_reduce',
          rate: 0.4, growthRate: 0.2,
          duration: 999,
          strategyScaled: true,
          damageType: 'strategy',
          decayFifths: 8,
        },
      },
    ],
    // ② 每回合行动时 60%：为自己挂「分摊一次 50% 策略伤害」（同侧全体友军受益）
    onActSegments: [
      {
        rate: 0.6,
        output: [
          {
            kind: 'inflict_status',
            target: 'self',
            status: {
              type: 'damage_share',
              rate: 0.5,
              duration: 999,
              damageKind: 'strategy',
              charges: 1,
            },
          },
        ],
      },
    ],
  },

  /**
   * 雅虑适时（XP马良·蜀步 h792 主战法）：指挥 A（一类指挥 prep + `roundStartRepeat` 指定回合窗口），
   * 距离 5，我军全体，发动率 --。
   * 满级「第 3、5、7 回合开始时，令我军全体受到所有伤害降低 24.0%（受谋略属性影响）并进入同心状态，
   *   同心状态下任一武将受到伤害时，其余处于同心状态下武将为其分摊 15% 受到的伤害，持续 1 回合」；
   * 1 级：减伤 12.0%（分摊 15% 同）。
   * 官方：scripts/skill_extra.json id 200265（指挥 / 距离 5 / 兵种步；effect 受到策略攻击伤害降低;
   *   受到攻击伤害降低）。来源 https://stzb.163.com/m/skilllist/200265.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 「第 3、5、7 回合开始时」→ 一类指挥 `roundStartRepeat` + 新字段 `rounds:[3,5,7]`
   *      （回合前结算，谋议宏图/徽言龙凤同入口）；
   *   ② 目标口径：官方「目标」栏写「自己」而描述写「我军全体」——按**描述**取 `targetSide:'ally'` +
   *      `targetMode:'all'`（策略 A ③：冲突以描述为准）；
   *   ③ 「受到所有伤害降低 24%（受谋略）」= `damage_reduce`（不限 damageType，持续 1 回合）+
   *      strategyScaled（成长率未确认 → 基值 24%）；
   *   ④ 「同心状态下…其余…武将为其分摊 15%」= 复用新状态 `damage_share`（rate 0.15、无 charges =
   *      持续内不限次、缺省 scope 同侧全体；因**每名同心持有者**各分摊一次 → 3 人队共 30%，
   *      逐人按**原始伤害**的 15% 计，**推定**）；「分摊后受击主体仍承担剩余 85%」按字面解读；
   *   ⑤ 减伤「受谋略属性影响」成长系数未给 → 基值不缩放 → 登记 OFFLINE_MAIN_SKILLS（XP马良下架）。
   */
  yalv_shishi: {
    id: 'yalv_shishi',
    name: '雅虑适时',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage_reduce'],
    output: [],
    roundStartRepeat: {
      rounds: [3, 5, 7],
      output: [
        // ③ 受到所有伤害 −24%（受谋略未确认 → 基值），持续 1 回合
        { kind: 'inflict_status', status: { type: 'damage_reduce', rate: 0.24, growthRate: 0.15, duration: 1, strategyScaled: true } },
        // ④ 同心：其余同心者各分摊 15%（持续 1 回合、不限次）
        { kind: 'inflict_status', status: { type: 'damage_share', rate: 0.15, duration: 1 } },
      ],
    },
  },

  /**
   * 天子诏令（XP献帝·汉骑 h795 主战法）：指挥 S（一类指挥 prep，效果按「每回合开始时」逐回合展开），
   * 距离 5，敌军单体，发动率 --。
   * 满级「每回合开始时，随机选择一名敌军单体，使其受到所有伤害提升 16.0%（受谋略属性影响），可叠加，
   *   持续至战斗结束，同时使友军全体本回合内主动战法的首次伤害或首次普通攻击，有 100.0% 几率选中该目标，
   *   无视距离；若回合结束前该敌军单体受到 3 次或以上伤害，则使其受到伤害提升效果额外叠加一次，
   *   并使其全属性下降 12.0（受谋略属性影响），可叠加，持续至战斗结束」；
   * 1 级：受伤提升 8.0% / 几率 50.0% / 全属性下降 6.0。
   * 官方：scripts/skill_extra.json id 200270（指挥 / S / 距离 5 / 骑；effect 受到攻击伤害提高;受到策略攻击伤害提高;
   *   防御属性降低;攻击属性降低;谋略属性降低;速度属性降低）。来源 https://stzb.163.com/m/skilllist/200270.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 官方 desc / desc(level1) 均为「两版本拼接」（前半写「受到 3 次或以上伤害」、后半写「受到 2 次或以上伤害」，
   *      其余文字完全相同；两版首尾相连）→ 按仓库清洗口径取**前半 = 3 次**（17173 2025-01 攻略亦写「3 次以上」，
   *      方向一致）；
   *   ② 「全属性下降 12.0」官方**未写 %**（1 级 6.0）；同句式战法「举义诛暴」官方写「全属性下降 5.0%（受攻击属性影响）」
   *      → 按**百分比**解读（四维各 −12%，1 级 −6%），**推定**；
   *   ③ 两处「受谋略属性影响」官方均未给成长系数 → 基值不缩放（`strategyScaled` 标记在、`growthRate` 留空）→
   *      登记 OFFLINE_MAIN_SKILLS（XP献帝下架，待 derive_growth_rate.mjs 反解）；
   *   ④ 「每回合开始时随机选择一名敌军单体」→ 一类指挥 prep 注册（`triggerImperialDecrees` 每回合开始时点名，
   *      从全部存活敌军随机；距 5 与 3 人队内任意敌军均可达，与按距离筛选等价）；
   *   ⑤ 「友军全体本回合内主动战法的首次伤害或首次普通攻击」= 每「单位 × 回合」**首次**打出伤害时判定一次
   *      （首次伤害与首次普攻二者先到者；`ctx.decreeConsumed` 记账，败亦消耗），命中即强制以点名目标为选靶、
   *      无视距离（`decreeForceTarget` 覆盖普攻 / 主动战法物理段 / 主动战法策略段的目标池；追击、被动、指挥
   *      与代打段不消耗该判定，**推定**）；「友军全体」含施法者自身（仓库 `targetSide:'ally'` 同口径）；
   *   ⑥ 「受到 3 次或以上伤害」= 该回合内点名目标累计**实际扣兵**结算 3 次（含 DoT 跳伤、多段战法逐次计），
   *      恰达阈值那一次触发追加（每回合至多 1 次）→ `decreePunish`；追加的受伤提升与全属性下降均按份叠加、
   *      持续至战斗结束（duration 999）。
   */
  tianzi_zhaoling: {
    id: 'tianzi_zhaoling',
    name: '天子诏令',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage_boost', 'debuff_attack', 'debuff_defense', 'debuff_strategy', 'debuff_speed'],
    // 本战法全部效果由 imperialDecree 逐回合驱动（回合开始点名 + 首击强制选靶 + 回合内受击追加）
    output: [],
    imperialDecree: {
      // ① 每回合点名：受到所有伤害 +16%（1 级 8%；受谋略未确认 → 基值），可叠加、持续至战斗结束
      takenBoostRate: 16,
      strategyScaled: true,
      growthRate: 0.075,
      // ⑤ 本回合首次主动伤害 / 首次普攻强制选中点名目标的几率（满级 100%、1 级 50%，走士气修正）
      forceTargetRate: 1,
      // ⑥ 回合内受到 3 次或以上伤害 → 追加一层受伤提升 + 全属性下降
      threshold: 3,
      // ② 追加时四维各 −12 点（包内 DIV 100，不是百分比），成长 0.05/点
      punishAttrPercent: 12,
      punishGrowthRate: 0.05,
    },
  },

  /**
   * 方阵掩杀（SP太史慈·吴弓 h102003 主战法）：追击 A，官方有效距离栏「--」（追击战法不适用），发动率 40%。
   * 满级「普通攻击后，对攻击目标再次发动猛攻（伤害率 235.0%），并使其进行下一次攻击的伤害大幅度降低」；
   * 1 级：伤害率 117.5%（「大幅度降低」同）。
   * 官方：scripts/skill_extra.json id 200706（追击 / 距离 -- / 攻击目标 / 兵种弓；effect 标签 攻击伤害;攻击伤害降低）。
   *   来源 https://stzb.163.com/m/skilllist/200706.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 追击主段沿用**本战法整体目标 `[攻击目标]`**，不受距离约束（官方有效距离栏「--」）→ `range: 0`（扬威先例）；
   *   ② 「使其进行下一次攻击的伤害大幅度降低」——用户 2026-09-20 口径：凡描述写「大幅度」的均为**极大值**，
   *      即 rate = **−1000%（哨兵 HUGE_MODIFIER_RATE）**，配合 `buffMult` 的 10% 伤害下限使该次攻击伤害压到最低，
   *      战报显示为「造成的伤害大幅降低」（不显示 1000%）；
   *   ③ 「下一次攻击」= `charges: 1` 的次数型造成侧减伤（美人计「下一次攻击或策略攻击造成伤害降低」先例：
   *      下一次造成伤害即消耗，不加伤害来源过滤），**推定**；
   *   ④ 无「受属性影响」段、无数值缺口（235% 与「大幅度=极大值」均已确定）→ **上架**（不登记 OFFLINE_MAIN_SKILLS）。
   */
  fangzhen_yansha: {
    id: 'fangzhen_yansha',
    name: '方阵掩杀',
    type: 'pursuit',
    range: 0, // 官方「--」（追击战法不适用）：追击主段沿用普攻目标，不受距离约束
    triggerRate: 0.4, // 官方 40%
    tags: ['damage', 'damage_boost'],
    output: [
      // ① 对攻击目标再次发动猛攻 235%
      { kind: 'physical_damage', rate: 235 },
      // ② 使其「下一次攻击」造成的伤害大幅降低（极大值 −1000%，下一次造成伤害后消耗）
      {
        kind: 'inflict_status',
        status: { type: 'damage_boost', rate: -HUGE_MODIFIER_RATE, duration: 999, direction: 'caused', charges: 1 },
      },
    ],
  },

  /**
   * 迟智难酬（陈宫·群弓 h443 主战法）：主动 S（无准备），距离 5，敌军群体（有效距离内 2 个目标），发动率 40%。
   * 满级「对敌军群体发动一次策略攻击（伤害率 240.0%，受谋略属性影响），并使友军群体受到下 1-2 次策略攻击的
   *   伤害大幅度降低」；1 级：策略伤害 120.0%。
   * ⚠️ 2026-10-16 版本复核（客户端资源表静态解析）：本次改动有两处 —— ① 发动率 35% → **40%**；
   *   ② 「受到下 **1** 次」→「下 **1-2** 次」（第 ④ 条的 `charges: [1,2]` 即此改动，实现无需变更）。
   *   官方库（scripts/skill_extra.json）与 UI 描述已同步，旧文案不再出现。
   * 官方：scripts/skill_extra.json id 200805（主动 / 距离 5 / 敌军群体2 / 兵种弓；
   *   effect 标签 策略攻击伤害;受到策略攻击伤害降低）。来源 https://stzb.163.com/m/skilllist/200805.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 官方现页为 40%，本地旧数据（skill_extra/web/heroes.json）为 35% → 按策略 A ① 取**官方 40%**；
   *   ② 「使友军群体…」= 段级 `targetSide:'ally'` + `targetMode:'group'`（群体 = 有效距离内 2 个目标，
   *      含施法者自身，仓库 `allies` 口径）；
   *   ③ 「受到…伤害大幅度降低」——用户 2026-09-20 口径「大幅度」= 极大值 → `damage_boost` direction **taken**
   *      rate **−1000%（哨兵 HUGE_MODIFIER_RATE）**，配合 buffMult 10% 伤害下限把该次策略伤害压到最低，战报显示「受到的伤害大幅降低」；
   *   ④ 「下 1-2 次」按字面取**随机 1~2 次**（`charges: [1,2]` 施加时均匀随机；辕门射戟 groupCount [2,3] 先例），**推定**；
   *      只对**策略攻击**消耗（`damageType:'strategy'` 过滤 → 普通攻击/攻击战法不吃也不扣）；
   *   ⑤ 策略伤害 240% 受谋略而官方未给成长系数 → `strategyScaled: true` + `growthRate` 缺（按基值不缩放）
   *      → 登记 OFFLINE_MAIN_SKILLS → **武将下架**。
   */
  chizhi_nanchou: {
    id: 'chizhi_nanchou',
    name: '迟智难酬',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.4, // 官方现页 40%（2026-10-16 客户端资源表复核：品质槽与发动率槽均为 40，旧值 35 系早期本地数据）
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'damage_boost'],
    output: [
      // ① 敌军群体（2 目标）策略攻击 240%（受谋略未确认 → 基值）
      { kind: 'strategy_damage', rate: 240, growthRate: 2.75, strategyScaled: true },
      // ② 友军群体（2 目标）「受到下 1-2 次策略攻击的伤害大幅降低」（极大值 −1000%，只吃策略攻击）
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetMode: 'group',
        groupCount: 2,
        status: { type: 'damage_boost', rate: -HUGE_MODIFIER_RATE, duration: 999, direction: 'taken', damageType: 'strategy', charges: [1, 2] },
      },
    ],
  },

  /**
   * 鏖兵卫主（XP程普·吴步 h684 主战法）：指挥 A（两段异时机：每回合行动判定的二类指挥 + 兵力阈值事件监听），
   * 距离 3，我军群体（有效距离内 2 个目标），发动率 --。
   * 满级「使我军群体每回合有 45.0% 几率增加 50.0 点防御属性（受防御属性影响），持续 1 回合。同时当自身位于
   *   中军及前锋时，大营兵力首次低于初始兵力的 90%、70%、50% 时，自身必定援护友军群体 1 回合，
   *   且自身下 2 次受到的伤害大幅度降低」；1 级：防御 +25.0 点（几率同为 45.0%、「大幅度降低」同）。
   * 官方：scripts/skill_extra.json id 200958（指挥 / 距离 3 / 我军群体2 / 兵种步；
   *   effect 标签 防御属性提高;受到攻击伤害降低;受到策略攻击伤害降低;援护）。来源 https://stzb.163.com/m/skilllist/200958.html
   *
   * 口径（策略 A，2026-09-20；推定处已标注）：
   *   ① 段一（每回合 45% / 我军群体 2 目标 / 防御 +50 / 持续 1 回合）→ `phase:'round'` + `roundTrigger:'on_act'`
   *      + 段级 `targetSide:'ally'`/`targetMode:'group'`（**每回合重选** 2 名友军，不吃准备阶段锁定）
   *      + 段级 `chance: 0.45`（几率类走士气修正）；
   *   ② 防御 +50「受防御属性影响」→ 新增 `defenseScaled`（属性类）标记在、`growthRate` 未确认 → **按基值不缩放**
   *      （引擎本次为属性类补上 `defenseScaled` 接线，给系数即可生效）；
   *   ③ 段二（大营兵力首次跌破 90%/70%/50%）→ 新引擎件 `CommandSkill.allyTroopThreshold`
   *      （`watchPosition:'大营'` + `thresholds:[90,70,50]` + `casterPositions:['中军','前锋']`）：每档只触发 1 次，
   *      同一次结算跨越多档只结算 1 次（与被动版 `troopThresholdBuff` 同口径，**推定**）；
   *   ④ 触发效果「必定援护友军群体 1 回合」→ 自身挂 `cover`（duration 1，缺省援护友军全体）；
   *      「自身下 2 次受到的伤害大幅度降低」→ 用户 2026-09-20 口径「大幅度」= **极大值** →
   *      `damage_boost` direction **taken** rate **−1000%（哨兵 HUGE_MODIFIER_RATE）** + `charges: 2`（次数型，随后 2 次受击各扣 1）；
   *   ⑤ 防御点数受防御成长系数未给 → 登记 OFFLINE_MAIN_SKILLS → **武将下架**。
   */
  aobing_weizhu: {
    id: 'aobing_weizhu',
    name: '鏖兵卫主',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    tags: ['defense_buff', 'cover', 'damage_boost'],
    output: [
      // ① 每回合 45%：我军群体（2 目标）防御 +50，持续 1 回合（受防御未确认 → 基值）
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetMode: 'group',
        groupCount: 2,
        chance: 0.45,
        status: { type: 'defense_buff', amount: 50, growthRate: 0.6, duration: 1, defenseScaled: true },
      },
    ],
    // ③ 大营兵力首发跌破 90%/70%/50% → ④ 援护 1 回合 + 下 2 次受到伤害大幅降低（极大值）
    allyTroopThreshold: {
      watchPosition: '大营',
      thresholds: [90, 70, 50],
      casterPositions: ['中军', '前锋'],
      output: [
        { kind: 'inflict_status', target: 'self', status: { type: 'cover', duration: 1 } },
        {
          kind: 'inflict_status',
          target: 'self',
          status: { type: 'damage_boost', rate: -HUGE_MODIFIER_RATE, duration: 999, direction: 'taken', charges: 2 },
        },
      ],
    },
  },

  /**
   * 锦车持节（冯嫽·汉骑 h812 主战法）：指挥 S（一类指挥 prep，效果按「每回合开始前」逐回合判定），
   * 距离 5，敌军单体，发动率 --。
   * 满级「每回合开始前有 50.0% 几率（受谋略属性影响）使敌军单体本回合内陷入以下两种状态之一：
   *   造成所有伤害大幅降低；陷入暴走状态，且攻击距离与主动战法距离 −2。以上效果触发后，
   *   在回合结束时额外恢复我军兵力最低单体一定兵力（恢复率 150.0%，受谋略属性影响）」；
   * 1 级：几率 25.0% / 恢复率 75.0%。
   * 官方：scripts/skill_extra.json id 200295（指挥 / S / 距离 5 / 敌军单体 / 兵种弓步骑；
   *   effect 标签 攻击伤害降低;策略攻击伤害降低;暴走;攻击距离降低;战法有效距离降低;急救）。
   *   来源 https://stzb.163.com/m/skilllist/200295.html
   *
   * 口径（策略 A + 用户 2026-09-20 口径；推定处已标注）：
   *   ① 「每回合开始前 50% 几率（受谋略）」→ 新引擎件 `CommandSkill.roundStartChance`
   *      （回合开始掷一次、走士气修正、逐回合发 `skill_trigger`；命中执行 output 并登记 → 回合末执行 roundEndOutput）；
   *   ② 「两种状态之一」→ `random_pick(count:1)` **50/50 等概率**（三军夺帅「或」先例；官方未写概率，**推定**）；
   *   ③ 状态一「造成所有伤害大幅降低」→ 用户口径「大幅度」= **极大值** → `damage_boost` direction **caused**
   *      rate **−1000%（哨兵 HUGE_MODIFIER_RATE）**、`duration: 1`（「本回合内」）；
   *   ④ 状态二「暴走 + 攻击距离与主动战法距离 −2」→ **同一目标三段状态**（`rampage` / `range_buff −2` /
   *      `skill_range_buff −2`，`applyAll: true` 保证同目标、非随机二选一）；暴走段官方未写持续 →
   *      按「本回合内」取 `duration: 1`（**推定**）；
   *   ⑤ 「以上效果触发后，回合结束时额外恢复我军兵力最低单体」→ 回合末 `heal` + `targetPick:'lowest_troops_ally'`
   *      （佐命晋武既有件），恢复率 150% 受谋略；
   *   ⑥ 两处「受谋略属性影响」已按包内接线：发动几率成长 0.125/点（20029502 intel 25）、
   *      回合末恢复成长 0.125/点。
   */
  jinche_chijie: {
    id: 'jinche_chijie',
    name: '锦车持节',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage_boost', 'rampage', 'range_buff', 'skill_range_buff', 'heal'],
    output: [],
    roundStartChance: {
      chance: 50, // 50%（1 级 25%；包内 20029502 intel 25 → 成长 0.125/点）
      strategyScaled: true,
      growthRate: 0.125,
      output: [
        {
          kind: 'random_pick',
          count: 1, // 两种状态之一（50/50）
          options: [
            // 状态一：造成所有伤害大幅降低（极大值 −1000%），本回合内
            [
              {
                kind: 'inflict_status',
                targetSide: 'enemy',
                targetMode: 'random_single',
                status: { type: 'damage_boost', rate: -HUGE_MODIFIER_RATE, duration: 1, direction: 'caused', untilRoundEnd: true },
              },
            ],
            // 状态二：暴走 + 攻击距离 −2 + 主动战法距离 −2（同一目标三段，applyAll）
            [
              {
                kind: 'inflict_status',
                targetSide: 'enemy',
                targetMode: 'random_single',
                applyAll: true,
                status: [
                  { type: 'rampage', duration: 1 },
                  { type: 'range_buff', amount: -2, duration: 1 },
                  { type: 'skill_range_buff', amount: -2, duration: 1 },
                ],
              },
            ],
          ],
        },
      ],
      // 以上效果触发后：回合结束时额外恢复我军兵力最低单体 150%（受谋略，成长 0.125/点）
      roundEndOutput: [
        { kind: 'heal', rate: 150, strategyScaled: true, growthRate: 0.125, targetPick: 'lowest_troops_ally' },
      ],
    },
  },

  /**
   * 自擅江表（XP孙权·吴弓 h808 主战法）：主动 S（无准备），距离 5，敌我群体，发动率 50%。
   * 满级「对友军群体发动一次攻击（伤害率 60.0%）并恢复自身一定兵力（恢复率 120.0%，受谋略属性影响），
   *   随后对敌军群体发动一次猛烈的策略攻击（伤害率 160.0%，受谋略属性影响），每次发动后，
   *   此策略攻击的伤害率增加 30.0%（受谋略属性影响），可叠加，持续至战斗结束」；
   * 1 级：60.0% → 30.0% / 120.0% → 60.0% / 160.0% → 80.0% / 增加 30.0% → 15.0%。
   * 官方：scripts/skill_extra.json id 200283（主动 / S / 距离 5 / 敌我群体 / 兵种弓步骑；
   *   effect 标签 攻击伤害;急救;策略攻击伤害）。来源 https://stzb.163.com/m/skilllist/200283.html
   *
   * 口径（策略 A + 用户 2026-09-20 口径；推定处已标注）：
   *   ① **「对友军群体发动一次攻击」为官方原文、非笔误**（用户 2026-09-20 确认：确为对友军群体发动一次
   *      低伤害的攻击，后续还有效果）→ 段级 `targetSide:'ally'` + `targetMode:'group'`（2 目标，
   *      按仓库 `allies` 口径**含施法者自身**，**推定**：官方同句用「自身」指代恢复目标，可能暗示友军段不含自身）；
   *   ② 「恢复自身一定兵力（120%，受谋略）」→ `heal` + `target:'self'`，成长率官方未给 → `growthRate: 0`（基值）；
   *   ③ 「随后对敌军群体发动一次猛烈的策略攻击（160%，受谋略）」→ 段级 `targetSide:'enemy'` + `targetMode:'group'`（2 目标）；
   *   ④ 「每次发动后，**此策略攻击**的伤害率增加 30.0%（受谋略），可叠加，持续至战斗结束」→ **段级**
   *      `ratePerCast: 30`（新增：段级「每次发动后递增」，只作用于策略攻击段；友军伤害段不涨）；
   *      计数为「此前发动次数 × 30」（及锋而试同口径），受谋略成长率未给 → 基值 30 不缩放；
   *   ⑤ 三处受谋略段（恢复 120% / 策略 160% / 递增 30%）成长系数均未确认 → 基值不缩放
   *      → 登记 OFFLINE_MAIN_SKILLS → **武将下架**。
   */
  zishan_jiangbiao: {
    id: 'zishan_jiangbiao',
    name: '自擅江表',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.5, // 官方 50%
    triggerRateBoostPerCast: 0.03,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'heal', 'damage_boost'],
    output: [
      // ① 对友军群体（2 目标）发动一次低伤害攻击 60%（官方原文即为「友军」）
      { kind: 'physical_damage', rate: 60, targetSide: 'ally', targetMode: 'group', groupCount: 2 },
      // ② 恢复自身一定兵力 120%（受谋略未确认 → 基值）
      { kind: 'heal', target: 'self', rate: 120, strategyScaled: true, growthRate: 1.3 },
      // ③ 对敌军群体（2 目标）策略攻击 160%（受谋略未确认 → 基值），④ 每次发动后本段伤害率 +30%
      {
        kind: 'strategy_damage',
        rate: 200, growthRate: 1.8,
        strategyScaled: true,
        targetSide: 'enemy',
        targetMode: 'group',
        groupCount: 2,
        ratePerCast: 40,
      },
    ],
  },

  /**
   * 尽言直谏（田丰·群骑 h692 主战法）：指挥 S（二类指挥：自身每回合行动时判定），距离 3，友军群体，发动率 --。
   * 满级「自身每回合行动时，随机令友方群体 2 个主动战法在下次行动阶段发动率提升 10.0% 且造成的伤害增加 30.0%，
   *   若持续时间内任一战法发动，则下回合可选择 3 个主动战法」；1 级：5.0% / 15.0%（数量 2 → 3 同）。
   * 官方：scripts/skill_extra.json id 200966（指挥 / S / 距离 3 / 友军群体 / 兵种骑；
   *   effect 标签 主动战法伤害提高;发动率提高）。来源 https://stzb.163.com/m/skilllist/200966.html
   *
   * 口径（策略 A + 用户 2026-09-20 口径；推定处已标注）：
   *   ① 触发时机「自身每回合行动时」→ `phase:'round'` + `roundTrigger:'on_act'`；
   *   ② **持续时间（用户 2026-09-20 明确）**：「下次行动阶段」= 增益**持续到目标本次行动结束就消失**，
   *      非常规「持续一回合（到下次行动前）」→ 新引擎件 `expireAfterOwnAct`（原仅 trigger_boost 支持，
   *      本次扩到 damage_boost）→ 目标行动末由 `endUnitAct` 清除；
   *   ③ **作用对象粒度（2026-10-06 修）**：官方作用于「主动战法（槽）」—— 包内 target_description「友军群体」
   *      + 文案「随机令友方群体 **2 个主动战法**」⇒ 在**其他存活友军的主动战法槽池**里随机抽 **2 个槽位**
   *      （不是 2 名友军；同单位多槽可同时命中，合并成一个 `skillIds` 状态）；排除施法者，因其本回合已在行动、
   *      `expireAfterOwnAct` 会令自身增益立即失效。旧实现抽 2 名单位 → 该单位全部主动战法都吃（bug）；
   *   ④ 「若持续时间内任一战法发动，则下回合可选择 3 个」→ `allySlotBoost.firedCount:3`：
   *      窗口监视（`ctx.allySlotBoostWatch` + `triggerAllySlotBoostWatch`：被加持的**(单位, 战法)槽位**成功发动即置位），
   *      下一次行动按 2 / 3 取槽位数（**推定**：官方主语模糊，按「田丰下回合可选 3 个」实现）；
   *   ⑤ 官方描述**无「受…属性」段**（已核 200966 现页 + `scripts/skill_extra.json` 缓存：发动率 +10.0%、
   *      伤害 +30.0% 均为**固定值**）→ 无数值缺口 → **上架**（不登记 OFFLINE_MAIN_SKILLS）。
   */
  jinyan_zhijian: {
    id: 'jinyan_zhijian',
    name: '尽言直谏',
    type: 'command',
    phase: 'round',
    roundTrigger: 'on_act',
    range: 3,
    triggerRate: 1,
    targetMode: 'random_single',
    targetSide: 'ally',
    tags: ['trigger_boost', 'damage_boost'],
    output: [],
    // 行动时随机 2 名其他友军（窗口内曾发动 → 3 名）：主动战法发动率 +10% / 造成伤害 +30%，持续到其行动结束
    allySlotBoost: {
      baseCount: 2,
      firedCount: 3,
      triggerRate: 0.1,
      damageRate: 0.3,
    },
  },

  /**
   * 酒池肉林（董卓·汉步 h480 主战法）：指挥 S（一类指挥 prep，三段按回合窗口展开），距离 3，
   * 我军群体（有效距离内 3 个目标），发动率 --。
   * 满级「战斗开始后前 2 回合，使我军全体受到的所有伤害降低 32.0%（受防御属性影响），此效果结束后，
   *   将在 1 回合内使我军全体造成的所有伤害大幅度降低，第 4 回合开始，使自身造成攻击伤害时能够借此
   *   恢复相当于伤害值 35.0% 的兵力，持续直到战斗结束」；1 级：减伤 16.0% / 恢复 17.5%。
   * 官方：scripts/skill_extra.json id 200014（指挥 / S / 距离 3 / 我军群体3 / 兵种步；
   *   effect 标签 受到攻击伤害降低;受到策略攻击伤害降低;攻击伤害降低;策略攻击伤害降低;攻心）。
   *   来源 https://stzb.163.com/m/skilllist/200014.html
   *
   * 口径（策略 A + 用户 2026-09-20 口径；推定处已标注）：
   *   ① 段一（前 2 回合我军全体受到所有伤害 −32%，受防御）→ `initialOutput` + `damage_reduce`
   *      `duration: 2`（准备阶段施加按**回合末**递减 → 覆盖第 1~2 回合、第 3 回合行动前已失效，
   *      与用户口径「实则持续到第三回合行动前」一致）；「受防御属性影响」→ `defenseScaled`（成长率未确认 → 基值 32%）；
   *   ② 目标行「我军群体（有效距离内 3 个目标）」与描述「我军全体」冲突 → 按**描述**取 `targetMode:'all'`
   *      （策略 A ③；3 人队下两者等价）；
   *   ③ 段二（该效果结束后 1 回合内 = 第 3 回合）我军全体造成所有伤害大幅降低 → `roundStartRepeat.rounds:[3]`
   *      + `damage_boost` direction **caused**；「大幅度」= **极大值 −1000%（哨兵 HUGE_MODIFIER_RATE）**（用户 2026-09-20 口径），
   *      `duration: 1`（第 3 回合内生效、回合末递减）；
   *      ⚠️ `afterDelayedOutputs: true`（用户 2026-10-19 报障）：段二若在回合前准备阶段就挂上，
   *      同回合帝临回光的恐慌会在施加时把 −1000% 冻进 stored（整场只打 10%，看起来像「全局减伤」）；
   *      延到 `triggerDelayedOutputs` 之后再结算，仍覆盖第 3 回合的全部行动。
   *   ④ 段三（第 4 回合开始，自身造成**攻击伤害**时恢复伤害值 35.0%）→ `healOnDamage` 新增
   *      `selfOnly`（只对携带者自身的伤害）+ `startRound: 4`；**官方现页写明 35.0%（1 级 17.5%）**，
   *      与用户「吸血比例未知」的说法不同 → 按策略 A ①（官方现页 > 其他）取 35.0%，待用户复核；
   *   ⑤ 减伤受防御成长系数未给 → 基值不缩放 → 登记 OFFLINE_MAIN_SKILLS → **武将下架**。
   */
  jiuchi_roulin: {
    id: 'jiuchi_roulin',
    name: '酒池肉林',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['damage_reduce', 'damage_boost', 'heal'],
    output: [],
    // ① 战斗开始后前 2 回合：我军全体受到所有伤害 −32%（受防御未确认 → 基值）
    initialOutput: [
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        targetMode: 'all',
        status: { type: 'damage_reduce', rate: 0.32, growthRate: 0.25, duration: 2, defenseScaled: true },
      },
    ],
    // ③ 第 3 回合：我军全体造成的所有伤害大幅降低（极大值 −1000%）
    // ⚠️ afterDelayedOutputs：晚于同回合的一类指挥延迟效果（帝临回光恐慌快照），否则 −1000% 会被 DoT 冻住整场
    roundStartRepeat: {
      rounds: [3],
      afterDelayedOutputs: true,
      output: [
        {
          kind: 'inflict_status',
          targetSide: 'ally',
          targetMode: 'all',
          status: { type: 'damage_boost', rate: -HUGE_MODIFIER_RATE, duration: 1, direction: 'caused' },
        },
      ],
    },
    // ④ 第 4 回合开始：自身造成攻击伤害时恢复伤害值 35% 的兵力（受谋略缩放但官方未给系数 → growthRate 0 基值）
    healOnDamage: { healRate: 35, selfOnly: true, startRound: 4 },
  },
  // ─────────── 典藏战法 · 第一批（9 个，2026-09-21 批次）───────────

  /**
   * 河内世泽（典藏 S 主动）：距离 4，发动率满级 35%（官方区间 25%~35% 取上界），目标「敌军群体（有效距离内 1-2 个目标）」。
   * 官方：随机发动落雷、迷阵、溃堤、夹攻中的一种，并再次随机发动伐谋、雀伏、火辎、毒泉中的一种。
   *   发动的战法有效距离为 4，并跳过准备回合，每个战法的效果与原战法在同等级下效果相同。
   *   来源 https://stzb.163.com/m/skilllist/200847.html（scripts/skill_extra.json id 200847）。
   * 引擎配套：新增 `chainSkillPickGroups`（随机战法组）——每组随机取 1 个已注册主动战法，
   *   按**被引用战法自身**的 targetSide / targetMode / groupCount 选靶（「效果与原战法同等级」），
   *   选敌距离统一取本战法 range 4；准备段跳过（只执行 output）。
   * 推定：本战法自身目标池（group 2）仅作发动门槛；「有效距离内 1-2 个目标」按各被随机战法自身口径结算
   *   （落雷 / 迷阵 / 伐谋 / 雀伏 = 随机单体，溃堤 / 夹攻 / 火辎 / 毒泉 = 群体 2）。
   */
  heneishize: {
    id: 'heneishize',
    name: '河内世泽',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: 2,
    tags: ['damage', 'confusion', 'rampage', 'debuff_attack', 'debuff_strategy', 'panic', 'burning'],
    output: [
      // 【追加】司马懿发动此战法后，自身受到的所有伤害降低 10%，持续 1 回合。
      // 依据：客户端资源表槽 23–28（effect_id 522/524 **成对** = 受攻击 / 受谋略两条减伤轨，
      //   值 10、`available_round` 1、`lock_flag = 100472` 即锁定司马懿本人）。
      //   「同名的多张卡都算」按仓库惯例走 `casterNames`（关羽 / 司马师同款）。
      {
        kind: 'conditional',
        require: { casterNames: ['司马懿'] },
        outputs: [
          {
            kind: 'inflict_status',
            status: { type: 'damage_reduce', rate: 0.1, duration: 1, damageType: 'physical' },
            target: 'self',
          },
          {
            kind: 'inflict_status',
            status: { type: 'damage_reduce', rate: 0.1, duration: 1, damageType: 'strategy' },
            target: 'self',
          },
        ],
      },
    ],
    chainSkillPickGroups: [
      { skillIds: ['luolei', 'mizhen', 'kuidi', 'jiagong'] },
      { skillIds: ['famou', 'quefu', 'huoozi', 'duquan'] },
    ],
  },

  /**
   * 汜水关（典藏 A 主动）：距离 5，发动率 30%，目标「敌军单体」。
   * 官方【常规】立即触发目标敌军单体由汜水关带来的动摇效果。同时对其发动一次攻击（伤害率 180.0%），
   *   并使其陷入动摇状态，每回合产生逃兵（伤害率 130.0%），可生效 3 次。
   *   【追加】关羽发动此战法时，动摇生效时将同时移除目标的有益效果。
   *   来源 https://stzb.163.com/m/skilllist/200814.html（id 200814；1 级 90% / 65%）。
   * 口径：①「动摇」= 仓库独立物理 DoT `unrest`（险途暗渡 / 游击 / 浴血 / 雪奋短兵 / 威震逍遥 / 九变之利同），
   *   伤害按物理公式（攻击 × 0.4 无随机 + 攻防差 + 兵力基础 = 普通攻击 1/3），不再映射成恐慌（panic，谋略 DoT）；
   *   「可生效 3 次」= duration 3（3 次行动跳伤）；
   *   ②「立即触发…动摇效果」复用 `inflict_status.detonate`（烈火焚舟同款：结算剩余次数 × 每次伤害后重挂）；
   *   ③ 追加（关羽，同名多张卡都算）→ `conditional` 分支二选一，命中分支的动摇带 `clearBuffsOnTick`
   *   （每次跳伤时按来源优先级移除目标有益效果，见 `removeBeneficialStatuses`）。
   * 成长率：官方全文未写「受某属性影响」→ 无缩放段（不写 growthRate，按基值结算）。
   */
  sishuiguan: {
    id: 'sishuiguan',
    name: '汜水关',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.3,
    targetMode: 'random_single',
    tags: ['damage', 'unrest'],
    output: [
      // ① 立即触发（引爆）本战法此前施加的动摇 + 重新施加「3 次」动摇；【追加】关羽：动摇生效时移除有益
      {
        kind: 'conditional',
        require: { casterNames: ['关羽'] },
        outputs: [
          {
            kind: 'inflict_status',
            status: { type: 'unrest', rate: 130, duration: 3, clearBuffsOnTick: true },
            detonate: { rate: 130, duration: 3, adjacent: false },
          },
        ],
      },
      {
        kind: 'conditional',
        unless: { casterNames: ['关羽'] },
        outputs: [
          {
            kind: 'inflict_status',
            status: { type: 'unrest', rate: 130, duration: 3 },
            detonate: { rate: 130, duration: 3, adjacent: false },
          },
        ],
      },
      // ② 同时对其发动一次攻击 180%（攻击伤害）
      { kind: 'physical_damage', rate: 180 },
    ],
  },

  /**
   * 桃园结义（典藏 S 指挥·一类）：距离 3，目标「我军单体」。
   * 官方【常规】战斗开始后前 4 回合，每回合为我军单体兵力最低的武将恢复一次伤兵
   *   （恢复率 160.0%，受谋略属性影响）；第 5 回合起，每回合对距离 4 以内的敌军单体兵力最低的武将
   *   发动一次策略攻击（伤害率 120.0%，受谋略属性影响）。
   *   【追加】若我军 3 名武将阵营相同，第 5 回合起，前锋、中军会交替援护友军群体。
   *   来源 https://stzb.163.com/m/skilllist/200784.html（id 200784；1 级 80% / 60%）。
   * 口径：一类指挥 `roundStartRepeat`（每回合 `round_start` 后、单位行动前结算一次）；分回合窗口 /
   *   奇偶交替由 `conditional` 段级条件表达——
   *   ① 恢复 → `heal.targetPick:'lowest_troops_ally'`（我军当前兵力最低单体，含施法者自身）；
   *   ② 策略攻击 → 段级 `range: 4` + `targetPick:'lowest_troops_in_range'`（距离 4 内兵力最低敌军）；
   *   ③ 追加交替援护 → `teamFactionSame` + `parity`（0 = 第 5、7… 回合前锋，1 = 第 6、8… 回合中军），
   *      用 `inflict_status.positions`（targetSide:'ally'）把 `cover` 挂到该站位友军（无 protectId = 援护友军全体）。
   * 成长率未确认：恢复 160% / 策略 120%「受谋略」官方未给系数 → `strategyScaled` 标记在、
   *   `heal.growthRate: 0`（必填字段取基值）→ 登记 `OFFLINE_LEARNABLE_SKILLS`（下架）。
   */
  taoyuanjieyi: {
    id: 'taoyuanjieyi',
    name: '桃园结义',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['heal', 'damage', 'cover'],
    output: [],
    roundStartRepeat: {
      output: [
        // ① 前 4 回合：我军兵力最低单体恢复一次伤兵（160% 受谋略，成长率未确认 → 基值）
        {
          kind: 'conditional',
          require: { startRound: 1, endRound: 4 },
          outputs: [
            {
              kind: 'heal',
              rate: 185,
              strategyScaled: true,
              growthRate: 0.925,
              targetSide: 'ally',
              targetPick: 'lowest_troops_ally',
            },
          ],
        },
        // ② 第 5 回合起：距离 4 以内敌军兵力最低单体策略攻击 120%（受谋略，成长率未确认 → 留空基值）
        {
          kind: 'conditional',
          require: { startRound: 5 },
          outputs: [
            {
              kind: 'strategy_damage',
              rate: 140,
              strategyScaled: true,
              growthRate: 0.8,
              range: 4,
              targetPick: 'lowest_troops_in_range',
            },
          ],
        },
        // ③【追加】我军 3 将阵营相同：第 5 回合起前锋 / 中军交替援护友军群体（cover 挂该站位友军）
        {
          kind: 'conditional',
          require: { teamFactionSame: true, startRound: 5, parity: 0 },
          outputs: [
            {
              kind: 'inflict_status',
              targetSide: 'ally',
              positions: ['前锋'],
              status: { type: 'cover', duration: 1 },
            },
          ],
        },
        {
          kind: 'conditional',
          require: { teamFactionSame: true, startRound: 5, parity: 1 },
          outputs: [
            {
              kind: 'inflict_status',
              targetSide: 'ally',
              positions: ['中军'],
              status: { type: 'cover', duration: 1 },
            },
          ],
        },
      ],
    },
  },

  /**
   * 枭雄（典藏 B 被动）：距离 1，目标「自己」。
   * 官方【常规】战斗前 4 回合，每回合有 90.0% 的几率使自身处于洞察状态，免疫混乱、怯战、暴走和挑衅效果，
   *   在此期间无法发动主动战法。【追加】曹操发动此战法时，自身攻击、防御、谋略属性提升 10.0%。
   *   来源 https://stzb.163.com/m/skilllist/200788.html（id 200788；1 级 45% / 5%）。
   * 口径：① 常规 = 被动 `roundStartRepeat`（前 4 回合）+ `chance_group` 0.9：命中后**先**施加自身犹豫
   *   （= 无法发动主动战法）、**再**施加洞察——顺序不可颠倒（洞察会拦截其后施加的控制；
   *   官方是「免疫控制但自缚主动」，不是把犹豫也免疫掉）；
   *   ② 追加（曹操）= `timing:'battle_start'` 的 output + `conditional.require.casterNames`，
   *   攻/防/谋 +10%（`percent:true`，按当前生效属性结算）；官方未写持续回合 → duration 999（整场，推定）。
   * 引擎配套：`insight` 拦截清单补入 `taunt`（官方【洞察】原文即含「挑衅」，此前引擎只拦四类控制）。
   */
  xiaoxiong: {
    id: 'xiaoxiong',
    name: '枭雄',
    type: 'passive',
    triggerRate: 1,
    timing: 'battle_start',
    range: 1,
    targetMode: 'self',
    tags: ['insight', 'hesitation', 'attack_buff', 'defense_buff', 'strategy_buff'],
    // 【追加】曹操：攻/防/谋 +10%（持续至战斗结束，推定）
    output: [
      {
        kind: 'conditional',
        require: { casterNames: ['曹操'] },
        outputs: [
          {
            kind: 'inflict_status',
            target: 'self',
            applyAll: true,
            status: [
              { type: 'attack_buff', amount: 10, duration: 999, percent: true },
              { type: 'defense_buff', amount: 10, duration: 999, percent: true },
              { type: 'strategy_buff', amount: 10, duration: 999, percent: true },
            ],
          },
        ],
      },
    ],
    // 【常规】前 4 回合每回合 90%：先犹豫（自缚主动）再洞察（免疫控制）
    roundStartRepeat: {
      endRound: 4,
      output: [
        {
          kind: 'chance_group',
          chance: 0.9,
          outputs: [
            { kind: 'inflict_status', target: 'self', status: { type: 'hesitation', duration: 1 } },
            { kind: 'inflict_status', target: 'self', status: { type: 'insight', duration: 1 } },
          ],
        },
      ],
    },
  },

  /**
   * 凤仪亭（典藏 A 主动）：距离 4，发动率 40%，目标「自己」。
   * 官方【常规】自身攻击造成的伤害提高 20.0%，受到伤害后可额外叠加 3 次，持续 2 回合，
   *   下一回合行动前对距离 4 以内的敌方单体发动一次猛攻（伤害率 288.0%）。
   *   【追加】若我军 3 名武将兵种相同，攻击伤害提高效果增加至 25.0%，在此期间自身无法恢复兵力。
   *   来源 https://stzb.163.com/m/skilllist/200789.html（id 200789；1 级 10% / 144%）。
   * 口径：① 增伤 = `damage_boost`（direction:'caused'、damageType:'physical'、持续 2 回合）
   *   + 新增 `hurtStackPer`（每受到 1 次实际扣兵伤害 +1 层，上限 `maxStacks: 4` = 初始 1 层 + 额外 3 次）；
   *   ②「下一回合行动前」= `schedule_strike`（战法 targetMode:'self' → 排入施法者自身的延迟队列，
   *   下次行动开始前由本战法打出一段 `physical_damage`，段级 targetSide:'enemy' + targetMode:'random_single' 重选敌军）；
   *   ③ 追加 = `teamTroopSame` 分支二选一：25% 增伤 + 自身 `siege`（无法恢复兵力）。
   * 推定：每层 +20%（追加时 +25%），最多 4 层（1 + 额外 3）。
   */
  fengyiting: {
    id: 'fengyiting',
    name: '凤仪亭',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'self',
    tags: ['damage_boost', 'damage', 'siege'],
    output: [
      // ①【常规】攻击伤害提高 20%：初始 1 层，受击可再叠 3 层
      {
        kind: 'conditional',
        unless: { teamTroopSame: true },
        outputs: [
          {
            kind: 'inflict_status',
            target: 'self',
            status: {
              type: 'damage_boost',
              rate: 0.2,
              duration: 2,
              direction: 'caused',
              damageType: 'physical',
              maxStacks: 4,
              hurtStackPer: 0.2,
            },
          },
        ],
      },
      // ①【追加】3 将兵种相同：每层 25%，且自身在此期间无法恢复兵力（围困）
      {
        kind: 'conditional',
        require: { teamTroopSame: true },
        outputs: [
          {
            kind: 'inflict_status',
            target: 'self',
            status: {
              type: 'damage_boost',
              rate: 0.25,
              duration: 2,
              direction: 'caused',
              damageType: 'physical',
              maxStacks: 4,
              hurtStackPer: 0.25,
            },
          },
          { kind: 'inflict_status', target: 'self', status: { type: 'siege', duration: 2 } },
        ],
      },
      // ② 下一回合行动前：对距离 4 以内敌方单体猛攻 288%
      {
        kind: 'schedule_strike',
        output: [
          { kind: 'physical_damage', rate: 288, targetSide: 'enemy', targetMode: 'random_single' },
        ],
      },
    ],
  },

  /**
   * 人中吕布（典藏 A 主动·1 回合准备）：距离 5，发动率 35%，目标「敌军群体（有效距离内 2-3 个目标）」。
   * 官方【常规】1 回合准备，对敌军群体发动一次猛烈攻击（伤害率 200.0%），并使敌军群体 2~3 目标
   *   弓兵攻击距离 -2，骑兵发动主动战法造成的伤害降低 50.0%，步兵无法恢复兵力，效果持续 1 回合。
   *   【追加】吕布发动此战法造成的伤害无视兵种相克。
   *   来源 https://stzb.163.com/m/skilllist/200834.html（id 200834；1 级 100%）。
   * 口径：① 目标数 `groupCount: [2,3]`（select_type=34：2 目标 2/3、3 目标 1/3，见 `GROUP_COUNT_WEIGHTS`）；
   *   ② 三条减益按**目标兵种**过滤（`inflict_status.troopTypes`）：弓兵攻击距离 −2 / 骑兵主动战法伤害 −50% /
   *   步兵围困，均持续 1 回合；
   *   ③ 追加（吕布，同名多张卡都算）→ `conditional` 二选一的 `ignoresTroopCounter`。
   */
  renzhonglvbu: {
    id: 'renzhonglvbu',
    name: '人中吕布',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: [2, 3],
    tags: ['damage', 'debuff_speed', 'damage_boost', 'siege'],
    output: [
      // ① 猛烈攻击 200%（【追加】吕布：无视兵种相克）
      {
        kind: 'conditional',
        require: { casterNames: ['吕布'] },
        outputs: [{ kind: 'physical_damage', rate: 200, ignoresTroopCounter: true }],
      },
      {
        kind: 'conditional',
        unless: { casterNames: ['吕布'] },
        outputs: [{ kind: 'physical_damage', rate: 200 }],
      },
      // ② 弓兵攻击距离 -2（1 回合）
      {
        kind: 'inflict_status',
        troopTypes: ['archer'],
        status: { type: 'range_buff', amount: -2, duration: 1 },
      },
      // ③ 骑兵发动主动战法造成的伤害降低 50%（1 回合）
      {
        kind: 'inflict_status',
        troopTypes: ['cavalry'],
        status: { type: 'damage_boost', rate: -0.5, duration: 1, direction: 'caused', skillTypes: ['active'] },
      },
      // ④ 步兵无法恢复兵力（围困，1 回合）
      {
        kind: 'inflict_status',
        troopTypes: ['infantry'],
        status: { type: 'siege', duration: 1 },
      },
    ],
  },

  /**
   * 鼎足江东（典藏 A 主动）：距离 2，发动率 40%，目标「我军群体（有效距离内 2 个目标）」。
   * 官方【常规】恢复我军群体一定兵力（恢复率 75.0%，受谋略属性影响），并使其进入休整状态每回合恢复
   *   一定兵力（恢复率 75.0%，受谋略属性影响），持续 1 回合。同时我军群体进行攻击和策略攻击时的伤害提高
   *   17.0%（受谋略属性影响），持续 2 回合。
   *   【追加】若我军 3 名武将兵种相同，休整效果变为立即恢复一定兵力（恢复率 75.0%，受谋略属性影响）。
   *   来源 https://stzb.163.com/m/skilllist/200844.html（id 200844；1 级 37.5% / 8.5%）。
   * 口径：① 立即恢复 = `heal`；② 休整 = `rest`（挂上时冻结每次恢复值，与既有休整战法口径一致）；
   *   ③ 增伤 = `damage_boost`（direction:'caused'，攻击 + 策略通类即不限 damageType）；
   *   ④ 追加 = `teamTroopSame` 二选一：休整段 → 等额立即恢复段。
   * 成长率未确认：三段「受谋略」官方均未给系数 → `strategyScaled` 标记在、`growthRate` 留空
   *   （heal / rest 必填字段给 0 = 取基值）→ 登记 `OFFLINE_LEARNABLE_SKILLS`（下架）。
   */
  dingzujiangdong: {
    id: 'dingzujiangdong',
    name: '鼎足江东',
    type: 'active',
    prepare: false,
    range: 2,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    tags: ['heal', 'rest', 'damage_boost'],
    output: [
      // ① 立即恢复 75%（受谋略，成长率未确认 → growthRate 0 基值）
      { kind: 'heal', rate: 75, strategyScaled: true, growthRate: 0.75 },
      // ② 休整 75%（受谋略，成长率未确认 → 0）持续 1 回合；【追加】3 将兵种相同 → 改为立即恢复同额
      {
        kind: 'conditional',
        unless: { teamTroopSame: true },
        outputs: [
          {
            kind: 'inflict_status',
            status: { type: 'rest', rate: 75, growthRate: 0.75, duration: 1, strategyScaled: true },
          },
        ],
      },
      {
        kind: 'conditional',
        require: { teamTroopSame: true },
        outputs: [{ kind: 'heal', rate: 75, strategyScaled: true, growthRate: 0.75 }],
      },
      // ③ 进行攻击和策略攻击时的伤害提高 17%（受谋略，成长率未确认 → 留空基值）持续 2 回合
      {
        kind: 'inflict_status',
        status: { type: 'damage_boost', rate: 0.17, duration: 2, direction: 'caused', strategyScaled: true, growthRate: 0.125 },
      },
    ],
  },

  /**
   * 单骑救主（典藏 A 指挥·一类）：距离 5，目标「自己」。
   * 官方【常规】每次受到伤害后，有 100.0% 几率使我军单体进入规避状态，免疫接下来受到的 1 次伤害，
   *   同时使敌方单体造成的所有伤害下降 25.0%（受防御属性影响），持续 1 回合。该效果可触发 7 次。
   *   【追加】赵云发动此战法时，战斗开始后前 2 回合免疫怯战效果。
   *   来源 https://stzb.163.com/m/skilllist/200862.html（id 200862；1 级 50% / 12.5%）。
   * 口径（用户 2026-09-21 确认）：触发者 = **施法者自身**受伤（目标栏「自己」）。
   *   受击段 `onHurt{ victim:'self', maxTriggers: 7 }` → 随机我军单体 1 层规避（`evasion`）+ 随机敌军单体
   *   「造成伤害降低 25%（受防御）」持续 1 回合；追加 = `initialOutput` + `conditional.require.casterNames:['赵云']`
   *   + `cowardice_immune` duration 2（前 2 回合）。
   * 成长率未确认：25%「受防御属性影响」官方未给系数 → `defenseScaled` 在、`growthRate` 留空 → 登记下架名单。
   */
  danqijiuzhu: {
    id: 'danqijiuzhu',
    name: '单骑救主',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['evasion', 'damage_reduce', 'cowardice_immune'],
    output: [],
    // 【追加】赵云：战斗开始后前 2 回合免疫怯战
    initialOutput: [
      {
        kind: 'conditional',
        require: { casterNames: ['赵云'] },
        outputs: [
          { kind: 'inflict_status', target: 'self', status: { type: 'cowardice_immune', duration: 2 } },
        ],
      },
    ],
    // 【常规】自身每次受到伤害后（100%，共 7 次）：随机我军单体规避 + 随机敌军单体造成伤害降低 25%
    onHurt: {
      victim: 'self',
      rate: 1,
      maxTriggers: 7,
      applyTo: 'victim',
      output: [
        {
          kind: 'inflict_status',
          targetSide: 'ally',
          targetMode: 'random_single',
          status: { type: 'evasion', stacks: 1 },
        },
        {
          kind: 'inflict_status',
          targetSide: 'enemy',
          targetMode: 'random_single',
          status: {
            type: 'damage_boost',
            rate: -0.25,
            duration: 1,
            direction: 'caused',
            defenseScaled: true,
            growthRate: 0.125,
          },
        },
      ],
    },
  },

  /**
   * 火烧连营（典藏 S 主动·1 回合准备）：距离 5，发动率 35%，目标「敌军群体（有效距离内 3 个目标）」。
   * 官方【常规】准备 1 回合，使敌军全体陷入 1 回合的围困状态，随后对敌军单体造成 3 次火攻
   *   （伤害率 50.0%，受谋略属性影响），每次目标独立判定，火攻会使目标受到的火攻和持续性伤害提升 5.0%
   *   （受谋略属性影响），可叠加，持续到战斗结束；随后使敌军全体陷入燃烧状态（伤害率 120.0%，受谋略属性影响），
   *   持续 1 回合。
   *   【追加】陆逊发动此战法时，陷入燃烧状态调整为陷入恐慌状态（伤害率 120.0%，受谋略属性影响），持续 1 回合。
   *   来源 https://stzb.163.com/m/skilllist/200263.html（id 200263；1 级 25% / 2.5% / 60%）。
   * 口径：① 围困 = `siege`（敌军全体，1 回合）；
   *   ② 3 次火攻 = 3 条独立 `strategy_damage`，`dotFormula: true`（立即结算的火攻口径，火积先例，
   *     命中上下文带 `dotType:'burning'` 参与「受到的燃烧/持续伤害提升」过滤），各带
   *     `targetMode:'random_single'` → 每次目标独立判定；
   *   ③ 每条火攻后紧跟一条 `sameTargetsAsLastDamage` 的受伤提升（火攻 + 持续性伤害 = `dotTypes` 全 5 类，
   *     `stack: true` 同源可叠加、持续至战斗结束）；
   *   ④ 燃烧 / 恐慌二选一（`conditional` 按陆逊）。
   * 成长率未确认：三段「受谋略」官方均未给系数 → `growthRate` 留空（DoT 必填给 0 = 取基值）→ 登记下架名单。
   */
  huoshaolianying: {
    id: 'huoshaolianying',
    name: '火烧连营',
    type: 'active',
    prepare: true,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'group',
    groupCount: 3,
    tags: ['siege', 'damage', 'burning', 'panic', 'damage_boost'],
    output: [
      // ① 敌军全体围困 1 回合（无法恢复兵力）
      { kind: 'inflict_status', targetSide: 'enemy', targetMode: 'all', status: { type: 'siege', duration: 1 } },
      // ② 3 次火攻 50%（受谋略，成长率未确认 → 留空基值），每次目标独立判定 + 各自挂「受到火攻/持续伤害提升 5%」
      {
        kind: 'strategy_damage',
        rate: 50,
        strategyScaled: true,
        growthRate: 0.5,
        dotFormula: true,
        targetMode: 'random_single',
      },
      {
        kind: 'inflict_status',
        sameTargetsAsLastDamage: true,
        status: {
          type: 'damage_boost',
          rate: 0.05,
          duration: 999,
          direction: 'taken',
          strategyScaled: true,
          growthRate: 0.025,
          dotTypes: ['burning', 'sorcery', 'panic', 'curse', 'ignite'],
          stack: true,
        },
      },
      {
        kind: 'strategy_damage',
        rate: 50,
        strategyScaled: true,
        growthRate: 0.5,
        dotFormula: true,
        targetMode: 'random_single',
      },
      {
        kind: 'inflict_status',
        sameTargetsAsLastDamage: true,
        status: {
          type: 'damage_boost',
          rate: 0.05,
          duration: 999,
          direction: 'taken',
          strategyScaled: true,
          growthRate: 0.025,
          dotTypes: ['burning', 'sorcery', 'panic', 'curse', 'ignite'],
          stack: true,
        },
      },
      {
        kind: 'strategy_damage',
        rate: 50,
        strategyScaled: true,
        growthRate: 0.5,
        dotFormula: true,
        targetMode: 'random_single',
      },
      {
        kind: 'inflict_status',
        sameTargetsAsLastDamage: true,
        status: {
          type: 'damage_boost',
          rate: 0.05,
          duration: 999,
          direction: 'taken',
          strategyScaled: true,
          growthRate: 0.025,
          dotTypes: ['burning', 'sorcery', 'panic', 'curse', 'ignite'],
          stack: true,
        },
      },
      // ③ 敌军全体燃烧 120%（受谋略，成长率未确认 → 0 基值）1 回合；【追加】陆逊 → 恐慌
      {
        kind: 'conditional',
        require: { casterNames: ['陆逊'] },
        outputs: [
          {
            kind: 'inflict_status',
            targetSide: 'enemy',
            targetMode: 'all',
            status: { type: 'panic', rate: 120, growthRate: 1.2, duration: 1 },
          },
        ],
      },
      {
        kind: 'conditional',
        unless: { casterNames: ['陆逊'] },
        outputs: [
          {
            kind: 'inflict_status',
            targetSide: 'enemy',
            targetMode: 'all',
            status: { type: 'burning', rate: 120, growthRate: 1.2, duration: 1 },
          },
        ],
      },
    ],
  },
  // ─────────── 典藏战法 · 第二批（5 个，2026-09-21 批次）───────────

  /**
   * 威震逍遥（典藏 A 主动）：距离 4，发动率 30%，目标「敌军群体（有效距离内 2 个目标）」。
   * 官方【常规】使敌军群体陷入动摇状态，发动或受到普通攻击后产生一定逃兵（伤害率 125.0%），
   *   该效果最多生效 2 次，持续 2 回合。同时使其受到的攻击伤害提升 24.0%（受速度属性影响），
   *   持续 2 回合。以上效果无法被移除。
   *   【追加】张辽发动此战法时，动摇效果无视规避。
   *   来源 https://stzb.163.com/m/skilllist/200926.html（id 200926；1 级 62.5% / 12%）。
   * 口径（用户 2026-09-21 确认）：动摇落为**物理 DoT** `unrest{ triggerOnBasic: true }`——
   *   携带者**发动或受到普通攻击后**各跳 1 次逃兵（`charges: 2` 用尽即移除），与仓库既有
   *   「行动时每回合跳伤」动摇（险途暗渡 / 游击 / 浴血）互不影响；该口径的动摇**可被规避**
   *   （张辽【追加】`ignoresEvasionOnTick` 豁免）。
   *   受伤提升 = `damage_boost`（direction:'taken'、damageType:'physical'、speedScaled、无 growthRate）。
   *   「以上效果无法被移除」→ 两条状态均带 `undispellable`（remove_buffs / remove_debuffs /
   *   remove_by_source_skill_type 均跳过）。
   * 成长率未确认：24%「受速度属性影响」官方未给系数 → 按基值；动摇 125% 为物理 DoT（攻击进入公式），
   *   不需要 growthRate → 仍登记 `OFFLINE_LEARNABLE_SKILLS`（下架，待 24% 成长率）。
   */
  weizhen_xiaoyao: {
    id: 'weizhen_xiaoyao',
    name: '威震逍遥',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.3,
    targetMode: 'group',
    groupCount: 2,
    tags: ['unrest', 'damage_boost'],
    output: [
      // ① 动摇（普攻触发，最多 2 次、持续 2 回合，不可移除）；【追加】张辽：无视规避
      {
        kind: 'conditional',
        require: { casterNames: ['张辽'] },
        outputs: [
          {
            kind: 'inflict_status',
            status: {
              type: 'unrest',
              rate: 125,
              duration: 2,
              triggerOnBasic: true,
              charges: 2,
              ignoresEvasionOnTick: true,
              undispellable: true,
            },
          },
        ],
      },
      {
        kind: 'conditional',
        unless: { casterNames: ['张辽'] },
        outputs: [
          {
            kind: 'inflict_status',
            status: {
              type: 'unrest',
              rate: 125,
              duration: 2,
              triggerOnBasic: true,
              charges: 2,
              undispellable: true,
            },
          },
        ],
      },
      // ② 受到的攻击伤害提高 24%（受速度，成长率未确认 → 基值）持续 2 回合，不可移除
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: 0.24,
          duration: 2,
          direction: 'taken',
          damageType: 'physical',
          speedScaled: true,
          growthRate: 0.1,
          undispellable: true,
        },
      },
    ],
  },

  /**
   * 当阳桥（典藏 S 主动·1 回合准备）：距离 4，发动率满级 40%（官方区间 25%~40% 取上界），目标「敌军单体」。
   * 官方【常规】1 回合准备，使敌军单体陷入混乱状态，持续 1~2 回合；使敌军群体 1 回合后陷入犹豫状态，
   *   持续 1 回合；使敌军群体 2 回合后陷入怯战状态，持续 1 回合。
   *   【追加】张飞发动此战法后，自身造成的主动战法伤害提升 10.0%，持续 3 回合。
   *   来源 https://stzb.163.com/m/skilllist/200888.html（id 200888；1 级 5%）。
   * 口径：① 混乱 = `confusion`（duration 区间 [1,2]，施加时掷）；② 追加（张飞）= `damage_boost`
   *   caused + `skillTypes:['active']` 持续 3 回合；
   *   ③ 「1 回合后 / 2 回合后」= 新增 `delayedRoundOutputs`：施法时按距离**锁定敌军群体**（用户
   *   2026-09-21 口径：锁定后阵亡跳过），到「当前回合 + N」的回合开始时由 `triggerPendingRoundOutputs`
   *   对尚存活锁定目标结算（犹豫 / 怯战各 1 回合）。
   */
  dangyangqiao: {
    id: 'dangyangqiao',
    name: '当阳桥',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'random_single',
    tags: ['confusion', 'hesitation', 'cowardice', 'damage_boost'],
    output: [
      // ① 敌军单体混乱 1~2 回合
      { kind: 'inflict_status', status: { type: 'confusion', duration: [1, 2] } },
      // ②【追加】张飞：自身造成的主动战法伤害提升 10%，持续 3 回合
      {
        kind: 'conditional',
        require: { casterNames: ['张飞'] },
        outputs: [
          {
            kind: 'inflict_status',
            target: 'self',
            status: { type: 'damage_boost', rate: 0.1, duration: 3, direction: 'caused', skillTypes: ['active'] },
          },
        ],
      },
    ],
    delayedRoundOutputs: [
      // ③ 1 回合后：敌军群体（施法时锁定 2 目标）犹豫 1 回合
      {
        afterRounds: 1,
        targetSide: 'enemy',
        targetMode: 'group',
        groupCount: 2,
        output: [{ kind: 'inflict_status', status: { type: 'hesitation', duration: 1 } }],
      },
      // ④ 2 回合后：敌军群体（施法时锁定 2 目标）怯战 1 回合
      {
        afterRounds: 2,
        targetSide: 'enemy',
        targetMode: 'group',
        groupCount: 2,
        output: [{ kind: 'inflict_status', status: { type: 'cowardice', duration: 1 } }],
      },
    ],
  },

  /**
   * 正始之变（典藏 S 指挥·一类）：距离 5，目标「自己」。
   * 官方【常规】战斗开始后，敌军全体累计造成 15 次伤害后，下回合自身发动以下两种效果：
   *   令敌军群体陷入犹豫状态，持续 1 回合；我军全体成功发动主动或追击战法后，有 100.0% 几率再次发动
   *   （跳过准备），持续 1 回合。
   *   【追加】司马懿、司马师或司马昭发动此战法时，犹豫效果生效后自身恢复一定兵力（恢复率 300.0%）。
   *   来源 https://stzb.163.com/m/skilllist/200244.html（id 200244；1 级 50% 发动 / 恢复 150%）。
   * 口径：① 计数 = `enemyDamageThreshold`（`applyDamage` 内按「伤害来源属于施法者对侧、实际扣兵 > 0」
   *   累计 15 次）→ 登记**下一回合开始**的 output（目标到点时重选敌军群体 2 目标）并开启 allyRecast
   *   窗口 1 回合；② 犹豫 = `inflict_status.hesitation` duration 1；
   *   ③ 追加（司马懿 / 司马师 / 司马昭，同名多张卡都算）= `conditional.casterNames` + `heal` 300% 自身
   *   （官方未写受属性 → `strategyScaled: false`、growthRate 0）；
   *   ④「再次发动」= `allyRecast` 扩展：`skillTypes:['active','pursuit']` + `everyCast`（每次成功释放都判）
   *   + 门槛窗口（未达标不生效）；再次发动跳过准备段、按同一战法再打一次（factor 1 = 不缩放）。
   */
  zhengshi_zhibian: {
    id: 'zhengshi_zhibian',
    name: '正始之变',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['hesitation', 'heal'],
    output: [],
    enemyDamageThreshold: {
      count: 15,
      windowRounds: 1,
      targetSide: 'enemy',
      targetMode: 'group',
      output: [
        // 敌军群体犹豫 1 回合
        { kind: 'inflict_status', status: { type: 'hesitation', duration: 1 } },
        // 【追加】司马家：犹豫效果生效后自身恢复一定兵力（恢复率 300%）
        {
          kind: 'conditional',
          require: { casterNames: ['司马懿', '司马师', '司马昭'] },
          outputs: [{ kind: 'heal', rate: 300, strategyScaled: false, growthRate: 0, target: 'self' }],
        },
      ],
    },
    // 我军全体成功发动主动 / 追击战法后 100% 再次发动（跳过准备），仅门槛达标后的那一回合生效
    allyRecast: { rate: 100, factor: 1, skillTypes: ['active', 'pursuit'], everyCast: true },
  },

  /**
   * 定军山（典藏 S 指挥·一类）：距离 5，目标「敌军群体（有效距离内 2 个目标）」。
   * 官方【常规】使敌军群体各自首个主动或追击战法的造成的伤害大幅降低。第四回合自身行动时，
   *   使我军攻击属性最高单体下 1 次攻击类主动或追击战法发动率提升 100.0%，同时使其主动战法的
   *   首次伤害或首次普通攻击有 40.0% 几率选中敌军大营。
   *   【追加】黄忠发动此战法时，选中敌军大营的几率提升至 50.0%。
   *   来源 https://stzb.163.com/m/skilllist/200293.html（id 200293；1 级 50% / 20%）。
   * 口径：①「各自首个主动或追击战法伤害大幅降低」= `damage_boost` caused `-HUGE_MODIFIER_RATE`（−1000%，仓库「大幅度」
   *   极大值口径）+ `skillTypes:['active','pursuit']` + `charges: 1`（每个目标各 1 次次数制，
   *   出伤害即消耗），duration 999 占位；
   *   ② 第 4 回合 = `onActSegments`（一类指挥行动时分段）：`trigger_boost`（rate 1 = +100 个百分点、
   *   `attackSkillsOnly`、`charges: 1` 下 1 次）+ `mark_position_snipe`（首次主动伤害 / 首次普攻按
   *   40%（黄忠 50%）选中敌军大营），受标者 = `targetPick:'highest_attack_ally'`。
   */
  dingjunshan: {
    id: 'dingjunshan',
    name: '定军山',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage_boost', 'trigger_boost'],
    output: [
      // ① 敌军群体各自首个主动 / 追击战法伤害大幅降低（每目标 1 次次数制）
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: -HUGE_MODIFIER_RATE,
          duration: 999,
          direction: 'caused',
          skillTypes: ['active', 'pursuit'],
          charges: 1,
        },
      },
    ],
    onActSegments: [
      {
        startRound: 4,
        endRound: 4,
        output: [
          // ② 我军攻击属性最高单体：下 1 次攻击类主动 / 追击战法发动率 +100%
          {
            kind: 'inflict_status',
            targetSide: 'ally',
            targetPick: 'highest_attack_ally',
            status: { type: 'trigger_boost', rate: 1, duration: 999, attackSkillsOnly: true, charges: 1 },
          },
          // ③ 其首次伤害 / 首次普攻选中敌军大营（40%；【追加】黄忠 50%）
          {
            kind: 'conditional',
            unless: { casterNames: ['黄忠'] },
            outputs: [
              { kind: 'mark_position_snipe', position: '大营', snipeChance: 0.4, targetPick: 'highest_attack_ally' },
            ],
          },
          {
            kind: 'conditional',
            require: { casterNames: ['黄忠'] },
            outputs: [
              { kind: 'mark_position_snipe', position: '大营', snipeChance: 0.5, targetPick: 'highest_attack_ally' },
            ],
          },
        ],
      },
    ],
  },

  /**
   * 七擒七纵（典藏 S 指挥·一类）：距离 5，目标「我军群体」。
   * 官方【常规】正式回合后，我军群体受到的前 7 次伤害或控制效果，每次都有 50.0% 几率规避或抵御，
   *   7 次结束后，有 100.0% 几率使造成伤害累计最高的敌军单体下回合造成所有伤害大幅降低。
   *   【追加】蜀阵营武将发动此战法时，7 次结束后，使造成累计伤害最高的敌军单体下 1 回合防御属性降低 10.0%。
   *   来源 https://stzb.163.com/m/skilllist/200298.html（id 200298；1 级 25% / 50% / 5%）。
   * 口径：① `instanceGuard`（我军**共享**计数 7 次：受到伤害实例 + 将被施加控制效果各计 1 次，
   *   无论判定成败；每次 50%（走携带者士气修正）——伤害命中 = 完全规避、控制命中 = 抵御不落状态）；
   *   ② 第 7 次计满立即惩罚「造成伤害累计最高的敌军单体」（`ctx.damageDealtTotals`）：
   *   下回合造成伤害大幅降低（caused `-HUGE_MODIFIER_RATE`，duration 1）；
   *   ③ 追加（蜀阵营）= `conditional.casterFactions:['蜀']` 追加防御 −10% 同回合。
   * 推定：① 「前 7 次」按**全队共享**计数（官方「我军群体受到的前 7 次」）；② 「控制效果」取引擎
   *   控制四类（混乱 / 暴走 / 怯战 / 犹豫）；③ 「抵御」对**一类指挥的预备 / 延迟判定**施加的控制不生效
   *   （用户口径）：战必断金 / 措手不及 / 白衣渡江的预备怯战、帝临回光延迟围困等不掷判定也不计次；
   *   一类指挥即时段与后续触发（合纵连横普攻后围困）、二类指挥、主动 / 追击 / 被动来源照常可抵御。
   */
  qiqin_qizong: {
    id: 'qiqin_qizong',
    name: '七擒七纵',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['evasion', 'damage_reduce', 'damage_boost'],
    output: [],
    instanceGuard: {
      count: 7,
      rate: 0.5,
      punish: [
        // 下回合造成所有伤害大幅降低（极大值口径）
        {
          kind: 'inflict_status',
          status: { type: 'damage_boost', rate: -HUGE_MODIFIER_RATE, duration: 1, direction: 'caused' },
        },
        // 【追加】蜀阵营武将：同时使其防御属性降低 10%（持续 1 回合）
        {
          kind: 'conditional',
          require: { casterFactions: ['蜀'] },
          outputs: [{ kind: 'inflict_status', status: { type: 'defense_buff', amount: -10, percent: true, duration: 1 } }],
        },
      ],
    },
  },

  // ═══════════════════════════════════════════════════════════════════
  // 拆解通用 · 后出 / 漏录批次（2026-09-27）：`dateyuan/通用战法待添加名单.md` §二 剩余 4 个 A/S
  // 官方数据来源 scripts/skill_extra.json（网易技能库）：袭屯夺气 200271 / 令无空悬 200280 /
  // 除恶务尽 200276 / 避锐治气 200291。
  // ═══════════════════════════════════════════════════════════════════

  /**
   * 袭屯夺气（A 主动·距离 4·发动率 35%·目标「敌军群体」）：
   * 对敌军群体发动一次策略攻击（伤害率 160.0%，受谋略属性影响），并使其陷入恐慌状态，
   * 在被成功施加属性下降效果时损失一定兵力（伤害率 87.0%，受谋略属性影响），最多生效 4 次，每种属性单独计算。
   * 官方 https://stzb.163.com/m/skilllist/200271.html（id 200271；1 级 80% / 43.5%）。
   * 口径：
   *   ① 策略攻击 160%（受谋略）→ `strategy_damage` + `strategyScaled`，官方未给系数 → `growthRate` 留空（按基值）；
   *   ②「恐慌」= 仓库既有口径映射 `panic` DoT，但触发条件为「被成功施加属性下降效果」→ 引擎新增
   *      `panic.triggerOnAttrDown`（行动时**不跳伤**），每次被施加属性下降时跳 1 次（沿用挂上时冻结的 stored 伤害）；
   *   ③「最多生效 4 次，每种属性单独计算」→ `chargesPerAttr: 4`，状态内 `attrDownCounts` 按
   *      攻击/防御/谋略/速度四类**各自**计数（任一属性到 4 次后该属性不再触发，其余属性照常）；
   *   ④ 官方未写持续回合 → `duration: 999`（持续到「4 次 × 4 属性」用尽或战斗结束，**推定**）；
   *   ⑤ 触发时点 = 属性状态「成功施加判定之前」（引擎唯一属性升降钩子点，与举贤决机 `triggerOnAttrChange` 同点）
   *      ——官方「被成功施加」字面应在冲突判定之后，本轮不做该细分，**推定**。
   * 成长率：策略 160% 与恐慌 87% 官方均只写「受谋略属性影响」未给系数 → DoT 必填字段给 0（按基值）
   *   → 登记 `listing.OFFLINE_LEARNABLE_SKILLS`（下架，待 `derive_growth_rate.mjs` 反解）。
   */
  xitun_duoqi: {
    id: 'xitun_duoqi',
    name: '袭屯夺气',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.35,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['damage', 'panic'],
    output: [
      { kind: 'strategy_damage', rate: 160, strategyScaled: true, growthRate: 1.5 },
      {
        kind: 'inflict_status',
        status: {
          type: 'panic',
          duration: 999,
          rate: 87,
          growthRate: 0.9,
          triggerOnAttrDown: true,
          chargesPerAttr: 4,
        },
      },
    ],
  },

  /**
   * 令无空悬（A 被动·距离 1·目标「自己」）：
   * 战斗中，自身每次试图发动主动战法时，使主动战法造成的下一次伤害提升 30.0%，此效果最多叠加 4 次；
   * 第 1、3、5、7 回合自身行动时，本回合内造成攻击或策略攻击伤害的主动战法发动率提升 10.0%。
   * 官方 https://stzb.163.com/m/skilllist/200280.html（id 200280；1 级 15% / 5%）。
   * 口径：
   *   ① 引擎新增 `BaseSkill.onActiveAttempt`（进入主动发动率判定即算「试图发动」，无论判定结果；
   *      与 `onPursuitAttempt` / `roundTrigger:'before_active'` 同口径：准备完成释放 / 混乱 / 犹豫不触发）；
   *   ②「下一次伤害提升 30%，最多叠加 4 次」= `damage_boost`（caused + `skillTypes:['active']`）+
   *      `stacks:1 / maxStacks:4 / charges:1 / chargesStack:true`——每次试图发动 +1 层并累加 rate，
   *      下一次主动战法伤害打出即**整条消耗**（与势无虚动 2026-09-19 用户确认的消耗制同款口径，**推定同源**）；
   *   ③ 第 1/3/5/7 回合 = `roundStartRepeat.oddRounds`（行动阶段自行判定，与鱼鳞 / 鹤翼同款）；
   *      「本回合内造成攻击或策略攻击伤害的主动战法发动率提升 10%」= `trigger_boost`
   *      (`rate:0.1, duration:1, skillTypes:['active'], damageSkillsOnly:true`)——
   *      `damageSkillsOnly` 即「可造成攻击伤害或策略伤害的战法」。
   * 全文无「受 XX 属性影响」→ 无成长率留空问题、不登记下架（**上架**）。
   */
  lingwu_kongxuan: {
    id: 'lingwu_kongxuan',
    name: '令无空悬',
    type: 'passive',
    timing: 'battle_start', // 登记走 battle_start；回合窗口段在 roundStartRepeat（行动阶段）
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage_boost', 'trigger_boost'],
    output: [],
    onActiveAttempt: {
      output: [
        {
          kind: 'inflict_status',
          target: 'self',
          status: {
            type: 'damage_boost',
            rate: 0.3,
            duration: 999,
            direction: 'caused',
            skillTypes: ['active'],
            stacks: 1,
            maxStacks: 4,
            charges: 1,
            chargesStack: true,
          },
        },
      ],
    },
    roundStartRepeat: {
      oddRounds: true,
      output: [
        {
          kind: 'inflict_status',
          target: 'self',
          status: {
            type: 'trigger_boost',
            rate: 0.1,
            duration: 1,
            skillTypes: ['active'],
            damageSkillsOnly: true,
          },
        },
      ],
    },
  },

  /**
   * 除恶务尽（S 指挥·一类·距离 5·目标「我军全体」）：
   * 前三回合，令我军全体处于怯战状态下的武将受到的所有伤害降低 30.0%；
   * 战斗开始后第四回合起，使我军全体每回合有 70.0% 几率可以进行两次普通攻击，持续至战斗结束。
   * 官方 https://stzb.163.com/m/skilllist/200276.html（id 200276；1 级 15% / 35%）。
   * 口径：
   *   ① 一类指挥（准备阶段释放一次）+ `retainAfterDeath`（施法者阵亡后效果仍生效，先驱 / 战必同口径）；
   *   ②「处于怯战状态下…受到的所有伤害降低」= `damage_reduce.requireSelfStatus: 'cowardice'`
   *      （人公将军 2026-09-18 新增的条件减伤，按携带者**当前**状态实时判定），「前三回合」= duration 3；
   *   ③「第四回合起每回合 70% 几率可以两次普攻」= `roundRepeat { startRound:4, endRound:8, rate:0.7 }`
   *      + `combo duration 1`（其疾如风同款）；`endRound: 8` = 本仓库战斗上限回合（措手不及先例），
   *      即「持续至战斗结束」（**推定**：官方只写「持续至战斗结束」）。
   * 全文无「受 XX 属性影响」→ 无成长率留空问题、不登记下架（**上架**）。
   */
  chue_wujin: {
    id: 'chue_wujin',
    name: '除恶务尽',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    tags: ['damage_reduce', 'combo'],
    initialOutput: [
      {
        kind: 'inflict_status',
        status: { type: 'damage_reduce', rate: 0.3, duration: 3, requireSelfStatus: 'cowardice' },
      },
    ],
    roundRepeat: { startRound: 4, endRound: 8, rate: 0.7 },
    output: [{ kind: 'inflict_status', status: { type: 'combo', duration: 1 } }],
  },

  /**
   * 避锐治气（S 指挥·一类·距离 5·目标「我军群体（有效距离内 2 个目标）」）：
   * 战斗开始后前 4 回合，我军群体受到伤害时，受到的伤害共计提升幅度每达到 50% 时，有 50.0% 几率触发以下效果：
   * 自身恢复一定兵力（恢复率 70.0%），并使敌军随机单体造成的所有伤害降低 10.0%，持续到战斗结束，
   * 伤害降低效果最多叠加 9 次；前 4 回合每回合结束时，我军群体将额外触发一次以上效果。
   * 官方 https://stzb.163.com/m/skilllist/200291.html（id 200291；1 级 35% / 5%）。
   * 口径：
   *   ① 引擎新增 `CommandSkill.takenMagnitudeTrigger`：本战法**锁定的我军目标**每受到 1 次伤害
   *      （实际扣兵 > 0），把该次伤害的**增减伤净幅度**（百分点，`buffMult(...) − 1`，与伏波扬砂
   *      `stacksConsume` 同口径——用户 2026-09-19 已确认「伤害共计提升幅度」= 总增伤与总减伤净合计）
   *      累入其**独立**计数器；每满 `threshold`（50）扣阈值并按 `chance`（走士气）判定，命中即触发；
   *   ② 触发效果以**受击者自身**为行动者结算：`heal`（恢复率 70%，官方未写受属性 → 不缩放）
   *      `target:'self'` 恢复自身 + 敌军随机单体 `damage_boost caused −10%`（`stack` 上限 9，duration 999
   *      = 持续到战斗结束）；
   *   ③「前 4 回合每回合结束时额外触发一次」= `roundEndExtra`（`triggerRoundEndCommands` 内对每个锁定目标
   *      直接触发一次，**不掷几率**）——官方只写「额外触发一次」，未写是否仍需 50% 判定/阈值累计，**推定**；
   *   ④ 累计按「每名锁定目标各自一份」计数（官方「我军群体受到伤害时…自身恢复」），**推定**。
   * 全文无「受 XX 属性影响」→ 无成长率留空问题、不登记下架（**上架**）。
   */
  birui_zhiqi: {
    id: 'birui_zhiqi',
    name: '避锐治气',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    retainAfterDeath: true,
    tags: ['heal', 'damage_boost'],
    output: [],
    takenMagnitudeTrigger: {
      threshold: 50,
      chance: 0.5,
      endRound: 4,
      roundEndExtra: true,
      output: [
        // 自身恢复一定兵力（恢复率 70%，官方未写受属性影响 → 不缩放）
        { kind: 'heal', rate: 70, strategyScaled: false, growthRate: 0, target: 'self' },
        // 敌军随机单体造成的所有伤害 −10%，持续到战斗结束，最多叠加 9 次
        {
          kind: 'inflict_status',
          targetSide: 'enemy',
          targetMode: 'random_single',
          status: {
            type: 'damage_boost',
            rate: -0.1,
            duration: 999,
            direction: 'caused',
            stack: true,
            maxStacks: 9,
          },
        },
      ],
    },
  },

  // ═══════════════════════════════════════════════════════════════════
  // 典籍战法批次（2026-09-27）：`dateyuan/通用战法待添加名单.md` §三（20 张，兑换典籍后拆解、任意武将可学）
  // 官方数据来源 scripts/skill_extra.json：合众 200822 / 疾战 200819 / 并进 200827 / 励军 200821 / 反间 200818
  // ═══════════════════════════════════════════════════════════════════

  /**
   * 合众（B 被动·距离 1·目标「自己」）：
   * 战斗中可以优先行动，每 2 回合恢复自身一定兵力（恢复率 260.0%）。
   * 官方 https://stzb.163.com/m/skilllist/200822.html（id 200822；1 级 130%）。
   * 口径：
   *   ①「优先行动」= `PassiveSkill.priorityRounds: 999`（甘宁 侵掠如火「全程先手」同款）；
   *   ②「每 2 回合」= `roundStartRepeat.rounds: [2,4,6,8]`（引擎本轮为**被动** roundStartRepeat 补上
   *      `rounds` 过滤——原先只有一类指挥支持；8 = 本仓库战斗上限回合，**推定**）；
   *   ③ 恢复率 260% 官方未写受属性 → `strategyScaled:false, growthRate:0`（不缩放）。
   * 全文无「受 XX 属性影响」→ 登记上架（**可学习战法池可见**）。
   */
  hezhong: {
    id: 'hezhong',
    name: '合众',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    priorityRounds: 999,
    tags: ['heal'],
    output: [],
    roundStartRepeat: {
      rounds: [2, 4, 6, 8],
      output: [{ kind: 'heal', rate: 260, strategyScaled: false, growthRate: 0, target: 'self' }],
    },
  },

  /**
   * 疾战（B 主动·距离 1·目标「自己」·发动率满级 40%，官方区间 30%~40% 取上界）：
   * 使自身在本回合可以进行两次普通攻击，并免疫怯战效果。
   * 官方 https://stzb.163.com/m/skilllist/200819.html（id 200819；1 级同）。
   * 口径：① 连击 `combo duration 1`（本回合）；② 免疫怯战 `cowardice_immune duration 1`
   *   （魏武之泽同款状态）。
   * 全文无「受 XX 属性影响」→ 上架。
   */
  jizhan: {
    id: 'jizhan',
    name: '疾战',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.4,
    targetMode: 'self',
    tags: ['combo', 'cowardice_immune'],
    output: [
      { kind: 'inflict_status', target: 'self', status: { type: 'combo', duration: 1 } },
      { kind: 'inflict_status', target: 'self', status: { type: 'cowardice_immune', duration: 1 } },
    ],
  },

  /**
   * 并进（B 主动·距离 1·目标「自己」·发动率 40%）：
   * 使自身免疫怯战效果，同时进入分兵状态，普通攻击后同时对附近的敌军造成伤害（伤害率 100.0%），持续 1 回合。
   * 官方 https://stzb.163.com/m/skilllist/200827.html（id 200827；1 级 50%）。
   * 口径：① 免疫怯战 `cowardice_immune duration 1`；② 分兵 `split{ rate:100, duration:1 }`
   *   （「普通攻击后同时对附近敌军造成伤害」= 分兵；`rate` 官方未写受属性 → 不缩放）。
   * 全文无「受 XX 属性影响」→ 上架。
   */
  bingjin: {
    id: 'bingjin',
    name: '并进',
    type: 'active',
    prepare: false,
    range: 1,
    triggerRate: 0.4,
    targetMode: 'self',
    tags: ['split', 'cowardice_immune'],
    output: [
      { kind: 'inflict_status', target: 'self', status: { type: 'cowardice_immune', duration: 1 } },
      { kind: 'inflict_status', target: 'self', status: { type: 'split', rate: 100, duration: 1 } },
    ],
  },

  /**
   * 励军（B 主动·距离 3·目标「敌军单体」·发动率 35%）：
   * 对敌军单体发动一次攻击（伤害率 180.0%），并使自身主动战法的下一次伤害提高 35.0%。
   * 官方 https://stzb.163.com/m/skill_extra.json 条目 200821（1 级 90% / 17.5%）。
   * 口径：「下一次伤害提高 35%」= `damage_boost`（caused + `skillTypes:['active']` + `charges:1`）——
   *   一次性消耗（打出即移除，非叠层）；再次发动刷新为新的一次性效果（同源默认刷新）。
   * 全文无「受 XX 属性影响」→ 上架。
   */
  lijun: {
    id: 'lijun',
    name: '励军',
    type: 'active',
    prepare: false,
    range: 3,
    triggerRate: 0.35,
    // 「敌军单体」= 距离内均匀随机（仓库口径：`single` 是已废止的「最近优先」旧模式）
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'damage_boost'],
    output: [
      { kind: 'physical_damage', rate: 180 },
      {
        kind: 'inflict_status',
        target: 'self',
        status: {
          type: 'damage_boost',
          rate: 0.35,
          duration: 999,
          direction: 'caused',
          skillTypes: ['active'],
          charges: 1,
        },
      },
    ],
  },

  /**
   * 反间（A 指挥·一类·距离 4·目标「敌军群体（有效距离内 2 个目标）」）：
   * 本场战斗中，敌军群体进行攻击或策略攻击造成伤害时，有 70.0% 的几率使其自身造成的该类型伤害下降 8.0%，
   * 此效果最多叠加 5 次。
   * 官方 https://stzb.163.com/m/skilllist/200818.html（id 200818；1 级 4%）。
   * 口径：
   *   ①「进行攻击或策略攻击造成伤害时…该类型伤害下降」= 两条**独立轨** `damage_boost`
   *      （`direction:'caused'` + `damageType: 'physical' | 'strategy'`，`stack` 上限 5）——
   *      与疮痍累身「受攻击/受策略两条衰减轨」同款独立计数；
   *   ② 触发钩子复用并扩展 `CommandSkill.allyDealStack`（本轮改为**可传数组 + 可选 `rate`**）：
   *      准备阶段把两条状态挂到锁定敌军身上，此后该敌军**每次造成匹配伤害后**按 `rate`（走**施法者**士气、
   *      逐次发 `skill_trigger`）判定，命中则同源再施加一次（叠层 +1，封顶 5）；
   *   ③「持续到战斗结束」= duration 999；6 名敌军各持独立层数。
   * 全文无「受 XX 属性影响」→ 上架。
   */
  fanjian: {
    id: 'fanjian',
    name: '反间',
    type: 'command',
    phase: 'prep',
    range: 4,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    retainAfterDeath: true,
    tags: ['damage_boost'],
    output: [],
    allyDealStack: [
      {
        damageType: 'physical',
        rate: 0.7,
        status: {
          type: 'damage_boost',
          rate: -0.08,
          duration: 999,
          direction: 'caused',
          damageType: 'physical',
          stack: true,
          maxStacks: 5,
        },
      },
      {
        damageType: 'strategy',
        rate: 0.7,
        status: {
          type: 'damage_boost',
          rate: -0.08,
          duration: 999,
          direction: 'caused',
          damageType: 'strategy',
          stack: true,
          maxStacks: 5,
        },
      },
    ],
  },

  // ─── 典籍战法批次 2（2026-09-27）：文启 200820 / 分险 200787 / 兵贵神速 200812 / 武锋 200823 / 掠敌之利 200786 ───

  /**
   * 文启（B 指挥·一类·目标「自己」·官方面板距离 1）：
   * 战斗中能够优先行动，并使自身受到攻击伤害时有 50.0% 的几率对有效距离 3 以内的敌军单体
   * 发动一次策略攻击（伤害率 60.0%，受谋略影响）。
   * 官方 https://stzb.163.com/m/skilllist/200820.html（id 200820；1 级 30%）。
   * 口径：
   *   ①「优先行动」= `CommandSkill.priorityRounds: 999`（全程先手，甘宁先例）；一类指挥 + `retainAfterDeath`；
   *   ②「受到**攻击伤害**时 50%」= `onHurt`（`victim:'self'` + `damageKind:'physical'`，不限来源——
   *      普攻与物理战法都算「攻击伤害」）+ `applyTo:'skill_targets'`；
   *   ③ **推定**：`applyTo:'skill_targets'` 取的是**本战法**的 `range`/`targetMode`，而官方面板距离写 1
   *      （只因为战法目标是自己）——故引擎侧 `range` 取 **3**（对应「有效距离 3 以内的敌军单体」），
   *      `targetMode:'random_single'`（敌军单体 = 距离内均匀随机）。
   * 成长率：策略攻击 60% 官方只写「受谋略影响」未给系数 → `strategyScaled` + `growthRate` 留空（按基值）
   *   → 登记 `OFFLINE_LEARNABLE_SKILLS`（下架）。
   */
  wenqi: {
    id: 'wenqi',
    name: '文启',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'random_single',
    targetSide: 'enemy',
    priorityRounds: 999,
    retainAfterDeath: true,
    tags: ['damage'],
    output: [],
    onHurt: {
      victim: 'self',
      damageKind: 'physical',
      rate: 0.5,
      applyTo: 'skill_targets',
      output: [{ kind: 'strategy_damage', rate: 60, strategyScaled: true, growthRate: 0.5 }],
    },
  },

  /**
   * 分险（B 被动·距离 1·目标「自己」）：
   * 自身攻击距离 +1，受到所有伤害时都有 50.0% 的几率使本次伤害降低 32.0%。
   * 官方 https://stzb.163.com/m/skilllist/200787.html（id 200787；1 级 16%）。
   * 口径：① 攻击距离 +1 = `range_buff{ amount:1 }`（帝临回光同款，作用于普攻可达距离）；
   *   ②「受到所有伤害时 50% 本次伤害 −32%」= `onHurt{ timing:'before_damage', thisHitReduce:0.32 }`
   *   （回马 / 健卒不殆同款：按次判定、只作用于本次伤害，不按回合递减）。
   * 全文无「受 XX 属性影响」→ 上架。
   */
  fenxian: {
    id: 'fenxian',
    name: '分险',
    type: 'passive',
    timing: 'battle_start',
    range: 1,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['range_buff', 'damage_reduce'],
    prepOutput: true, // 攻击距离 +1 是准备阶段段（另有 onHurt 受击减伤钩子）
    output: [
      { kind: 'inflict_status', target: 'self', status: { type: 'range_buff', amount: 1, duration: 999 } },
    ],
    onHurt: {
      victim: 'self',
      rate: 0.5,
      timing: 'before_damage',
      thisHitReduce: 0.32,
      applyTo: 'victim',
    },
  },

  /**
   * 兵贵神速（C 指挥·一类·距离 2·目标「我军群体（有效距离内 3 个目标）」）：
   * 战斗中，我军全体骑兵受到攻击伤害时防御属性提高 10.0（受速度属性影响），可叠加 8 次。
   * 官方 https://stzb.163.com/m/skilllist/200812.html（id 200812；1 级 5）。
   * 口径：
   *   ①「受到攻击伤害时」= `onHurt{ victim:'locked', damageKind:'physical' }`（一类指挥锁定我军群体）；
   *   ②「骑兵」= 输出段 `troopTypes:['cavalry']`（方圆先例，按**生效兵系**判定）；
   *   ③「可叠加 8 次」= `defense_buff{ stack:true, maxStacks:8 }`（显式叠层：同源重复施加数值累加，封顶 8 层）；
   *   ④ 受速度缩放：`speedScaled:true`，官方未给系数 → `growthRate` 留空（按基值不缩放）
   *      → 登记 `OFFLINE_LEARNABLE_SKILLS`（下架）。
   */
  bingui_shensu: {
    id: 'bingui_shensu',
    name: '兵贵神速',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 3,
    targetSide: 'ally',
    retainAfterDeath: true,
    tags: ['defense_buff'],
    output: [],
    onHurt: {
      victim: 'locked',
      damageKind: 'physical',
      rate: 1,
      applyTo: 'victim',
      output: [
        {
          kind: 'inflict_status',
          // 目标缺省 = 本次受击者（onHurt applyTo:'victim' 的池），不写 target:'self'（那是施法者）
          troopTypes: ['cavalry'],
          status: {
            type: 'defense_buff',
            amount: 10, growthRate: 0.05,
            duration: 999,
            speedScaled: true,
            stack: true,
            maxStacks: 8,
          },
        },
      ],
    },
  },

  /**
   * 武锋（B 主动·距离 4·发动率 40%·目标「敌军单体」）：
   * 对敌军单体发动一次猛攻（伤害率 209.0%），并使其攻击、谋略属性降低 56.0（受速度属性影响），持续 2 回合。
   * 官方 https://stzb.163.com/m/skilllist/200823.html（id 200823；1 级 104.5% / 28）。
   * 口径：①「敌军单体」= `random_single`（距离内均匀随机，仓库口径）；② 两段属性下降各挂一条
   *   `attack_buff{amount:-56}` / `strategy_buff{amount:-56}`，`speedScaled:true` + 官方未给系数
   *   → `growthRate` 留空（按基值）→ 登记 `OFFLINE_LEARNABLE_SKILLS`（下架）。
   */
  wufeng: {
    id: 'wufeng',
    name: '武锋',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'debuff_attack', 'debuff_strategy'],
    output: [
      { kind: 'physical_damage', rate: 209 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -56, growthRate: 0.2, duration: 2, speedScaled: true } },
      { kind: 'inflict_status', status: { type: 'strategy_buff', amount: -56, growthRate: 0.2, duration: 2, speedScaled: true } },
    ],
  },

  /**
   * 掠敌之利（B 追击·发动率 35%·目标「攻击目标」）：
   * 普通攻击后，对攻击目标再次发动攻击（伤害率 170.0%），吸取目标 36.0 攻击属性，并附加于自身，持续 2 回合。
   * 官方 https://stzb.163.com/m/skilllist/200786.html（id 200786；1 级 85% / 18）。
   * 口径：「吸取」= 目标 `attack_buff −36` + 自身 `attack_buff +36`（各 2 回合，两条独立状态）；
   *   追击战法 output 缺省目标池 = 本次追击的攻击目标（世仇先例），故减益段不写 target。
   * 全文无「受 XX 属性影响」→ 上架。
   */
  luedi_zhili: {
    id: 'luedi_zhili',
    name: '掠敌之利',
    type: 'pursuit',
    range: 0,
    triggerRate: 0.35,
    tags: ['damage', 'debuff_attack', 'buff_attack'],
    output: [
      { kind: 'physical_damage', rate: 170 },
      { kind: 'inflict_status', status: { type: 'attack_buff', amount: -36, duration: 2 } },
      { kind: 'inflict_status', target: 'self', status: { type: 'attack_buff', amount: 36, duration: 2 } },
    ],
  },

  // ─── 典籍战法批次 3（2026-09-27）：绝水遏敌 200826 / 极火佐攻 200817 / 磐阵善守 200816 / 形兵之极 200813 ───

  /**
   * 绝水遏敌（A 准备主动·距离 4·发动率 50%·目标「敌军群体（有效距离内 2-3 个目标）」）：
   * 1 回合准备，对敌军群体发动强力策略攻击（伤害率 230.0%，受谋略属性影响），并使其无法恢复兵力，持续 1 回合。
   * 官方 https://stzb.163.com/m/skilllist/200826.html（id 200826；1 级 115%）。
   * 口径：① `prepare: true`（1 回合准备）+ `groupCount: [2,3]`（select_type=34：2 目标 2/3、3 目标 1/3，见 `GROUP_COUNT_WEIGHTS`）；
   *   ②「无法恢复兵力」= `siege`（围困）状态 1 回合（仓库既有口径：围困拦截一切恢复）；
   *   ③ 策略 230% 受谋略、官方未给系数 → `strategyScaled` + `growthRate` 留空（按基值）
   *   → 登记 `OFFLINE_LEARNABLE_SKILLS`（下架）。
   */
  jueshui_edi: {
    id: 'jueshui_edi',
    name: '绝水遏敌',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.5,
    targetMode: 'group',
    groupCount: [2, 3],
    targetSide: 'enemy',
    tags: ['damage', 'siege'],
    output: [
      { kind: 'strategy_damage', rate: 230, growthRate: 2.25, strategyScaled: true },
      { kind: 'inflict_status', status: { type: 'siege', duration: 1 } },
    ],
  },

  /**
   * 极火佐攻（A 准备主动·距离 4·发动率 50%·目标「敌军群体（有效距离内 2 个目标）」）：
   * 1 回合准备，使敌方群体陷入燃烧状态（伤害率 200.0%，受谋略属性影响），持续 1 回合，
   * 并使其受到下 1 次主动战法的伤害提升 26.0%（受谋略属性影响）。
   * 官方 https://stzb.163.com/m/skilllist/200817.html（id 200817；1 级 100% / 13%）。
   * 口径：① `prepare: true` + `groupCount: 2`；② 燃烧 DoT = `burning`（受谋略，官方未给系数 →
   *   `growthRate` 必填给 0 = 按基值）；③「下 1 次主动战法伤害提升」= `damage_boost`
   *   （`direction:'taken'` + `skillTypes:['active']` + `charges:1`，文伐先例：受击次数型、打出即消耗）。
   * 成长率：燃烧 200% 与受伤提升 26% 均只写「受谋略属性影响」未给系数 → 登记 `OFFLINE_LEARNABLE_SKILLS`（下架）。
   */
  jihuo_zuogong: {
    id: 'jihuo_zuogong',
    name: '极火佐攻',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.5,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['burning', 'damage_boost'],
    output: [
      { kind: 'inflict_status', status: { type: 'burning', duration: 1, rate: 200, growthRate: 2.05 } },
      {
        kind: 'inflict_status',
        status: {
          type: 'damage_boost',
          rate: 0.26,
          duration: 999,
          direction: 'taken',
          skillTypes: ['active'],
          charges: 1,
          strategyScaled: true,
          growthRate: 0.1,
        },
      },
    ],
  },

  /**
   * 磐阵善守（A 指挥·一类·距离 2·目标「我军单体」）：
   * 战斗开始后前 4 回合，每回合使我军单体兵力最低的武将受到首次攻击和策略攻击的伤害大幅度降低，
   * 并使我军随机单体受到下 1 次伤害时有 100.0% 几率进入规避状态，免疫该次伤害。
   * 官方 https://stzb.163.com/m/skilllist/200816.html（id 200816；1 级无「100%」改动）。
   * 口径：
   *   ①「每回合」= `roundStartRepeat{ startRound:1, endRound:4 }`（一类指挥每回合行动阶段结算，鹤翼 / 反击之策先例）；
   *   ②「兵力最低的武将」= `inflict_status.targetPick:'lowest_troops_ally'`（本轮新增，含施法者自身，heal 同款口径）；
   *   ③「受到**首次**攻击和**首次**策略攻击的伤害大幅度降低」= 两条独立轨 `damage_reduce`
   *      （`damageType: 'physical' | 'strategy'` + `charges: 1`，本回合各只吃第一次）；
   *      **取值 = `HUGE_MODIFIER_RATE`（1000%）**：包内 effect 522 / 524 两槽 `constant_param = 9000`，
   *      按「百分比修正 = const / 100」换算只是 90.0%，而 90% 会被敌方「造成伤害提高」抵掉
   *      （`1 + 0.5 − 0.9 = 0.6`）——与文案「大幅度降低」不符；用户 2026-10-21 口径：
   *      大幅减伤是**很大的值**（如 1000%），配合 `buffMult` 的 10% 下限 ⇒ 无论对方增伤多高都压到下限。
   *      同辕门射戟 / 迟智难酬 / 息交2「大幅度」口径（哨兵值见 `formulas.ts`）；
   *   ④「我军随机单体…进入规避状态」= `inflict_status`（`targetSide:'ally'` + `targetMode:'random_single'`）
   *      挂 `evasion{ stacks:1 }`（雪奋短兵同款层数式必挡，消耗于下一次实际受击）。
   * 全文无「受 XX 属性影响」→ 上架。
   */
  panzhen_shanshou: {
    id: 'panzhen_shanshou',
    name: '磐阵善守',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    tags: ['damage_reduce', 'evasion'],
    output: [],
    roundStartRepeat: {
      startRound: 1,
      endRound: 4,
      output: [
        {
          kind: 'inflict_status',
          targetPick: 'lowest_troops_ally',
          status: { type: 'damage_reduce', rate: HUGE_MODIFIER_RATE, duration: 1, damageType: 'physical', charges: 1 },
        },
        {
          kind: 'inflict_status',
          targetPick: 'lowest_troops_ally',
          status: { type: 'damage_reduce', rate: HUGE_MODIFIER_RATE, duration: 1, damageType: 'strategy', charges: 1 },
        },
        {
          kind: 'inflict_status',
          targetSide: 'ally',
          targetMode: 'random_single',
          status: { type: 'evasion', stacks: 1 },
        },
      ],
    },
  },

  /**
   * 形兵之极（B 指挥·一类·距离 2·目标「我军全体」）：
   * 战斗中，我方出战 3 名武将兵系均不相同时，大营主动、追击主战法发动率提升 10.0%，
   * 并于战斗前 4 回合，前锋受到的所有伤害下降 50.0%，中军每回合首次造成的所有伤害提高 40.0%。
   * 官方 https://stzb.163.com/m/skilllist/200813.html（id 200813；1 级 5% / 25% / 20%）。
   * 口径：
   *   ① 阵容门闩「我方出战 3 名武将兵系均不相同」= `BaseSkill.teamTroopDistinct`（本轮新增；
   *      与合纵连横 `teamFactionDistinct` 同判定点、按**有效兵系**比较，读部署名单不论 alive）；
   *   ② 大营发动率 +10% = `trigger_boost`（`mainSkillOnly: true` + `skillTypes:['active','pursuit']`，
   *      只对**主战法**的主动 / 追击生效）+ `positions:['大营']`；
   *   ③ 前 4 回合前锋受伤 −50% = `damage_reduce{ rate:0.5, duration:4 }` + `positions:['前锋']`；
   *   ④ 中军每回合首次伤害 +40% = `roundStartRepeat`（每回合重挂）`damage_boost`
   *      （`direction:'caused'` + `charges:1` + `duration:1`，本回合首次造成伤害后消耗）+ `positions:['中军']`。
   * 全文无「受 XX 属性影响」→ 上架。
   */
  xingbing_zhiji: {
    id: 'xingbing_zhiji',
    name: '形兵之极',
    type: 'command',
    phase: 'prep',
    range: 2,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    teamTroopDistinct: true,
    retainAfterDeath: true,
    tags: ['trigger_boost', 'damage_reduce', 'damage_boost'],
    output: [
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        positions: ['大营'],
        status: {
          type: 'trigger_boost',
          rate: 0.1,
          duration: 999,
          skillTypes: ['active', 'pursuit'],
          mainSkillOnly: true,
        },
      },
      {
        kind: 'inflict_status',
        targetSide: 'ally',
        positions: ['前锋'],
        status: { type: 'damage_reduce', rate: 0.5, duration: 4 },
      },
    ],
    roundStartRepeat: {
      startRound: 1,
      endRound: 8,
      output: [
        {
          kind: 'inflict_status',
          targetSide: 'ally',
          positions: ['中军'],
          status: {
            type: 'damage_boost',
            rate: 0.4,
            duration: 1,
            direction: 'caused',
            charges: 1,
          },
        },
      ],
    },
  },

  // ─── 典籍战法批次 4（2026-09-27）：悬权而动 200241 / 九变之利 200243 / 知己知彼 200249 /
  //     兵者诡道 200253 / 奇正之势 200815 / 计险远近 200248 ───

  /**
   * 悬权而动（A 指挥·一类·距离 3·目标「友军群体（有效距离内 2 个目标）」）：
   * 战斗前 2 回合，友军群体士气低于 160 时，每造成一次攻击或策略伤害后令其士气提升 3.0；
   * 从第 3 回合自身行动起，友军士气最高单体造成的攻击和策略伤害提升 30.0%，持续至战斗结束。
   * 官方 https://stzb.163.com/m/skilllist/200241.html（id 200241；1 级 15%）。
   * 口径：
   *   ①「每造成一次攻击或策略伤害后」= `allyDealStack`（准备阶段把跟踪状态挂到锁定的 2 名友军身上，
   *      此后其每次造成匹配伤害同源再施加一次）——跟踪状态用 `morale_boost{ amount:0 }`（**零值占位**：
   *      准备阶段不产生士气变化、首次触发才 +3，贴合「每造成一次伤害后」原文；同源 `stack:true` 累加）；
   *   ②「战斗前 2 回合」+「士气低于 160 时」= 本轮**新增** `allyDealStack` 配置项 `endRound` /
   *      `requireMoraleBelow`（在**触发时**按持有者当前生效士气与当前回合过滤）；
   *   ③「从第 3 回合自身行动起」= `onActSegments{ startRound:3, once:true }`（一类指挥行动时分段，言出必克同款）；
   *      「友军士气最高单体」= 本轮**新增** `targetPick:'highest_morale_ally'`（按生效士气比较、含施法者自身）；
   *   ④ **推定**：官方未说明「士气最高单体」是否随士气变化迁移——按「第 3 回合自身行动时锁定当时士气最高者、
   *      整场生效」实现（`once:true`）；若改为每回合重挂，会在多名友军身上叠出多份 30%。
   *   ⑤ **推定**：「友军」按仓库 ally 池口径含施法者自身（同 `highest_*_ally` 先例）。
   * 全文无「受 XX 属性影响」→ 不登记下架（**上架**）。
   */
  xuanquan_erdong: {
    id: 'xuanquan_erdong',
    name: '悬权而动',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'ally',
    retainAfterDeath: true,
    tags: ['morale_boost', 'damage_boost'],
    output: [],
    allyDealStack: {
      endRound: 2,
      requireMoraleBelow: 160,
      // 触发时 +3 士气（同源 stack 累加）
      status: { type: 'morale_boost', amount: 3, duration: 999, stack: true },
      // 准备阶段挂 amount 0 跟踪占位（否则会白送一次 +3，且可能把士气顶过 160 门槛）
      initialStatus: { type: 'morale_boost', amount: 0, duration: 999, stack: true },
    },
    onActSegments: [
      {
        startRound: 3,
        once: true,
        output: [
          {
            kind: 'inflict_status',
            targetPick: 'highest_morale_ally',
            // 「造成的攻击和策略伤害提升 30.0%」= 不写 damageType（攻击 + 策略两类都吃）
            status: { type: 'damage_boost', rate: 0.3, duration: 999, direction: 'caused' },
          },
        ],
      },
    ],
  },

  /**
   * 九变之利（A 准备主动·距离 4·发动率 40%·目标「敌军群体（有效距离内 2 个目标）」）：
   * 1 回合准备，选取敌军群体 2 目标：若目标处于控制状态，则使其防御、谋略属性降低 35.0（持续 2 回合）；
   * 若目标处于持续性伤害状态，则使其受到的攻击和策略伤害提升 40.0%（持续 2 回合）；
   * 否则使目标进入怯战或动摇（伤害率 90.0%）（持续 2 回合）。然后对其造成一次攻击（伤害率 180.0%）。
   * 官方 https://stzb.163.com/m/skilllist/200243.html（id 200243；1 级 17.5 / 20% / 45% / 90%）。
   * 口径：
   *   ① 三段「若…若…否则」= 三条 `inflict_status` 各自带**逐目标状态门槛**（本轮新增
   *      `requireTargetStatuses` / `unlessTargetStatuses`）：控制轨（混乱/暴走/怯战/犹豫）优先；
   *      持续性伤害轨（妖术/燃烧/恐慌/动摇/诅咒/引燃）要求**不处于控制**；否则轨要求**二者皆无**——
   *      同一批 2 目标因此各自只吃与自身状态相符的那一条分支；
   *   ②「怯战**或**动摇」= `status` 数组（缺省每目标随机 1 个施加，奇佐鬼谋同款）；
   *   ③「然后对其造成一次攻击 180%」= `physical_damage{ rate:180 }`（沿用战法锁定目标，不重选）；
   *   ④ 全文无「受 XX 属性影响」→ 不登记下架（**上架**）。
   */
  jiubian_zhili: {
    id: 'jiubian_zhili',
    name: '九变之利',
    type: 'active',
    prepare: true,
    range: 4,
    triggerRate: 0.4,
    targetMode: 'group',
    groupCount: 2,
    targetSide: 'enemy',
    tags: ['damage', 'debuff_defense', 'debuff_strategy', 'damage_boost', 'cowardice', 'unrest'],
    output: [
      // 分支 1：处于控制状态 → 防御 / 谋略 −35（2 回合）
      {
        kind: 'inflict_status',
        requireTargetStatuses: ['confusion', 'rampage', 'cowardice', 'hesitation'],
        status: { type: 'defense_buff', amount: -35, duration: 2 },
      },
      {
        kind: 'inflict_status',
        requireTargetStatuses: ['confusion', 'rampage', 'cowardice', 'hesitation'],
        status: { type: 'strategy_buff', amount: -35, duration: 2 },
      },
      // 分支 2：处于持续性伤害状态（且不在控制状态）→ 受到的攻击和策略伤害 +40%（2 回合）
      {
        kind: 'inflict_status',
        requireTargetStatuses: ['sorcery', 'burning', 'panic', 'unrest', 'curse', 'ignite'],
        unlessTargetStatuses: ['confusion', 'rampage', 'cowardice', 'hesitation'],
        status: { type: 'damage_boost', rate: 0.4, duration: 2, direction: 'taken' },
      },
      // 分支 3：否则 → 怯战 或 动摇（90% 逃兵 DoT）（2 回合）
      {
        kind: 'inflict_status',
        unlessTargetStatuses: [
          'confusion',
          'rampage',
          'cowardice',
          'hesitation',
          'sorcery',
          'burning',
          'panic',
          'unrest',
          'curse',
          'ignite',
        ],
        status: [
          { type: 'cowardice', duration: 2 },
          { type: 'unrest', duration: 2, rate: 90 },
        ],
      },
      // 然后对其造成一次攻击（伤害率 180%）
      { kind: 'physical_damage', rate: 180 },
    ],
  },

  /**
   * 知己知彼（A 指挥·一类·距离 5·目标「敌我群体」）：
   * 战斗中，我军群体每造成一次攻击或策略伤害后，有 60.0% 几率使其造成的该类型伤害提升 8.0%，
   * 最多叠加 5 次；敌军群体每受到一次攻击或策略伤害后，有 60.0% 几率使其受到该类型伤害提升 8.0%，
   * 最多叠加 5 次，两种效果独立判断。
   * 官方 https://stzb.163.com/m/skilllist/200249.html（id 200249；1 级 4%）。
   * 口径：
   *   ① 我军侧（造成侧）= `allyDealStack` 两条**独立轨**（攻击 / 策略各一条，`direction:'caused'`、
   *      `damageType` 分轨、`rate:0.6` 走施法者士气、`stack:true, maxStacks:5`——反间同款）；
   *   ② 敌军侧（受到侧）= `onHurt` 两条独立轨（`victim:'enemy'` + `damageKind` 物理/策略 +
   *      `applyTo:'victim'`，60% 判定后给受击者挂 `direction:'taken'` 同型 8%、`maxStacks:5`）；
   *   ③ **初始 0 层**（用户 2026-10-30 口径：「知己知彼初始应该是没有层数的，但是引擎中初始就有一层 8%」）：
   *      准备阶段**不挂任何层** —— 我军侧两条 `allyDealStack` 轨标 `initialLayers: 0`（首层由首次匹配伤害
   *      60% 判定成功时施加），敌军侧不再有 `initialOutput` 免费首层（同样从 0 层起，靠 `onHurt` 判定叠层）；
   *      此后每次匹配伤害 60% 判定 +1 层，合计封顶 5 层（即 +8%→+40%）；两条轨完全独立、互不影响。
   *   ④ `targetMode:'all'` = 「我军群体 / 敌军群体」在本仓库 3 将阵容下取全体；施法者阵亡后效果仍在
   *      （`retainAfterDeath`，一类指挥口径）。
   * 全文无「受 XX 属性影响」→ 不登记下架（**上架**）。
   */
  zhiji_zhibi: {
    id: 'zhiji_zhibi',
    name: '知己知彼',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    tags: ['damage_boost'],
    output: [],
    allyDealStack: [
      {
        damageType: 'physical',
        rate: 0.6,
        // 初始 0 层：准备阶段不挂状态，首层由首次匹配伤害判定成功时施加
        initialLayers: 0,
        status: {
          type: 'damage_boost',
          rate: 0.08,
          duration: 999,
          direction: 'caused',
          damageType: 'physical',
          stack: true,
          maxStacks: 5,
        },
      },
      {
        damageType: 'strategy',
        rate: 0.6,
        initialLayers: 0,
        status: {
          type: 'damage_boost',
          rate: 0.08,
          duration: 999,
          direction: 'caused',
          damageType: 'strategy',
          stack: true,
          maxStacks: 5,
        },
      },
    ],
    // 敌军侧：初始 0 层（无 `initialOutput` 免费首层），全靠 onHurt 两条轨按 60% 判定叠加
    onHurt: [
      {
        victim: 'enemy',
        rate: 0.6,
        damageKind: 'physical',
        applyTo: 'victim',
        output: [
          {
            kind: 'inflict_status',
            status: {
              type: 'damage_boost',
              rate: 0.08,
              duration: 999,
              direction: 'taken',
              damageType: 'physical',
              stack: true,
              maxStacks: 5,
            },
          },
        ],
      },
      {
        victim: 'enemy',
        rate: 0.6,
        damageKind: 'strategy',
        applyTo: 'victim',
        output: [
          {
            kind: 'inflict_status',
            status: {
              type: 'damage_boost',
              rate: 0.08,
              duration: 999,
              direction: 'taken',
              damageType: 'strategy',
              stack: true,
              maxStacks: 5,
            },
          },
        ],
      },
    ],
  },

  /**
   * 兵者诡道（A 被动·距离 5·目标「自己」）：
   * 每试图发动 3 次主动或追击战法后，随机触发以下效果中的一种：对敌军单体造成一次策略伤害
   * （伤害率 170.0%，受谋略属性影响）；自身进入规避状态，免疫下 2 次受到的所有伤害；
   * 恢复自身及友军单体一定兵力（恢复率 150.0%，受谋略属性影响）。
   * 官方 https://stzb.163.com/m/skilllist/200253.html（id 200253；1 级 85% / 75%）。
   * 口径：
   *   ①「每试图发动 3 次主动或追击战法后」= 本轮**新增** `BaseSkill.attemptEvery`：携带者每次
   *      **试图发动**主动或追击战法（进入发动率判定前，无论结果）计 1 次，主动 / 追击共用
   *      `ctx.skillAttemptCounters`（键 `${casterId}:${skillId}`，整场累计，满 3 次触发并继续累计）；
   *   ②「随机触发以下效果中的一种」= `random_pick{ count:1, options:[…] }`（铁戟金戈 / 三虎夺帅同款）；
   *   ③ 规避「免疫下 2 次受到的所有伤害」= `evasion{ stacks:2 }`（雪奋短兵同款层数式必挡）；
   *   ④「恢复自身及友军单体」= 两条 `heal`（自身 + 友军池随机单体、`excludeSelf`）；
   *   ⑤ 策略 170% 与恢复 150% 官方均只写「受谋略属性影响」未给成长系数 → `strategyScaled:true` +
   *      `growthRate` 留空（heal 必填给 0 = 按基值）→ 登记 `OFFLINE_LEARNABLE_SKILLS`（下架，待反解）。
   */
  bingzhe_guidao: {
    id: 'bingzhe_guidao',
    name: '兵者诡道',
    type: 'passive',
    timing: 'battle_start',
    range: 5,
    triggerRate: 1,
    targetMode: 'self',
    tags: ['damage', 'evasion', 'heal'],
    output: [],
    attemptEvery: {
      every: 3,
      output: [
        {
          kind: 'random_pick',
          count: 1,
          options: [
            // ① 对敌军单体造成一次策略伤害（170%，受谋略）
            [
              {
                kind: 'strategy_damage',
                rate: 170,
                strategyScaled: true,
                growthRate: 1.625,
                targetSide: 'enemy',
                targetMode: 'random_single',
              },
            ],
            // ② 自身进入规避状态，免疫下 2 次受到的所有伤害
            [{ kind: 'inflict_status', target: 'self', status: { type: 'evasion', stacks: 2 } }],
            // ③ 恢复自身及友军单体（150%，受谋略）
            [
              { kind: 'heal', rate: 150, strategyScaled: true, growthRate: 1.125, target: 'self' },
              {
                kind: 'heal',
                rate: 150,
                strategyScaled: true,
                growthRate: 1.125,
                targetSide: 'ally',
                targetMode: 'random_single',
                excludeSelf: true,
              },
            ],
          ],
        },
      ],
    },
  },

  /**
   * 奇正之势（B 主动·距离 4·发动率 30%·目标「敌军单体」）：
   * 对敌方单体发动一次猛攻（伤害率 240.0%）；攻击最高的友军单体在 1 回合内首次试图发动主动战法时，
   * 造成的攻击无视目标 30.0% 防御属性，持续 1 回合，对有效距离 4 以内的敌军单体发动一次猛攻
   * （伤害率 220.0%）。
   * 官方 https://stzb.163.com/m/skilllist/200815.html（id 200815；1 级 120% / 15% / 110%）。
   * 口径（2026-09-27 联网核对社区实测：二段伤害由**攻击最高的友军**在其试图发动主动战法时打出、
   * 参战属性取该友军攻击；战法携带者自己不会触发）：
   *   ① 一段「猛攻 240%」= `physical_damage{ rate:240 }`（战法锁定敌军单体，`random_single`）；
   *   ② 二段 = 本轮**新增** `BaseSkill.allyActiveAttemptStrike`：发动时选定**攻击最高友军（排除施法者自身）**
   *      登记 `ctx.allyActiveMarks`；该友军**下一次试图发动主动战法**时消耗标记，以**该友军**为行动者结算
   *      output（`ignore_def 30%` 持续 1 回合 + `physical_damage 220%`，距离沿用本战法 range 4）；
   *   ③ **推定**：官方「1 回合内」在本引擎表达为「直到该友军下一次试图发动主动战法」——
   *      社区实测「若发动时该友军已行动过，二段顺延到下一回合」，故不做回合末过期；
   *   ④ 二段「无视 30% 防御」= `ignore_def{ rate:0.3, duration:1 }`（非全额 `ignoresDefense`，
   *      官方给的是 30% 比例）。
   * 全文无「受 XX 属性影响」→ 不登记下架（**上架**）。
   */
  qizheng_zhishi: {
    id: 'qizheng_zhishi',
    name: '奇正之势',
    type: 'active',
    prepare: false,
    range: 4,
    triggerRate: 0.3,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['damage', 'ignore_def'],
    output: [{ kind: 'physical_damage', rate: 240 }],
    allyActiveAttemptStrike: {
      targetPick: 'highest_attack_ally',
      output: [
        // 该友军造成的攻击无视目标 30% 防御（持续 1 回合；先挂再打，二段 220% 也享受）
        { kind: 'inflict_status', target: 'self', status: { type: 'ignore_def', rate: 0.3, duration: 1 } },
        // 对有效距离 4 以内的敌军单体发动一次猛攻（220%）
        { kind: 'physical_damage', rate: 220, targetSide: 'enemy', targetMode: 'random_single' },
      ],
    },
  },

  // ─── 典籍战法（非武将主战法，官方 id 200248）───

  /**
   * 计险远近（A 指挥·距离 5·一类指挥·我军全体，典籍战法）：
   * 官方：scripts/skill_extra.json id 200248（1 级减半：10 / 25%）。
   * ① **条件**：我军 3 名武将**基础攻击距离均不相同**时整次生效；
   * ② 大营造成的伤害无视规避；
   * ③ 中军攻击、防御、谋略属性增加 20.0；
   * ④ 前锋每回合受到的首次**攻击或策略攻击**伤害减少 50.0%；
   * ⑤ 我军全体发动普通攻击后，使攻击目标本回合受到的所有伤害提高 15.0%，**可叠加**。
   *
   * 引擎配套（新增 1 个字段 + 2 个过滤维，其余全复用既有能力）：
   *   ① `BaseSkill.teamAttackRangeDistinct`（本轮新增，与 `teamFactionDistinct` 同判定点）：
   *      「**基础**攻击距离」取 `General.attackRange` 面板值，**不含**二级兵种修正（长弓兵 +1 / 死士 −1）
   *      与 `range_buff` —— 与 `target.attackRangeOf`（实际可达距离）刻意区分，读部署名单、战斗中不复查；
   *   ② `ignore_evasion` + `throughRound: 999` 复用「常驻不消耗」语义（宝物「识破」先例）——
   *      缚父临危那种缺省（无 throughRound）会在第一次造成伤害后被 consumeEvasion 吃掉，不适用；
   *      本战法每回合对锁定友军重发一次同名同源状态，被驱散后下回合自动补回；
   *   ③ `attack_buff` / `defense_buff` / `strategy_buff` 各 +20（点数、非百分比、无「受属性影响」→ 不缩放）；
   *   ④ 两条 `damage_reduce`（同战法、过滤维不同 → 独立共存，互不覆盖）：
   *      `damageType:'physical' + firstHitPerRound:'attack'`（攻击轨）
   *      `damageType:'strategy' + firstHitPerRound:'strategy'`（策略轨）——
   *      `firstHitPerRound` 本轮扩展为 `true | 'attack' | 'strategy'`（宝物「强固」仍是 true，行为不变）：
   *      去重键带**伤害类型维** → 两类各记一次、互不顶掉；只有该轨本次**真的吃到减伤**才写标记
   *      （`markFirstHitReduceUsed` 与 `sumReduce` 同口径），普攻不会白吃掉「攻击」额度；
   *      `excludeDot`（本轮新增过滤维）：DoT 跳伤/引燃/引爆不算「攻击或策略攻击」，不吃也不占额度；
   *      「攻击」按既有 `damageType:'physical'` 口径（普攻/物理主动/追击/分兵/反击），策略攻击 = 策略伤害；
   *      状态 duration 999 常驻，每回合的两次额度靠记账键（回合+类型维）重置，不靠状态生命周期；
   *   ⑤ `BaseSkill.basicHitProc`（合纵连横先例；rate 1 = 必发，仍发 skill_trigger 便于战报核对）：
   *      准备阶段按锁定友军**逐单位注册**，任一被注册友军普攻命中后对**该普攻目标**挂
   *      `damage_boost` direction:'taken' +15%，`stack: true`（官方写「可叠加」）→ 同战法累加、
   *      `untilRoundEnd` = 本回合结束清除（普攻中途挂上，appliedRound≠0，不能靠行动递减；
   *      否则叠层把 remaining 刷回 1，整场 8 回合都不掉）。
   * 施加时点：四段都挂在**第 1 回合回合开始**（`roundStartRepeat` 无 startRound = 每回合，含第 1 回合）
   * ——官方未写「战斗开始后」（合纵连横写「战斗中」、美人计写「正式回合开始后」），按战斗开始即生效处理。
   */
  jixian_yuanjin: {
    id: 'jixian_yuanjin',
    name: '计险远近',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    retainAfterDeath: true,
    teamAttackRangeDistinct: true,
    tags: ['insight', 'attack_buff', 'defense_buff', 'strategy_buff', 'damage_reduce', 'damage_boost'],
    output: [],
    roundStartRepeat: {
      output: [
        // ② 大营造成的伤害无视规避（throughRound = 常驻不消耗；每回合重挂，被驱散后下回合补回）
        {
          kind: 'inflict_status',
          requirePositions: ['大营'],
          status: { type: 'ignore_evasion', duration: 999, throughRound: 999 },
        },
        // ③ 中军攻击、防御、谋略 +20
        {
          kind: 'inflict_status',
          requirePositions: ['中军'],
          status: [
            { type: 'attack_buff', amount: 20, duration: 999 },
            { type: 'defense_buff', amount: 20, duration: 999 },
            { type: 'strategy_buff', amount: 20, duration: 999 },
          ],
          applyAll: true,
        },
        // ④ 前锋每回合受到的首次攻击 / 策略攻击伤害 −50%（DoT 跳伤不算攻击）
        //
        //   「攻击**或**策略攻击」= 两类各限一次，故拆成**两条** `damage_reduce`（同战法、过滤维不同
        //   → 按「同类型不同过滤维 = 独立效果」共存，互不覆盖）：
        //     攻击轨  = damageType:'physical' + firstHitPerRound:'attack'
        //     策略轨  = damageType:'strategy' + firstHitPerRound:'strategy'
        //   每回合的两次额度走 `firstHitReduceKeys` 的**伤害类型维去重键**分别记账，互不顶掉
        //   （先吃一次物理攻击只消耗攻击额度，策略攻击的首次减伤仍在，反之亦然）；标记只在该轨
        //   本次真的吃到减伤时写入（`markFirstHitReduceUsed` 判定口径与 `sumReduce` 一致）。
        //   `excludeDot`：官方「攻击或策略攻击」不含持续性伤害（DoT 跳伤/引燃/引爆），不吃也不占额度。
        //   duration 999 = 状态常驻，每回合的两次额度靠 `firstHitReduceKeys` 的回合+类型维重置
        //   （不是靠状态生命周期）——进攻方被斩杀/大营阵亡等场景不受影响。
        {
          kind: 'inflict_status',
          requirePositions: ['前锋'],
          status: [
            {
              type: 'damage_reduce',
              rate: 0.5,
              duration: 999,
              damageType: 'physical',
              firstHitPerRound: 'attack',
              excludeDot: true,
            },
            {
              type: 'damage_reduce',
              rate: 0.5,
              duration: 999,
              damageType: 'strategy',
              firstHitPerRound: 'strategy',
              excludeDot: true,
            },
          ],
          applyAll: true,
        },
      ],
    },
    // ⑤ 我军全体普攻命中后 → 该目标本回合受到的所有伤害 +15%（可叠加）
    basicHitProc: {
      rate: 1,
      output: [
        {
          kind: 'inflict_status',
          status: { type: 'damage_boost', rate: 0.15, duration: 1, direction: 'taken', stack: true, untilRoundEnd: true },
        },
      ],
    },
  },

  // ─── 宝物系统落地后首位武将：曹彰·五兵之烈（五宝物分支）───

  /**
   * 五兵之烈（魏·曹彰 h683 主战法）：主动 S·距离 5·发动 35%·敌军群体（有效距离内 2 个目标）。
   * 满级：对敌军群体发动一次猛烈的攻击（伤害率 300.0%）。当授予曹彰不同种类宝物时，
   *   将额外获得以下效果（**按佩戴宝物的种类五选一**，用户 2026-09-27 确认）：
   *   · 剑：先移除目标的有益效果再发动攻击（`remove_buffs` → 与看破同口径，走 `removeBeneficialStatuses`：
   *     只清「来源优先级 ≤ 主动」的有益状态，指挥光环 / 被动增益 / undispellable 清不掉）；
   *   · 刀：使自身造成的攻击伤害提升 15.0%，可叠加并持续直至战斗结束
   *     （官方**未写层数上限** → 不加人为封顶，`stack:true` + duration 999，用户 2026-09-27 口径）；
   *   · 长兵：使目标攻击距离 -1，持续 2 回合（`range_buff` 负值 → 只影响普攻可达距离上限）；
   *   · 弓：有 60.0% 几率该战法目标数 +1（`bonusGroupTargets`：选目标阶段按士气修正掷一次，
   *     命中则从有效距离内未选中的敌军补 1 个，本次发动的全部输出段共用扩大后的目标池）；
   *   · 其余宝物或未授予：使目标防御属性降低 36.0%（受攻击属性影响），持续 2 回合。
   * 官方：scripts/skill_extra.json id 200957；来源 https://stzb.163.com/m/skilllist/200957.html
   *   （官方现页与 skill_extra 一致，无两版拼接）。
   * 入档：**上架** —— 默认段「防御 −36 受攻击属性影响」的成长系数由用户 2026-09-27 实测点锁定
   *   （攻击 200.6 → 减防 **49.6%**（游戏内百分比显示到一位小数）⇒ `growthRate: 0.1125`/点；
   *   0.115 会在该点显示 49.9、0.12 显示 50.5，已排除），四分支与「刀不封顶」均为官方原文 → 上架可玩。
   * 引擎配套（本批新增）：`OutputCondition.casterTreasureKinds`（段级宝物分支条件，未佩戴宝物 = '其他'；
   *   由 `action.ts` 的 `casterTreasureKind` 解析）+ `BaseSkill.bonusGroupTargets`（选目标阶段 +1 目标，
   *   在 `executeSkillWithTargets` 内实现；**注意**：+1 目标落在选目标阶段，故各分支条件都必须在
   *   目标确定前就能求值——不依赖本段伤害目标）。
   * 顺序口径（按官方文本）：剑是唯一特例 ——「先移除目标的有益效果**再发动攻击**」；
   *   其余分支（刀/长兵/弓/默认）的附加效果都列在攻击之后，故统一「先 300% 攻击、后附加效果」；
   *   弓的 +1 目标属选目标阶段（必须早于攻击），仍在 `bonusGroupTargets` 里结算。
   */
  wubing_zhilie: {
    id: 'wubing_zhilie',
    name: '五兵之烈',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.35,
    targetMode: 'group',
    tags: ['damage', 'debuff_defense', 'damage_boost'],
    // 【弓】目标数 +1：条件 = 佩戴弓类宝物，60% 经士气修正，落在选目标阶段
    bonusGroupTargets: { rate: 0.6, condition: { casterTreasureKinds: ['弓'] } },
    output: [
      // ① 剑：先移除目标的有益效果（攻击在下一段统一结算）
      {
        kind: 'conditional',
        require: { casterTreasureKinds: ['剑'] },
        outputs: [{ kind: 'remove_buffs' }],
      },
      // ② 主体攻击 300%（全分支共用；剑分支此时已清完有益效果）
      { kind: 'physical_damage', rate: 300 },
      // ③ 刀：攻击后自身造成的攻击伤害 +15%（可叠加、持续至战斗结束）
      {
        kind: 'conditional',
        require: { casterTreasureKinds: ['刀'] },
        outputs: [
          {
            kind: 'inflict_status',
            target: 'self',
            status: {
              type: 'damage_boost',
              rate: 0.15,
              duration: 999,
              direction: 'caused',
              damageType: 'physical',
              stack: true,
            },
          },
        ],
      },
      // ④ 长兵：攻击后目标攻击距离 −1，持续 2 回合（行动中施加给他人的口径 → duration 2）
      {
        kind: 'conditional',
        require: { casterTreasureKinds: ['长兵'] },
        outputs: [{ kind: 'inflict_status', status: { type: 'range_buff', amount: -1, duration: 2 } }],
      },
      // ⑤ 弓：+1 目标已在选目标阶段结算（bonusGroupTargets），此处无追加效果
      // ⑥ 其余宝物 / 未授予（扇 / 其他）：攻击后目标防御属性 −36（受攻击属性影响），持续 2 回合
      {
        kind: 'conditional',
        require: { casterTreasureKinds: ['扇', '其他'] },
        outputs: [
          {
            kind: 'inflict_status',
            // 成长率 0.1125/点：用户 2026-09-27 实测「攻击 200.6 → 减防 49.6%」反推
            // （36 + 0.1125×(200.6−80) = 49.5575 → 0.1% 粒度显示 49.6%；0.115 会显示 49.9、0.12 显示 50.5，已排除）。
            // percent: true = 百分比类（按 0.1% 粒度缩放，见 action.ts 属性缩放分支）；⚠️ 单点待第二实测点复核。
            status: { type: 'defense_buff', amount: -36, duration: 2, percent: true, attackScaled: true, growthRate: 0.1125 },
          },
        ],
      },
    ],
  },

  /**
   * 洛水佳人（甄洛·群弓 h15 主战法）：指挥 S，一类指挥，距离 3，我军全体。
   * 满级「本场战斗中，使我军全体每回合都有 80.0% 的几率恢复一定兵力（恢复率 90.0%，受谋略属性影响）」。
   * 官方 effect 标签是休整；文案是每回合几率恢复，且治疗量随甄洛当前兵力变化，
   * 所以走 `roundStartChance` + 即时 `heal`（现算兵力），不挂会在准备阶段冻结恢复值的 `rest`。
   * 80% 是整次判定（命中则全体一起恢复）。恢复率成长 0.75/点（用户 2026-10-07 指定）。
   */
  luoshui_jiaren: {
    id: 'luoshui_jiaren',
    name: '洛水佳人',
    type: 'command',
    phase: 'prep',
    range: 3,
    triggerRate: 1,
    targetMode: 'all',
    targetSide: 'ally',
    tags: ['heal'],
    output: [],
    roundStartChance: {
      chance: 80,
      output: [
        {
          kind: 'heal',
          rate: 90,
          strategyScaled: true,
          growthRate: 0.75,
          targetSide: 'ally',
          targetMode: 'all',
        },
      ],
    },
  },
  /**
   * 乱政（十常侍 h2·汉弓 主战法）：主动 A，距离 6，官方发动几率栏 120%（>100% → `triggerRate: 1.2`，
   * 同虎步关右 / 定军绝战先例，判定由 moraleTriggerRate 封顶 100%）。
   *
   * 官方原文：「使敌军单体获得如下 10 个负面效果中的 1 个：动摇、恐慌、燃烧、妖术、混乱、犹豫、暴走、怯战、挑衅、围困，
   * 持续 2 回合，该效果执行 3 次，每次的目标和效果独立判定。其中动摇、恐慌、燃烧、妖术的伤害率随战法等级提升」。
   *
   * 包内对拍（dec/json/tb_cfg_skill_detail.json，detail 20000200–20000256）：按 `select_flag` 1/2/3 正好三组，
   * 每组都是这 10 个 effect（207 围困 / 303 动摇 / 304 恐慌 / 305 燃烧 / 306 妖术 / 501 混乱 / 502 犹豫 /
   * 503 暴走 / 552 怯战 / 505 挑衅），另有 6 条与同效果参数完全相同的冗余行（不实现）。
   * → 三个独立输出段、每段各自 `targetMode: 'random_single'` 重选敌军单体 + status 数组随机抽 1 个，
   *   即官方「执行 3 次，每次的目标和效果独立判定」（段级选目标：action.ts 每个输出段各自 skillTargets）。
   *
   * 伤害率换算（包内 f12 = `intel_param` 为 1 级基值、f13 = `constant_param`）：
   *   满级值 = f13 + 0.4 × f12；受属性成长率 = f12 / 200（src/data/listing.ts 既有口径，
   *   已由密谋定蜀 恐慌 143% / 1.5、妖术诅咒 133% / 1.225、火势风威 燃烧 221% / 2.45 三点实证）。
   *   - 动摇（303）：f12 = 0、f13 = 100 → 100%，不受谋略（intel 0）→ 固定 100%；
   *   - 恐慌（304）/ 燃烧（305）/ 妖术（306）：f12 = 100、f13 = 20 → 60%，成长率 0.5 / 点谋略；
   *   - 混乱 / 犹豫 / 暴走 / 怯战 / 挑衅 / 围困：无数值（prob_init = prob_max = 100），持续 2 回合。
   *
   * 包内 effect 207 写作「不可回复兵力」，即官方文案的「围困」→ 引擎 `siege` 状态（types.ts：「围困：无法回复兵力」）。
   * 挑衅（505）走 `taunt`：引擎施加时自动把 `targetId` 填成施法者（强制目标普攻施法者）。
   * 重复施加口径：同源控制类走刷新（remaining 取 max），DoT 为挂上时冻结值（AGENTS.md「重复施加 / 冲突规则」）。
   */
  luanzheng: {
    id: 'luanzheng',
    name: '乱政',
    type: 'active',
    prepare: false,
    range: 6,
    triggerRate: 1.2,
    targetMode: 'random_single',
    targetSide: 'enemy',
    tags: ['unrest', 'panic', 'burning', 'sorcery', 'confusion', 'hesitation', 'rampage', 'cowardice', 'taunt', 'siege'],
    output: [
      { kind: 'inflict_status', targetSide: 'enemy', targetMode: 'random_single', status: LUANZHENG_STATUSES },
      { kind: 'inflict_status', targetSide: 'enemy', targetMode: 'random_single', status: LUANZHENG_STATUSES },
      { kind: 'inflict_status', targetSide: 'enemy', targetMode: 'random_single', status: LUANZHENG_STATUSES },
    ],
  },
  /**
   * 俭仪蹈和（卞夫人 h603·魏·骑·主战法·**一类指挥** A·距离 5·敌军群体 2 目标）
   *
   * 官方文案：战斗开始后前 3 回合，使敌军**攻击属性最高**的武将攻击属性下降 100.0、
   *   **谋略属性最高**的武将谋略属性下降 100.0；同时敌军群体每次发动主动战法或普通攻击后，
   *   有 50.0% 几率使自身在下一回合随机陷入犹豫或怯战状态中的一种。
   *
   * 包内取数（rea_stzb/dec/json/tb_cfg_skill_detail.json 的 200852 共 4 行，effect_map 200852 = "201;203;702;752"）：
   *   - 20085201 effect 201（攻击属性降低）f11=50 / f12=0 / f13=10000，available_round=3，select_type=9；
   *   - 20085212 effect 203（谋略属性降低）同参数；
   *   - 20085223 / 20085224 effect 123（子技能·有害）→ 子技能 **210852**，prob_init=25 / prob_max=50，
   *     available_round=3；两行 calc_pos 分别为 31112 / 3116 = 两个触发源（发动主动战法后 / 普通攻击后），
   *     指向同一子技能，故引擎按 `afterEnemyAct.kinds = ['active','basic']` 合并处理；
   *   - 子技能 210852 共两行：21085201 effect 702（犹豫）、21085202 effect 752（怯战），select_flag=1。
   *
   * 数值换算（listing.ts 既有口径：属性值 = f13 / 100；概率满级 = prob_max）：
   *   - 属性降低 = 10000 / 100 = **100.0 点**（同 破甲 2500→25、雄兵破敌 6500→65、危崖困军 (0+0.4×1800)/100 = 7.2）；
   *   - 控制几率 = prob_max = **50%**（1 级 25%）；
   *   - 持续 3 回合 = 官方「前 3 回合」。
   *
   * 控制时长取 **1 回合**：官方「下一回合」为凭（包内子技能 available_round=2 与文案冲突，按「有文案数值以文案为准」
   * 处理并登记待拍板）。引擎语义上 duration 1 施加于目标**行动之后**，下一次行动开始先递减到 0 但本次仍生效
   * （action.ts markStatusesOnActStart 第 2 组口径）→ 恰好等于「下一回合」被锁，随后移除。
   *
   * 引擎配套：本战法新增 `afterEnemyAct` 钩子（types.ts）+ `triggerAfterEnemyActWatch`（action.ts，
   * 主动释放后 / 普通攻击后各调一次），属性段复用 `inflict_status.targetPick` 的
   * `highest_attack_enemy` / `highest_strategy_enemy`（action.ts 正则分支 pickStatUnit，**无距离限定**，合文案）。
   */
  jianyi_daohe: {
    id: 'jianyi_daohe',
    name: '俭仪蹈和',
    type: 'command',
    phase: 'prep',
    range: 5,
    triggerRate: 1,
    targetMode: 'group',
    targetSide: 'enemy',
    tags: ['debuff_attack', 'debuff_strategy', 'hesitation', 'cowardice'],
    output: [],
    initialOutput: [
      {
        kind: 'inflict_status',
        targetPick: 'highest_attack_enemy',
        status: { type: 'attack_buff', amount: -100, duration: 3 },
      },
      {
        kind: 'inflict_status',
        targetPick: 'highest_strategy_enemy',
        status: { type: 'strategy_buff', amount: -100, duration: 3 },
      },
    ],
    afterEnemyAct: {
      kinds: ['active', 'basic'],
      startRound: 1,
      endRound: 3,
      chance: 0.5,
      statuses: [
        { type: 'hesitation', duration: 1 },
        { type: 'cowardice', duration: 1 },
      ],
    },
  },

  /**
   * 光武中兴（刘秀·汉骑 h841·主动 S）：距离 5，发动率 45%，目标「敌军群体」。
   * 官方：为我军兵力最低的单体恢复 2 次兵力（每次目标独立判定）；随后对 5 距离内敌方目标随机发动
   * 落雷、落石、绝水遏敌中的 1 个战法（**跳过准备回合**）；每当【光武中兴】造成恢复效果时，有
   * 30% 几率（受谋略属性影响）额外随机发动 1 个上述战法；单回合内上述 3 个战法均发动后，
   * 使敌军全体降低 20 士气。
   * 数值来源 = 热更覆盖层 tb_cfg_skill_detail（基值 = constant + 0.4×intel，成长 = intel/200，口径同皇裔流离/落石）：
   *  - 恢复 20030221/20030231：145 + 0.4×200 = 225%，成长 200/200 = 1.00/点
   *  - 落雷 21030201：40 + 0.4×270 = 148%，成长 1.35/点；21030202 混乱 1 回合
   *  - 落石 21130201：21 + 0.4×178 = 92.2%，成长 0.89/点；21130202 防御 −5.2（520÷100）1 回合
   *  - 绝水遏敌 21230201：50 + 0.4×450 = 230%，成长 2.25/点；21230202 围困 1 回合
   *  - 额外发动 21430201：22 + 0.4×20 = 30%，成长 0.10/点；22230211 士气 −20
   * 引擎配套（本战法需求新增）：`heal.onHealCast`（主动战法**自身**恢复段触发的额外派遣，几率随谋略成长）
   * 与 `combo_tag` + `skill.roundCombo`（同回合内集齐 3 个子战法 → 敌军全体士气 −20 并清空集合）。
   */
  guangwu_zhongxing: {
    id: 'guangwu_zhongxing',
    name: '光武中兴',
    type: 'active',
    prepare: false,
    range: 5,
    triggerRate: 0.45,
    targetMode: 'all',
    targetSide: 'enemy',
    tags: ['heal', 'damage', 'confusion', 'debuff_defense', 'siege', 'morale_boost'],
    roundCombo: {
      keys: ['luolei', 'luoshi', 'jueshui'],
      outputs: [
        {
          kind: 'inflict_status',
          targetSide: 'enemy',
          targetMode: 'all',
          status: { type: 'morale_boost', amount: -20, duration: 999 },
        },
      ],
    },
    output: [
      {
        kind: 'heal',
        rate: 225,
        strategyScaled: true,
        growthRate: 1,
        targetSide: 'ally',
        targetPick: 'lowest_troops_ally',
        onHealCast: { chance: 0.3, growthRate: 0.001, outputs: [guangwuDispatch()] },
      },
      {
        kind: 'heal',
        rate: 225,
        strategyScaled: true,
        growthRate: 1,
        targetSide: 'ally',
        targetPick: 'lowest_troops_ally',
        onHealCast: { chance: 0.3, growthRate: 0.001, outputs: [guangwuDispatch()] },
      },
      guangwuDispatch(),
    ],
  },

  // 百家词条（21 条，见 src/data/baijia.ts；与普通战法同池，不做副将专属装配）
  ...BAIJIA_SKILLS,
};
