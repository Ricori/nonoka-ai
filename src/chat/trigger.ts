import type { FormattedMessage } from '@/types/message';
import { stripSpeakerPrefix } from '@/memory/segment';
import groupProfileStorage from './storage/groupProfile';

/** 被 @ 后提升插话概率的时间窗口 */
const RECENT_AT_WINDOW = 100 * 1000;
/** 主动插话概率的衰减周期 */
const DECAY_PERIOD = 25 * 1000;
/** 基础插话概率 */
const BASE_CHANCE = 0.0125;
/** 近期被 @ 时的插话概率 */
const RECENT_AT_CHANCE = 0.12;

/** 预算窗口：窗口内 Σ实际概率 对齐 Σ基础概率，时机分只挪概率不加量 */
const BUDGET_WINDOW = 60 * 60 * 1000;
/** 单条时机分换成的放大倍数上限，免得一条消息独吞整窗预算 */
const MAX_BOOST = 4;
/** 时机分看的上下文条数，与传给模型的上下文长度一致 */
const SCORE_CONTEXT = 20;

/** 时机分权重：按聊天备份里主动插话后 6 条内有没有人接话拟合（控制了基础概率），效果用 test:initiative-gate 回放验证 */
const W_MENTION_SHARE = 8.0;
const W_PLACEHOLDER_ONLY = 0.27;
const W_REPLY_OTHER = -0.16;

