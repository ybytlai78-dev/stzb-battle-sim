/**
 * 选将 + 配战法 UI（纯 DOM，无框架）
 * 布局：红队（左，大营/中军/前锋）｜武将池｜蓝队（右，前锋/中军/大营）
 * 点击武将 → 率土风武将详情页（左画像右数据：四维+成长 / 加点 / 红度 / 兵种转换占位 / 三战法栏）
 * 战法判定顺序：被动 > 指挥 > 主动 > 追击；同类型内主战法先判定、装配战法按添加顺序。
 */
import { HEROES, SLOTTED_HEROES, OFFLINE_HEROES, offlineReason, getHeroById, SKILL_TYPE_NAME, avatarSrc, portraitSrc, bigArtSrc, sceneArtSrc, isFemale, freePointBudget, troopCapacity, skillGrade, gradeLabel, skillTypeIcon, gradeFrame, gradeRibbon, gradePlate, SKILL_DESCS, isMainSkill, isLearnableSkillListed, rednessStars, buildGeneral, TROOP_CHAR as TYPE_CHAR, factionIconSrc, cardFrameSrc, applyChenshouCost } from './heroes';
import { bindScrollCollapse, isMobileUI } from './mobileUi';
import type { HeroJson } from './heroes';
import pinyinJson from './data/pinyin.json';
import { SKILL_REGISTRY } from '../src/data/skills';
import { BAIJIA_SKILL_META } from '../src/data/baijia';
import { mechanismNamesOf } from '../src/data/mechanisms';
import { TREASURES, TREASURES_BY_ID, AFFIXES } from '../src/data/treasures';
import type { TreasureDef, AffixDef } from '../src/data/treasures';
import type { General, Skill, TroopType, FormationBonus, TreasureLoadout } from '../src/engine/types';
import {
  buildGeneralForSlot,
  deputyBudget,
  deputyRejectReason,
  deputySkillId,
  deputyStatsAt,
  emptyDeputy,
  equipLimit,
  mixStats,
  zeroPoints as zeroDeputyPoints,
  type DeputyState,
  type DeputySlotLike,
  type SeasonMode,
} from './deputy';
import type { BattleReport } from '../src/engine/types';
import { computeTroopBonuses, ZERO_BONUS } from '../src/engine/troopBonus';
import { applyChenshouPrepass } from '../src/engine/chenshou';
import {
  SECONDARY_TROOPS,
  TRAIT_SLOTS_MAX,
  effectiveTroopLine,
  traitsFor,
  type GeneralTrait,
  type SecondaryTroopType,
} from '../src/engine/secondaryTroop';
import { HERO_SECONDARY_TROOPS } from '../src/data/secondaryTroops';
import {
  CHENSHOU_BY_ID,
  CHENSHOU_FEATURES,
  allocTotal,
  makeChenshouLoadout,
  type ChenshouFeatureDef,
  type ChenshouLoadout,
} from '../src/data/chenshouFeatures';
import { showNotice } from './notice';
import { createBattleView } from './battleView';
import { createBattleSummary, createStatsView } from './battleSummary';
import { asset } from './assets';
import { skinsOf, currentSkin, setActiveSkin } from './skins';
import { openPlayback } from './playback/playbackView';
import {
  PLAN_MAX,
  PLAN_NAMES,
  deletePlan,
  describeLoadout,
  listPlans,
  loadoutOf,
  savePlan,
  type Loadout,
} from './heroLoadout';

/** 词条数值档位（与官方/社区口径一致）：红 = 达到上限档，粉 = 高于蓝区上限，其余为蓝 */
export type AffixTier = 'blue' | 'pink' | 'red';

/** 按玩家选定数值自动判定蓝/粉/红（上限档无数据时只分蓝/粉） */
export function affixTier(a: AffixDef, value: number): AffixTier {
  const h = a.hint;
  if (!h) return 'blue';
  if (h.red != null && value >= h.red) return 'red';
  if (value > h.blueMax) return 'pink';
  return 'blue';
}

export const AFFIX_TIER_NAME: Record<AffixTier, string> = { blue: '蓝', pink: '粉', red: '红' };

export interface SlotState {
  heroId: string | null;
  /** 装配战法 id（不含主战法），同类型按数组顺序判定 */
  extraSkillIds: string[];
  freePoints: { attack: number; defense: number; strategy: number; speed: number };
  /** 红度 0-5（五星武将满红五红；每红 +10 自由属性点 +200 携带兵力） */
  redness: number;
  /** 等级 40~50（属性随成长率更新；携带兵力 = 等级×100+5000+红度×200） */
  level: number;
  /**
   * 二级兵种转换（高级兵种，可选）：只能取该武将的两个转换方向之一；
   * undefined = 未转换（沿用基础兵种）。见 `docs/兵种转换调研.md`。
   */
  secondaryTroop?: SecondaryTroopType;
  /** 已学兵系通用特性（0~2 个，须属于该二级兵种的兵系池；见 TRAIT_SLOTS_MAX） */
  secondaryTraits?: GeneralTrait[];
  /**
   * 佩戴的宝物（率土宝物系统，见 `src/data/treasures.ts`）：
   * 默认 10 级（一阶/二阶特效 = 官方值 × 5、三阶固定）；`affix` 为锻造词条 + 玩家自选数值。
   */
  treasure: TreasureLoadout | null;
  /**
   * 陈寿特性（赛季特色系统，包内 `tb_cfg_hero` heroid 106001~106017；见 `src/data/chenshouFeatures.ts`）：
   * **一名武将仅能使用一种**（官方机制），缺省 = 未使用。
   * 区间类数值由玩家在 [min,max] 自选（引擎禁 `Math.random`，滑杆替代官方随机 roll 值）。
   */
  chenshou?: ChenshouLoadout;
  /**
   * 北伐副本 · 副将（见 `web/deputy.ts`）：只在赛季模式 `beifa` 下生效，切回常规赛季时保留配置但不参与合成。
   * 只存 heroId 与副将自己的人加点；等级跟主将、红度固定 0、兵种/宝物/陈寿不带（官方口径）。
   */
  deputy?: DeputyState;
}

export interface EditorState {
  /** 红队与蓝队均为 [大营, 中军, 前锋]（从上到下） */
  red: SlotState[];
  blue: SlotState[];
}

export interface EditorHandlers {
  onPickHero: (team: 'red' | 'blue', slotIndex: number, heroId: string) => void;
  /**
   * 已入队武将整卡移动/互换（保留加点、红度、等级、装配战法）。
   * 同源同槽为 no-op；跨队时由上层做同名/SP 互斥校验。
   */
  onMoveSlot: (fromTeam: 'red' | 'blue', fromIdx: number, toTeam: 'red' | 'blue', toIdx: number) => void;
  onAddSkill: (team: 'red' | 'blue', slotIndex: number, skillId: string) => void;
  onRemoveSkill: (team: 'red' | 'blue', slotIndex: number, skillId: string) => void;
  onSetFreePoints: (team: 'red' | 'blue', slotIndex: number, key: keyof SlotState['freePoints'], value: number) => void;
  onSetRedness: (team: 'red' | 'blue', slotIndex: number, redness: number) => void;
  onSetLevel: (team: 'red' | 'blue', slotIndex: number, level: number) => void;
  /** 设置/清除二级兵种转换（undefined = 转回基础兵种）；切换兵种会清空已学通用特性 */
  onSetSecondaryTroop: (team: 'red' | 'blue', slotIndex: number, troop: SecondaryTroopType | undefined) => void;
  /** 切换某个通用特性栏（slot: 0/1；trait = undefined 表示清空该栏） */
  onSetSecondaryTrait: (team: 'red' | 'blue', slotIndex: number, slot: number, trait: GeneralTrait | undefined) => void;
  /** 写入/清除佩戴的宝物（null = 卸下） */
  onSetTreasure: (team: 'red' | 'blue', slotIndex: number, treasure: TreasureLoadout | null) => void;
  /**
   * 写入/清除陈寿特性（undefined = 清除）。数值与四维分配由选择弹窗算好一并写入；
   * 一名武将仅一种特性（官方机制），新写入即覆盖旧的。
   * 可选：不涉及配将明细保存的入口（如肉鸽局内）可不实现。
   */
  onSetChenshou?: (team: 'red' | 'blue', slotIndex: number, loadout: ChenshouLoadout | undefined) => void;
  /** 当前赛季模式（缺省 `classic`＝引擎现状；`beifa`＝北伐副本，启用副将机制） */
  season?: SeasonMode;
  /** 佩戴 / 卸下副将（undefined = 卸下） */
  onSetDeputy?: (team: 'red' | 'blue', slotIndex: number, deputy: DeputyState | undefined) => void;
  /** 副将加点（等级跟主将，预算独立） */
  onSetDeputyFreePoints?: (team: 'red' | 'blue', slotIndex: number, key: keyof SlotState['freePoints'], value: number) => void;
  /** 本队已占用的武将 id（上阵 + 副将）：副将选择器据此隐藏重复卡 */
  takenHeroIds?: (team: 'red' | 'blue') => string[];
  /**
   * 保存本队为阵容预设（可选：未提供时不渲染「保存预设」按钮）。
   * 由上层（main.ts）打开命名弹窗并写入 localStorage 存档；见 `web/presetStore.ts`。
   */
  onSavePreset?: (team: 'red' | 'blue') => void;
  /**
   * 套用一份「武将配置方案」（武将详情页「方案」页签）：只换配置（战法 / 加点 / 红度 / 宝物 / 兵种 / 陈寿），
   * 不动武将本身。可选：未提供时方案只读（套用按钮置灰），肉鸽局内等不落档的入口不必实现。
   */
  onApplyLoadout?: (team: 'red' | 'blue', slotIndex: number, loadout: Loadout) => void;
  onRemoveHero: (team: 'red' | 'blue', slotIndex: number) => void;
  onClearTeam: (team: 'red' | 'blue') => void;
}

export const emptySlot = (): SlotState => ({ heroId: null, extraSkillIds: [], freePoints: { attack: 0, defense: 0, strategy: 0, speed: 0 }, redness: 0, level: 40, treasure: null });

export const emptyEditor = (): EditorState => ({
  red: [emptySlot(), emptySlot(), emptySlot()],
  blue: [emptySlot(), emptySlot(), emptySlot()],
});

/** 武将池拖拽仅带 heroId；槽位拖拽带来源队伍+下标，整卡移动以保留配置 */
type PoolDragPayload = { kind: 'pool'; heroId: string };
type SlotDragPayload = { kind: 'slot'; team: 'red' | 'blue'; idx: number; heroId: string };
type HeroDragPayload = PoolDragPayload | SlotDragPayload;

/** 当前正在拖动的已入队槽位；null 表示来自武将池或未在拖 */
let draggingSlot: SlotDragPayload | null = null;
/** 槽位拖拽结束后吞掉误触发的 click，避免打开详情页 */
let suppressSlotClick = false;

/**
 * 解析 dataTransfer 文本。槽位拖拽为 JSON；武将池仍为裸 heroId（兼容既有测试）。
 * @param raw `text/plain` 内容
 */
function parseDragPayload(raw: string): HeroDragPayload | null {
  if (!raw) return null;
  if (raw.charAt(0) === '{') {
    try {
      const o = JSON.parse(raw) as Partial<SlotDragPayload>;
      if (o.kind === 'slot' && (o.team === 'red' || o.team === 'blue') && typeof o.idx === 'number' && typeof o.heroId === 'string') {
        return { kind: 'slot', team: o.team, idx: o.idx, heroId: o.heroId };
      }
    } catch {
      /* 非槽位 JSON，按武将池 heroId 处理 */
    }
  }
  return { kind: 'pool', heroId: raw };
}

/**
 * 投放时解析来源：优先模块内 draggingSlot（dragstart 已记下），否则读 dataTransfer。
 * @param e 投放或经过时的拖拽事件
 */
function resolveHeroDrag(e: DragEvent): HeroDragPayload | null {
  if (draggingSlot) return draggingSlot;
  return parseDragPayload(e.dataTransfer?.getData('text/plain') ?? '');
}

/** 是否为已入队槽位拖拽（决定投放光标与武将池是否高亮） */
function isSlotDragEvent(e: DragEvent): boolean {
  return draggingSlot !== null || e.dataTransfer?.effectAllowed === 'move';
}

const RED_SLOTS: Array<[string, string]> = [['大营', 'red-大营'], ['中军', 'red-中军'], ['前锋', 'red-前锋']];
const BLUE_SLOTS: Array<[string, string]> = [['大营', 'blue-大营'], ['中军', 'blue-中军'], ['前锋', 'blue-前锋']];

const TYPE_NAME: Record<string, string> = { cavalry: '骑兵', infantry: '步兵', archer: '弓兵' };
const FACTION_CLS: Record<string, string> = { 汉: 'fc-han', 魏: 'fc-wei', 蜀: 'fc-shu', 吴: 'fc-wu', 群: 'fc-qun', 晋: 'fc-jin' };

/** 武将筛选：势力 + 兵种 多选 tag。跨类别（势力×兵种）取交集 AND，同类别多选取并集 OR */
interface HeroFilter {
  faction: Set<string>;
  type: Set<string>;
}
const FACTION_TAGS = ['汉', '魏', '蜀', '吴', '群', '晋'];
const TYPE_TAGS = ['骑', '步', '弓'];

/** 拼音检索表（`scripts/gen_pinyin.mjs` 生成）：i = 首字母串，f = 全拼（ü 统一记作 v） */
const PINYIN: Record<string, { i: string; f: string }> = pinyinJson as Record<string, { i: string; f: string }>;

/** 查询是否命中拼音：首字母前缀（l → 吕布/刘备）或全拼包含（lubu / lvbu → 吕布） */
function pinyinHit(id: string, q: string): boolean {
  const p = PINYIN[id];
  if (!p) return false;
  if (p.i.startsWith(q)) return true;
  const qv = q.replace(/ü/g, 'v');
  return p.f.includes(qv) || p.f.replace(/v/g, 'u').includes(qv);
}

function heroMatchesFilter(hero: HeroJson, sel: HeroFilter, q: string): boolean {
  if (sel.faction.size > 0 && !sel.faction.has(hero.faction)) return false;
  if (sel.type.size > 0 && !sel.type.has(TYPE_CHAR[hero.troopType] ?? '')) return false;
  if (
    q &&
    !(
      hero.name.toLowerCase().includes(q) ||
      hero.faction.toLowerCase().includes(q) ||
      hero.tags.join(',').includes(q) ||
      pinyinHit(hero.id, q)
    )
  )
    return false;
  return true;
}

/** 筛选栏 HTML（势力 + 兵种 多选） */
/**
 * 首页筛选栏在手机端是否展开（YG 2026-11-05 B1）。
 * 「势力 / 兵种」两行在手机上比队头还高一截，默认收成一行摘要；
 * 模块级持有是因为主站武将池每次 refresh 都会重建，状态不能挂在 DOM 上。
 * 桌面端这个标志完全不起作用（`.hf-peek` 被 CSS 藏掉，body 恒定展开）。
 */
let heroFilterOpen = false;

function heroFilterHtml(): string {
  const tag = (dim: 'faction' | 'type', v: string) =>
    `<span class="filter-tag" data-dim="${dim}" data-v="${v}">${v}</span>`;
  return `
    <div class="hero-filter${heroFilterOpen ? ' is-open' : ''}">
      <button class="hf-peek" type="button" aria-expanded="${heroFilterOpen ? 'true' : 'false'}">
        <span class="hf-peek-text"></span><span class="hf-peek-btn">筛选 ▾</span>
      </button>
      <div class="hf-body">
        <span class="hf-label">势力</span>
        ${FACTION_TAGS.map((t) => tag('faction', t)).join('')}
        <span class="hf-label">兵种</span>
        ${TYPE_TAGS.map((t) => tag('type', t)).join('')}
        <button class="btn ghost hf-reset" type="button">重置</button>
      </div>
    </div>`;
}

/** 战法筛选：品级与类别各单选，空串=全部，两维同时生效（如 S+指挥） */
interface SkillFilter {
  grade: string;
  type: string;
}

const SKILL_GRADE_TAGS: Array<[string, string]> = [
  ['S', 'S'], ['A', 'A'], ['B', 'B'], ['C', 'C'], ['baijia', '百家'],
];
const SKILL_TYPE_TAGS: Array<[string, string]> = [
  ['passive', '被动'],
  ['command', '指挥'],
  ['active', '主动'],
  ['pursuit', '追击'],
];

/** 品级 + 类别筛选栏 HTML（两行各单选） */
function skillFilterHtml(): string {
  const chip = (dim: 'grade' | 'type', v: string, label: string, on: boolean) =>
    `<span class="tagf${on ? ' on' : ''}" data-dim="${dim}" data-v="${v}">${label}</span>`;
  return `
    <div class="skill-filter">
      <div class="filter-row" data-dim="grade">
        <span class="hf-label">品级</span>
        ${chip('grade', '', '全部', true)}
        ${SKILL_GRADE_TAGS.map(([v, label]) => chip('grade', v, label, false)).join('')}
      </div>
      <div class="filter-row" data-dim="type">
        <span class="hf-label">类别</span>
        ${chip('type', '', '全部', true)}
        ${SKILL_TYPE_TAGS.map(([id, name]) => chip('type', id, name, false)).join('')}
      </div>
    </div>`;
}

/** 品级、类别、搜索同时匹配才显示 */
function skillMatchesFilter(id: string, s: Skill, sel: SkillFilter, q: string): boolean {
  if (sel.grade && skillGrade(id) !== sel.grade) return false;
  if (sel.type && s.type !== sel.type) return false;
  const setName = BAIJIA_SKILL_META[id]?.setName ?? '';
  if (q && !s.name.toLowerCase().includes(q) && !setName.toLowerCase().includes(q) && !id.includes(q)) return false;
  return true;
}

/** 绑定品级/类别芯片：同维互斥，异维共存 */
function bindSkillFilter(host: HTMLElement, sel: SkillFilter, redraw: () => void): void {
  host.querySelectorAll('.skill-filter .tagf').forEach((el) => {
    (el as HTMLElement).onclick = () => {
      const dim = (el as HTMLElement).dataset.dim as 'grade' | 'type';
      const v = (el as HTMLElement).dataset.v ?? '';
      sel[dim] = v;
      host.querySelectorAll(`.skill-filter .tagf[data-dim="${dim}"]`).forEach((x) => x.classList.remove('on'));
      (el as HTMLElement).classList.add('on');
      redraw();
    };
  });
}

