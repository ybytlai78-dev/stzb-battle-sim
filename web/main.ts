/**
 * 战斗模拟器入口：选将 → 配战法 → 运行引擎 → 逐回合可视化战报
 * 布局：100% 固定单屏 —— 顶栏（战报/战法） / 中间配将区 / 底栏（开始模拟）
 */
import './styles.css';
import './mobile.css';
import './mobile-ui.css';
import './lab.css';
import './tutorial.css';
import './advisor.css';
import { openSettingsPanel } from './settings';
import { TEAM_KEY, readTeamState, writeTeamState } from './teamStore';
import { runBattle } from '../src/engine/combat';
import type { General } from '../src/engine/types';
import type { BattleReport } from '../src/engine/types';
import { freePointBudget, getHeroById, heroIdOf } from './heroes';
import { SKILL_REGISTRY } from '../src/data/skills';
import {
  buildGeneralForSlot,
  deputyBudget,
  deputyRejectReason,
  equipLimit,
  normalizeDeputy,
  readSeasonMode,
  writeSeasonMode,
  type SeasonMode,
} from './deputy';
import {
  emptyEditor,
  renderTeamEditor,
  mutualConflict,
  emptySlot,
  openSkillBag,
  openHistoryPanel,
  type BattleRecord,
  type EditorHandlers,
  type EditorState,
  type SlotState,
  awakenedSkillIds,
} from './teamEditor';
import { showNotice } from './notice';
import { openPresetNameDialog, openPresetPanel, type PresetActionResult, type PresetPanelDeps } from './presetPanel';
import { isHotId, loadHotPresets } from './hotPresets';
import { applyLoadoutToSlot, rememberedLoadout, rememberSlot, rememberSlots } from './heroLoadout';
import {
  PRESET_MAX,
  SIDE_LABEL,
  addPreset,
  cloneSlots,
  heroCount,
  nameError,
  readPresetFile,
  removePreset,
  renamePreset,
  writePresetFile,
  type PresetFile,
  type TeamPreset,
  type TeamSide,
} from './presetStore';
import { TRAIT_SLOTS_MAX, traitsFor } from '../src/engine/secondaryTroop';
import { HERO_SECONDARY_TROOPS } from '../src/data/secondaryTroops';
import { asset } from './assets';
import { openTutorialPanel } from './tutorial';
import { setupTouchDrag } from './touchDrag';
import { setupBackButton } from './backButton';
import { createAdvisorHost } from './advisorHost';
import { mountAdvisor, type AdvisorView } from './advisor/view';
import { createBattleView } from './battleView';
import { createBattleSummary, createStatsView } from './battleSummary';
import { WIN_RATE_RUNS, openWinRatePanel } from './winRate';
import { mountDamageLab, setDummyPreset } from './damageLab';
import { closePlayback, isPlaybackOpen, openPlayback } from './playback/playbackView';
import { SITE_VERSION } from './changelog';
import { maybeAutoOpenAnnouncement, openAnnouncementPanel, syncAnnouncementBadge } from './announcement';
import { maybeAutoOpenDisclaimer, openDisclaimerPanel } from './disclaimer';
import { maybeAutoOpenMobileDownload, mobileDownloadEntryHtml } from './mobileDownload';
import { onBootExit, startBootSplash } from './splash';

// 启动加载页：先播水墨动画，同时把武将画像拉进缓存（DOM/样式在 index.html 内联，
// 这里只接管进度；画像进缓存后换将、详情、战报都不会再空一块）
if (typeof document !== 'undefined') startBootSplash();

// ─── 状态 ───
const state: EditorState = emptyEditor();
/** 最大回合固定 8，不可调整 */
const MAX_ROUNDS = 8;
/** 随机种子：用户不可调整，每次点击「开始模拟」由系统内部自动生成新种子 */
let seed = Math.floor(Math.random() * 1000000);
/** 双方士气（影响战法发动率，120 → 系数 1.12），默认 120 */
let redMorale = 120;
let blueMorale = 120;
/**
 * 赛季模式（顶栏下拉）：`classic` = 引擎现状；`beifa` = 北伐副本，启用副将机制。
 * 记忆在 localStorage（`stzb_season_mode`），initApp 时读回；合成逻辑见 `web/deputy.ts`。
 */
let seasonMode: SeasonMode = 'classic';

/**
 * 底栏版本标记 = **主站版本**（`web/changelog.ts` 的 `SITE_VERSION`，即公告最新一条的版本号）。
 *
 * 改版本的正确姿势：在 `web/changelog.ts` 的 `ANNOUNCEMENTS` **最前面**加一条新版本公告 ——
 * 底栏标记、公告栏标题、未读红点会一起跟着走（`web/changelog.test.ts` 会守住一致性），
 * **不要在这里手改数字**。
 * ⚠️ 与 `android/app/build.gradle` 的 `versionName`（安卓打包号）是两套号，含义不同，别互相改。
 * （起因：测试包 versionCode/versionName 长期不动，装机后分不清装的是新版还是旧版。）
 */
export const BUILD_TAG = `v${SITE_VERSION}`;

const errBox = document.createElement('div');
errBox.className = 'err-msg';
let app: HTMLElement;
let editorRoot: HTMLElement;
let controlBar: HTMLElement;
const battleRoot = document.createElement('div');
battleRoot.className = 'battle-root';

// ─── 战报历史（localStorage 持久化，最多 20 条）───
const HISTORY_KEY = 'stzb_battle_history';
const history: BattleRecord[] = loadHistory();

function loadHistory(): BattleRecord[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw) as BattleRecord[];
    return Array.isArray(list) ? list.slice(0, 20) : [];
  } catch {
    return [];
  }
}

function saveHistory(): void {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, 20)));
  } catch {
    /* 存储不可用时静默降级为会话内历史 */
  }
}

function recordBattle(report: BattleReport, my: General[], enemy: General[]): void {
  const names = (team: General[]) =>
    ['大营', '中军', '前锋'].map((p) => team.find((g) => g.position === p)?.name ?? '');
  history.unshift({
    id: `${Date.now()}_${Math.floor(Math.random() * 100000)}`,
    ts: Date.now(),
    label: '',
    result: report.result,
    rounds: report.rounds,
    seed: report.seed,
    myTeam: names(my),
    enemyTeam: names(enemy),
    report,
  });
  history.splice(20);
  saveHistory();
}