const PLACEHOLDER_ONLY_RE = /^(?:\s*(?:\[表情\]|\[图片\]|\[视频\]|\[语音\]|\[CQ:image[^\]]*\]))+\s*$/;
const REPLY_OTHER_RE = /^\[[^\]]*\]回复了(?!我的消息)/;
const SHARE_OR_CQ_RE = /^(?:\[CQ:|分享了(?:文章|音乐|视频|链接|卡片))/;

// 第一梯队：甜品/文学部/算术/东京等强人设锚点；第二梯队：干饭/校园/生病劳累/二次元轻共鸣
const CORE_KEYWORDS_RE = /布丁|奶茶|甜品|甜点|蛋糕|抹茶|焦糖|冰淇淋|冰激凌|甜甜圈|可丽饼|点心|下午茶|便利店|写作|写文|小说|文学部|投稿|稿子|轻小说|数学|算术|(?<!不)算数|口算|心算|算错了|东京|涩谷|秋叶原|新宿/;
const DAILY_KEYWORDS_RE = /可爱|(?<!不)甜|饿了|好饿|吃啥|吃什么|宵夜|拉面|做饭|下厨|外卖|考试|期末|期中|补考|挂科|作业|早八|复习|备考|社团|部活|发烧|(?<!不)感冒|头疼|头痛|肚子疼|胃疼|难过|委屈|好累|累死了|失眠|睡不着|通宵|想哭|看哭|新番|番剧|漫展|谷子|抽卡|歪了|十连/;

/** 仅按正文计算人设关键词附加概率，过滤昵称、引文、分享卡片、长文刷屏和复读 */
function getAdditionalChance(history: FormattedMessage[]): number {
  const last = history.at(-1);
  if (!last || last.role !== 'user') return 0;
  const body = stripSpeakerPrefix(last.message).trim();
  if (!body || body.length > 120 || SHARE_OR_CQ_RE.test(body) || PLACEHOLDER_ONLY_RE.test(body)) return 0;

  // 最近 5 条用户消息里刚说过完全一样的正文，视为复读，不再叠加关键词加成
  const repeated = history.slice(-6, -1)
    .some((m) => m.role === 'user' && stripSpeakerPrefix(m.message).trim() === body);
  if (repeated) return 0;

  let score = 0;
  if (CORE_KEYWORDS_RE.test(body)) score += 0.28;
  if (DAILY_KEYWORDS_RE.test(body)) score += 0.18;
  return Math.min(score, 0.4);
}

/**
 * 插话时机分（logit 增量）。群友正在找 bot 说话时更容易接得上；
 * 只数群友 @/回复 bot，不数 bot 自己的发言——自己插话没人理时接话率反而低于平均
 */
export function scoreMoment(history: FormattedMessage[]): number {
  const recent = history.slice(-SCORE_CONTEXT);
  const last = recent.at(-1);
  if (!last) return 0;
  const mentionShare = recent.filter((m) => m.role === 'user' && m.isMentionMe).length / recent.length;
  return W_MENTION_SHARE * mentionShare
    + (PLACEHOLDER_ONLY_RE.test(stripSpeakerPrefix(last.message)) ? W_PLACEHOLDER_ONLY : 0)
    + (REPLY_OTHER_RE.test(last.message) ? W_REPLY_OTHER : 0);
}

interface WindowEntry {
  time: number;
  baseChance: number;
  boost: number;
}

export interface InitiativeChance {
  /** 关键词与 @ 衰减算出的基础概率，窗口内的总和即插话预算 */
  baseChance: number;
  /** 按时机分重新分配后的实际概率 */
  chance: number;
}

/** 群聊主动插话的触发策略：维护各群的@时间与插话时间，计算触发概率与衰减 */
export class GroupReplyTrigger {
  /** 记录每个群最后被 @ 的时间 */
  private lastAtTime = new Map<number, number>();

  /** 记录每个群最后主动插话的时间 */
  private lastInitiativeTime = new Map<number, number>();

  /** 各群预算窗口内的候选时刻 */
  private windows = new Map<number, WindowEntry[]>();

  /** 各群预算窗口内的实际插话时间 */
  private hits = new Map<number, number[]>();

  /** 记录群内bot被提到的时间（提到后短时间内插话概率提高） */
  noteMention(groupId: number, now = Date.now()) {
    this.lastAtTime.set(groupId, now);
  }

  /** 基础插话概率：只决定预算多少，不决定花在哪条消息上 */
  private getBaseChance(groupId: number, history: FormattedMessage[], now: number): number {
    const lastAt = this.lastAtTime.get(groupId);
    const lastInitiative = this.lastInitiativeTime.get(groupId);

    // 被提到后一段时间内插话概率增大
    const isRecentlyAt = lastAt !== undefined && now - lastAt < RECENT_AT_WINDOW;
    let base = isRecentlyAt ? RECENT_AT_CHANCE : BASE_CHANCE;

    // 主动插话后未再被提到，仅衰减 @ 热度，不吞掉当条消息的关键词加成
    if (isRecentlyAt && lastInitiative !== undefined && lastInitiative > lastAt && now - lastInitiative >= DECAY_PERIOD) {
      const decayPeriods = Math.floor((now - lastInitiative) / DECAY_PERIOD);
      base = Math.max(BASE_CHANCE, base * (0.5 ** decayPeriods));
    }

    const triggerChance = base + getAdditionalChance(history);

    // 分群缩放：各群活跃度与对 bot 的接受度差别很大，用群档案里的系数整体调节
    const { chanceScale } = groupProfileStorage.getProfile(groupId);
    return Math.min(1, triggerChance * chanceScale);
  }

  private prune<T>(list: T[], getTime: (item: T) => number, now: number) {
    const expireBefore = now - BUDGET_WINDOW;
    let i = 0;
    while (i < list.length && getTime(list[i]) < expireBefore) i += 1;
    if (i > 0) list.splice(0, i);
  }

  /** 计算本条消息的插话概率并记入预算窗口（不掷骰） */
  evaluate(groupId: number, history: FormattedMessage[], now = Date.now()): InitiativeChance {
    const baseChance = this.getBaseChance(groupId, history, now);
    const window = this.windows.get(groupId) ?? [];
    const hits = this.hits.get(groupId) ?? [];
    this.windows.set(groupId, window);
    this.hits.set(groupId, hits);
    this.prune(window, (e) => e.time, now);
    this.prune(hits, (t) => t, now);

    const boost = Math.min(MAX_BOOST, Math.exp(scoreMoment(history)));
    window.push({ time: now, baseChance, boost });

    // 归一化：窗口内按基础概率加权的平均放大倍数为 1，期望插话数等于预算
    const expected = window.reduce((sum, e) => sum + e.baseChance, 0);
    if (expected <= 0) return { baseChance, chance: 0 };
    const norm = window.reduce((sum, e) => sum + e.baseChance * e.boost, 0) / expected;
    // 反馈只收紧不放宽：超预算时压低，冷清时段至少留 1 次正常命中余量
    const budget = Math.max(1, expected);
    const rawFeedback = 1 + (budget - hits.length) / budget;
    const feedback = rawFeedback <= 1e-9 ? 0 : Math.min(1, rawFeedback);
    return { baseChance, chance: Math.min(1, (baseChance * boost * feedback) / norm) };
  }

  /** 只选出候选时机；真正发送成功后调用 recordHit 结算预算。 */
  rollInitiative(
    groupId: number,
    history: FormattedMessage[],
    now = Date.now(),
    random = Math.random,
  ): InitiativeChance | null {
    const result = this.evaluate(groupId, history, now);
    if (random() >= result.chance) return null;
    return result;
  }

  /** 记录一次主动插话：开始衰减，并计入预算窗口的实际插话数 */
  recordHit(groupId: number, now = Date.now()) {
    this.lastInitiativeTime.set(groupId, now);
    this.hits.get(groupId)?.push(now);
  }
}