/**
 * 绑定筛选栏事件（多选 toggle + 重置）。
 * 初始高亮按 `sel` 反显：武将池的筛选是模块级状态（跨重渲染保持），重建后要能恢复「魏 + 骑」已选态。
 * `onReset` 供调用方在「重置」时追加清理（武将池用来一并清空搜索词）。
 */
function bindHeroFilter(host: HTMLElement, sel: HeroFilter, redraw: () => void, onReset?: () => void): void {
  // 手机端收起态的一行摘要（YG 2026-11-05 B1）：告诉用户「现在筛的是哪几个」，
  // 否则收起来以后看不出还有没有筛选在生效。
  const filterBox = host.querySelector('.hero-filter') as HTMLElement | null;
  const peekText = host.querySelector('.hf-peek-text') as HTMLElement | null;
  const refreshPeek = (): void => {
    if (!peekText) return;
    const fmt = (set: Set<string>): string => (set.size === 0 ? '全部' : [...set].join('/'));
    peekText.textContent = `势力 ${fmt(sel.faction)} · 兵种 ${fmt(sel.type)}`;
  };
  refreshPeek();
  const peek = host.querySelector('.hf-peek') as HTMLElement | null;
  peek?.addEventListener('click', () => {
    heroFilterOpen = !filterBox?.classList.contains('is-open');
    filterBox?.classList.toggle('is-open', heroFilterOpen);
    peek.setAttribute('aria-expanded', heroFilterOpen ? 'true' : 'false');
  });
  host.querySelectorAll('.filter-tag').forEach((el) => {
    const tag = el as HTMLElement;
    const dim = tag.dataset.dim as 'faction' | 'type';
    const v = tag.dataset.v!;
    tag.classList.toggle('on', sel[dim].has(v));
    tag.onclick = () => {
      const set = sel[dim];
      if (set.has(v)) set.delete(v);
      else set.add(v);
      tag.classList.toggle('on', set.has(v));
      refreshPeek();
      redraw();
    };
  });
  host.querySelector('.hf-reset')?.addEventListener('click', () => {
    sel.faction.clear();
    sel.type.clear();
    host.querySelectorAll('.filter-tag').forEach((el) => el.classList.remove('on'));
    refreshPeek();
    onReset?.();
    redraw();
  });
}

/**
 * 战法信息摘要芯片。
 * 准备主动用 `prepareTurns ?? 1`，避免长坂之吼等 2 回合准备被写成「1回合准备」。
 */
export function skillMeta(s: Skill): string {
  const parts: string[] = [];
  if (s.type === 'active' && s.prepare) parts.push(`${s.prepareTurns ?? 1}回合准备`);
  parts.push(`距离${s.range}`);
  if (s.type === 'active' || s.type === 'pursuit') {
    const tr = Array.isArray(s.triggerRate) ? s.triggerRate[0] : s.triggerRate;
    parts.push(`发动率${Math.round(tr * 100)}%`);
  }
  if (s.type === 'command') {
    const c = s as Extract<Skill, { type: 'command' }>;
    if (c.phase === 'prep') parts.push('一类指挥');
    else parts.push('二类指挥');
  }
  if (s.type === 'passive') parts.push('被动');
  return parts.join(' · ');
}

/**
 * 配将卡展示顺序：主战法在左，其后为装配战法（添加顺序）。战斗内仍按类型判定。
 * 北伐副本挂副将时，副将主战法插在**第二格**（主将主战法之后、装配战法之前），与官方「副将主战法占第二战法栏」一致。
 */
export function slottedSkills(
  slot: SlotState,
  season: SeasonMode = 'classic'
): Array<{ id: string; main: boolean; deputy?: boolean }> {
  const hero = slot.heroId ? getHeroById(slot.heroId) : undefined;
  const list: Array<{ id: string; main: boolean; deputy?: boolean }> = [];
  if (hero?.mainSkillId && SKILL_REGISTRY[hero.mainSkillId]) {
    list.push({ id: hero.mainSkillId, main: true });
  }
  if (season === 'beifa' && slot.deputy) {
    const sid = deputySkillId(slot.deputy);
    if (sid) list.push({ id: sid, main: false, deputy: true });
  }
  for (const id of slot.extraSkillIds) {
    if (SKILL_REGISTRY[id]) list.push({ id, main: false });
  }
  return list;
}

/** 同队互斥校验：返回冲突武将名（如有） */
export function mutualConflict(team: SlotState[], heroId: string): string | null {
  const group = getHeroById(heroId)?.mutualExclusionGroup;
  if (!group) return null;
  for (const s of team) {
    if (!s.heroId) continue;
    const g = getHeroById(s.heroId)?.mutualExclusionGroup;
    if (g === group) return getHeroById(s.heroId)!.name;
  }
  return null;
}

// ─── 率土风武将卡 ───

/** 主战法显示名（未实装 / 无主战法时给可读占位）。**只用于卡片 title 悬浮提示，不画进卡面** */
export function heroMainSkillName(hero: HeroJson): string {
  return hero.mainSkillId ? (SKILL_REGISTRY[hero.mainSkillId]?.name ?? hero.mainSkillName) : hero.mainSkillName || '（无主战法）';
}

/** 武将卡内部内容（.art 画像 / .frame 卡框 / .plate 覆盖信息——由调用方包 .hero-card）。
 *  结构对齐官方卡（wujiang5 卡框）：左上势力图标 + 竖排名、右上五星、底部 Lv·兵种。
 *  ⚠️ 主战法名**不进卡面**（2026-09-19 回退「卡上画战法名」的决策）：卡面只留 势力/姓名/星级/Lv/兵种，
 *     战法名与描述走 `card.title` 悬浮提示。
 *  @param level 展示等级（武将池传该武将当前上阵等级，缺省 40＝引擎默认等级）
 *  @param offlineNote 下架原因；有值时姓名后加「下架」角标（配将池「显示下架武将」开关打开时） */
function heroCardHtml(hero: HeroJson, level = 40, offlineNote?: string, adjusted = false): string {
  const art = portraitSrc(hero.id) || '';
  const frame = cardFrameSrc();
  const sp = hero.tags.includes('sp');
  const tag = offlineNote ? ' <span class="offline-tag">下架</span>' : '';
  return `
      <img class="art" src="${art}" alt="" draggable="false" loading="lazy" decoding="async" />
      <div class="frame" style="background-image:url('${frame}')"></div>
      <div class="plate">
        <img class="fac" data-faction="${hero.faction}" alt="${hero.faction}" src="${factionIconSrc(hero.faction)}" />
        <div class="n">${hero.name}${tag}</div>
        ${sp ? '<div class="sp-badge">SP</div>' : ''}
        ${adjusted ? '<div class="adjust-badge">调整</div>' : ''}
        <div class="stars">★★★★★</div>
        <div class="bar">
          <span class="lv"><i>Lv.</i>${level}</span>
          <span class="troop" title="兵种">${TYPE_CHAR[hero.troopType] ?? '?'}</span>
        </div>
      </div>`;
}

/**
 * 战法槽位图标：类型剪影（主动/被动/指挥/追击）+ 品级框 + 品级角标。
 * @param skillId 战法 id
 * @param size 像素边长；`'css'` 时不写内联尺寸，由样式控制（配将卡三列战法位）
 */
function skillIconHtml(skillId: string, size: number | 'css' = 46): string {
  const grade = skillGrade(skillId);
  const dim = size === 'css' ? '' : `style="width:${size}px;height:${size}px"`;
  return `
    <span class="sslot-icon" ${dim}>
      <img class="ti" src="${skillTypeIcon(skillId)}" alt="">
      <img class="kf" src="${gradeFrame(grade)}" alt="">
      <img class="rb" src="${gradeRibbon(grade)}" alt="">
    </span>`;
}

/** 任意等级基础面板（属性 = 初始 + (L-1)×成长，四舍五入）+ 成长
 *  `chenshou` 传入时先按「陈寿·出师·持重」包内表提升统率 / base / 成长率（见 `applyChenshouCost`）。 */
function statsAt(hero: HeroJson, level: number, chenshou?: ChenshouLoadout | null): { base: Record<'attack' | 'defense' | 'strategy' | 'speed', number>; grow: Record<'attack' | 'defense' | 'strategy' | 'speed', number> } {
  const h = applyChenshouCost(hero as unknown as Parameters<typeof applyChenshouCost>[0], chenshou);
  const grow = {
    attack: h.growthAttack, defense: h.growthDefense, strategy: h.growthStrategy, speed: h.growthSpeed,
  } as const;
  const base = {
    attack: Math.round(h.baseAttack + (level - 1) * grow.attack),
    defense: Math.round(h.baseDefense + (level - 1) * grow.defense),
    strategy: Math.round(h.baseStrategy + (level - 1) * grow.strategy),
    speed: Math.round(h.baseSpeed + (level - 1) * grow.speed),
  };
  return { base, grow };
}

// ─── 渲染 ───

export function renderTeamEditor(root: HTMLElement, state: EditorState, h: EditorHandlers): void {
  root.innerHTML = '';
  root.className = 'team-editor';

  root.appendChild(renderTeamPanel('red', '红队', state.red, RED_SLOTS, h, 'my'));
  // 搜索框挂到顶栏固定栏（#pool-search-slot）：从武将池里挪出去，给池子多留一行高度
  const searchSlot = root.ownerDocument.getElementById('pool-search-slot') ?? undefined;
  root.appendChild(renderHeroPool(state, h, searchSlot));
  root.appendChild(renderTeamPanel('blue', '蓝队', state.blue, BLUE_SLOTS, h, 'enemy'));
}

/**
 * 渲染单队面板：标题行含「部队加成」「清空本队」，三槽均分高度，已选卡为紧凑一览（点卡进详情）。
 */
function renderTeamPanel(
  team: 'red' | 'blue',
  title: string,
  slots: SlotState[],
  defs: Array<[string, string]>,
  h: EditorHandlers,
  _side: 'my' | 'enemy'
): HTMLElement {
  const panel = document.createElement('div');
  panel.className = `team-panel ${team}`;

  const head = document.createElement('div');
  head.className = 'team-head';
  const hd = document.createElement('h2');
  hd.textContent = title;
  const actions = document.createElement('div');
  actions.className = 'team-head-actions';
  const bonus = document.createElement('button');
  bonus.className = 'btn ghost team-bonus';
  bonus.type = 'button';
  bonus.textContent = '部队加成';
  bonus.onclick = (e) => {
    e.stopPropagation();
    openTroopBonusPanel(title, slots, h.season ?? 'classic');
  };
  const clear = document.createElement('button');
  clear.className = 'btn ghost team-clear';
  clear.type = 'button';
  clear.textContent = '清空本队';
  clear.onclick = () => h.onClearTeam(team);
  if (h.onSavePreset) {
    const savePreset = document.createElement('button');
    savePreset.className = 'btn ghost team-save-preset';
    savePreset.type = 'button';
    savePreset.textContent = '保存预设';
    savePreset.title = '把本队三将（战法/兵种/宝物/加点）存为阵容预设，下次可一键上场';
    savePreset.onclick = () => h.onSavePreset?.(team);
    actions.append(bonus, savePreset, clear);
  } else {
    actions.append(bonus, clear);
  }
  head.appendChild(hd);
  head.appendChild(actions);
  panel.appendChild(head);

  const slotsBox = document.createElement('div');
  slotsBox.className = 'slots';
  slots.forEach((slot, i) => {
    slotsBox.appendChild(renderSlot(team, i, slot, defs[i][0], h));
  });
  panel.appendChild(slotsBox);
  return panel;
}

/**
 * 打开本队「部队加成」弹层（率土手游复刻：三栏并列卡片，无 tab、无底部按钮）：
 * 按当前槽位组装 General，只展示本队阵营/称号/兵种加成。空槽跳过；站位顺序与槽位一致（大营/中军/前锋）。
 */