// ─── 预设：热门预设（内置固定层）＋ 我的预设（localStorage 持久化，单队快照）───

/**
 * 内置热门预设：随站发布、用户删不掉也改不了（见 `web/hotPresets.ts`），
 * 只能一键上场 / 设为木桩 / 「另存为我的预设」。固定层随站升级整体更新，进程内读一次即可。
 */
const hotPresets: TeamPreset[] = loadHotPresets();

/** 预设标签：内置条目没有编号（用户口径 2026-10-16：热门预设固定一批，我的预设照旧可增删改） */
function presetLabel(preset: TeamPreset): string {
  return isHotId(preset.id) ? `热门「${preset.name}」` : `#${preset.no}「${preset.name}」`;
}

/** 存档：list 为编号升序，`maxNo` 记编号水位（删除后不重号） */
let presetFile: PresetFile = readPresetFile();

function persistPresets(): void {
  if (!writePresetFile(presetFile)) showNotice('本机存储不可用，预设仅在本次会话内有效');
}

/**
 * 预设队内合法性（防手改存档造出重复/互斥队伍）：返回错误文案（null = 可上场）。
 * 与 `onPickHero` 同口径：同名/SP 互斥、同一武将不得重复。
 */
function presetTeamError(slots: SlotState[]): string | null {
  const seen = new Set<string>();
  const acc: SlotState[] = [];
  for (const s of slots) {
    if (!s.heroId) continue;
    const name = getHeroById(s.heroId)?.name ?? s.heroId;
    if (seen.has(s.heroId)) return `队内重复武将（${name}）`;
    seen.add(s.heroId);
    const conflict = mutualConflict(acc, s.heroId);
    if (conflict) return `队内互斥：「${conflict}」与「${name}」不能同队`;
    acc.push(s);
  }
  return null;
}

/**
 * 把一组槽位存进「我的预设」（当前配将区 / 内置热门「另存为我的预设」共用）。
 * 同边同名 = 覆盖（编号不变）。
 */
function saveSlotsAsPreset(side: TeamSide, name: string, slots: SlotState[]): PresetActionResult {
  const result = addPreset(presetFile, { name, side, slots });
  if (!result) {
    return { error: presetFile.list.length >= PRESET_MAX ? `预设已达 ${PRESET_MAX} 条上限，请先删除不用的预设` : '预设名不能为空' };
  }
  presetFile = result.file;
  persistPresets();
  const label = `#${result.preset.no}「${result.preset.name}」`;
  showNotice(result.replaced ? `已覆盖预设 ${label}（${SIDE_LABEL[side]}）` : `已保存预设 ${label}（${SIDE_LABEL[side]}）`);
  return { presetId: result.preset.id };
}

/** 保存当前某边队伍为预设（同边同名 = 覆盖，编号不变） */
function saveCurrentAsPreset(side: TeamSide, name: string): PresetActionResult {
  if (heroCount(state[side]) === 0) return { error: `${SIDE_LABEL[side]}还没有武将，先配置队伍再保存` };
  return saveSlotsAsPreset(side, name, state[side]);
}

/** 内置热门 → 我的预设：复制一份落存档，之后就是可自由改的自己的预设 */
function saveHotAsMine(hot: TeamPreset, name: string): PresetActionResult {
  const bad = presetTeamError(hot.slots);
  if (bad) return { error: `热门预设「${hot.name}」无法复制：${bad}` };
  return saveSlotsAsPreset(hot.side, name, hot.slots);
}

/**
 * 「上传图片」识图建预设（用户 2026-10-21）：把确认卡定下来的三槽写进「我的预设」。
 * 与 `saveCurrentAsPreset` 同一条落库路径（同边同名 = 覆盖、编号不变），只是槽位来源是截图而不是配将区。
 */
function saveScannedPreset(input: { name: string; side: TeamSide; slots: SlotState[] }): PresetActionResult {
  if (heroCount(input.slots) === 0) return { error: '一个武将都没认出来，没法存预设' };
  const bad = presetTeamError(input.slots);
  if (bad) return { error: `识别结果不能直接存：${bad}` };
  return saveSlotsAsPreset(input.side, input.name, input.slots);
}

/**
 * 预设上场：整边替换（含空槽原样）。
 * 同一武将可以同时出现在红蓝两队（对方可能有相同武将，用户 2026-09-26 口径）——**不再清空对面上阵的同名槽位**。
 */
function applyPresetToSide(preset: TeamPreset, side: TeamSide): void {
  const slots = cloneSlots(preset.slots);
  const invalid = presetTeamError(slots);
  if (invalid) {
    showNotice(`预设 ${presetLabel(preset)} 无法上场：${invalid}`);
    return;
  }
  state[side] = slots;
  refresh();
  showNotice(`已上场预设 ${presetLabel(preset)} → ${SIDE_LABEL[side]}`);
}

function renamePresetById(id: string, name: string): PresetActionResult {
  const preset = presetFile.list.find((p) => p.id === id);
  if (!preset) return { error: '预设不存在（可能已被删除）' };
  const bad = nameError(name, presetFile, preset.side, id);
  if (bad) return { error: bad };
  presetFile = renamePreset(presetFile, id, name);
  persistPresets();
  return { presetId: id };
}

function removePresetById(id: string): void {
  const preset = presetFile.list.find((p) => p.id === id);
  if (!preset) return;
  presetFile = removePreset(presetFile, id);
  persistPresets();
  showNotice(`已删除预设 #${preset.no}「${preset.name}」（编号不再复用）`);
}

/** 预设 → 木桩队伍（用户 2026-09-22）：设为伤害测试的敌方后直接进实验室，右栏变成该预设三将详情 */
function usePresetAsDummy(preset: TeamPreset): void {
  setDummyPreset(preset);
  showNotice(`已把预设 ${presetLabel(preset)} 设为木桩队伍（伤害测试敌方，实验室里可「切回侍卫」）`);
  enterLab();
}

/** 「预设」面板依赖：主站顶栏与伤害测试实验室共用（内置热门层 + 我的预设层）。
 *  `dummyMode` = 从实验室里打开（主按钮变「设为木桩队伍」，上场按钮退成米黄 beige）。 */
function presetPanelDeps(opts: { dummyMode?: boolean } = {}): PresetPanelDeps {
  return {
    getPresets: () => presetFile.list,
    getHotPresets: () => hotPresets,
    saveCurrent: saveCurrentAsPreset,
    saveAsMine: saveHotAsMine,
    saveScanned: saveScannedPreset,
    apply: applyPresetToSide,
    rename: renamePresetById,
    remove: removePresetById,
    useAsDummy: usePresetAsDummy,
    dummyMode: opts.dummyMode,
  };
}

// ─── 处理 ───

const handlers: EditorHandlers = {
  // 动态读：顶栏切换赛季后，已渲染的配将区下次 redraw 自动跟上
  get season() {
    return seasonMode;
  },
  onPickHero(team, idx, heroId) {
    // 同队互斥校验（SP / 同名武将不能同队）
    const conflict = mutualConflict(state[team], heroId);
    if (conflict) {
      showNotice(`互斥冲突：「${conflict}」与所选武将不能同队（同名/SP 武将互斥）`);
      return;
    }
    // 队内唯一：同一队伍不能重复上阵同一武将（率土规则）——若已在本队其他槽位，原槽被移走；
    // **另一队的同一武将保留**（红蓝两队可以各上一份，用户 2026-09-26 口径）。
    state[team].forEach((s, i) => {
      if (s.heroId === heroId && i !== idx) state[team][i] = emptySlot();
    });
    // 回池再上阵不再清空配置（用户 2026-11-05）：有档案就把上次的战法 / 加点 / 红度 / 宝物 / 兵种 / 陈寿带回来。
    const remembered = rememberedLoadout(heroId);
    state[team][idx] = remembered ? applyLoadoutToSlot(heroId, remembered) : { ...emptySlot(), heroId };
    refresh();
  },
  onMoveSlot(fromTeam, fromIdx, toTeam, toIdx) {
    if (fromTeam === toTeam && fromIdx === toIdx) return;
    const from = state[fromTeam][fromIdx];
    const to = state[toTeam][toIdx];
    if (!from.heroId) return;
    // 跨队：对「即将加入该队」的武将做队内唯一 + 同名/SP 互斥（目标槽会被换走，不参与校验）。
    // 目标队已有同一武将时报错——两边同将可以（互换两边的同将槽位也走这里），但不能在同一队里出现两份。
    if (fromTeam !== toTeam) {
      const destRest = state[toTeam].filter((_, i) => i !== toIdx);
      if (destRest.some((s) => s.heroId === from.heroId)) {
        showNotice(`「${getHeroById(from.heroId)?.name ?? from.heroId}」已在${SIDE_LABEL[toTeam]}上阵（同一队伍不能重复武将）`);
        return;
      }
      const c1 = mutualConflict(destRest, from.heroId);
      if (c1) {
        showNotice(`互斥冲突：「${c1}」与所选武将不能同队（同名/SP 武将互斥）`);
        return;
      }
      if (to.heroId) {
        const srcRest = state[fromTeam].filter((_, i) => i !== fromIdx);
        if (srcRest.some((s) => s.heroId === to.heroId)) {
          showNotice(`「${getHeroById(to.heroId)?.name ?? to.heroId}」已在${SIDE_LABEL[fromTeam]}上阵（同一队伍不能重复武将）`);
          return;
        }
        const c2 = mutualConflict(srcRest, to.heroId);
        if (c2) {
          showNotice(`互斥冲突：「${c2}」与所选武将不能同队（同名/SP 武将互斥）`);
          return;
        }
      }
    }
    state[fromTeam][fromIdx] = to;
    state[toTeam][toIdx] = from;
    refresh();
  },
  onAddSkill(team, idx, skillId) {
    const slot = state[team][idx];
    const limit = equipLimit(slot, seasonMode);
    if (slot.extraSkillIds.length >= limit) {
      showNotice(
        limit === 1
          ? '北伐副本佩戴副将后，副将主战法占主将第二战法格，主将只能再带 1 个装配战法'
          : '每名武将最多携带 2 个装配战法（主战法不占位，共最多 3 个）'
      );
      return;
    }
    if (slot.extraSkillIds.includes(skillId)) return;
    slot.extraSkillIds = [...slot.extraSkillIds, skillId];
    refresh();
  },
  onRemoveSkill(team, idx, skillId) {
    const slot = state[team][idx];
    slot.extraSkillIds = slot.extraSkillIds.filter((id) => id !== skillId);
    refresh();
  },
  onSetFreePoints(team, idx, key, value) {
    const slot = state[team][idx];
    if (!slot.heroId) return;
    // 自由属性：满 10 级才发一档（男 10 / 女 15），不到档不加；红度每星 +10
    const budget = freePointBudget(slot.heroId, slot.redness, slot.level);
    const others = (Object.keys(slot.freePoints) as Array<keyof SlotState['freePoints']>)
      .filter((k) => k !== key)
      .reduce((a, k) => a + slot.freePoints[k], 0);
    slot.freePoints[key] = Math.max(0, Math.min(budget - others, Math.floor(value) || 0));
    refresh();
  },
  onSetRedness(team, idx, redness) {
    state[team][idx].redness = Math.max(0, Math.min(5, redness));
    refresh();
  },
  onSetSecondaryTroop(team, idx, troop) {
    const slot = state[team][idx];
    if (!slot.heroId) return;
    // 只允许该武将的两个转换方向；切换兵种会清空已学通用特性（学习状态与兵种绑定）
    const allowed = HERO_SECONDARY_TROOPS[slot.heroId] ?? [];
    if (troop && !allowed.includes(troop)) return;
    slot.secondaryTroop = troop;
    slot.secondaryTraits = troop ? [] : undefined;
    refresh();
  },
  onSetSecondaryTrait(team, idx, slotIdx, trait) {
    const slot = state[team][idx];
    if (!slot.heroId || !slot.secondaryTroop) return;
    const pool = traitsFor(slot.secondaryTroop);
    if (trait && !pool.includes(trait)) return;
    const learned = [...(slot.secondaryTraits ?? [])];
    // 同一兵种不可学 2 个相同特性（官方 Q&A 第 4 条）
    if (trait && learned.includes(trait)) return;
    if (trait) learned[slotIdx] = trait;
    else learned.splice(slotIdx, 1);
    slot.secondaryTraits = learned.filter(Boolean).slice(0, TRAIT_SLOTS_MAX);
    refresh();
  },
  onSetTreasure(team, idx, treasure) {
    const slot = state[team][idx];
    if (!slot.heroId) return;
    // 就地改（与 onSetLevel/onSetRedness 同口径）：武将详情弹窗持有同一个 slot 引用，改完 redraw 才能看到
    slot.treasure = treasure;
    refresh();
  },
  onSetChenshou(team, idx, loadout) {
    const slot = state[team][idx];
    if (!slot.heroId) return;
    // 一名武将仅能使用一种陈寿特性（官方机制）：直接覆盖，不做叠加
    if (loadout) slot.chenshou = loadout;
    else delete slot.chenshou;
    refresh();
  },
  onSetLevel(team, idx, level) {
    const slot = state[team][idx];
    if (!slot.heroId) return;
    slot.level = Math.max(40, Math.min(50, Math.round(level) || 40));
    // 等级下调时自由属性预算收缩：超出部分从攻击→防御→谋略→速度依次扣减
    const budget = freePointBudget(slot.heroId, slot.redness, slot.level);
    let used = (Object.keys(slot.freePoints) as Array<keyof SlotState['freePoints']>).reduce((a, k) => a + slot.freePoints[k], 0);
    for (const k of ['attack', 'defense', 'strategy', 'speed'] as const) {
      if (used <= budget) break;
      const cut = Math.min(slot.freePoints[k], used - budget);
      slot.freePoints[k] -= cut;
      used -= cut;
    }
    // 副将等级跟随主将 → 等级下调时副将加点预算同步收缩
    if (slot.deputy) {
      const next = normalizeDeputy(slot.deputy, slot.heroId, slot.level);
      if (next) slot.deputy = next;
    }
    refresh();
  },
  onSetDeputy(team, idx, deputy) {
    const slot = state[team][idx];
    if (!slot.heroId) return;
    if (!deputy) {
      delete slot.deputy;
      refresh();
      return;
    }
    const reason = deputyRejectReason(slot.heroId, deputy.heroId);
    if (reason) {
      showNotice(reason);
      return;
    }
    // 队内唯一：同一张卡不能既上阵 / 既当别人的副将
    const dup = state[team].find(
      (s, i) => i !== idx && (s.heroId === deputy.heroId || s.deputy?.heroId === deputy.heroId)
    );
    if (dup) {
      showNotice(`「${getHeroById(deputy.heroId)?.name ?? deputy.heroId}」已在${SIDE_LABEL[team]}（同一队伍不能重复武将）`);
      return;
    }
    slot.deputy = deputy;
    // 第二格被副将主战法占用 → 主将装配战法保留到上限（1 个）
    const limit = equipLimit(slot, seasonMode);
    const dropped = slot.extraSkillIds.slice(limit);
    slot.extraSkillIds = slot.extraSkillIds.slice(0, limit);
    if (dropped.length) {
      const names = dropped.map((id) => SKILL_REGISTRY[id]?.name ?? id).join('、');
      showNotice(`副将主战法占用第二战法格，已卸下「${names}」`);
    }
    refresh();
  },
  takenHeroIds(team) {
    return state[team].flatMap((s) => [s.heroId, s.deputy?.heroId].filter((id): id is string => !!id));
  },
  onSetDeputyFreePoints(team, idx, key, value) {
    const slot = state[team][idx];
    if (!slot.heroId || !slot.deputy) return;
    const budget = deputyBudget(slot.deputy, slot.level);
    const others = (Object.keys(slot.deputy.freePoints) as Array<keyof SlotState['freePoints']>)
      .filter((k) => k !== key)
      .reduce((a, k) => a + slot.deputy!.freePoints[k], 0);
    slot.deputy.freePoints[key] = Math.max(0, Math.min(budget - others, Math.floor(value) || 0));
    refresh();
  },
  onSavePreset(team) {
    const side: TeamSide = team;
    if (heroCount(state[side]) === 0) {
      showNotice(`${SIDE_LABEL[side]}还没有武将，先配置队伍再保存预设`);
      return;
    }
    openPresetNameDialog({
      title: `保存预设 · ${SIDE_LABEL[side]}`,
      hint: `把当前${SIDE_LABEL[side]}的三将配置（战法 / 兵种转换 / 宝物 / 属性加点）存为预设，下次一键上场`,
      placeholder: '如：双减魏智',
      onSubmit: (name) => saveCurrentAsPreset(side, name).error ?? null,
    });
  },
  onRemoveHero(team, idx) {
    rememberSlot(state[team][idx]); // 走之前先记档：下次从武将池拖回来按这份配置恢复
    state[team][idx] = emptySlot();
    refresh();
  },
  onApplyLoadout(team, idx, loadout) {
    const slot = state[team][idx];
    if (!slot.heroId) return;
    // 就地改：武将详情页持有这个槽位的引用，换成新对象会让详情页与 state 脱钩
    Object.assign(slot, applyLoadoutToSlot(slot.heroId, loadout));
    refresh();
  },
  onClearTeam(team) {
    state[team] = [emptySlot(), emptySlot(), emptySlot()];
    refresh();
  },
};