export function openTroopBonusPanel(teamLabel: string, slots: SlotState[], season: SeasonMode = 'classic'): void {
  const POS: Array<General['position']> = ['大营', '中军', '前锋'];
  const generals: General[] = [];
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (!s.heroId) continue;
    // 与 `main.ts` 的 collectTeam 同一条合成路径（北伐副本带副将时含 70/30 加权）
    const g = buildGeneralForSlot(s, POS[i], 120, season);
    if (g) generals.push(g);
  }
  // 【陈寿·纵横 / 出师】阵营与统率改写 —— 与 `runBattle` 同口径，必须在 `computeTroopBonuses` **之前**：
  // 否则「纵横」改了阵营的武将自己会按旧阵营计数（如 XP关兴＆张苞 带「纵横·魏」却吃不到魏加成），
  // 且同阵营其他人的加成率也会按旧人数算（2 人 8% 而非 3 人 10%）。
  applyChenshouPrepass(generals);
  const result = computeTroopBonuses(generals);

  // 阵营 / 兵种按人数取多数（兵种按**有效兵系**：二级兵种转换后算新兵系，与 computeTroopBonuses 口径一致）
  const facCount = new Map<string, number>();
  const troopCount = new Map<TroopType, number>();
  for (const g of generals) {
    facCount.set(g.faction, (facCount.get(g.faction) ?? 0) + 1);
    const line = effectiveTroopLine(g);
    troopCount.set(line, (troopCount.get(line) ?? 0) + 1);
  }
  const mainFaction = [...facCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '—';
  const mainTroop = [...troopCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] as TroopType | undefined;
  const TROOP_CN: Record<TroopType, string> = { cavalry: '骑兵系', infantry: '步兵系', archer: '弓兵系' };

  const factionLines = result.lines.filter((l) => l.category === 'faction');
  const titleLines = result.lines.filter((l) => l.category === 'title');
  const troopLines = result.lines.filter((l) => l.category === 'troop');

  const heroRows = (lines: typeof factionLines, emptyHint: string): string => {
    if (lines.length === 0) {
      return `<div class="bm-empty">未激活<span>${emptyHint}</span></div>`;
    }
    return generals
      .map((g) => {
        const b: FormationBonus = lines.find((l) => l.unitId === g.id)?.bonuses ?? ZERO_BONUS;
        return `<div class="bm-hero">
          <img class="bm-av" src="${avatarSrc(g.id)}" alt="" onerror="this.style.display='none'" />
          <div class="bm-hero-main">
            <span class="bm-hero-name">${g.name}</span>
            <div class="bm-stats">${statCell('attack', b.attack)}${statCell('strategy', b.strategy)}${statCell('defense', b.defense)}${statCell('speed', b.speed)}</div>
          </div>
        </div>`;
      })
      .join('');
  };

  // 称号卡：已激活 → 称号名 + 武将行；未激活 → 提示文字
  const titleNames = [...new Set(titleLines.map((l) => l.titleName).filter((n): n is string => Boolean(n)))];
  const titleBody =
    titleNames.length > 0
      ? `<div class="bm-title-act">${titleNames.map((n) => `<span class="bm-title-chip">${n}</span>`).join('')}</div>${heroRows(titleLines, '')}`
      : `<div class="bm-hint">配置指定武将组合可激活<span class="bm-hint-link">前往查看 &gt;&gt;</span></div>`;

  /**
   * 一个分区：徽章 + 标题 + 生效范围 + 内容（武将加成行 / 空态 / 称号提示）。
   * 骨架是普通长方形弹窗里的纵向三段，不做三栏并排（原来 980px 宽 × 三列，长宽比夸张）。
   */
  const section = (
    badge: string,
    title: string,
    scope: 'battle' | 'global',
    lines: typeof factionLines,
    emptyHint: string,
    body?: string,
  ): string => `
        <section class="bm-card">
          <div class="bm-card-head">
            <span class="bm-badge">${badge}</span>
            <span class="bm-card-title">${title}</span>
            <span class="bm-tag ${scope}">${scope === 'battle' ? '战斗中生效' : '全局生效'}</span>
          </div>
          <div class="bm-list">${body ?? heroRows(lines, emptyHint)}</div>
        </section>`;

  // 兵种徽章用单字（骑/步/弓），与武将卡底部兵种位、筛选栏用字一致；不用图案/图标
  const troopBadge = mainTroop ? TYPE_CHAR[mainTroop] ?? '—' : '—';

  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal bonus-modal">
      <div class="m-head"><h3>部队加成 · ${teamLabel}</h3><span class="m-close">×</span></div>
      <div class="m-body bm-body">
        ${section(mainFaction, `阵营加成-${mainFaction}`, 'battle', factionLines, '上阵 ≥2 名同阵营武将可触发')}
        ${section('号', '称号加成', 'global', titleLines, '', titleBody)}
        ${section(troopBadge, `兵种加成-${mainTroop ? TROOP_CN[mainTroop] : '—'}`, 'battle', troopLines, '上阵 ≥2 名同兵种武将可触发')}
      </div>
      <div class="m-foot"><button type="button" class="btn ghost done">完成</button></div>
    </div>`;
  const close = () => mask.remove();
  mask.querySelector('.m-close')!.addEventListener('click', close);
  (mask.querySelector('.done') as HTMLElement).addEventListener('click', close);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  document.body.appendChild(mask);
}

// ─── 部队加成弹窗（率土手游复刻）图标与属性格 ───

const STAT_CN: Record<string, string> = { attack: '攻击', strategy: '谋略', defense: '防御', speed: '速度' };

/** 属性小图标（内联 SVG 线条风，currentColor） */
const BM_STAT_ICONS: Record<string, string> = {
  attack:
    '<svg class="bm-ic" viewBox="0 0 24 24"><path d="M20 4l-9.5 9.5M20 4l-1.4-2.6-2.6 1.4 4 4z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M10.5 13.5L4.5 19.5l2 2 6-6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  strategy:
    '<svg class="bm-ic" viewBox="0 0 24 24"><path d="M12 5C10 3.5 7 3 4 3v14c3 0 6 .5 8 2 2-1.5 5-2 8-2V3c-3 0-6 .5-8 2z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M12 5v14" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
  defense:
    '<svg class="bm-ic" viewBox="0 0 24 24"><path d="M12 2.5l7 3v6.2c0 4.8-3 8-7 9.8-4-1.8-7-5-7-9.8V5.5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  speed:
    '<svg class="bm-ic" viewBox="0 0 24 24"><path d="M5 21h9.5c2.2 0 3.2-1.8 3.2-3.6V13c1.6 0 2.6-1.6 2.6-3.2V6.8c0-1.2-1-2.2-2.2-2.2h-3.8c-1.2 0-2.2 1-2.2 2.2V9c0 1 .6 1.8 1.5 2.2L13 13l-2.6 3.6H5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
};

/** 属性格：图标 + 加成数字（0 灰显） */
function statCell(key: string, v: number): string {
  const on = v > 0;
  return `<span class="bm-stat${on ? ' on' : ''}" title="${STAT_CN[key]}">${BM_STAT_ICONS[key]}<i>${v > 0 ? '+' + v : v}</i></span>`;
}

/**
 * 配将槽位「宝物条」（用户 2026-09-21 口径：取代原「阵营 · 兵种 · 距离 · 兵力」小字）：
 * 宝物图 + 宝物名/稀有度等级 + 锻造词条（词条按选定数值自动 蓝/粉/红 着色）。
 * 未佩戴 → 灰字占位（宝物在「武将详情」左栏佩戴）。
 */
export function slotTreasureHtml(slot: SlotState): string {
  const cur = slot.treasure;
  const t = cur ? TREASURES_BY_ID[cur.treasureId] : null;
  if (!cur || !t) return `<span class="slot-treasure empty" title="在武将详情中佩戴宝物">未佩戴宝物</span>`;
  const level = cur.level ?? 10;
  const affix = cur.affix ? AFFIXES[cur.affix.name] : null;
  const value = cur.affix && affix ? `${cur.affix.value}${affix.unit === 'percent' ? '%' : ''}` : '';
  const tier = affix && cur.affix ? affixTier(affix, cur.affix.value) : 'none';
  const effText = t.effects.map((e) => `${e.name}：${e.desc}`).join('\n');
  const tip = `${t.name}（${t.type}）· 稀世 ${level} 级\n【自带特效】\n${effText}\n【锻造词条】${
    affix && cur.affix ? `${affix.name} ${value}（区间 ${affix.min}~${affix.max}）` : '未锻造'
  }`;
  const affixHtml =
    affix && cur.affix
      ? `<span class="st-affix ${tier}">${affix.name}<b>${value}</b></span>`
      : `<span class="st-affix none">未锻造</span>`;
  return `<span class="slot-treasure" title="${tip}">
      <img class="st-img" src="${asset(t.icon)}" alt="${t.name}" onerror="this.style.display='none'" />
      <span class="st-info">
        <span class="st-name">${t.name}<i>稀世 ${level} 级</i></span>
        ${affixHtml}
      </span>
    </span>`;
}

/** 槽位卡（左画像右信息）。主站红蓝配将区与伤害测试实验室共用；同时是 Drop-Zone：
 *  武将池卡 → 空槽放入 / 已选槽替换（onPickHero）；已入队卡可再拖：队内换位、跨队移动（onMoveSlot）。 */
export function renderSlot(team: 'red' | 'blue', i: number, slot: SlotState, label: string, h: EditorHandlers): HTMLElement {
  const el = document.createElement('div');
  el.className = 'slot';
  el.dataset.team = team;
  el.dataset.slotIndex = String(i);
  if (slot.heroId) el.dataset.heroId = slot.heroId;

  el.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = isSlotDragEvent(e) ? 'move' : 'copy';
    el.classList.add('drag-over');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    el.classList.remove('drag-over');
    const payload = resolveHeroDrag(e);
    draggingSlot = null;
    if (!payload) return;
    if (payload.kind === 'slot') h.onMoveSlot(payload.team, payload.idx, team, i);
    else h.onPickHero(team, i, payload.heroId);
  });

  if (!slot.heroId) {
    el.classList.add('empty');
    el.innerHTML = `<img class="slot-add-icon" src="${asset('/skills/slot-add.png')}" alt="" /><span>点击选择 ${label}</span>`;
    el.onclick = () => openHeroPicker(team, i, h);
    return el;
  }

  const hero = getHeroById(slot.heroId)!;
  /* 皮肤：选了非默认外观、或默认外观自带动态段时，槽位卡换成皮肤封面；有动态段则叠一段小视频
     （56px 宽的卡不必解 512，用 skins.json 里的 small 216×314）。 */
  const slotSkin = currentSkin(hero.id);
  const slotVid = slotSkin.loop ? slotSkin.small || slotSkin.loop : '';
  const useSkinArt = !!slotVid || (slotSkin.id !== 'default' && !!slotSkin.poster);
  const portrait = useSkinArt ? slotSkin.poster || portraitSrc(hero.id) : portraitSrc(hero.id);
  const avatar = avatarSrc(hero.id);
  /* 槽位信息行（宝物条与战法栏之间，用户 2026-09-22 口径）：
     等级 + 当前兵种（二级兵种转换后显示转换兵种；已学兵系特性写在括号里，如「弩兵（疾行 + 难测）」）。 */
  const traits = (slot.secondaryTraits ?? []).filter(Boolean);
  const troopName = slot.secondaryTroop ?? TYPE_NAME[hero.troopType] ?? '兵种';
  const troopFamily = slot.secondaryTroop ? SECONDARY_TROOPS[slot.secondaryTroop]?.family : '';
  const metaTip = `等级 ${slot.level} · ${troopName}${troopFamily ? `（${troopFamily}）` : ''}${
    traits.length ? ` · 特性 ${traits.join('、')}` : ''
  }`;
  /** 北伐副本：槽位卡上标出副将（常规赛季 / 未佩戴 → 不画） */
  const season = h.season ?? 'classic';
  const deputyHero = season === 'beifa' && slot.deputy ? getHeroById(slot.deputy.heroId) : undefined;
  const div = document.createElement('div');
  div.className = 'slot-inner';
  /* 左＝官方卡面（wujiang5 卡框：画像铺满 / 左上势力图标 + 竖排名 / 右上红度 / 底部 Lv·兵种），
     右＝配将信息列（站位、头像、宝物条、等级兵种行、三战法位）。名称只画一次（在卡面竖排，类名仍是 .hero-name）。 */
  div.innerHTML = `
    <div class="slot-card">
      <div class="slot-art" style="background-image:url('${portrait}')">${slotVid ? `<video class="slot-art-video" src="${slotVid}" poster="${portrait}" autoplay loop muted playsinline preload="metadata"></video>` : ''}</div>
      <div class="frame" style="background-image:url('${cardFrameSrc()}')"></div>
      <div class="plate">
        <img class="fac" data-faction="${hero.faction}" alt="${hero.faction}" src="${factionIconSrc(hero.faction)}" />
        <div class="hero-name">${hero.name}</div>
        ${hero.tags.includes('sp') ? '<div class="sp-badge">SP</div>' : ''}
        <div class="hero-stars" title="红度 ${slot.redness}/5">${rednessStars(slot.redness)}</div>
        <div class="card-bar">
          <span class="lv"><i>Lv.</i>${slot.level}</span>
          <span class="troop" title="${slot.secondaryTroop ? `二级兵种：${slot.secondaryTroop}` : TYPE_NAME[hero.troopType] ?? '兵种'}">${slot.secondaryTroop ?? TYPE_CHAR[hero.troopType] ?? '?'}</span>
        </div>
      </div>
    </div>
    <div class="slot-main">
      <div class="hero-line">
        <span class="slot-label">${label}</span>
        <img class="slot-avatar" src="${avatar}" alt="" onerror="this.style.display='none'" />
        ${slotTreasureHtml(slot)}
      </div>
      <div class="slot-meta" title="${metaTip}">
        <span class="sm-lv">Lv.${slot.level}</span>
        <span class="sm-sep">·</span>
        <span class="sm-troop">${troopName}${traits.length ? `<i>（${traits.join(' + ')}）</i>` : ''}</span>
        ${deputyHero ? `<span class="sm-deputy" title="副将「${deputyHero.name}」：主将四维 = 主将 70% + 副将 30%，副将主战法占主将第二战法格">副将 ${deputyHero.name}</span>` : ''}
      </div>
      <div class="hero-skills"></div>
    </div>
  `;
  const skillBox = div.querySelector('.hero-skills')!;
  const slotted = slottedSkills(slot, season);
  if (slotted.length === 0) {
    skillBox.innerHTML = `<span class="tip">无战法（主战法未实现）</span>`;
  } else {
    for (const x of slotted) {
      const s = SKILL_REGISTRY[x.id];
      const grade = skillGrade(x.id).toLowerCase();
      const item = document.createElement('div');
      item.className = `slot-skill grade-${grade}${x.main ? ' main' : ''}${x.deputy ? ' deputy' : ''}`;
      item.title = x.deputy ? `副将主战法：${s.name}` : s.name;
      const plate = gradePlate(grade);
      item.innerHTML = `${skillIconHtml(x.id, 'css')}<span class="slot-skill-name${plate ? ' has-plate' : ''}"${plate ? ` style="background-image:url('${plate}')"` : ''}>${s.name}</span>`;
      skillBox.appendChild(item);
    }
  }
  el.appendChild(div);
  el.querySelectorAll('img').forEach((img) => { img.draggable = false; });

  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    suppressSlotClick = false;
    draggingSlot = { kind: 'slot', team, idx: i, heroId: slot.heroId! };
    const payload = JSON.stringify(draggingSlot);
    e.dataTransfer?.setData('text/plain', payload);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    el.classList.add('dragging');
  });
  el.addEventListener('dragend', () => {
    draggingSlot = null;
    el.classList.remove('dragging');
    suppressSlotClick = true;
    setTimeout(() => { suppressSlotClick = false; }, 0);
  });
  el.addEventListener('click', () => {
    if (suppressSlotClick) return;
    openHeroDetail(hero.id, { placed: { team, idx: i, slot }, handlers: h });
  });
  return el;
}

/** 「显示下架武将」调试开关状态（跨重渲染保持；默认关）。
 *  下架 = 主战法已实现、但「受属性影响」的成长率未确认（`OFFLINE_MAIN_SKILLS`，数值按基值不缩放），
 *  默认不进池；打开后可显示并配将，用于在 App 里验证这些武将的机制。 */
let poolShowOffline = false;

/** 武将池视图状态（跨重渲染保持）：势力/兵种筛选 + 搜索词。
 *  拖拽入队 / 队内换位 / 卸下都会 refresh 重建池子，状态若随节点重建一起丢，
 *  用户筛出「魏 + 骑」拖一个张辽就得重筛一遍（用户 2026-09-22 反馈）。 */
const poolFilter: HeroFilter = { faction: new Set(), type: new Set() };
let poolQuery = '';

/** 2026-12 主战法平衡调整涉及的武将：池内置顶，并标注「调整」。 */
export const ADJUSTED_HEROES_202612 = [
  'h478', // 5星·吴·陆逊S2
  'h808', // 5星·吴·孙权XP
  'h800', // 5星·蜀·蒋琬XP
  'h22', // 5星·蜀·张飞
  'h475', // 5星·魏·郝昭
  'h372', // 5星·群·妲己
  'h648', // 5星·吴·张昭
  'h670', // 5星·群·袁绍
  'h705', // 5星·晋·杜预
] as const;
const ADJUSTED_RANK_202612 = new Map<string, number>(ADJUSTED_HEROES_202612.map((id, i) => [id, i]));

/** 清空武将池筛选与搜索词（池内「重置」按钮；测试用来隔离模块级状态） */
export function resetHeroPoolView(): void {
  poolFilter.faction.clear();
  poolFilter.type.clear();
  poolQuery = '';
}

/** 开关 HTML（勾选状态跟随 `poolShowOffline`）；也用于「选择武将」弹窗 */
function offlineToggleHtml(): string {
  return `
      <label class="offline-toggle" title="下架武将＝主战法已实现、但受属性影响的成长率未确认（数值按基值不缩放）。勾选后可显示并配将（调试用）。">
        <input type="checkbox" class="offline-toggle-input"${poolShowOffline ? ' checked' : ''} />显示下架武将（${OFFLINE_HEROES.length}）
      </label>`;
}

/** 绑定开关：变更写回 `poolShowOffline` 并重画 */
function bindOfflineToggle(root: HTMLElement, draw: () => void): void {
  const cb = root.querySelector('.offline-toggle-input') as HTMLInputElement | null;
  if (!cb) return;
  cb.addEventListener('change', () => { poolShowOffline = cb.checked; draw(); });
}

/** 当前池子展示的武将集合：默认上架池；开关打开时并入下架武将 */
function poolHeroes(): HeroJson[] {
  return poolShowOffline ? SLOTTED_HEROES : HEROES;
}

/** 武将池（含搜索/筛选/详情弹窗），供主站与伤害测试实验室复用。
 *  池内卡可拖入槽位；已入队卡可拖回本池卸下（onRemoveHero）。 */
/**
 * 武将池。`searchSlot` 传了（首页）就把搜索框搬到那个固定栏里；
 * 不传（伤害测试实验室 .lab-pool）则搜索框留在池内，行为与改动前一致。
 */
export function renderHeroPool(state: EditorState, h: EditorHandlers, searchSlot?: HTMLElement): HTMLElement {
  const pool = document.createElement('div');
  pool.className = 'hero-pool';
  pool.innerHTML = `
    <div class="toolbar">
      <input type="text" placeholder="搜索武将名 / 拼音 / 势力 / SP…" />
    </div>
    ${heroFilterHtml()}
    ${offlineToggleHtml()}
    <div class="hero-grid"></div>
  `;
  const toolbar = pool.querySelector('.toolbar') as HTMLElement;
  // 先把引用取好再搬节点：搬走之后 pool.querySelector('input') 就找不到了
  const input = toolbar.querySelector('input') as HTMLInputElement;
  const grid = pool.querySelector('.hero-grid') as HTMLElement;
  if (searchSlot) {
    // 整个 .toolbar 节点搬过去（不是复制）：已绑定的监听与输入内容都保留
    searchSlot.replaceChildren(toolbar);
  }
  input.value = poolQuery; // 搜索词跨重渲染保持（拖拽入队后 refresh 重建池子不清空）

  const picked = new Set<string>();
  /** 已上阵武将的当前等级（卡底 Lv 显示；未上阵用引擎默认 40 级） */
  const levelOf = new Map<string, number>();
  for (const team of [state.red, state.blue]) {
    for (const s of team) {
      if (!s.heroId) continue;
      picked.add(s.heroId);
      levelOf.set(s.heroId, s.level);
    }
  }

  pool.addEventListener('dragover', (e) => {
    if (!isSlotDragEvent(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    pool.classList.add('drag-over');
  });
  pool.addEventListener('dragleave', (e) => {
    if (e.relatedTarget instanceof Node && pool.contains(e.relatedTarget)) return;
    pool.classList.remove('drag-over');
  });
  pool.addEventListener('drop', (e) => {
    e.preventDefault();
    pool.classList.remove('drag-over');
    const payload = resolveHeroDrag(e);
    draggingSlot = null;
    if (payload?.kind === 'slot') h.onRemoveHero(payload.team, payload.idx);
  });

  const draw = () => {
    grid.innerHTML = '';
    const q = input.value.trim().toLowerCase();
    const heroes = [...poolHeroes()].sort(
      (a, b) => (ADJUSTED_RANK_202612.get(a.id) ?? 999) - (ADJUSTED_RANK_202612.get(b.id) ?? 999)
    );
    for (const hero of heroes) {
      if (!heroMatchesFilter(hero, poolFilter, q)) continue;
      const reason = offlineReason(hero);
      const card = document.createElement('div');
      card.className = 'hero-card' + (reason ? ' offline' : '') + (picked.has(hero.id) ? ' picked' : '');
      card.innerHTML = heroCardHtml(hero, levelOf.get(hero.id) ?? 40, reason, ADJUSTED_RANK_202612.has(hero.id));
      card.title = reason
        ? `【已下架 · 调试显示】${reason}\n${heroMainSkillName(hero)}｜${hero.skillDesc || ''}`
        : `${heroMainSkillName(hero)}｜${hero.skillDesc || ''}`;
      card.draggable = true;
      card.dataset.heroId = hero.id;
      card.addEventListener('dragstart', (e) => {
        draggingSlot = null;
        e.dataTransfer?.setData('text/plain', hero.id);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
      });
      card.onclick = () => {
        openHeroDetail(hero.id, { pool: true, handlers: h });
      };
      grid.appendChild(card);
    }
  };
  input.addEventListener('input', () => { poolQuery = input.value; draw(); });
  bindHeroFilter(pool, poolFilter, draw, () => {
    // 「重置」= 清空整套池子视图（势力/兵种 + 搜索词），并写回模块级状态
    resetHeroPoolView();
    input.value = poolQuery;
  });
  bindOfflineToggle(pool, draw);
  draw();
  return pool;
}

// ─── 武将详情页（率土风：左画像 / 右数据+加点+兵种转换；下方三战法栏） ───

interface DetailOpts {
  /** 已放入阵容：可编辑加点/红度/战法 */
  placed?: { team: 'red' | 'blue'; idx: number; slot: SlotState };
  /** 从武将选择弹窗进入：底部显示「放入此槽位」 */
  target?: { team: 'red' | 'blue'; idx: number };
  /** 从武将池进入：底部显示「放入阵容」 */
  pool?: boolean;
  handlers: EditorHandlers;
}

const STAT_NAMES: Array<[keyof SlotState['freePoints'], string]> = [
  ['attack', '攻击'], ['defense', '防御'], ['strategy', '谋略'], ['speed', '速度'],
];

export function openHeroDetail(heroId: string, opts: DetailOpts): void {
  const hero = getHeroById(heroId)!;
  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask hero-detail-full';
  const modal = document.createElement('div');
  modal.className = 'modal page-modal hero-detail-modal';
  modal.innerHTML = `
    <div class="m-head"><h3><img class="modal-avatar" src="${avatarSrc(heroId)}" alt="" onerror="this.style.display='none'" />武将详情 · ${hero.name}</h3><div class="hd-tabs-slot"></div><span class="m-close">×</span></div>
    <div class="m-body hd-body"></div>
    <div class="m-foot hd-foot"></div>
  `;
  mask.appendChild(modal);
  document.body.appendChild(mask);

  const close = () => mask.remove();
  modal.querySelector('.m-close')!.addEventListener('click', close);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });

  const body = modal.querySelector('.hd-body') as HTMLElement;
  const foot = modal.querySelector('.hd-foot') as HTMLElement;
  const placed = opts.placed;
  const editable = !!placed;
  const slot = placed?.slot ?? emptySlot();
  const h = opts.handlers;

  /** 详情页三个板块（按参考图骨架划分，不照抄）：详情 / 配点 / 兵种 */
  let activeTab: 'detail' | 'points' | 'troop' | 'skin' | 'plans' = 'detail';

  const redraw = () => {
    // 左右布局（按参考图）：左边「阵营 + 名字 + 画像 + 星级」三个板块共用、切换时不重建内容；
    // 右边是详情 / 配点 / 兵种 三个板块之一；切换条放在顶栏（中间偏右）。
    body.innerHTML = `
      <div class="hd-split">
        <aside class="hd-side">${hdSideHtml()}</aside>
        <div class="hd-main">${hdPanelHtml()}</div>
      </div>`;
    const tabsSlot = modal.querySelector('.hd-tabs-slot');
    if (tabsSlot) tabsSlot.innerHTML = hdTabsHtml();
    foot.innerHTML = '';
    bindBodyEvents();
    bindFooter();
  };

  /** 板块 1 · 详情：兵种 / 攻击距离 / 四维属性与成长 / 战法栏 */
  const hdDetailHtml = (): string => {
    const { base, grow } = statsAt(hero, slot.level, slot.chenshou);
    const r = slot.redness;
    const budget = freePointBudget(heroId, r, slot.level);
    const used = STAT_NAMES.reduce((a, [k]) => a + (slot.freePoints[k] ?? 0), 0);
    const remain = Math.max(0, budget - used);
    const troops = troopCapacity(slot.level, r);

    const statRows = STAT_NAMES.map(([k, name]) => {
      const v = base[k] + (slot.freePoints[k] ?? 0);
      return `
        <div class="stat-row">
          <span class="k">${name}</span>
          <span class="v">${v}</span>
          <span class="g">（+${grow[k].toFixed(2)}）</span>
        </div>`;
    }).join('');

    const mainSkill = hero.mainSkillId && SKILL_REGISTRY[hero.mainSkillId] ? hero.mainSkillId : null;
    const mainSkillEl = mainSkill
      ? skillSlotHtml(mainSkill, true, `${SKILL_REGISTRY[mainSkill].name}（主战法）`)
      : `<div class="skill-slot-row main disabled"><span class="tip">主战法未实现</span></div>`;

    const season = h.season ?? 'classic';
    const deputy = season === 'beifa' ? slot.deputy : undefined;
    const deputyHero = deputy ? getHeroById(deputy.heroId) : undefined;
    const deputySkill = deputy ? deputySkillId(deputy) : null;
    const limit = equipLimit(slot, season);

    const equips = [0, 1].map((i) => {
      /* 北伐副本：第二格固定显示副将主战法（只读，点击进副将详情）；
         主将的装配战法因此只剩第一格（`limit` 见 web/deputy.ts 的 equipLimit）。 */
      if (i === 1 && deputy) {
        if (deputySkill) {
          const dsk = SKILL_REGISTRY[deputySkill];
          return `
            <div class="skill-slot-row deputy" data-deputy-open="1" title="副将「${deputyHero?.name ?? ''}」的主战法「${dsk.name}」占此格（点击查看副将详情）">
              ${skillIconHtml(deputySkill)}
              <span class="sslot-name">${dsk.name}</span>
              <span class="sslot-type">副将</span>
            </div>`;
        }
        return `
          <div class="skill-slot-row deputy disabled" data-deputy-open="1" title="副将「${deputyHero?.name ?? ''}」的主战法未实装（点击查看副将详情）">
            <span class="sslot-name">${deputyHero?.name ?? '副将'}</span>
            <span class="sslot-type">战法未实装</span>
          </div>`;
      }
      const sid = slot.extraSkillIds[i];
      if (!sid) {
        const canAdd = slot.extraSkillIds.length < limit;
        return `
          <div class="skill-slot-row add ${editable && canAdd ? '' : 'disabled'}" data-slot="${i}" title="${editable ? '点击装配战法' : '放入阵容后可装配'}">
            <img class="sslot-add" src="${asset('/skills/slot-add.png')}" alt="" />
            <span class="sslot-empty-tip">可学习</span>
          </div>`;
      }
      const sk = SKILL_REGISTRY[sid];
      return `
        <div class="skill-slot-row equipped" data-skill="${sid}" data-slot="${i}" title="点击查看「${sk.name}」详情">
          <span class="sslot-rm" data-rm="${sid}" title="卸下战法">−</span>
          ${skillIconHtml(sid)}
          <span class="sslot-name">${sk.name}</span>
          <span class="sslot-type">${SKILL_TYPE_NAME[sk.type]}</span>
        </div>`;
    }).join('');

    return `
      <div class="hd-meta-row">
        <span class="hd-meta"><i>兵种</i>${TYPE_NAME[hero.troopType] ?? TYPE_CHAR[hero.troopType] ?? '?'}</span>
        <span class="hd-meta"><i>攻击距离</i>${hero.attackRange}</span>
      </div>
      <div class="hd-level-row" title="等级 40~50，属性随成长率更新；携带兵力 = 等级×100 + 5000 + 红度×200">
        <span class="lbl">等级</span>
        <input type="number" min="40" max="50" value="${slot.level}" data-level="1" ${editable ? '' : 'disabled'}>
        <span class="hd-troops">携带兵力 <b>${troops}</b><i class="tip">${slot.level}×100+5000+${r}×200</i></span>
        ${hdChenshouSlotHtml()}
      </div>
      <div class="hd-redness">
        <span class="lbl">红度</span>
        <span class="redness-pick" title="点击设置红度（每红 +10 自由属性点 +200 携带兵力，满红 +50 点 +1000 兵）">
          ${[1, 2, 3, 4, 5].map((i) => `<i class="rstars ${i <= r ? 'on' : ''}" data-r="${i}">★</i>`).join('')}
        </span>
        <span class="hd-budget">自由属性剩余 <b>${remain}</b> / ${budget} 点${r > 0 ? ` <i class="red-extra">（含红度 +${r * 10}）</i>` : ''}</span>
      </div>
      <div class="hd-stats">${statRows}</div>
      <div class="hd-skills">
        <div class="skills-title">战法${deputy ? '<span class="hd-deputy-tag">北伐副本 · 副将主战法占第二格</span>' : ''}</div>
        <div class="skills-row">${mainSkillEl}${equips}${hdTreasureSlotHtml()}</div>
        ${season === 'beifa' && editable
          ? `<div class="hd-deputy-row">
              <button type="button" class="hd-deputy-btn" data-deputy-pick="1" title="副将须与主将同阵营；副将等级跟随主将、加点独立">${deputy ? '更换副将' : '＋ 佩戴副将（北伐副本）'}</button>
              ${deputy ? '<button type="button" class="hd-deputy-btn ghost" data-deputy-remove="1">卸下副将</button>' : ''}
            </div>`
          : ''}
      </div>
    `;
  };


  /** 左侧固定栏：阵营 + 名字（竖排，仿参考图）+ 画像 + 星级 —— 三个板块共用 */
  const hdSideHtml = (): string => {
    const sp = hero.tags.includes('sp');
    /* 全屏大图（2026-11-07 改版）：左半屏到整屏铺满，势力 / 名字 / 星级竖排在左缘。
       有 card_summon 大图用大图；没有则用 470×592 卡面立绘 cover 铺满（不再出现小图居中）。 */
    const scene = sceneArtSrc(heroId);
    const big = bigArtSrc(heroId);
    const src = big || portraitSrc(heroId);
    /* 皮肤：左栏换成动态画像（video）。
       默认皮肤的 poster 恒等于立绘（非空），所以 useSkin 必须按 id 分流判断，
       否则 has-skin 永远为真、切回默认时摘不掉。 */
    const skin = currentSkin(heroId);
    const useSkin = skin.id === 'default' ? !!skin.loop : !!skin.poster || !!skin.loop;
    const hasVid = useSkin && !!skin.loop;
    const skinSrc = skin.poster || src;
    const artEl = hasVid
      ? `<div class="hd-bigart has-skin" style="background-image:url('${skinSrc}');background-size:cover;background-position:center">
          <video class="hd-skin-video" src="${skin.intro || skin.loop}" ${skin.intro ? `data-loop="${skin.loop}"` : 'loop'} poster="${skinSrc}" autoplay muted playsinline preload="auto"></video>
        </div>`
      : useSkin
        ? `<div class="hd-bigart has-skin" style="background-image:url('${skinSrc}');background-size:cover;background-position:center"></div>`
        : `<div class="hd-bigart" style="background-image:url('${src}')"></div>`;
    return `
      <div class="hd-stage ${scene ? 'has-scene' : big ? 'has-big' : 'no-big'}">
        ${scene ? `<div class="hd-scene-fill" style="background-image:url('${scene}')"></div><div class="hd-scene" style="background-image:url('${scene}')"></div>` : ''}
        <div class="hd-bigfill" style="background-image:url('${useSkin ? skinSrc : src}')"></div>
        ${artEl}
        <div class="hd-veil"></div>
        <div class="hd-side-labels">
          <span class="faction-badge ${FACTION_CLS[hero.faction] ?? ''}">${hero.faction}</span>
          <span class="hd-side-name">${hero.name}${sp ? '<span class="sp-tag">SP</span>' : ''}${isFemale(heroId) ? '<span class="hd-female">女</span>' : ''}</span>
          <span class="hd-stars" title="红度 ${slot.redness}/5（每红 +10 自由属性点）">${rednessStars(slot.redness)}</span>
        </div>
      </div>`;
  };

  /**
   * 左栏宝物槽（游戏卡面样式）：未佩戴 = 空槽（点击进入第 1 步选宝物）；
   * 已佩戴 = 立绘 + 「稀世」角标 + 锻造词条名（**按数值自动蓝/粉/红**）+ 宝物名；
   * 再次点击图片可直接选第 4 条（锻造词条）并拖滑杆调值，右上 × 卸下。
   */
  const hdTreasureSlotHtml = (): string => {
    const cur = slot.treasure;
    if (!cur) {
      // 外层 wrapper 高度由 flex 决定（不参与内容撑高），卡绝对定位填满 → 卡底边自动与右栏战法栏齐平
      return `<div class="hd-treasure-wrap is-empty"><div class="hd-treasure empty" ${editable ? 'data-treasure-open="1"' : ''} title="${editable ? '点击选择宝物' : '放入阵容后可佩戴宝物'}">
        <span class="ts-plus">＋</span><span class="ts-tip">选择宝物</span><span class="ts-sub">未佩戴</span>
      </div></div>`;
    }
    const t = TREASURES_BY_ID[cur.treasureId];
    if (!t) return '';
    const affix = cur.affix ? AFFIXES[cur.affix.name] : null;
    const tier = affix && cur.affix ? affixTier(affix, cur.affix.value) : null;
    const effText = t.effects.map((e) => `${e.name}：${e.desc}`).join('\n');
    const affixLine =
      affix && cur.affix
        ? `<span class="ts-affix ${tier}">${affix.name}<b>${cur.affix.value}${affix.unit === 'percent' ? '%' : ''}</b></span>`
        : `<span class="ts-affix none">未锻造</span>`;
    const tip = `${t.name}（${t.type}）· ${cur.level ?? 10} 级\n【自带特效】\n${effText}${
      affix && cur.affix
        ? `\n【锻造词条】${affix.name} ${cur.affix.value}${affix.unit === 'percent' ? '%' : ''}（区间 ${affix.min}~${affix.max}）`
        : '\n【锻造词条】未选择（点击图片可选）'
    }`;
    // 横版卡面（用户 2026-09-21 口径）：左侧宝物图，右侧竖排「稀有度 / 锻造词条 / 宝物名」；
    // 卡宽 = 左栏宽（与画像同宽 156），高度自适应到与右栏战法栏底部齐平。
    return `<div class="hd-treasure-wrap"><div class="hd-treasure filled" ${editable ? 'data-treasure-open="1"' : ''} title="${tip}">
      <img class="ts-img" src="${asset(t.image)}" alt="${t.name}" onerror="this.style.display='none'" />
      <div class="ts-info">
        <span class="ts-rarity">稀世<i>${cur.level ?? 10} 级</i></span>
        ${affixLine}
        <span class="ts-name">${t.name}</span>
      </div>
      ${editable ? '<span class="ts-remove" title="卸下宝物">×</span>' : ''}
    </div></div>`;
  };

  /**
   * 陈寿特性槽（截图红框区 =「等级 / 携带兵力」行右侧）：
   * 未使用 = 空槽（点击打开选择弹窗）；已使用 = 特性名 + 当前数值，右上 × 清除，再次点击可更换。
   * 一名武将仅能使用一种特性（官方机制）。
   */
  const hdChenshouSlotHtml = (): string => {
    const cs = slot.chenshou;
    if (!cs) {
      return `<div class="hd-cs empty" ${editable ? 'data-cs-open="1"' : ''} title="${editable ? '点击使用陈寿特性（一名武将仅能使用一种）' : '放入阵容后可使用陈寿特性'}">
        <span class="cs-plus">＋</span><span class="cs-tip">陈寿特性</span>
      </div>`;
    }
    const def = CHENSHOU_BY_ID[cs.featureId];
    if (!def) return '';
    const tipText = `${def.name}（${def.combat ? '战斗生效' : '非战斗'}）\\n${def.desc}${def.note ? `\\n注：${def.note}` : ''}`;
    return `<div class="hd-cs filled" ${editable ? 'data-cs-open="1"' : ''} title="${tipText}">
      <span class="cs-name">${def.shortName}</span>
      <span class="cs-val">${chenshouValueText(def, cs)}</span>
      ${def.combat ? '' : '<span class="cs-flag">非战斗</span>'}
      ${editable ? '<span class="cs-remove" title="清除陈寿特性">×</span>' : ''}
    </div>`;
  };

  /** 板块切换条（详情 / 配点 / 兵种 / 外观 / 方案） */
  const hdTabsHtml = (): string => {
    const tabs: Array<['detail' | 'points' | 'troop' | 'skin' | 'plans', string]> = [
      ['detail', '详情'], ['points', '配点'], ['troop', '兵种'], ['skin', '外观'], ['plans', '方案'],
    ];
    return `<nav class="hd-tabs" aria-label="武将详情板块">${tabs
      .map(([id, label]) => `<button type="button" class="hd-tab${id === activeTab ? ' on' : ''}" data-tab="${id}">${label}</button>`)
      .join('')}</nav>`;
  };

  const hdPanelHtml = (): string =>
    activeTab === 'detail'
      ? hdDetailHtml()
      : activeTab === 'points'
        ? hdPointsHtml()
        : activeTab === 'troop'
          ? hdTroopHtml()
          : activeTab === 'skin'
            ? hdSkinHtml()
            : hdPlansHtml();

  /**
   * 板块 4 · 外观：左侧大图（hdSideHtml 负责）+ 右侧皮肤横滑卡。
   * 默认卡恒在第一位（poster 走立绘；配了 defaultMedia 时默认也播动态）。
   */
  const hdSkinHtml = (): string => {
    const list = skinsOf(heroId);
    const cur = currentSkin(heroId);
    // 只有「默认」一个、且默认也没有动态段时才是真空态；默认自带动态的武将仍要进来能看到
    if (list.length <= 1 && !list[0].loop) {
      return `<div class="hd-skin"><div class="hd-skin-empty">
        该武将暂无额外外观<br /><span>客户端只给部分武将配了动态画像</span>
      </div></div>`;
    }
    const cards = list
      .map((s) => {
        const on = s.id === cur.id ? ' on' : '';
        const cost = s.cost ? `<span class="hd-skin-cost">风尚值 ${s.cost}</span>` : '';
        const live = s.loop ? '<span class="hd-skin-live">动态</span>' : '';
        return `
          <button type="button" class="hd-skin-card${on}" data-skin="${s.id}" role="option" aria-selected="${s.id === cur.id}">
            <span class="hd-skin-thumb"><img src="${s.poster}" alt="${s.name}" loading="lazy" /></span>
            <span class="hd-skin-name">${s.name}</span>
            ${cost}${live}
          </button>`;
      })
      .join('');
    return `<div class="hd-skin">
      <div class="hd-skin-title">武将外观<span class="hs-hint">切换后配将页大图与战报页同步</span></div>
      <div class="hd-skin-list" role="listbox" aria-label="武将外观">${cards}</div>
      <div class="hd-skin-note">当前：${cur.name}${cur.loop ? '（左侧为动态画像）' : ''}${
        cur.cg
          ? ` <button type="button" class="hd-skin-cg" data-skin-cg="${cur.cg}" data-skin-cg-name="${cur.name}">观看 CG</button>`
          : ''
      }</div>
    </div>`;
  };

  /** 皮肤 CG 弹层（横版 1024×576，点遮罩或 × 关闭） */
  const openSkinCg = (src: string, name: string): void => {
    const mask = document.createElement('div');
    mask.className = 'hd-cg-mask';
    mask.innerHTML = `<div class="hd-cg-box" role="dialog" aria-label="${name} CG">
      <video src="${src}" autoplay loop muted playsinline></video>
      <div class="hd-cg-cap">${name} · CG</div>
      <button type="button" class="hd-cg-close" aria-label="关闭">×</button>
    </div>`;
    mask.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      if (t === mask || t.classList.contains('hd-cg-close')) mask.remove();
    });
    document.body.appendChild(mask);
  };

  /**
   * 板块 2 · 配点：每项 − / + / 最大（把剩余点数全加进该项），外加「重置」返还全部点数。
   * 「进阶」按用户要求不做。
   */
  const hdPointsHtml = (): string => {
    const { base } = statsAt(hero, slot.level, slot.chenshou);
    const budget = freePointBudget(heroId, slot.redness, slot.level);
    const used = STAT_NAMES.reduce((a, [k]) => a + (slot.freePoints[k] ?? 0), 0);
    const remain = Math.max(0, budget - used);
    const dis = (on: boolean): string => (editable && on ? '' : 'disabled');

    const rows = STAT_NAMES.map(([k, name]) => {
      const cur = slot.freePoints[k] ?? 0;
      return `
        <div class="pt-row">
          <div class="pt-head">
            <span class="pt-k">${name}</span>
            <span class="pt-d">+${cur}</span>
          </div>
          <div class="pt-line">
            <span class="pt-before">${base[k]}</span>
            <span class="pt-arrow">»</span>
            <span class="pt-after">${base[k] + cur}</span>
            <span class="pt-actions">
              <button type="button" class="pt-btn" data-dec="${k}" ${dis(cur > 0)}>−</button>
              <button type="button" class="pt-btn" data-inc="${k}" ${dis(remain > 0)}>＋</button>
              <button type="button" class="pt-btn pt-max" data-max="${k}" ${dis(remain > 0)}>最大</button>
            </span>
          </div>
        </div>`;
    }).join('');

    return `
      <div class="pt-wrap">
        <div class="pt-bar">
          <span class="pt-title">自由属性分配</span>
          <span class="pt-remain">剩余 <b>${remain}</b> / ${budget} 点${editable ? '' : ' <i class="tip">（放入阵容后可分配）</i>'}</span>
          <button type="button" class="btn beige pt-reset" ${dis(used > 0)}>重置</button>
        </div>
        <div class="pt-list">${rows}</div>
      </div>`;
  };

  /**
   * 板块 3 · 兵种：二级兵种转换（两个方向二选一）+ 专属特性 + 2 个通用特性栏。
   * 数据源 `HERO_SECONDARY_TROOPS`（官方武将表解码，170/170 对齐）；未收录的武将显示未开放。
   */
  const hdTroopHtml = (): string => {
    const options: SecondaryTroopType[] = HERO_SECONDARY_TROOPS[heroId] ?? [];
    if (options.length === 0) {
      return `
        <div class="hd-troop">
          <div class="hd-troop-title">兵种转换</div>
          <div class="ph-tip">该武将暂无二级兵种转换数据（官方武将表未收录）</div>
        </div>`;
    }
    const cur = slot.secondaryTroop;
    const cards = options
      .map((t) => {
        const def = SECONDARY_TROOPS[t];
        const selected = t === cur;
        const exclusive = def.exclusiveTrait.length
          ? def.exclusiveTrait.map((s) => `<li>${s}</li>`).join('')
          : '<li class="pending">专属特性待补（占位）</li>';
        return `
        <div class="troop-card ${selected ? 'selected' : ''}" data-troop="${t}" title="${selected ? '当前兵种' : '点击转换为' + t}">
          <div class="tc-head">
            <i class="tc-check">${selected ? '✓' : ''}</i>
            <span class="tc-name">${t}</span>
            ${def.exclusive ? '<span class="tc-exclusive">专属</span>' : ''}
          </div>
          <div class="tc-family">${def.family}</div>
          <ul class="tc-traits">${exclusive}</ul>
        </div>`;
      })
      .join('');

    const pool: GeneralTrait[] = cur ? traitsFor(cur) : [];
    const learned = slot.secondaryTraits ?? [];
    const traitSlots = Array.from({ length: TRAIT_SLOTS_MAX }, (_, i) => {
      const picked = learned[i];
      const chosen = picked
        ? `<button class="trait-chip picked" data-slot="${i}" title="点击更换/清空">${picked}<i class="chip-x">×</i></button>`
        : `<button class="trait-chip empty" data-slot="${i}">+ 选择特性</button>`;
      return `<div class="trait-slot"><span class="ts-label">特性 ${i + 1}</span>${chosen}</div>`;
    }).join('');

    const poolHtml = !cur
      ? '<div class="ph-tip">先选择二级兵种，再学习通用特性</div>'
      : `<div class="trait-pool">${pool
          .map((t) => {
            const used = learned.includes(t);
            return `<button class="trait-option ${used ? 'used' : ''}" data-pick="${t}" ${used ? 'disabled' : ''}>${t}</button>`;
          })
          .join('')}</div>`;

    return `
      <div class="hd-troop">
        <div class="hd-troop-title">兵种转换<span class="ht-hint">基础兵种 · ${TYPE_NAME[hero.troopType] ?? ''}${cur ? ` → <b>${cur}</b>` : ''}</span></div>
        <div class="troop-cards">${cards}</div>
        <div class="hd-troop-title">通用特性<span class="ht-hint">每个高级兵种 ${TRAIT_SLOTS_MAX} 栏，选自本兵系特性池</span></div>
        <div class="trait-slots">${traitSlots}</div>
        ${poolHtml}
        ${cur ? `<div class="ht-reset"><button class="troop-reset" data-reset="1">转回基础兵种（${TYPE_NAME[hero.troopType] ?? ''}）</button></div>` : ''}
      </div>`;
  };

  /**
   * 板块 4 · 方案：把当前配置（战法 / 加点 / 红度 / 宝物 / 兵种 / 陈寿）存成「方案一…六」，随时一键套用。
   * 用户 2026-11-05 的例子：文鸯 方案一「击势+枭雄·全攻·元戎·满红」/ 方案二「势无虚动+枭雄·全攻·元戎·白板」。
   */
  const hdPlansHtml = (): string => {
    const plans = listPlans(heroId);
    const canApply = editable && !!h.onApplyLoadout;
    const rows = plans.length
      ? plans
          .map(
            (p, i) => `
        <div class="hd-plan">
          <div class="hp-head">
            <span class="hp-name">${PLAN_NAMES[i] ?? `方案 ${i + 1}`}</span>
            <span class="hp-time">${new Date(p.savedAt).toLocaleDateString('zh-CN')}</span>
          </div>
          <div class="hp-sum">${describeLoadout(p.loadout)}</div>
          <div class="hp-acts">
            <button type="button" class="btn primary hp-apply" data-plan-apply="${p.id}"${canApply ? '' : ' disabled'} title="${canApply ? '把这份配置套到当前武将' : '放进阵容后可套用'}">套用</button>
            <button type="button" class="btn beige hp-del" data-plan-del="${p.id}" title="删除这套方案">删除</button>
          </div>
        </div>`,
          )
          .join('')
      : `<div class="hd-plan-empty">还没有保存的方案<span>把战法 / 加点 / 宝物 / 红度调成想要的样子，点右上「保存当前配置」；之后在任意队伍里一键套用。</span></div>`;
    return `
      <div class="hd-plans">
        <div class="hp-bar">
          <span class="hp-title">配置方案<span class="hp-hint">套用只换配置，不动武将</span></span>
          <span class="hp-count">${plans.length} / ${PLAN_MAX}</span>
          ${editable ? '<button type="button" class="btn hp-save" data-plan-save="1">保存当前配置</button>' : ''}
        </div>
        ${editable ? `<div class="hp-cur">当前：${describeLoadout(loadoutOf(slot))}</div>` : '<div class="hp-cur tip">从武将池查看：放进阵容后可保存 / 套用方案</div>'}
        <div class="hp-list">${rows}</div>
      </div>`;
  };

  const skillSlotHtml = (sid: string, main: boolean, tip: string): string => {
    const sk = SKILL_REGISTRY[sid];
    return `
      <div class="skill-slot-row ${main ? 'main' : ''}" data-skill="${sid}" title="${tip}">
        ${skillIconHtml(sid)}
        <span class="sslot-name">${main ? '主·' : ''}${sk.name}</span>
        <span class="sslot-type">${SKILL_TYPE_NAME[sk.type]}</span>
      </div>`;
  };

  const slotLabel = (team: 'red' | 'blue', idx: number): string => {
    const defs = team === 'red' ? RED_SLOTS : BLUE_SLOTS;
    return `${team === 'red' ? '红队' : '蓝队'}·${defs[idx][0]}`;
  };

  const bindBodyEvents = () => {
    // 红度
    body.querySelectorAll('.redness-pick i').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        if (!editable) { showNotice('放入阵容后可设置红度'); return; }
        const r = Number((el as HTMLElement).dataset.r);
        const next = r === slot.redness && r === 1 ? 0 : r;
        h.onSetRedness(placed!.team, placed!.idx, next);
        redraw();
      };
    });
    // 等级（40~50）：属性随成长率更新、携带兵力按公式自动重算
    const levelInp = body.querySelector('[data-level]') as HTMLInputElement | null;
    levelInp?.addEventListener('change', () => {
      if (!editable) return;
      const v = Math.max(40, Math.min(50, Math.floor(Number(levelInp.value) || 40)));
      h.onSetLevel(placed!.team, placed!.idx, v);
      redraw();
    });
    // 宝物（左栏卡面）：点击图片 → 选/换宝物，或（已佩戴时）直接进第 2 步选第 4 条锻造词条；右上 × 卸下
    const tSlot = body.querySelector('[data-treasure-open]') as HTMLElement | null;
    tSlot?.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).classList.contains('ts-remove')) return;
      if (!editable) { showNotice('放入阵容后可佩戴宝物'); return; }
      openTreasurePicker({
        heroId,
        team: placed!.team,
        idx: placed!.idx,
        slot,
        handlers: h,
        startStep: slot.treasure ? 2 : 1,
        onDone: () => redraw(),
      });
    });
    const rmTreasure = body.querySelector('.hd-treasure .ts-remove') as HTMLElement | null;
    rmTreasure?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!editable) return;
      h.onSetTreasure(placed!.team, placed!.idx, null);
      redraw();
    });
    // 陈寿特性（等级行右侧槽，截图红框区）：点击 → 选择/更换特性；右上 × 清除
    const csSlot = body.querySelector('[data-cs-open]') as HTMLElement | null;
    csSlot?.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).classList.contains('cs-remove')) return;
      if (!editable) { showNotice('放入阵容后可使用陈寿特性'); return; }
      openChenshouPicker({
        team: placed!.team,
        idx: placed!.idx,
        slot,
        handlers: h,
        onDone: () => redraw(),
      });
    });
    const rmCs = body.querySelector('.hd-cs .cs-remove') as HTMLElement | null;
    rmCs?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!editable) return;
      h.onSetChenshou?.(placed!.team, placed!.idx, undefined);
      redraw();
    });
    // 板块切换（详情 / 配点 / 兵种 / 外观 / 方案）——切换条在顶栏里，所以从 modal 上取而不是 body
    modal.querySelectorAll('.hd-tab').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        activeTab = (el as HTMLElement).dataset.tab as typeof activeTab;
        redraw();
      };
    });
    // 外观板块：点皮肤卡切换（写 localStorage，切完重绘让左栏与卡片选中态一起更新）
    body.querySelectorAll('[data-skin]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const id = (el as HTMLElement).dataset.skin;
        if (!id || id === currentSkin(heroId).id) return;
        setActiveSkin(heroId, id);
        redraw();
      };
    });
    // 皮肤 CG 弹层
    body.querySelectorAll('[data-skin-cg]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const src = (el as HTMLElement).dataset.skinCg;
        const name = (el as HTMLElement).dataset.skinCgName || '';
        if (src) openSkinCg(src, name);
      };
    });
    // 皮肤动态画像：先播入场运镜（intro），播完自动切循环段（loop）——还原游戏里的「先拉近再定格」。
    // 没有入场段时 video 自带 loop 属性直接循环，走不到这里。
    body.querySelectorAll<HTMLVideoElement>('.hd-skin-video[data-loop]').forEach((v) => {
      v.addEventListener(
        'ended',
        () => {
          const loopSrc = v.dataset.loop;
          if (!loopSrc) return;
          v.removeAttribute('data-loop');
          v.loop = true;
          v.src = loopSrc;
          void v.play().catch(() => {});
        },
        { once: true },
      );
    });
    // 方案（板块 4）：保存当前配置 / 套用 / 删除 —— 只换配置，不动武将
    body.querySelector('[data-plan-save]')?.addEventListener('click', () => {
      if (!placed) { showNotice('放进阵容后才能保存方案'); return; }
      const r = savePlan(heroId, loadoutOf(slot));
      if (!r.ok) { showNotice(r.error); return; }
      const idx = listPlans(heroId).findIndex((p) => p.id === r.plan.id);
      showNotice(`已保存${PLAN_NAMES[idx] ?? '方案'}：${describeLoadout(r.plan.loadout)}`);
      redraw();
    });
    body.querySelectorAll('[data-plan-apply]').forEach((el) => {
      el.addEventListener('click', () => {
        if (!placed) { showNotice('放进阵容后才能套用方案'); return; }
        if (!h.onApplyLoadout) { showNotice('当前入口不支持套用方案'); return; }
        const list = listPlans(heroId);
        const idx = list.findIndex((p) => p.id === (el as HTMLElement).dataset.planApply);
        const plan = list[idx];
        if (!plan) return;
        h.onApplyLoadout(placed.team, placed.idx, plan.loadout);
        showNotice(`已套用${PLAN_NAMES[idx] ?? '方案'}：${describeLoadout(plan.loadout)}`);
        redraw();
      });
    });
    body.querySelectorAll('[data-plan-del]').forEach((el) => {
      el.addEventListener('click', () => {
        deletePlan(heroId, (el as HTMLElement).dataset.planDel!);
        redraw();
      });
    });
    // 配点：− / ＋ / 最大（剩余点数全加进该项）/ 重置（四项归零，返还全部点数）
    const remainPoints = (): number => {
      const budget = freePointBudget(heroId, slot.redness, slot.level);
      const used = STAT_NAMES.reduce((a, [k]) => a + (slot.freePoints[k] ?? 0), 0);
      return Math.max(0, budget - used);
    };
    const applyFree = (k: keyof SlotState['freePoints'], value: number): void => {
      if (!editable) { showNotice('放入阵容后可分配属性点'); return; }
      h.onSetFreePoints(placed!.team, placed!.idx, k, Math.max(0, value));
      redraw();
    };
    body.querySelectorAll('.pt-btn[data-inc]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const k = (el as HTMLElement).dataset.inc as keyof SlotState['freePoints'];
        applyFree(k, (slot.freePoints[k] ?? 0) + 1);
      };
    });
    body.querySelectorAll('.pt-btn[data-dec]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const k = (el as HTMLElement).dataset.dec as keyof SlotState['freePoints'];
        applyFree(k, (slot.freePoints[k] ?? 0) - 1);
      };
    });
    body.querySelectorAll('.pt-btn[data-max]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const k = (el as HTMLElement).dataset.max as keyof SlotState['freePoints'];
        applyFree(k, (slot.freePoints[k] ?? 0) + remainPoints());
      };
    });
    body.querySelector('.pt-reset')?.addEventListener('click', () => {
      if (!editable) { showNotice('放入阵容后可分配属性点'); return; }
      for (const [k] of STAT_NAMES) h.onSetFreePoints(placed!.team, placed!.idx, k, 0);
      redraw();
    });
    // 北伐副本：第二战法格（副将主战法）→ 副将详情；佩戴 / 更换 / 卸下副将
    body.querySelectorAll('[data-deputy-open]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        if (!placed) return;
        openDeputyDetail({ team: placed.team, idx: placed.idx, slot, season: h.season ?? 'classic', handlers: h });
      };
    });
    body.querySelectorAll('[data-deputy-pick]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        if (!placed) { showNotice('放入阵容后可佩戴副将'); return; }
        openDeputyPicker(placed.team, placed.idx, slot, h, redraw);
      };
    });
    body.querySelectorAll('[data-deputy-remove]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        if (!placed) return;
        h.onSetDeputy?.(placed.team, placed.idx, undefined);
        redraw();
      };
    });
    // 主战法 / 已装战法 → 点击查看战法详情
    body.querySelectorAll('.skill-slot-row.main:not(.disabled), .skill-slot-row.equipped').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const sid = (el as HTMLElement).dataset.skill;
        if (sid) openSkillDetail(sid);
      };
    });
    // 已装战法右上角「−」→ 卸下
    body.querySelectorAll('.sslot-rm').forEach((el) => {
      (el as HTMLElement).onclick = (e) => {
        e.stopPropagation();
        const sid = (el as HTMLElement).dataset.rm!;
        h.onRemoveSkill(placed!.team, placed!.idx, sid);
        redraw();
      };
    });
    // 空战法槽 → 战法库
    body.querySelectorAll('.skill-slot-row.add:not(.disabled)').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        openSkillPicker(placed!.team, placed!.idx, slot, (sid) => {
          h.onAddSkill(placed!.team, placed!.idx, sid);
          redraw();
        });
      };
    });

    // ── 兵种转换板块（兵种二选一 + 通用特性 2 栏）──
    const requireEditable = (): { team: 'red' | 'blue'; idx: number } | null => {
      if (!placed) {
        showNotice('放入阵容后可转换兵种');
        return null;
      }
      return { team: placed.team, idx: placed.idx };
    };
    body.querySelectorAll('.troop-card').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const at = requireEditable();
        if (!at) return;
        const t = (el as HTMLElement).dataset.troop as SecondaryTroopType;
        // 再点当前兵种 = 取消（转回基础兵种）
        h.onSetSecondaryTroop(at.team, at.idx, slot.secondaryTroop === t ? undefined : t);
        redraw();
      };
    });
    const resetBtn = body.querySelector('.troop-reset') as HTMLElement | null;
    if (resetBtn) {
      resetBtn.onclick = () => {
        const at = requireEditable();
        if (!at) return;
        h.onSetSecondaryTroop(at.team, at.idx, undefined);
        redraw();
      };
    }
    body.querySelectorAll('.trait-chip.picked').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const at = requireEditable();
        if (!at) return;
        h.onSetSecondaryTrait(at.team, at.idx, Number((el as HTMLElement).dataset.slot), undefined);
        redraw();
      };
    });
    body.querySelectorAll('.trait-option:not(.used)').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const at = requireEditable();
        if (!at) return;
        // 填到第一个空栏；两栏都满时替换第 1 栏
        const learned = slot.secondaryTraits ?? [];
        const target = learned.length >= TRAIT_SLOTS_MAX ? 0 : learned.length;
        h.onSetSecondaryTrait(at.team, at.idx, target, (el as HTMLElement).dataset.pick as GeneralTrait);
        redraw();
      };
    });
  };

  const bindFooter = () => {
    if (opts.target) {
      const b = document.createElement('button');
      b.className = 'btn btn-place';
      b.textContent = `放入：${slotLabel(opts.target.team, opts.target.idx)}`;
      b.onclick = () => { h.onPickHero(opts.target!.team, opts.target!.idx, heroId); close(); };
      foot.appendChild(b);
    } else if (opts.pool) {
      const b = document.createElement('button');
      b.className = 'btn btn-place';
      b.textContent = '放入阵容';
      b.onclick = () => openPlacePicker(heroId, (team, idx) => { h.onPickHero(team, idx, heroId); close(); });
      foot.appendChild(b);
    }
    if (placed) {
      const rm = document.createElement('button');
      rm.className = 'btn beige rm-hero';
      rm.style.marginRight = '10px';
      rm.textContent = '移除武将';
      rm.onclick = () => { h.onRemoveHero(placed!.team, placed!.idx); close(); };
      foot.appendChild(rm);
    }
    const done = document.createElement('button');
    done.className = 'btn done beige';
    done.textContent = '完成';
    done.onclick = close;
    foot.appendChild(done);
  };

  redraw();
}

/**
 * 北伐副本 · 副将详情（从主将详情的**第二战法格**进入）。
 *
 * 只有「加点」是开放的：等级跟随主将（只读）、红度固定 0（官方副将不进阶）、
 * 兵种 / 宝物 / 陈寿一律不带（官方口径），所以这里不渲染那三块。
 */
export function openDeputyDetail(opts: {
  team: 'red' | 'blue';
  idx: number;
  slot: SlotState;
  season: SeasonMode;
  handlers: EditorHandlers;
}): void {
  const deputy = opts.slot.deputy;
  if (!deputy) return;
  const hero = getHeroById(deputy.heroId);
  if (!hero) return;
  const h = opts.handlers;
  const mainHero = opts.slot.heroId ? getHeroById(opts.slot.heroId) : undefined;
  const level = opts.slot.level;

  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask';
  const modal = document.createElement('div');
  modal.className = 'modal page-modal hero-detail-modal deputy-detail-modal';
  modal.innerHTML = `
    <div class="m-head"><h3><img class="modal-avatar" src="${avatarSrc(deputy.heroId)}" alt="" onerror="this.style.display='none'" />副将详情 · ${hero.name}</h3><span class="m-close">×</span></div>
    <div class="m-body hd-body"></div>
    <div class="m-foot hd-foot"></div>
  `;
  mask.appendChild(modal);
  document.body.appendChild(mask);
  const close = () => mask.remove();
  modal.querySelector('.m-close')!.addEventListener('click', close);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });

  const body = modal.querySelector('.hd-body') as HTMLElement;
  const foot = modal.querySelector('.hd-foot') as HTMLElement;

  const mainStats = ((): { attack: number; defense: number; strategy: number; speed: number } => {
    if (!mainHero) return { attack: 0, defense: 0, strategy: 0, speed: 0 };
    const { base } = statsAt(mainHero, level, opts.slot.chenshou);
    return {
      attack: base.attack + (opts.slot.freePoints.attack ?? 0),
      defense: base.defense + (opts.slot.freePoints.defense ?? 0),
      strategy: base.strategy + (opts.slot.freePoints.strategy ?? 0),
      speed: base.speed + (opts.slot.freePoints.speed ?? 0),
    };
  })();

  const redraw = (): void => {
    const cur = opts.slot.deputy!;
    const budget = deputyBudget(cur, level);
    const used = STAT_NAMES.reduce((a, [k]) => a + (cur.freePoints[k] ?? 0), 0);
    const remain = Math.max(0, budget - used);
    const dStats = deputyStatsAt(cur, level);
    const mixed = mixStats(mainStats, dStats);
    const sid = deputySkillId(cur);

    const rows = STAT_NAMES.map(([k, name]) => {
      const d = cur.freePoints[k] ?? 0;
      return `
        <div class="pt-row">
          <div class="pt-head">
            <span class="pt-k">${name}</span>
            <span class="pt-d">+${d}</span>
          </div>
          <div class="pt-line">
            <span class="pt-before">${dStats[k]}</span>
            <span class="pt-arrow">»</span>
            <span class="pt-after">${mixed[k]}</span>
            <span class="pt-mix" title="主将 ${mainStats[k]} × 70% + 副将 ${dStats[k]} × 30%">合成</span>
            <span class="pt-actions">
              <button type="button" class="pt-btn" data-ddec="${k}" ${d > 0 ? '' : 'disabled'}>−</button>
              <button type="button" class="pt-btn" data-dinc="${k}" ${remain > 0 ? '' : 'disabled'}>＋</button>
              <button type="button" class="pt-btn pt-max" data-dmax="${k}" ${remain > 0 ? '' : 'disabled'}>最大</button>
            </span>
          </div>
        </div>`;
    }).join('');

    body.innerHTML = `
      <div class="hd-split">
        <aside class="hd-side">
          <div class="hd-side-labels">
            <span class="faction-badge ${FACTION_CLS[hero.faction] ?? ''}">${hero.faction}</span>
            <span class="hd-side-name">${hero.name}</span>
            <span class="hd-deputy-badge">副将</span>
          </div>
          <div class="hd-side-col">
            <div class="hd-portrait">
              <img src="${portraitSrc(deputy.heroId)}" alt="${hero.name}" onerror="this.style.display='none'" />
              <div class="hd-stars" title="副将红度固定 0（官方副将不进阶）">${rednessStars(0)}</div>
            </div>
          </div>
        </aside>
        <div class="hd-main">
          <div class="hd-meta-row">
            <span class="hd-meta"><i>兵种</i>${TYPE_NAME[hero.troopType] ?? TYPE_CHAR[hero.troopType] ?? '?'}</span>
            <span class="hd-meta"><i>攻击距离</i>${hero.attackRange}</span>
            <span class="hd-meta"><i>等级</i>跟随主将 Lv.${level}</span>
          </div>
          <div class="deputy-tip">主将${mainHero ? `「${mainHero.name}」` : ''}四维 = 主将 70% + 副将 30%；副将主战法占主将第二战法格，副将的兵种 / 宝物 / 陈寿 / 拆解战法不生效。</div>
          <div class="hd-skills">
            <div class="skills-title">副将主战法</div>
            <div class="skills-row">
              ${sid
                ? `<div class="skill-slot-row main" data-dskill="${sid}" title="点击查看「${SKILL_REGISTRY[sid].name}」详情">
                     ${skillIconHtml(sid)}<span class="sslot-name">${SKILL_REGISTRY[sid].name}</span><span class="sslot-type">${SKILL_TYPE_NAME[SKILL_REGISTRY[sid].type]}</span>
                   </div>`
                : `<div class="skill-slot-row main disabled"><span class="sslot-name">主战法未实装</span></div>`}
            </div>
          </div>
          <div class="pt-wrap">
            <div class="pt-bar">
              <span class="pt-title">副将加点（独立预算）</span>
              <span class="pt-remain">剩余 <b>${remain}</b> / ${budget} 点</span>
              <button type="button" class="btn beige pt-reset" ${used > 0 ? '' : 'disabled'}>重置</button>
            </div>
            <div class="pt-list">${rows}</div>
          </div>
        </div>
      </div>`;
    foot.innerHTML = '';
    const rm = document.createElement('button');
    rm.className = 'btn beige';
    rm.style.marginRight = '10px';
    rm.textContent = '卸下副将';
    rm.onclick = () => { h.onSetDeputy?.(opts.team, opts.idx, undefined); close(); };
    foot.appendChild(rm);
    const done = document.createElement('button');
    done.className = 'btn done beige';
    done.textContent = '完成';
    done.onclick = close;
    foot.appendChild(done);

    const apply = (k: keyof SlotState['freePoints'], value: number): void => {
      h.onSetDeputyFreePoints?.(opts.team, opts.idx, k, Math.max(0, value));
      redraw();
    };
    body.querySelectorAll('.pt-btn[data-dinc]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const k = (el as HTMLElement).dataset.dinc as keyof SlotState['freePoints'];
        apply(k, (opts.slot.deputy!.freePoints[k] ?? 0) + 1);
      };
    });
    body.querySelectorAll('.pt-btn[data-ddec]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const k = (el as HTMLElement).dataset.ddec as keyof SlotState['freePoints'];
        apply(k, (opts.slot.deputy!.freePoints[k] ?? 0) - 1);
      };
    });
    body.querySelectorAll('.pt-btn[data-dmax]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const k = (el as HTMLElement).dataset.dmax as keyof SlotState['freePoints'];
        apply(k, (opts.slot.deputy!.freePoints[k] ?? 0) + remain);
      };
    });
    body.querySelector('.pt-reset')?.addEventListener('click', () => {
      for (const [k] of STAT_NAMES) h.onSetDeputyFreePoints?.(opts.team, opts.idx, k, 0);
      redraw();
    });
    const dSkill = body.querySelector('[data-dskill]') as HTMLElement | null;
    if (dSkill) dSkill.onclick = () => openSkillDetail(dSkill.dataset.dskill!);
  };

  redraw();
}

/**
 * 北伐副本 · 副将选择器：只列**同阵营**武将（官方：副将须与主将同阵营），
 * 并排除主将本人与同名/SP 互斥卡。已在队内其它槽位的武将由上层 `onSetDeputy` 兜底拒绝。
 */
export function openDeputyPicker(
  team: 'red' | 'blue',
  idx: number,
  slot: SlotState,
  h: EditorHandlers,
  onDone: () => void
): void {
  const mainId = slot.heroId;
  if (!mainId) { showNotice('请先放入主将'); return; }
  const mainHero = getHeroById(mainId);
  if (!mainHero) return;

  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask';
  const modal = document.createElement('div');
  modal.className = 'modal page-modal deputy-picker-modal';
  modal.innerHTML = `
    <div class="m-head"><h3>佩戴副将 · 主将 ${mainHero.name}（${mainHero.faction}）</h3><span class="m-close">×</span></div>
    <div class="m-body">
      <div class="deputy-tip">北伐副本：副将须与主将同阵营；等级跟随主将，加点独立；副将主战法占主将第二战法格。</div>
      <input class="deputy-search" type="search" placeholder="搜索同阵营武将（名字 / 拼音）" />
      <div class="hero-grid deputy-grid"></div>
    </div>
    <div class="m-foot"><button type="button" class="btn beige" data-cancel="1">取消</button></div>
  `;
  mask.appendChild(modal);
  document.body.appendChild(mask);
  const close = (): void => mask.remove();
  modal.querySelector('.m-close')!.addEventListener('click', close);
  (modal.querySelector('[data-cancel]') as HTMLElement).onclick = close;
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });

  const grid = modal.querySelector('.deputy-grid') as HTMLElement;
  const input = modal.querySelector('.deputy-search') as HTMLInputElement;
  const draw = (): void => {
    grid.innerHTML = '';
    const q = input.value.trim().toLowerCase();
    // 队内已上阵 / 已当别人副将的卡不再列出（同一队伍不能重复武将）
    const taken = new Set(h.takenHeroIds?.(team) ?? []);
    let count = 0;
    for (const hero of SLOTTED_HEROES) {
      if (deputyRejectReason(mainId, hero.id)) continue;
      if (taken.has(hero.id)) continue;
      if (q && !(hero.name.toLowerCase().includes(q) || pinyinHit(hero.id, q))) continue;
      count++;
      const card = document.createElement('div');
      card.className = 'hero-card';
      card.innerHTML = heroCardHtml(hero, slot.level, offlineReason(hero));
      card.title = `${heroMainSkillName(hero)}｜${hero.skillDesc || ''}`;
      card.onclick = () => {
        h.onSetDeputy?.(team, idx, emptyDeputy(hero.id));
        close();
        onDone();
      };
      grid.appendChild(card);
    }
    if (count === 0) {
      grid.innerHTML = `<div class="deputy-empty">没有可用的同阵营武将（或搜索无命中）</div>`;
    }
  };
  input.addEventListener('input', draw);
  draw();
}

/** 可觉醒战法（觉醒后按 15 级口径倍率结算；客户端资源表口径，目前仅河内世泽）。 */
export const AWAKENABLE_SKILL_IDS: ReadonlySet<string> = new Set(['heneishize']);

/** 本次配将中已勾选「觉醒」的战法 — 战斗时作为 awakenedSkillIds 传给引擎 */
export const awakenedSkillIds = new Set<string>();

/** 战法详情弹窗：图标 + 品级 + 属性（类型/距离/发动率/目标）+ 官方描述（1级/满级）+ 机制标签 */
export function openSkillDetail(skillId: string): void {
  const s = SKILL_REGISTRY[skillId];
  if (!s) return;
  const grade = skillGrade(skillId);
  const meta = BAIJIA_SKILL_META[skillId];
  const tagText = meta?.setName ?? gradeLabel(grade);
  const info = SKILL_DESCS[skillId];
  // 机制标签：效果机制名（数据层登记；攻城属性不实装，已在挂载侧剔除）
  const mechNames = mechanismNamesOf(skillId);
  const mechTags = mechNames.length
    ? `<div class="sd-desc-title lv1">机制</div><div class="sd-mech">${mechNames.map((n) => `<span class="mech-tag">${n}</span>`).join('')}</div>`
    : '';
  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask';
  const modal = document.createElement('div');
  modal.className = 'modal page-modal skill-detail-modal';
  modal.innerHTML = `
    <div class="m-head"><h3>战法详情</h3><span class="m-close">×</span></div>
    <div class="m-body">
      <div class="sd-head">
        ${skillIconHtml(skillId, 64)}
        <div class="sd-title">
          <div class="sd-name">${s.name}<i class="grade grade-${grade.toLowerCase()}">${tagText}</i></div>
          <div class="sd-meta">${SKILL_TYPE_NAME[s.type]} · ${skillMeta(s)}${info?.targetType ? ` · 目标：${info.targetType}` : ''}</div>
        </div>
      </div>
      <div class="sd-desc">
        <div class="sd-desc-title">满级效果</div>
        <p>${info?.desc || '（暂无官方描述）'}</p>
        ${info?.desc1 && info.desc1 !== info.desc ? `<div class="sd-desc-title lv1">1级效果</div><p>${info.desc1}</p>` : ''}
        ${mechTags}
      </div>
      ${
        AWAKENABLE_SKILL_IDS.has(skillId)
          ? `<div class="sd-awaken">
        <label><input type="checkbox" class="awaken-chk" ${awakenedSkillIds.has(skillId) ? 'checked' : ''} /> 觉醒<b class="awaken-hint">（效果按 15 级计算）</b></label>
      </div>`
          : ''
      }
    </div>
    <div class="m-foot"><button class="btn ghost done">完成</button></div>
  `;
  const close = () => mask.remove();
  modal.querySelector('.m-close')!.addEventListener('click', close);
  (modal.querySelector('.done') as HTMLElement).onclick = close;
  const awakenChk = modal.querySelector('.awaken-chk') as HTMLInputElement | null;
  if (awakenChk) {
    awakenChk.addEventListener('change', () => {
      if (awakenChk.checked) awakenedSkillIds.add(skillId);
      else awakenedSkillIds.delete(skillId);
    });
  }
  mask.appendChild(modal);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  document.body.appendChild(mask);
}

// ─── 武将放置弹窗：选队伍 + 槽位（互斥校验由上层 onPickHero 处理并提示） ───

function openPlacePicker(heroId: string, onPlace: (team: 'red' | 'blue', idx: number) => void): void {
  const hero = getHeroById(heroId)!;
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.style.width = 'min(560px, 92vw)';

  let html = `
    <div class="m-head"><h3><img class="modal-avatar" src="${avatarSrc(hero.id)}" alt="" onerror="this.style.display='none'" />将「${hero.name}」放入哪个位置？</h3><span class="m-close">×</span></div>
    <div class="m-body">
  `;
  const pickSide = (team: 'red' | 'blue') => {
    html += `<div style="margin: 10px 0 4px; font-size: 13px; color:${team === 'red' ? '#c74e3f' : '#5d8ac2'}; font-weight:600">${team === 'red' ? '红队' : '蓝队'}</div>`;
    const defs = team === 'red' ? RED_SLOTS : BLUE_SLOTS;
    for (const [label] of defs) {
      html += `<button class="btn ghost place-btn" data-team="${team}" data-label="${label}" style="margin:2px;width:104px">${label}</button>`;
    }
  };
  pickSide('red');
  pickSide('blue');
  html += `</div>`;
  modal.innerHTML = html;

  const close = () => mask.remove();
  modal.querySelector('.m-close')!.addEventListener('click', close);
  modal.querySelectorAll('.place-btn').forEach((b) => {
    b.addEventListener('click', () => {
      const team = (b as HTMLElement).dataset.team as 'red' | 'blue';
      const label = (b as HTMLElement).dataset.label!;
      const idx = (team === 'red' ? RED_SLOTS : BLUE_SLOTS).findIndex((d) => d[0] === label);
      onPlace(team, idx);
      close();
    });
  });
  mask.appendChild(modal);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  document.body.appendChild(mask);
}

/** 战法库弹窗：搜索 + 品级/类别筛选 + 已装配置灰 */
function openSkillPicker(team: 'red' | 'blue', slotIndex: number, slot: SlotState, onPick: (skillId: string) => void): void {
  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask';
  const modal = document.createElement('div');
  // 手机端与武将选择/背包一致：整屏页面（搜索在固定顶栏、筛选固定、列表内部滚）
  modal.className = 'modal page-modal skill-pick-modal';
  modal.innerHTML = `
    <div class="m-head">
      <h3>装配战法（${getHeroById(slot.heroId!)!.name}）</h3>
      <div class="pick-toolbar">
        <input type="text" placeholder="搜索战法名…" />
      </div>
      <span class="m-close">×</span>
    </div>
    <div class="m-body">
      ${skillFilterHtml()}
      <div class="skill-pick-list"></div>
    </div>
  `;

  const input = modal.querySelector('input') as HTMLInputElement;
  const listBox = modal.querySelector('.skill-pick-list') as HTMLElement;
  const sel: SkillFilter = { grade: '', type: '' };

  const used = new Set<string>();
  const hero = getHeroById(slot.heroId!)!;
  if (hero.mainSkillId) used.add(hero.mainSkillId);
  slot.extraSkillIds.forEach((id) => used.add(id));

  const draw = () => {
    listBox.innerHTML = '';
    const q = input.value.trim().toLowerCase();
    /** 只列出可携带通用战法，不含任何武将主战法（与战法背包一致） */
    const entries = Object.entries(SKILL_REGISTRY).filter(([id]) => !isMainSkill(id) && isLearnableSkillListed(id));
    for (const [id, s] of entries) {
      if (!skillMatchesFilter(id, s, sel, q)) continue;
      const item = document.createElement('div');
      item.className = 'skill-pick-item' + (used.has(id) ? ' used' : '');
      const tags = s.tags.length ? ` · ${s.tags.join(',')}` : '';
      const tagText = BAIJIA_SKILL_META[id]?.setName ?? gradeLabel(skillGrade(id));
      item.innerHTML = `
        <div class="pick-line">
          ${skillIconHtml(id, 34)}
          <div class="pick-info">
            <div class="sn">${s.name}<i class="grade grade-${skillGrade(id).toLowerCase()}">${tagText}</i></div>
            <div class="sm">${SKILL_TYPE_NAME[s.type]} · ${skillMeta(s)}${tags}</div>
          </div>
        </div>
      `;
      item.onclick = () => {
        if (used.has(id)) return;
        onPick(id);
        close();
      };
      listBox.appendChild(item);
    }
  };
  input.addEventListener('input', draw);
  bindSkillFilter(modal, sel, draw);
  const close = () => mask.remove();
  modal.querySelector('.m-close')!.addEventListener('click', close);
  mask.appendChild(modal);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  document.body.appendChild(mask);
  draw();
}

/** 武将选择弹窗（槽位点击时打开）：搜索 + 列表；点击武将 → 详情页 → 放入。供主站与伤害测试实验室复用 */
export function openHeroPicker(team: 'red' | 'blue', slotIndex: number, h: EditorHandlers): void {
  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask';
  const modal = document.createElement('div');
  // 专属类名：手机端要靠它把这个弹窗（以及战法详情、背包、历史、武将详情）改成页面级视图，
  // 而 openPlacePicker / openSkillPicker 那两个裸 .modal 保持居中弹窗
  modal.className = 'modal page-modal hero-pick-modal';
  // 搜索框放在页面顶部固定栏里（.m-head）——它不随武将网格滚动，翻到第 N 屏也能直接改搜索词
  modal.innerHTML = `
    <div class="m-head">
      <h3>选择武将</h3>
      <div class="pick-toolbar"><input type="text" placeholder="搜索武将名 / 拼音 / 势力 / SP…" /></div>
      <span class="m-close">×</span>
    </div>
    <div class="m-body">
      ${offlineToggleHtml()}
      ${heroFilterHtml()}
      <div class="pick-grid"></div>
    </div>
  `;
  const input = modal.querySelector('input') as HTMLInputElement;
  const grid = modal.querySelector('.pick-grid') as HTMLElement;
  const selected: HeroFilter = { faction: new Set(), type: new Set() };
  const draw = () => {
    grid.innerHTML = '';
    const q = input.value.trim().toLowerCase();
    for (const hero of poolHeroes()) {
      if (!heroMatchesFilter(hero, selected, q)) continue;
      const reason = offlineReason(hero);
      const card = document.createElement('div');
      card.className = 'hero-card' + (reason ? ' offline' : '');
      card.innerHTML = heroCardHtml(hero, 40, reason);
      card.title = reason
        ? `【已下架 · 调试显示】${reason}\n${heroMainSkillName(hero)}｜${hero.skillDesc || ''}`
        : `${heroMainSkillName(hero)}｜${hero.skillDesc || ''}`;
      card.onclick = () => { close(); openHeroDetail(hero.id, { target: { team, idx: slotIndex }, handlers: h }); };
      grid.appendChild(card);
    }
  };
  input.addEventListener('input', draw);
  bindHeroFilter(modal, selected, draw);
  bindOfflineToggle(modal, draw);
  const close = () => mask.remove();
  modal.querySelector('.m-close')!.addEventListener('click', close);
  mask.appendChild(modal);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  document.body.appendChild(mask);
  draw();
}

// ─── 战法背包（可携带战法一览，武将主战法除外）───

export function openSkillBag(): void {
  // 百家战法（bj_*）已在 skills.ts 里并入 SKILL_REGISTRY，这里天然全量；
  // 「百家」分类由 draw() 里的 BAIJIA_SKILL_META 分组负责。
  const bagSkills = Object.entries(SKILL_REGISTRY)
    .filter(([id]) => !isMainSkill(id) && isLearnableSkillListed(id));
  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask';
  const modal = document.createElement('div');
  modal.className = 'modal page-modal bag-modal';
  modal.innerHTML = `
    <div class="m-head"><h3>战法背包</h3><span class="m-close">×</span></div>
    <div class="m-body">
      <div class="bag-tools">
        <div class="pick-toolbar"><input type="text" placeholder="搜索战法名…" /></div>
        ${skillFilterHtml()}
      </div>
      <div class="bag-peek" role="button" tabindex="0" aria-label="展开筛选与搜索">
        <span class="bag-peek-text"></span><span class="bag-peek-btn">筛选 ▾</span>
      </div>
      <div class="bag-grid"></div>
      <div class="bag-note"></div>
    </div>
  `;
  const input = modal.querySelector('input') as HTMLInputElement;
  const grid = modal.querySelector('.bag-grid') as HTMLElement;
  const note = modal.querySelector('.bag-note') as HTMLElement;
  const tools = modal.querySelector('.bag-tools') as HTMLElement;
  const peek = modal.querySelector('.bag-peek') as HTMLElement;
  const peekText = modal.querySelector('.bag-peek-text') as HTMLElement;
  const sel: SkillFilter = { grade: '', type: '' };
  let shown = 0;

  /** 收起态摘要：手机端筛选栏滚走之后，靠这一行告诉用户当前筛的是哪一档（YG 2026-11-05 第 2 条） */
  const refreshPeek = (): void => {
    const gradeText = sel.grade === '' ? '全部' : sel.grade === 'baijia' ? '百家' : `${sel.grade} 级`;
    const typeText = sel.type === '' ? '全部' : SKILL_TYPE_TAGS.find(([v]) => v === sel.type)?.[1] ?? sel.type;
    const q = input.value.trim();
    peekText.textContent = `品级 ${gradeText} · 类别 ${typeText}${q ? ` · “${q}”` : ''} ｜ 共 ${shown} 种`;
  };
  // 点摘要条 = 立刻展开（向上滚 / 滚回顶部也会自动展开）
  peek.addEventListener('click', () => tools.classList.remove('is-tucked'));
  // 搜索框聚焦期间锁住展开态：收起态点「筛选 ▾」展开后，手一滚又收起来，像点坏了（YG 2026-11-05 A1）
  input.addEventListener('focus', () => tools.classList.remove('is-tucked'));

  const draw = () => {
    grid.innerHTML = '';
    const q = input.value.trim().toLowerCase();
    shown = 0;
    let lastBaijiaHero = '';
    const grouped = sel.grade === 'baijia';
    // “百家”分类按武将/词条顺序排；其它分类保持注册表原顺序。
    const list = grouped
      ? bagSkills
          .filter(([id]) => BAIJIA_SKILL_META[id])
          .sort(([a], [b]) => {
            const ma = BAIJIA_SKILL_META[a];
            const mb = BAIJIA_SKILL_META[b];
            return ma.heroOrder - mb.heroOrder || ma.setOrder - mb.setOrder;
          })
      : bagSkills;
    for (const [id, s] of list) {
      if (!skillMatchesFilter(id, s, sel, q)) continue;
      shown += 1;
      const meta = BAIJIA_SKILL_META[id];
      if (grouped && meta && meta.heroName !== lastBaijiaHero) {
        lastBaijiaHero = meta.heroName;
        const head = document.createElement('div');
        head.className = 'bag-group';
        head.textContent = `${meta.heroName} · 百家词条`;
        grid.appendChild(head);
      }
      // 百家：战法名用武将原主战法名，红色标签显示具体词条（如 西陲立功 [靖边]）。
      const tagText = meta?.setName ?? gradeLabel(skillGrade(id));
      const item = document.createElement('div');
      item.className = 'bag-item';
      item.innerHTML = `
        ${skillIconHtml(id, 44)}
        <div class="bag-info">
          <div class="bag-name">${s.name}<i class="grade grade-${skillGrade(id).toLowerCase()}">${tagText}</i></div>
          <div class="bag-meta">${SKILL_TYPE_NAME[s.type]} · ${skillMeta(s)}</div>
        </div>
      `;
      item.onclick = () => openSkillDetail(id);
      grid.appendChild(item);
    }
    note.textContent = shown === bagSkills.length
      ? `共 ${bagSkills.length} 种可装配战法（武将主战法除外），点击查看详情`
      : `显示 ${shown} / ${bagSkills.length} 种可装配战法`;
    refreshPeek();
  };
  input.addEventListener('input', draw);
  bindSkillFilter(modal, sel, draw);
  // 手机端：向下滚收起搜索+筛选、向上滚/滚回顶展开（桌面端不绑，交互与改动前一致）
  const unbindScroll = isMobileUI()
    ? bindScrollCollapse({
        root: modal,
        target: tools,
        canCollapse: () => document.activeElement !== input,
      })
    : null;
  const close = () => {
    unbindScroll?.();
    mask.remove();
  };
  modal.querySelector('.m-close')!.addEventListener('click', close);
  mask.appendChild(modal);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  document.body.appendChild(mask);
  draw();
}

// ─── 战报历史（已模拟的战斗记录 + 详情）───

export interface BattleRecord {
  id: string;
  ts: number;
  label: string;
  result: 'win' | 'loss' | 'draw';
  rounds: number;
  seed: number;
  /** 红队武将名（按槽位） */
  myTeam: string[];
  /** 蓝队武将名（按槽位） */
  enemyTeam: string[];
  report: BattleReport;
}

const RESULT_LABEL: Record<string, string> = { win: '红胜', loss: '蓝胜', draw: '平局' };

export function openHistoryPanel(records: BattleRecord[], onClear?: () => void, onReuse?: (report: BattleReport) => void): void {
  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask';
  const modal = document.createElement('div');
  modal.className = 'modal page-modal history-modal';
  modal.innerHTML = `
    <div class="m-head"><h3>战报</h3><span class="m-close">×</span></div>
    <div class="m-body history-body">
      <div class="hist-list"></div>
      <div class="hist-detail">
        <div class="hist-empty">从左侧选择一场战斗查看详情</div>
      </div>
    </div>
    <div class="m-foot">
      <button class="btn ghost hist-clear" type="button">清空战报</button>
      <button class="btn ghost done">完成</button>
    </div>
  `;
  const list = modal.querySelector('.hist-list') as HTMLElement;
  const detail = modal.querySelector('.hist-detail') as HTMLElement;

  const fmtTime = (ts: number) => {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };

  const renderList = () => {
    list.innerHTML = '';
    if (records.length === 0) {
      list.innerHTML = `<div class="hist-empty">暂无战报，先进行一场模拟</div>`;
      return;
    }
    records.forEach((r) => {
      const item = document.createElement('div');
      item.className = 'hist-item';
      item.innerHTML = `
        <div class="hi-head">
          <span class="hi-time">${fmtTime(r.ts)}</span>
          <span class="hi-res ${r.result}">${RESULT_LABEL[r.result]}</span>
          <span class="hi-rounds">${r.rounds}回合</span>
        </div>
        <div class="hi-teams">
          <span class="hi-red">${r.myTeam.join('、') || '空缺'}</span>
          <span class="hi-vs">vs</span>
          <span class="hi-blue">${r.enemyTeam.join('、') || '空缺'}</span>
        </div>
      `;
      item.onclick = () => {
        list.querySelectorAll('.hist-item').forEach((x) => x.classList.remove('on'));
        item.classList.add('on');
        renderDetail(r);
      };
      list.appendChild(item);
    });
    // 默认选中最新一条
    (list.querySelector('.hist-item') as HTMLElement)?.click();
  };

  const renderDetail = (r: BattleRecord) => {
    detail.innerHTML = '';
    // 优先展示简略战报（武将画像 + 总兵力条），可切换「统计」「展开详细战报」；「复用队伍」把本场配置复制到红蓝两侧
    // 方位与战报页一致（用户 2026-09-26）：我方（红队）在左、敌方（蓝队）在右
    const wrap = document.createElement('div');
    wrap.className = 'hist-detail-summary';
    wrap.appendChild(createBattleSummary(r.report, { myLeft: true }));

    const bar = document.createElement('div');
    bar.className = 'hist-actions';

    const btnStats = document.createElement('button');
    btnStats.className = 'btn ghost';
    btnStats.textContent = '统计';
    btnStats.onclick = () => {
      detail.innerHTML = '';
      const back = document.createElement('button');
      back.className = 'btn ghost expand-btn';
      back.textContent = '返回简略战报 ▴';
      back.onclick = () => renderDetail(r);
      detail.appendChild(back);
      detail.appendChild(createStatsView(r.report));
    };

    const btnPlayback = document.createElement('button');
    btnPlayback.className = 'btn ghost';
    btnPlayback.textContent = '推演';
    btnPlayback.title = '用战演录播片把这一场重新推演一遍（左右立绘对垒、逐镜演招、头像上浮恢复与状态）';
    btnPlayback.onclick = () => {
      openPlayback(r.report);
    };

    const btnReuse = document.createElement('button');
    btnReuse.className = 'btn';
    btnReuse.textContent = '复用队伍';
    btnReuse.title = '将本场红蓝双方的武将、战法与加点复制到配将区，便于快速实验';
    btnReuse.onclick = () => {
      onReuse?.(r.report);
      close();
    };

    const btnExpand = document.createElement('button');
    btnExpand.className = 'btn ghost';
    btnExpand.textContent = '展开详细战报 ▾';
    btnExpand.onclick = () => {
      detail.innerHTML = '';
      const d2 = document.createElement('div');
      d2.appendChild(createBattleView(r.report).el);
      const collapse = document.createElement('button');
      collapse.className = 'btn ghost expand-btn';
      collapse.textContent = '收起详细战报 ▴';
      collapse.onclick = () => renderDetail(r);
      detail.appendChild(collapse);
      detail.appendChild(d2);
    };

    bar.appendChild(btnStats);
    bar.appendChild(btnPlayback);
    bar.appendChild(btnReuse);
    bar.appendChild(btnExpand);
    wrap.appendChild(bar);
    detail.appendChild(wrap);
  };

  const close = () => mask.remove();
  modal.querySelector('.m-close')!.addEventListener('click', close);
  (modal.querySelector('.done') as HTMLElement).onclick = close;
  (modal.querySelector('.hist-clear') as HTMLElement).onclick = () => {
    if (records.length === 0) return;
    records.length = 0;
    onClear?.();
    detail.innerHTML = `<div class="hist-empty">从左侧选择一场战斗查看详情</div>`;
    renderList();
  };
  mask.appendChild(modal);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  document.body.appendChild(mask);
  renderList();
}

/**
 * 宝物三步弹窗（P4）：① 选宝物（40 件稀世网格）② 选词条（该宝物词条池 6~7 条）
 * ③ 选数值（官方区间内任意值，滑杆刻度用蓝/粉/红标注）。确认后写回 `SlotState.treasure`（默认 10 级）。
 */
export function openTreasurePicker(opts: {
  heroId: string;
  team: 'red' | 'blue';
  idx: number;
  slot: SlotState;
  handlers: EditorHandlers;
  onDone?: () => void;
  /** 打开时直接进入的步骤（已佩戴宝物 → 从第 2 步「选第 4 条锻造词条」开始） */
  startStep?: 1 | 2 | 3;
}): void {
  const cur = opts.slot.treasure;
  let step: 1 | 2 | 3 = opts.startStep ?? (cur ? 2 : 1);
  let treasureId = cur?.treasureId ?? TREASURES[0].id;
  let affixName: string | null = cur?.affix?.name ?? null;
  let value = cur?.affix?.value ?? 0;

  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask';
  const modal = document.createElement('div');
  modal.className = 'modal page-modal treasure-modal';
  mask.appendChild(modal);
  document.body.appendChild(mask);
  const close = (): void => mask.remove();
  mask.addEventListener('click', (e) => {
    if (e.target === mask) close();
  });

  const treasure = (): TreasureDef => TREASURES_BY_ID[treasureId];
  const affixOf = (): AffixDef | null => (affixName ? AFFIXES[affixName] ?? null : null);
  const suffix = (a: AffixDef | null): string =>
    a && a.unit === 'percent' ? '%' : a && a.unit === 'round' ? ' 回合' : '';
  const fmt = (n: number, a: AffixDef | null): string => `${n}${suffix(a)}`;

  const stepBar = (): string =>
    `<div class="tp-steps"><span class="${step === 1 ? 'on' : ''}">① 选宝物</span><span class="${step === 2 ? 'on' : ''}">② 选词条</span><span class="${step === 3 ? 'on' : ''}">③ 选数值</span></div>`;

  /**
   * 手机端详情抽屉是否展开（YG 2026-11-05 第 3 条）。
   * 用户原话「宝物介绍占了一半的屏幕，导致只有一行可以选择宝物，将其默认收起，
   * 只有点击选择以后才展开详情，展开后可再次收起」——默认 false，点卡片才开。
   * 桌面端不用这个状态（详情仍是常驻块，外观与改动前一字不差）。
   */
  let sheetOpen = false;
  const mobileUI = isMobileUI();

  const step1 = (): string => {
    const cards = TREASURES.map(
      (t) => `<button class="tp-card${t.id === treasureId ? ' on' : ''}" data-tid="${t.id}" title="${t.name}（${t.type}）">
        <img src="${asset(t.icon)}" alt="" onerror="this.style.display='none'" />
        <span class="tp-name">${t.name}</span><span class="tp-type">${t.type}</span>
      </button>`,
    ).join('');
    const t = treasure();
    const eff = t.effects.map((e) => `<div class="tp-eff"><b>${e.name}</b>：${e.desc}</div>`).join('');
    const hint = `<div class="tp-hint">自带特效按宝物等级计算（默认 10 级：一阶/二阶 = 官方数值 × 5，三阶固定）</div>`;
    const detail = (showName: boolean): string =>
      `<div class="tp-detail">${showName ? `<div class="tp-detail-name">${t.name} · ${t.type} · 稀世</div>` : ''}${eff}${hint}</div>`;
    const foot = `<div class="tp-foot"><button class="tp-next">下一步：选词条</button></div>`;
    if (!mobileUI) return `${stepBar()}<div class="tp-grid">${cards}</div>${detail(true)}${foot}`;
    // 手机：详情收进贴底抽屉，收起态只留 44px 把手（名字 + 详情 ▴），网格吃掉整屏高度
    return `${stepBar()}
      <div class="tp-grid">${cards}</div>
      <div class="tp-sheet${sheetOpen ? ' is-open' : ''}">
        <div class="tp-sheet-handle" data-sheet-toggle="1" role="button" tabindex="0"
          aria-expanded="${sheetOpen ? 'true' : 'false'}" aria-label="展开或收起宝物详情">
          <span class="tp-sheet-grip"></span>
          <span class="tp-sheet-title">${t.name} · ${t.type} · 稀世</span>
          ${sheetOpen ? '' : '<button class="tp-sheet-next" type="button">下一步</button>'}
          <span class="tp-sheet-toggle">${sheetOpen ? '收起 ▾' : '详情 ▴'}</span>
        </div>
        <div class="tp-sheet-body">${detail(false)}${foot}</div>
      </div>`;
  };

  const step2 = (): string => {
    const t = treasure();
    const rows = t.affixPool
      .map((name) => {
        const a = AFFIXES[name];
        if (!a) return '';
        const color = a.hint
          ? `蓝 ≤ ${fmt(a.hint.blueMax, a)} ｜ 粉 ${fmt(a.hint.pinkMin, a)}${
              a.hint.pinkMin === a.hint.pinkMax ? '' : '~' + fmt(a.hint.pinkMax, a)
            } ｜ 红 ${a.hint.red == null ? '—' : fmt(a.hint.red, a)}`
          : '';
        return `<button class="tp-affix${name === affixName ? ' on' : ''}" data-affix="${name}">
          <span class="tp-affix-name">${name}</span>
          <span class="tp-affix-desc">${a.desc}</span>
          <span class="tp-affix-color">${color}</span>
        </button>`;
      })
      .join('');
    // 客户端热更补录的四件新稀世（1126/1129/1132/1135）锻造词条池尚未解出 → 只能直接用自带特效
    const emptyHint =
      t.affixPool.length === 0
        ? `<div class="tp-empty">该宝物由客户端热更表补录，锻造词条池尚未解出 —— 当前只能使用自带特效。</div>`
        : '';
    return `${stepBar()}
      <div class="tp-sub">「${t.name}」可锻造出的词条（第 4 条 · ${t.affixPool.length} 条随机其一；前 3 条为宝物自带特效）</div>
      ${emptyHint}
      <div class="tp-affixes">${rows}</div>
      <div class="tp-foot"><button class="tp-back">← 上一步</button><button class="tp-skip">不锻造（仅用自带特效）</button></div>`;
  };

  const step3 = (): string => {
    const a = affixOf();
    if (!a) return step2();
    const tier = affixTier(a, value);
    const ticks = a.hint
      ? `<div class="tp-legend">
          <span class="dot blue${tier === 'blue' ? ' on' : ''}"></span><span class="blue">蓝</span>
          <span class="dot pink${tier === 'pink' ? ' on' : ''}"></span><span class="pink">粉</span>
          <span class="dot red${tier === 'red' ? ' on' : ''}"></span><span class="red">红</span>
          <span class="tp-legend-text">蓝 ≤ ${fmt(a.hint.blueMax, a)} ｜ 粉 ${fmt(a.hint.pinkMin, a)}${
            a.hint.pinkMin === a.hint.pinkMax ? '' : '~' + fmt(a.hint.pinkMax, a)
          } ｜ 红 ${a.hint.red == null ? '—' : fmt(a.hint.red, a)}</span>
        </div>`
      : '';
    return `${stepBar()}
      <div class="tp-sub">第 4 条 · 锻造词条「${a.name}」：${a.desc}</div>
      <div class="tp-slider">
        <input type="range" min="${a.min}" max="${a.max}" step="1" value="${value}" class="tp-range" />
        <div class="tp-value"><b class="${tier}">${fmt(value, a)}</b><span class="tp-tier ${tier}">当前档位：${AFFIX_TIER_NAME[tier]}</span><span class="tp-range-text">官方区间 ${fmt(a.min, a)} ~ ${fmt(a.max, a)}</span></div>
        ${ticks}
      </div>
      <div class="tp-foot"><button class="tp-back">← 上一步</button><button class="tp-ok">确认佩戴</button></div>`;
  };

  const confirm = (): void => {
    const a = affixOf();
    const loadout: TreasureLoadout = {
      treasureId,
      level: 10,
      ...(affixName && a ? { affix: { name: affixName, value } } : {}),
    };
    opts.handlers.onSetTreasure(opts.team, opts.idx, loadout);
    opts.onDone?.();
    close();
  };

  const render = (): void => {
    // 重渲染会换掉网格节点，滚动位置先存再还（手机上一屏放不下 42 件稀世）
    const prevGrid = modal.querySelector('.tp-grid') as HTMLElement | null;
    const keepScroll = prevGrid ? prevGrid.scrollTop : 0;
    modal.innerHTML = `<div class="tp-body">${step === 1 ? step1() : step === 2 ? step2() : step3()}</div>`;
    const nextGrid = modal.querySelector('.tp-grid') as HTMLElement | null;
    if (nextGrid && keepScroll > 0) nextGrid.scrollTop = keepScroll;
    modal.querySelectorAll('.tp-card').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const id = Number((el as HTMLElement).dataset.tid);
        const switched = id !== treasureId;
        treasureId = id;
        if (affixName && !TREASURES_BY_ID[id].affixPool.includes(affixName)) affixName = null;
        // 手机：换一件 → 直接展开详情；点同一件 → 展开/收起切换（第 3 条）
        if (mobileUI) sheetOpen = switched ? true : !sheetOpen;
        render();
      };
    });
    (modal.querySelector('[data-sheet-toggle]') as HTMLElement | null)?.addEventListener('click', () => {
      sheetOpen = !sheetOpen;
      render();
    });
    // 收起态把手上直接给「下一步」：否则想继续必须先展开抽屉再点，多一次点击（YG 2026-11-05 A2）
    // 它在 [data-sheet-toggle] 内部，必须阻止冒泡，不然会连带把抽屉开起来。
    (modal.querySelector('.tp-sheet-next') as HTMLElement | null)?.addEventListener('click', (e) => {
      e.stopPropagation();
      step = 2;
      render();
    });
    modal.querySelectorAll('.tp-affix').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        affixName = (el as HTMLElement).dataset.affix ?? null;
        const a = affixOf();
        if (a) value = a.hint?.red ?? a.max;
        step = 3;
        render();
      };
    });
    const range = modal.querySelector('.tp-range') as HTMLInputElement | null;
    range?.addEventListener('input', () => {
      value = Number(range.value);
      const a = affixOf();
      if (!a) return;
      const t = affixTier(a, value);
      const box = modal.querySelector('.tp-value b');
      if (box) {
        box.textContent = fmt(value, a);
        box.className = t;
      }
      const chip = modal.querySelector('.tp-tier');
      if (chip) {
        chip.className = `tp-tier ${t}`;
        chip.textContent = `当前档位：${AFFIX_TIER_NAME[t]}`;
      }
      modal.querySelectorAll('.tp-legend .dot').forEach((d) => {
        const el = d as HTMLElement;
        el.classList.toggle('on', el.classList.contains(t));
      });
    });
    (modal.querySelector('.tp-next') as HTMLElement | null)?.addEventListener('click', () => {
      step = 2;
      render();
    });
    (modal.querySelector('.tp-back') as HTMLElement | null)?.addEventListener('click', () => {
      step = step === 3 ? 2 : 1;
      render();
    });
    (modal.querySelector('.tp-skip') as HTMLElement | null)?.addEventListener('click', () => {
      affixName = null;
      confirm();
    });
    (modal.querySelector('.tp-ok') as HTMLElement | null)?.addEventListener('click', confirm);
  };

  render();
}

/** 陈寿特性当前数值的展示文本（详情槽位与选择弹窗共用） */
export function chenshouValueText(def: ChenshouFeatureDef, cs: ChenshouLoadout): string {
  switch (def.kind) {
    case 'stat_pct':
    case 'deal_boost':
      return `+${cs.value}%`;
    case 'take_reduce':
      return `−${cs.value}%`;
    case 'stat_point':
      return `共${cs.value}点`;
    case 'cost_up':
      return `统率+${cs.value}`;
    case 'cost_down':
      return `统率−${cs.value}`;
    case 'faction':
      return cs.faction ? `${cs.faction}` : '未选阵营';
    case 'star_up':
      return '五星';
    default:
      return def.unit === 'percent' ? `${cs.value}%` : `${cs.value}`;
  }
}

/** 纵横可选阵营（与武将表 `faction` 取值一致） */
const CHENSHOU_FACTION_OPTIONS = ['魏', '蜀', '吴', '群', '汉', '晋'];

/**
 * 陈寿特性选择弹窗（武将详情「陈寿特性」槽入口）。
 *
 * 交互：左栏 17 条特性（战斗生效 / 非战斗分组），右栏选中项的效果说明 + 数值控件 ——
 *  - 区间类（精进 / 昂扬 / 审慎 4%~10%、砥砺 6~12 点）：滑杆自选（引擎禁 `Math.random`，替代官方随机 roll）
 *  - 砥砺：总量之外再按四维分配（合计必须 = 总量）
 *  - 纵横：选择目标阵营
 *  - 固定类（持重 / 争先 / 拔城 / 征募 / 长驱）：显示包内固定值
 * 确认后写回 `SlotState.chenshou`；点「清除」则移除。
 * 口径：一名武将仅能使用一种特性（官方机制）。
 */
export function openChenshouPicker(opts: {
  team: 'red' | 'blue';
  idx: number;
  slot: SlotState;
  handlers: EditorHandlers;
  onDone?: () => void;
}): void {
  const cur = opts.slot.chenshou;
  let featureId: string | null = cur?.featureId ?? null;
  let value = cur?.value ?? 0;
  let faction = cur?.faction ?? '';
  let alloc: { attack: number; defense: number; strategy: number; speed: number } = cur?.alloc
    ? { ...cur.alloc }
    : { attack: 0, defense: 0, strategy: 0, speed: 0 };

  const mask = document.createElement('div');
  mask.className = 'modal-mask page-mask';
  const modal = document.createElement('div');
  modal.className = 'modal page-modal chenshou-modal';
  mask.appendChild(modal);
  document.body.appendChild(mask);
  const close = (): void => mask.remove();
  mask.addEventListener('click', (e) => {
    if (e.target === mask) close();
  });

  const def = (): ChenshouFeatureDef | null => (featureId ? CHENSHOU_BY_ID[featureId] ?? null : null);

  /** 选中一条特性：初始化该条默认数值 / 分配 / 阵营 */
  const select = (id: string): void => {
    featureId = id;
    const d = CHENSHOU_BY_ID[id];
    const fresh = makeChenshouLoadout(id);
    value = fresh.value;
    alloc = fresh.alloc ? { ...fresh.alloc } : { attack: 0, defense: 0, strategy: 0, speed: 0 };
    if (d.kind === 'faction') faction = faction || CHENSHOU_FACTION_OPTIONS[0];
    render();
  };

  const renderLeft = (): string => {
    const group = (list: ChenshouFeatureDef[], title: string): string =>
      `<div class="cs-group-title">${title}</div>` +
      list
        .map(
          (f) => `<button class="cs-item${f.id === featureId ? ' on' : ''}" data-cs-id="${f.id}" title="${f.desc}">
            <span class="cs-item-name">${f.shortName}</span>
            <span class="cs-item-kind">${
              f.valueKind === 'slider'
                ? `${f.min}${f.unit === 'percent' ? '%' : ''}~${f.max}${f.unit === 'percent' ? '%' : ''}`
                : f.valueKind === 'fixed'
                  ? `${f.defaultValue}${f.unit === 'percent' ? '%' : ''}`
                  : '—'
            }</span>
            ${f.combat ? '' : '<span class="cs-item-tag">非战斗</span>'}
          </button>`
        )
        .join('');
    const combat = CHENSHOU_FEATURES.filter((f) => f.combat);
    const non = CHENSHOU_FEATURES.filter((f) => !f.combat);
    return `<div class="cs-list">${group(combat, '战斗生效')}${group(non, '非战斗（仅展示，本模拟器不结算）')}</div>`;
  };

  const renderRight = (): string => {
    const d = def();
    if (!d) {
      return `<div class="cs-detail empty">
        <div class="cs-empty-tip">从左侧选择一条陈寿特性</div>
        <div class="cs-empty-sub">包内共 ${CHENSHOU_FEATURES.length} 条（heroid 106001~106017）· 一名武将仅能使用一种</div>
      </div>`;
    }
    const parts: string[] = [];
    parts.push(`<div class="cs-d-name">${d.name}<span class="cs-d-tag${d.combat ? '' : ' non'}">${d.combat ? '战斗生效' : '仅展示'}</span></div>`);
    parts.push(`<div class="cs-d-desc">${d.desc}</div>`);

    if (d.valueKind === 'slider') {
      parts.push(`<div class="cs-slider">
        <input type="range" min="${d.min}" max="${d.max}" step="1" value="${value}" class="cs-range" />
        <div class="cs-slider-line"><b class="cs-cur">${value}${d.unit === 'percent' ? '%' : ' 点'}</b>
        <span class="cs-range-text">包内区间 ${d.min}${d.unit === 'percent' ? '%' : ''} ~ ${d.max}${d.unit === 'percent' ? '%' : ''}（引擎禁随机，由你选值）</span></div>
      </div>`);
    } else if (d.valueKind === 'fixed') {
      parts.push(`<div class="cs-fixed">包内固定值：<b>${d.defaultValue}${d.unit === 'percent' ? '%' : ''}</b></div>`);
    }

    if (d.kind === 'faction') {
      parts.push(`<div class="cs-sub-title">目标阵营（改为享受该阵营的战斗、政策加成）</div>
        <div class="cs-factions">${CHENSHOU_FACTION_OPTIONS.map(
          (f) => `<button class="cs-fac${f === faction ? ' on' : ''}" data-cs-fac="${f}">${f}</button>`
        ).join('')}</div>`);
    }

    if (d.kind === 'stat_point') {
      const used = allocTotal(alloc);
      const rest = value - used;
      parts.push(`<div class="cs-sub-title">四维分配（合计须等于总量 ${value} 点，剩余 <b class="${rest === 0 ? 'ok' : 'warn'}">${rest}</b>）</div>
        <div class="cs-alloc">${(['attack', 'defense', 'strategy', 'speed'] as const)
          .map(
            (k) => `<div class="cs-alloc-row">
              <span class="cs-alloc-k">${{ attack: '攻击', defense: '防御', strategy: '谋略', speed: '速度' }[k]}</span>
              <button class="cs-alloc-btn" data-cs-dec="${k}">−</button>
              <b class="cs-alloc-v">${alloc[k]}</b>
              <button class="cs-alloc-btn" data-cs-inc="${k}">＋</button>
            </div>`
          )
          .join('')}</div>`);
    }

    if (d.note) parts.push(`<div class="cs-d-note">注：${d.note}</div>`);

    const bad = d.kind === 'stat_point' && allocTotal(alloc) !== value;
    return `<div class="cs-detail">
      ${parts.join('')}
      <div class="cs-foot">
        ${cur ? '<button class="cs-clear">清除特性</button>' : ''}
        <button class="cs-ok"${bad ? ' disabled' : ''}>${bad ? '四维分配未等于总量' : '确认使用'}</button>
      </div>
    </div>`;
  };

  const confirm = (): void => {
    const d = def();
    if (!d) return;
    const loadout: ChenshouLoadout = { featureId: d.id, value };
    if (d.kind === 'faction' && faction) loadout.faction = faction;
    if (d.kind === 'stat_point') loadout.alloc = { ...alloc };
    opts.handlers.onSetChenshou?.(opts.team, opts.idx, loadout);
    opts.onDone?.();
    close();
  };

  const render = (): void => {
    modal.innerHTML = `<div class="cs-body">
      <div class="cs-head">陈寿特性<span class="cs-head-sub">赛季特色系统 · 一名武将仅能使用一种 · 数据来自包内 tb_cfg_hero 106001~106017</span></div>
      <div class="cs-main">${renderLeft()}${renderRight()}</div>
    </div>`;

    modal.querySelectorAll('[data-cs-id]').forEach((el) => {
      (el as HTMLElement).onclick = () => select((el as HTMLElement).dataset.csId!);
    });
    modal.querySelectorAll('[data-cs-fac]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        faction = (el as HTMLElement).dataset.csFac!;
        render();
      };
    });
    modal.querySelectorAll('[data-cs-inc],[data-cs-dec]').forEach((el) => {
      (el as HTMLElement).onclick = () => {
        const inc = (el as HTMLElement).dataset.csInc as 'attack' | 'defense' | 'strategy' | 'speed' | undefined;
        const dec = (el as HTMLElement).dataset.csDec as 'attack' | 'defense' | 'strategy' | 'speed' | undefined;
        if (inc) {
          if (allocTotal(alloc) >= value) return; // 合计不得超总量
          alloc[inc] += 1;
        } else if (dec) {
          if (alloc[dec] <= 0) return;
          alloc[dec] -= 1;
        }
        render();
      };
    });
    const range = modal.querySelector('.cs-range') as HTMLInputElement | null;
    range?.addEventListener('input', () => {
      value = Number(range.value);
      const d = def();
      if (d?.kind === 'stat_point') {
        // 总量变化后重排分配：超出部分按 攻击→防御→谋略→速度 依次扣减，新增部分给攻击
        let used = allocTotal(alloc);
        for (const k of ['speed', 'strategy', 'defense', 'attack'] as const) {
          if (used <= value) break;
          const cut = Math.min(alloc[k], used - value);
          alloc[k] -= cut;
          used -= cut;
        }
        alloc.attack += value - allocTotal(alloc);
      }
      render();
      (modal.querySelector('.cs-range') as HTMLInputElement | null)?.focus();
    });
    (modal.querySelector('.cs-ok') as HTMLElement | null)?.addEventListener('click', confirm);
    (modal.querySelector('.cs-clear') as HTMLElement | null)?.addEventListener('click', () => {
      opts.handlers.onSetChenshou?.(opts.team, opts.idx, undefined);
      opts.onDone?.();
      close();
    });
  };

  render();
}