// 触屏拖拽（长按武将卡拖动到槽位；HTML5 drag 在触屏不可用，仅触屏设备生效）
setupTouchDrag(handlers);

// 安卓返回键 / 返回手势（仅原生壳生效）：最上层覆盖层 → 实验室 → 战报页 → 都没有才退出应用。
// 这些面板是 DOM 覆盖层而不是真页面，不接管的话在"页面"里按返回会直接退到桌面。
setupBackButton({
  isPlaybackOpen: () => isPlaybackOpen(),
  closePlayback: () => closePlayback(),
  isAdvisorOpen: () => advisorVisible,
  closeAdvisor: () => exitAdvisor(),
  isLabOpen: () => labVisible,
  closeLab: () => exitLab(),
  isReportOpen: () => app.classList.contains('report-open'),
  closeReport: () => closeReportView(),
});

// ─── 渲染 ───

function refresh(): void {
  // 每次编辑后把在场武将的配置记档（内容未变不写盘）——回池再上阵按档恢复，用户 2026-11-05
  rememberSlots([...state.red, ...state.blue]);
  renderTeamEditor(editorRoot, state, handlers);
  persistTeam();
}

/** 主站落盘当前队伍（另一标签里的 advisor.html 仍读它）；**只在内容变化时写** */
let lastTeamJson = '';
function persistTeam(): void {
  const json = JSON.stringify({ red: state.red, blue: state.blue });
  if (json === lastTeamJson) return;
  lastTeamJson = json;
  writeTeamState(state);
}

function openAdvisor(): void {
  enterAdvisor();
}

// 独立页把方案写回同一把键 → 主站重读并重渲染（不然会出现"应用了但主站还是旧队"）
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== TEAM_KEY) return;
    const next = readTeamState();
    if (!next) return;
    Object.assign(state, next);
    lastTeamJson = e.newValue ?? '';
    refresh();
    showNotice('配将区已同步：AI配将 页面写回了新方案');
  });
}

/** 站位顺序：红队（我方）与蓝队（敌方）都从上到下 大营/中军/前锋 */
const RED_POSITIONS: General['position'][] = ['大营', '中军', '前锋'];
const BLUE_POSITIONS: General['position'][] = ['大营', '中军', '前锋'];

function collectTeam(team: 'red' | 'blue'): General[] {
  const positions = team === 'red' ? RED_POSITIONS : BLUE_POSITIONS;
  const morale = team === 'red' ? redMorale : blueMorale;
  return state[team]
    .map((s, i) => buildGeneralForSlot(s, positions[i], morale, seasonMode))
    .filter((g): g is General => g !== null);
}

function startBattle(): void {
  errBox.textContent = '';
  // 每次模拟由系统内部自动生成全新随机种子（用户不可调整）
  seed = Math.floor(Math.random() * 1000000);
  const seedInfo = document.getElementById('seed-info');
  if (seedInfo) seedInfo.textContent = String(seed);
  const my = collectTeam('red');
  const enemy = collectTeam('blue');
  if (my.length === 0 || enemy.length === 0) {
    errBox.textContent = '红蓝两队都至少需要 1 名武将';
    return;
  }
  try {
    const report = runBattle({
      myTeam: my,
      enemyTeam: enemy,
      seed,
      maxRounds: MAX_ROUNDS,
      // 觉醒：已勾选「觉醒」的战法按 15 级口径倍率结算（战法详情弹窗内勾选）
      awakenedSkillIds: awakenedSkillIds.size > 0 ? [...awakenedSkillIds] : undefined,
    });
    recordBattle(report, my, enemy);
    showReport(report);
  } catch (e) {
    errBox.textContent = `模拟失败：${(e as Error).message}`;
  }
}

/**
 * 展示战报页（简略）。抽出来给「推演模拟」末尾的「看文字战报」复用：
 * 推演层关掉后落回同一套战报视图，而不是重跑一次引擎。
 */
function showReport(report: BattleReport): void {
  // 战报容器须挂载在页面上（返回配将后容器被隐藏，不 remove 以免脱离 DOM）
  if (!battleRoot.isConnected) {
    const host = app.querySelector('main') ?? app;
    host.appendChild(battleRoot);
  }
  battleRoot.style.display = '';
  // 隐藏编辑区，展示战报（默认简略；底栏切换 统计 / 详情）
  editorRoot.style.display = 'none';
  errBox.textContent = '';
  renderBattleView(report, 'summary');
}

/**
 * 推演模拟：跑一局（与「开始模拟」同一套参数与随机种子来源），但不写战报历史、
 * 不进战报页，直接把这份 report 交给全屏推演层逐镜播放。
 *
 * 为什么不复用 startBattle 的结果：推演是"另开一局来看"，用户的期望是点一次即起播；
 * 复用上一份战报会让"看着不像刚模拟的那局"。代价是每点一次会多跑一次引擎（毫秒级）。
 */
function startPlayback(): void {
  errBox.textContent = '';
  seed = Math.floor(Math.random() * 1000000);
  const seedInfo = document.getElementById('seed-info');
  if (seedInfo) seedInfo.textContent = String(seed);
  const my = collectTeam('red');
  const enemy = collectTeam('blue');
  if (my.length === 0 || enemy.length === 0) {
    errBox.textContent = '红蓝两队都至少需要 1 名武将';
    return;
  }
  try {
    const report = runBattle({
      myTeam: my,
      enemyTeam: enemy,
      seed,
      maxRounds: MAX_ROUNDS,
      awakenedSkillIds: awakenedSkillIds.size > 0 ? [...awakenedSkillIds] : undefined,
    });
    openPlayback(report, {
      onOpenReport: (r) => {
        closePlayback();
        showReport(r);
      },
    });
  } catch (e) {
    errBox.textContent = `推演失败：${(e as Error).message}`;
  }
}

/** 关闭战报页：去掉 report-open、恢复配将区、清空战报 DOM */
function closeReportView(): void {
  app.classList.remove('report-open');
  editorRoot.style.display = '';
  battleRoot.style.display = 'none';
  battleRoot.innerHTML = '';
}

/**
 * 战报视图渲染：summary=简略 / stats=统计 / detail=逐回合详情。
 * 页签在底栏 `.report-dock`，无顶部 `.report-nav`；给 `#app` 加 `report-open` 隐藏品牌顶栏与配将底栏。
 */
function renderBattleView(report: BattleReport, mode: 'summary' | 'stats' | 'detail'): void {
  battleRoot.innerHTML = '';
  app.classList.add('report-open');

  const view = document.createElement('div');
  view.className = 'report-view';

  const body = document.createElement('div');
  body.className = 'report-body';
  if (mode === 'summary') {
    // 方位（用户 2026-09-26 口径）：**我方（红队）在左、敌方（蓝队）在右**
    body.appendChild(createBattleSummary(report, { myLeft: true }));
  } else if (mode === 'stats') {
    body.appendChild(createStatsView(report));
  } else {
    body.appendChild(createBattleView(report).el);
  }
  view.appendChild(body);

  const dock = document.createElement('footer');
  dock.className = 'report-dock';

  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'btn ghost btn-back';
  back.textContent = '← 返回配将';
  back.onclick = () => closeReportView();
  dock.appendChild(back);

  // 手机端结果顶栏被 CSS 隐藏（YG 2026-11-05 第 4 条），胜负与回合数改落在底栏左侧，
  // 这样「去掉顶栏」不等于「丢掉结果」；桌面端这条 `display:none`，底栏与改动前一致。
  const dockResult = document.createElement('span');
  dockResult.className = 'dock-result';
  const resWord = report.result === 'win' ? '红队胜' : report.result === 'loss' ? '蓝队胜' : '平局';
  const sum = (a: number[]): string => a.reduce((x, y) => x + y, 0).toLocaleString();
  dockResult.textContent = `${resWord} · ${report.rounds} 回合`;
  dockResult.title = `种子 ${report.seed} · 红队剩余 ${sum(report.finalMyTroops)} ｜ 蓝队剩余 ${sum(report.finalEnemyTroops)}`;
  dock.appendChild(dockResult);

  const tabs = document.createElement('nav');
  tabs.className = 'report-tabs';
  tabs.setAttribute('aria-label', '战报视图');
  const modes: Array<['summary' | 'stats' | 'detail', string]> = [
    ['summary', '简略'],
    ['stats', '统计'],
    ['detail', '详情'],
  ];
  for (const [m, label] of modes) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ghost' + (m === mode ? ' on' : '');
    b.dataset.mode = m;
    b.textContent = label;
    b.onclick = () => renderBattleView(report, m);
    tabs.appendChild(b);
  }
  dock.appendChild(tabs);

  // 「统计胜率」：用当前双方队伍快速跑 200 场，给出四档占比 + 战损比（口径见 web/winRate.ts）
  const winRate = document.createElement('button');
  winRate.type = 'button';
  winRate.className = 'btn ghost';
  winRate.textContent = '统计胜率';
  winRate.title = `以当前双方队伍快速模拟 ${WIN_RATE_RUNS} 场：胜利 = 斩首胜；优势平 = 打满回合兵力占优或完全平；劣势平 = 打满回合兵力劣势；失败 = 斩首负；另出战损比（我方阵亡 ÷ 敌方阵亡，逐场求平均）`;
  winRate.onclick = () =>
    openWinRatePanel({
      myTeam: report.myTeam,
      enemyTeam: report.enemyTeam,
      runs: WIN_RATE_RUNS,
      baseSeed: report.seed,
      maxRounds: report.maxRounds,
    });
  dock.appendChild(winRate);

  const again = document.createElement('button');
  again.type = 'button';
  again.className = 'btn primary';
  again.textContent = '再打一场';
  again.onclick = () => {
    battleRoot.innerHTML = '';
    startBattle();
  };
  dock.appendChild(again);

  view.appendChild(dock);
  battleRoot.appendChild(view);
}

/** 战报 → SlotState 反推（与 buildGeneral 互逆）：面板 = round(基础 + (L-1)×成长) + 自由加点；
 *  等级/红度随战报透传还原；自由加点按该等级反推（面板精确还原）。 */
function generalToSlot(g: General): SlotState {
  const h = getHeroById(heroIdOf(g));
  const level = g.level ?? 40;
  const redness = g.redness ?? 0;
  const mainId = h?.mainSkillId ?? '';
  const extra: string[] = [];
  for (const id of [...g.activeSkillIds, ...g.passiveSkillIds, ...g.commandSkillIds, ...g.pursuitSkillIds]) {
    if (id !== mainId && !extra.includes(id)) extra.push(id);
  }
  const free: SlotState['freePoints'] = { attack: 0, defense: 0, strategy: 0, speed: 0 };
  if (h) {
    free.attack = Math.max(0, g.attack - Math.round(h.baseAttack + (level - 1) * h.growthAttack));
    free.defense = Math.max(0, g.defense - Math.round(h.baseDefense + (level - 1) * h.growthDefense));
    free.strategy = Math.max(0, g.strategy - Math.round(h.baseStrategy + (level - 1) * h.growthStrategy));
    free.speed = Math.max(0, g.speed - Math.round(h.baseSpeed + (level - 1) * h.growthSpeed));
  }
  return { heroId: heroIdOf(g), extraSkillIds: extra.slice(0, 2), freePoints: free, redness, level, treasure: g.treasure ?? null };
}

/** 复用战报队伍：把红/蓝双方（大营→中军→前锋）复制到配将区，返回配将界面 */
function reuseTeamFromReport(report: BattleReport): void {
  const toSlots = (team: General[]): SlotState[] =>
    RED_POSITIONS.map((p) => {
      const g = team.find((x) => x.position === p);
      return g ? generalToSlot(g) : emptySlot();
    });
  state.red = toSlots(report.myTeam);
  state.blue = toSlots(report.enemyTeam);
  refresh();
  closeReportView();
}

/** 应用入口：挂载到 #app（浏览器自动调用；测试可手动调用） */
export function initApp(root?: HTMLElement): void {
  // 重置配将状态（支持重复初始化/测试隔离）
  Object.assign(state, emptyEditor());
  presetFile = readPresetFile();
  redMorale = 120;
  blueMorale = 120;
  seasonMode = readSeasonMode();
  seed = Math.floor(Math.random() * 1000000);
  // 重复初始化时旧的 #app 已被丢弃 → 实验室根节点引用必须一起作废，
  // 否则下次 enterLab 会往已脱离文档的旧节点上挂载（界面空白、DOM 查不到）
  labRoot = null;
  labVisible = false;
  advisorView?.destroy();
  advisorRoot?.remove();
  advisorView = null;
  advisorRoot = null;
  advisorVisible = false;
  app = root ?? document.getElementById('app')!;
  app.innerHTML = '';
  app.className = 'app-shell';

  // ── 顶栏 ──
  // 品牌标题（率土之滨 · 战斗模拟器）已按要求删除：率 logo 已足够表明身份，
  // 腾出来的横向空间放武将池搜索框（见 #pool-search-slot）。
  const header = document.createElement('header');
  header.className = 'app';
  header.innerHTML = `
    <img class="rate-logo" src="${asset('/rate-logo.png')}" alt="率" title="率土之滨" />
    <div class="pool-search" id="pool-search-slot"></div>
    <label class="season-pick" title="赛季模式：常规赛季＝引擎现状；北伐副本＝开启副将机制（主将四维 = 主将 70% + 副将 30%，副将主战法占主将第二战法格）">
      <span class="season-label">赛季</span>
      <select id="season-mode" aria-label="赛季模式">
        <option value="classic">常规赛季</option>
        <option value="beifa">北伐副本</option>
      </select>
    </label>
    <nav class="app-nav" aria-label="功能">
      <button type="button" class="nav-link" data-nav="history"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h12v17H6z"/><path d="M9 8.5h6M9 12.5h6M9 16.5h3"/></svg>战报</button>
      <button type="button" class="nav-link" data-nav="presets" title="预设：热门队伍一键上场，也能保存、搜索自己的预设"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5h10v17l-5-3.6-5 3.6z"/></svg>预设</button>
      <button type="button" class="nav-link" data-nav="skills"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3L6 13.5h4.5L10.5 21 18 10.5h-4.5z"/></svg>战法</button>
      <button type="button" class="nav-link" data-nav="advisor" title="AI配将：和配将台同一页，来回切换不会中断"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/></svg>AI配将</button>
      <div class="nav-more">
        <button type="button" class="nav-link nav-more-btn" aria-expanded="false" aria-haspopup="true" title="更多：伤害测试 / 教程 / 公告"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>更多</button>
        <div class="nav-more-menu">
          <button type="button" class="nav-link" data-nav="lab"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="6.5"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/></svg>伤害测试</button>
          <button type="button" class="nav-link" data-nav="tutorial"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5c2.5-1.4 5-1.4 8 0 3-1.4 5.5-1.4 8 0v13.2c-2.5-1.4-5-1.4-8 0-3-1.4-5.5-1.4-8 0z"/><path d="M12 5.5v13.2"/></svg>教程</button>
          <button type="button" class="nav-link" data-nav="notice" title="更新公告：每个版本的更新改动都在这里"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 9a5.5 5.5 0 0111 0c0 5 2 6 2 6h-15s2-1 2-6z"/><path d="M10 18.5a2 2 0 004 0"/></svg>公告</button>
        </div>
      </div>
    </nav>
    ${mobileDownloadEntryHtml()}
    <button type="button" class="header-settings" id="header-settings" title="设置（模型 / 额度 / 数据）——API key 只在这里" aria-label="设置">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M12 3.5v2.2M12 18.3v2.2M4.9 7.6l1.9 1.1M17.2 15.3l1.9 1.1M4.9 16.4l1.9-1.1M17.2 8.7l1.9-1.1"/></svg>
    </button>
  `;
  app.appendChild(header);

  // ── 中间内容区 ──
  const main = document.createElement('main');
  app.appendChild(main);

  editorRoot = document.createElement('div');
  main.appendChild(editorRoot);
  refresh();

  main.appendChild(errBox);
  main.appendChild(battleRoot);
  battleRoot.style.display = 'none';

  // ── 底栏：参数 + 开始模拟（右下角）──
  controlBar = document.createElement('footer');
  controlBar.className = 'control-bar';
  controlBar.innerHTML = `
    <label class="bar-seed" title="随机种子由系统自动生成，每次点击「开始模拟」都会更换">随机种子 <span class="fixed" id="seed-info">自动</span></label>
    <label class="bar-rounds" title="最大回合固定为 8，不可调整">最大回合 <span class="fixed">8（固定）</span></label>
    <label>我方士气 <input type="number" id="morale-red" value="${redMorale}" min="80" max="140" title="影响战法发动率：120 → 系数 1.12" /></label>
    <label>敌方士气 <input type="number" id="morale-blue" value="${blueMorale}" min="80" max="140" title="影响战法发动率：120 → 系数 1.12" /></label>
    <button type="button" class="foot-link" id="disclaimer-btn" title="声明：本项目为非官方作品，《率土之滨》的名称 / 立绘 / 战法文案 / 数值版权归网易所有，本项目不做任何商业使用">声明</button>
    <button type="button" class="build-tag" id="build-tag" title="主站版本（与公告同源）：点这里看更新公告。安卓打包号 versionName 见 android/app/build.gradle，两者不是同一个号">${BUILD_TAG}</button>
    <span class="spacer"></span>
    <button id="deduce" class="btn ghost deduce" title="用战演录播片逐镜推演这一局：左右立绘对垒、中间演招、头像上浮恢复与状态">推演模拟</button>
    <button id="start" class="btn"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4v16"/><path d="M6 5c3.5-1.2 7 .8 11 0v7c-4 .8-7.5-1.2-11 0"/></svg>开始模拟</button>
  `;
  app.appendChild(controlBar);

  (controlBar.querySelector('#morale-red') as HTMLInputElement).addEventListener('change', (e) => {
    redMorale = Math.max(80, Math.min(140, Math.round(Number((e.target as HTMLInputElement).value) || 120)));
    (e.target as HTMLInputElement).value = String(redMorale);
  });
  (controlBar.querySelector('#morale-blue') as HTMLInputElement).addEventListener('change', (e) => {
    blueMorale = Math.max(80, Math.min(140, Math.round(Number((e.target as HTMLInputElement).value) || 120)));
    (e.target as HTMLInputElement).value = String(blueMorale);
  });
  (controlBar.querySelector('#start') as HTMLButtonElement).addEventListener('click', startBattle);
  (controlBar.querySelector('#deduce') as HTMLButtonElement).addEventListener('click', startPlayback);

  header.querySelector('[data-nav="history"]')!.addEventListener('click', () => {
    openHistoryPanel(history, () => saveHistory(), reuseTeamFromReport);
  });
  header.querySelector('[data-nav="skills"]')!.addEventListener('click', () => openSkillBag());
  header.querySelector('[data-nav="presets"]')!.addEventListener('click', () => {
    openPresetPanel(presetPanelDeps());
  });
  header.querySelector('[data-nav="lab"]')!.addEventListener('click', () => {
    labVisible ? exitLab() : enterLab();
  });
  header.querySelector('[data-nav="advisor"]')!.addEventListener('click', () => openAdvisor());
  // 设置：模型 / 额度 / 数据（含 API key）——与 AI配将 页共用同一个弹窗
  header.querySelector('#header-settings')!.addEventListener('click', () => openSettingsPanel());
  // 引擎使用指南（带截图的教程弹窗）
  header.querySelector('[data-nav="tutorial"]')!.addEventListener('click', () => openTutorialPanel());
  // 更新公告（公告栏）：版本 → 更新改动，数据在 web/changelog.ts
  header.querySelector('[data-nav="notice"]')!.addEventListener('click', () => openAnnouncementPanel());

  // 「更多」折叠（YG 2026-11-05 B2）：手机端把 伤害测试 / 教程 / 公告 收进下拉，其余按钮才能舒展。
  // 桌面端 .nav-more-menu 是平铺的，外观与改动前一致；这里的开关只对手机端有意义。
  const navMore = header.querySelector('.nav-more') as HTMLElement | null;
  const navMoreBtn = header.querySelector('.nav-more-btn') as HTMLElement | null;
  if (navMore && navMoreBtn) {
    const setMore = (open: boolean): void => {
      navMore.classList.toggle('is-open', open);
      navMoreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    navMoreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setMore(!navMore.classList.contains('is-open'));
    });
    // 选中菜单里任一项就收起（不然浮层会盖在打开的面板上）
    navMore.querySelectorAll('.nav-more-menu [data-nav]').forEach((b) => {
      b.addEventListener('click', () => setMore(false));
    });
    document.addEventListener('click', (e) => {
      if (!navMore.contains(e.target as Node)) setMore(false);
    });
  }
  // 顶栏「赛季」下拉：常规赛季 ⇄ 北伐副本（副将机制）；选择记忆在 localStorage
  const seasonSel = header.querySelector('#season-mode') as HTMLSelectElement | null;
  if (seasonSel) {
    seasonSel.value = seasonMode;
    seasonSel.addEventListener('change', () => {
      seasonMode = seasonSel.value === 'beifa' ? 'beifa' : 'classic';
      writeSeasonMode(seasonMode);
      refresh();
      showNotice(
        seasonMode === 'beifa'
          ? '已切到「北伐副本」：可在武将详情里佩戴副将（主将四维 = 主将 70% + 副将 30%）'
          : '已切回「常规赛季」：副将配置保留，但不参与战斗合成'
      );
    });
  }
  // 底栏版本标记也点得开（它就是「当前版本号」，点进去看这个版本改了什么）
  (controlBar.querySelector('#build-tag') as HTMLButtonElement).addEventListener('click', () => openAnnouncementPanel());
  // 底栏「声明」：非官方身份 / 素材版权 / 使用限制（口径与 NOTICE.md、README 顶部声明同步）
  (controlBar.querySelector('#disclaimer-btn') as HTMLButtonElement).addEventListener('click', () => openDisclaimerPanel());

  // 公告与声明都压到加载页退场之后再弹 —— 否则进度条还在走，遮罩就先盖上来了
  onBootExit(() => {
    // 公告栏：版本号变化后首次进入自动弹一次（首次运行只静默记账，不打扰）→ 再同步一次未读红点
    maybeAutoOpenAnnouncement();
    syncAnnouncementBadge();
    // 声明：首次进入自动弹一次；公告弹窗正开着时让路（本次不弹也不记账，下次再弹）→ 不叠两个遮罩
    maybeAutoOpenDisclaimer();
    // 手机浏览器：自动提示下载安卓安装包；若公告 / 声明还开着，等它们关掉再弹，避免遮罩叠加
    maybeAutoOpenMobileDownload();
  });
}

// ─── 伤害测试实验室视图（顶栏「伤害测试」导航切换）───

let labRoot: HTMLElement | null = null;
let labVisible = false;
let battleWasVisible = false;
let advisorRoot: HTMLElement | null = null;
let advisorView: AdvisorView | null = null;
let advisorVisible = false;

function enterLab(): void {
  if (!labRoot) {
    labRoot = document.createElement('div');
    const host = app.querySelector('main') ?? app;
    host.appendChild(labRoot);
  }
  battleWasVisible = battleRoot.style.display !== 'none';
  battleRoot.style.display = 'none';
  editorRoot.style.display = 'none';
  controlBar.style.display = 'none';
  // 每次进入重新挂载：编辑器/木桩面板按当前 state 重建（guard 配置与已选木桩队伍保留在模块内）
  mountDamageLab(labRoot, {
    state,
    handlers,
    onExit: exitLab,
    // 实验室右栏「选木桩队伍」：复用「预设」面板（木桩模式 = 主按钮变「设为木桩队伍」）
    onPickDummy: () => openPresetPanel(presetPanelDeps({ dummyMode: true })),
  });
  labRoot.style.display = '';
  labVisible = true;
  // 顶栏导航在实验室态变成「返回配将」（用户 2026-09-19：实验室内那行返回按钮已删，返回入口收到顶栏）
  const nav = app.querySelector<HTMLButtonElement>('[data-nav="lab"]');
  if (nav) nav.textContent = '返回配将';
}

/**
 * 配将台 ↔ AI配将：同一页的两个房间。
 * 离开只把房间藏起来，不 destroy —— 进行中的一轮（请求 / 跑批）接着跑，回来还是这一屏。
 */
function ensureAdvisor(): void {
  if (advisorView) return;
  advisorRoot = document.createElement('div');
  advisorRoot.id = 'advisor-room';
  advisorRoot.style.display = 'none';
  document.body.appendChild(advisorRoot);
  advisorView = mountAdvisor(advisorRoot, {
    host: createAdvisorHost({
      getTeam: () => state.red,
      handlers,
      refresh,
      notify: showNotice,
    }),
    onLeave: () => exitAdvisor(),
    onRunning: (busy) => {
      const nav = app.querySelector<HTMLButtonElement>('[data-nav="advisor"]');
      if (!nav) return;
      nav.classList.toggle('busy', busy);
      nav.title = busy ? 'AI配将进行中，点这里回去看' : 'AI配将：和配将台同一页，来回切换不会中断';
    },
  });
}

function enterAdvisor(): void {
  if (advisorVisible) return;
  if (labVisible) exitLab();
  if (app.classList.contains('report-open')) closeReportView();
  ensureAdvisor();
  editorRoot.style.display = 'none';
  controlBar.style.display = 'none';
  advisorRoot!.style.display = '';
  advisorVisible = true;
  advisorView!.open();
}

function exitAdvisor(): void {
  if (!advisorVisible) return;
  advisorView?.park();
  advisorRoot!.style.display = 'none';
  advisorVisible = false;
  editorRoot.style.display = '';
  controlBar.style.display = '';
  refresh();
}

function exitLab(): void {
  labRoot!.style.display = 'none';
  editorRoot.style.display = '';
  controlBar.style.display = '';
  if (battleWasVisible) battleRoot.style.display = '';
  labVisible = false;
  const nav = app.querySelector<HTMLButtonElement>('[data-nav="lab"]');
  if (nav) nav.textContent = '伤害测试';
  // 实验室的武将池把顶栏 .toolbar（搜索框 + 筛选）搬进了 #pool-search-slot，这里重渲染配将区，
  // 让主站的 toolbar 搬回顶栏 —— 否则回首页后顶栏搜索框还连着实验室那个已隐藏的池子
  refresh();
}

if (typeof document !== 'undefined') {
  const el = document.getElementById('app');
  if (el) initApp(el);
}

// PWA：仅生产构建注册 Service Worker（离线缓存 + 安卓可安装为独立全屏应用）
if (import.meta.env.PROD && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      /* 注册失败（隐私模式等）不影响使用 */
    });
  });
}
