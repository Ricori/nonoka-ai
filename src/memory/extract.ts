import { extractMemory } from '@/service/llm';
import { botConfig } from '@/config';
import { printError, printLog } from '@/utils/print';
import {
  getMemoryDb, getMeta, setMeta, type MemoryDatabase,
} from './db';
import { enqueueEmbedding } from './embedQueue';
import { splitSpeakerPrefix } from './segment';
import memoryStore from './store';
import type { EvidenceMessage } from './store';
import { usableMemory, groupScopedAutoMemory, visibleInGroup } from './policy';
import { backupDateKey } from './backup';

/**
 * 记忆写入流水线：攒够一批消息就让 LLM 抽取，再与已有条目调和成增删改操作。
 *
 * 取代原来「整体重生成 6 条 trait」的做法——那样每次都要把旧印象重写一遍，
 * 长期事实和短期热点抢同样的格子，挤掉就再也回不来
 *
 * 抽取要花钱，所以触发上有三道闸，缺一不可：
 * 1. 只有「有信息量」的消息才计数。群里一半是 `[表情]`、`哈哈哈`、复读，
 *    它们既抽不出新记忆，又白占触发名额，还要在 prompt 里跟着走一遍
 * 2. 连续几轮什么都没学到就把阈值翻倍。记忆槽满了的老群友再抽多半是空转
 * 3. 同一个人两次抽取之间有冷却，刷屏的人不该一小时抽好几次
 */

/** 每攒够这么多条有信息量的消息触发一次，可被配置覆盖 */
const DEFAULT_THRESHOLD = 6;

/** 同一个人两次抽取的最小间隔分钟数，可被配置覆盖 */
const DEFAULT_COOLDOWN_MIN = 120;

/** 一次最多送多少条给 LLM。退避期间攒过头了也只送最近这些，prompt 不能无限涨 */
const EXTRACT_BATCH = 30;

/** 空转退避最多把阈值翻到几倍（6 -> 24），避免一两次空转后长期静默 */
const MAX_BACKOFF = 4;

/** 对应上面的倍数，2^2 = 4 */
const MAX_BACKOFF_STEPS = 2;

/** 去掉标点表情后至少要剩这么多个字，才算一条有信息量的消息 */
const MIN_INFORMATIVE_CHARS = 5;

/** 过长文本多为复制粘贴段子/转发长文，不作为本人陈述候选 */
const MAX_SELF_CANDIDATE_CHARS = 150;

/** 持久化在 meta 表中的抽取缓冲键，重启后不丢未满阈值的候选消息 */
const EXTRACT_STATE_KEY = 'extract_state_v1';

/** 抽取失败后隔多久重试。不吃满整个冷却，也不能立刻重来把失败的服务打穿 */
const RETRY_DELAY_MS = 5 * 60 * 1000;

/** 超过这么久没说话的人，缓冲区留着也等不到下一批，丢掉省内存 */
const IDLE_DROP_MS = 7 * 24 * 60 * 60 * 1000;

/** 每处理这么多条消息顺手清一次闲置缓冲区 */
const PRUNE_EVERY = 500;

/** 同一句本人陈述有这么多不同的人说过，就当群梗不抽。2 人那档混着「我是女的」这类真话 */
const MEME_MIN_USERS = 3;

/** 群梗索引只看最近这么多天，启动时从 chat_line 回填 */
const MEME_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** 抽出来的条目带相对时间说明是一两天的琐事，存一个多月后还会变成错话 */
const RELATIVE_TIME_RE = /今天|明天|昨天|昨晚|今晚|明早|刚才|刚刚|待会/;

/** formatMessage 把非文字内容换成的占位符，一概不算信息量 */
const PLACEHOLDER_RE = /\[(表情|图片|视频|语音|聊天记录|卡片消息|之前的图片)\]/g;

/**
 * 去掉占位符、链接、标点、emoji 之后还剩几个字。
 *
 * `[表情]`、`?`、`草`、`2333` 这种消息对抽取毫无价值，却和正经发言一样占一个名额，
 * 30 条里塞进去十几条就等于凭空多出三分之一的调用
 */
export function informativeLength(text: string): number {
  return text
    .replace(PLACEHOLDER_RE, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[\s\p{P}\p{S}\p{Extended_Pictographic}]/gu, '')
    .length;
}

/** 群梗比对用的键：去掉空白标点表情，「我不完全会说中文。」和「我不完全会说中文」算同一句 */
function phraseKey(text: string): string {
  return text.replace(/[\s\p{P}\p{S}\p{Extended_Pictographic}]/gu, '');
}

const LEADING_PREFIX = '(?:(?:其实|不过|但是|但|而且|反正|还好|幸好|可惜|之前|以前|最近|现在|目前|平时|一般|通常|本来|原本|等|今年|去年|明年|上周|下周|这周|周末|每天|一直)[，,\\s]*)?';
const EXCLUDE_AFTER_WO = '(?!们|朋友|同学|同事|室友|爸|妈|哥|姐|弟|妹|家人|对象|老婆|老公|女友|男友|听说|听他|听她|听朋友|觉得|以为|猜|记得|想问|真服|服了|草|靠|操|擦|日|麻了|晕|哭死|笑死|死了|去(?=[，,！!。\\s]|这|那|什么|居然|竟然|不是|真|好|太))';
const SELF_SUBJECT = `(?:我${EXCLUDE_AFTER_WO}|本人|我自己)`;
const SELF_POSSESSIVE = '(?:我家|我学校|我公司|我电脑|我手机|我耳机|我账号|我工作|我专业|我本科|我硕士|我博士|我高中|我大学)(?!同学|同事|朋友|室友|老师|老板|领导|学长|学姐|学弟|学妹|负责人|那边)';
const OPTIONAL_ADV = '(?:也|都|还|只|就|才|再|总|常|经常|平时|一般|基本|主要|大概|确实|真的|挺|超|非常|特别|比较|有点|稍微|完全|压根|根本|从来|从不|几乎|全|向来|一直|本来|原来|以前|之前|最近|现在|目前|刚|已经|正在|快|快要|每周|每天|周末|今年|去年|明年|上周|下周|这周|准备|打算|计划|决定|马上|不太|不怎么|还没|没有|没|不){0,2}';
const SELF_PREDICATE = '(?:是|在|有|没有|没|不|很|比较|最|喜欢|讨厌|爱|怕|擅长|习惯|住|读|学|做|从事|工作|上班|上学|毕业|考研|考公|考|申|报|买|养|玩|打|追|吃|喝|用|换|搬|去|来|回|留|待|呆|租|办|订|拿|中|抽|肝|推|粉|厨|练|画|写|拍|弹|唱|组|配|绑|续|欠|要|准备|计划|打算|决定|拿到|考上|通过|最近|今天|昨天|明天|上周|下周|这周|今年|去年|明年|以前|已经|刚|曾经|目前|现在|一直|平时|通常)';

const SELF_CANDIDATE_RE = new RegExp(`^(?:${LEADING_PREFIX}${SELF_SUBJECT}${OPTIONAL_ADV}${SELF_PREDICATE}|${LEADING_PREFIX}${SELF_POSSESSIVE})`);
const SELF_NOISE_RE = /^(?:分享了|http|\[CQ:)|^(?:(?:其实|不过|但是|反正)[，,\s]*)?我(?:也|都|就|还|真)?(?:不知道|不懂|不明白|不怎么了解|不是很懂|没太看懂|刚想说|也没想到|(?:是)?听(?:到|见|说|朋友说|别人说|他们说|他说|她说)|看(?:看|到|见|着|不懂|不清|不出来)|又来了|也是(?:啊|呢|吧|一样|这样)?$)/i;

/** 自动人物档案只接受明确的本人陈述；允许常见副词和前置连接词，排除转述、问句、感叹“我去”和复制粘贴长文。 */
export function isSelfMemoryCandidate(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_SELF_CANDIDATE_CHARS) return false;
  if (/(?:[?？]|吗[！!。.\s]*$)/.test(trimmed) || SELF_NOISE_RE.test(trimmed)) return false;
  return SELF_CANDIDATE_RE.test(trimmed);
}

interface PendingBuffer {
  messages: EvidenceMessage[];
  nickName: string;
  isExtracting: boolean;
  /** 上一条收下的正文，用来挡复读 */
  lastText: string;
  /** 最近一次收到这个人的消息，闲置回收用 */
  lastSeen: number;
  /** 下一次最早可以抽取的时间。成功后推一个冷却，失败后只推一个短重试间隔 */
  nextExtractAt: number;
  /** 连续几轮抽下来一点新东西都没有，用来退避 */
  emptyStreak: number;
  /** 上次抽取以来被过滤掉的消息数，只用来打日志看效果 */
  skipped: number;
}

interface PersistedBuffer {
  messages: EvidenceMessage[];
  nickName: string;
  lastText: string;
  lastSeen: number;
  nextExtractAt: number;
  emptyStreak: number;
}

interface PersistedExtractState {
  tracked: number[];
  buffers: [string, PersistedBuffer][];
}

export class MemoryExtractor {
  /** 已@过bot、需要追踪的用户ID集合 */
  private trackedUsers = new Set<number>();

  private pendingBuffers = new Map<string, PendingBuffer>();

  /** 本人陈述 -> 说过它的人。所有人都记，不只追踪对象，否则认不出群梗 */
  private phraseUsers = new Map<string, { users: Set<number>, lastSeen: number }>();

  private loaded = false;

  /** 距上次清理闲置缓冲区又过了多少条消息 */
  private sincePrune = 0;

  constructor(private readonly dbProvider: () => MemoryDatabase = getMemoryDb) {}

  private db(): MemoryDatabase {
    return this.dbProvider();
  }

  /** 将未触发的候选缓冲与追踪名单落盘，避免进程重启丢掉半批候选消息 */
  private saveState(now = Date.now()) {
    try {
      const buffers: [string, PersistedBuffer][] = [];
      this.pendingBuffers.forEach((b, key) => {
        if (now - b.lastSeen >= IDLE_DROP_MS) return;
        if (b.messages.length === 0 && b.emptyStreak === 0 && b.nextExtractAt <= now) return;
        buffers.push([key, {
          messages: b.messages,
          nickName: b.nickName,
          lastText: b.lastText,
          lastSeen: b.lastSeen,
          nextExtractAt: b.nextExtractAt,
          emptyStreak: b.emptyStreak,
        }]);
      });
      const state: PersistedExtractState = {
        tracked: [...this.trackedUsers],
        buffers,
      };
      setMeta(this.db(), EXTRACT_STATE_KEY, JSON.stringify(state));
    } catch (e) {
      printError(`[MemoryExtract] 保存缓冲状态失败: ${e}`);
    }
  }

  /** 黑名单里的人不再抽取记忆 */
  private isBlocked(userId: number): boolean {
    return botConfig.aiReply.memory?.blackUserIds?.includes(userId) ?? false;
  }

  /** 触发阈值的基准值。每次现读配置，改完不用重启 */
  private baseThreshold(): number {
    const n = botConfig.aiReply.memory?.extractThreshold;
    return typeof n === 'number' && n > 0 ? Math.floor(n) : DEFAULT_THRESHOLD;
  }

  private cooldownMs(): number {
    const n = botConfig.aiReply.memory?.extractCooldownMin;
    return (typeof n === 'number' && n >= 0 ? n : DEFAULT_COOLDOWN_MIN) * 60 * 1000;
  }

  /** 退避后的实际阈值：连续空转 n 轮就翻 2^n 倍 */
  private thresholdFor(buffer: PendingBuffer): number {
    return this.baseThreshold() * Math.min(2 ** buffer.emptyStreak, MAX_BACKOFF);
  }

  /** 冷却期间也在攒，得有个上限，否则一个刷屏的人能把内存吃穿 */
  private maxBuffer(): number {
    return this.baseThreshold() * MAX_BACKOFF + EXTRACT_BATCH;
  }

  /** 已经有记忆的人继续追踪，并恢复上次退出前的候选缓冲。懒加载，避免 import 时就去建库 */
  private ensureTracked() {
    if (this.loaded) return;
    this.loaded = true;
    const now = Date.now();
    try {
      const rows = this.db().prepare(
        "SELECT DISTINCT owner_id FROM memory WHERE scope = 'user'",
      ).all() as { owner_id: number }[];
      rows.forEach((r) => this.trackedUsers.add(r.owner_id));
      printLog(`[MemoryExtract] 已加载 ${this.trackedUsers.size} 个用户记忆`);
    } catch (e) {
      printError(`[MemoryExtract] 加载用户列表失败: ${e}`);
    }
    try {
      const raw = getMeta(this.db(), EXTRACT_STATE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedExtractState>;
        if (Array.isArray(parsed.tracked)) {
          parsed.tracked.forEach((id) => {
            if (Number.isInteger(id) && id > 0) this.trackedUsers.add(id);
          });
        }
        let restored = 0;
        if (Array.isArray(parsed.buffers)) {
          parsed.buffers.forEach(([key, b]) => {
            if (!key || !b || !Array.isArray(b.messages) || now - b.lastSeen >= IDLE_DROP_MS) return;
            this.pendingBuffers.set(key, {
              messages: b.messages.slice(-this.maxBuffer()),
              nickName: String(b.nickName || ''),
              isExtracting: false,
              lastText: String(b.lastText || ''),
              lastSeen: Number(b.lastSeen) || now,
              nextExtractAt: Number(b.nextExtractAt) || 0,
              emptyStreak: Math.min(Math.max(0, Number(b.emptyStreak) || 0), MAX_BACKOFF_STEPS),
              skipped: 0,
            });
            restored += 1;
          });
        }
        if (restored > 0) {
          printLog(`[MemoryExtract] 已恢复 ${restored} 个待抽取缓冲区`);
        }
      }
    } catch (e) {
      printError(`[MemoryExtract] 恢复缓冲状态失败: ${e}`);
    }
    try {
      const since = backupDateKey(new Date(now - MEME_WINDOW_MS));
      const rows = this.db().prepare(
        'SELECT user_id, text FROM chat_line WHERE date_key >= ? AND user_id != 0',
      ).iterate(Number(since)) as Iterable<{ user_id: number, text: string }>;
      for (const r of rows) this.notePhrase(r.user_id, splitSpeakerPrefix(r.text).body.trim(), now);
    } catch (e) {
      printError(`[MemoryExtract] 回填群梗索引失败: ${e}`);
    }
  }

  private notePhrase(userId: number, text: string, now: number) {
    if (!isSelfMemoryCandidate(text)) return;
    const key = phraseKey(text);
    const entry = this.phraseUsers.get(key) ?? { users: new Set<number>(), lastSeen: now };
    entry.users.add(userId);
    entry.lastSeen = now;
    this.phraseUsers.set(key, entry);
  }

  private isMeme(text: string): boolean {
    return (this.phraseUsers.get(phraseKey(text))?.users.size ?? 0) >= MEME_MIN_USERS;
  }

  /** 长期不说话的人把缓冲区丢掉。@过一次就永久追踪，不清理的话只增不减 */
  private prune(now: number) {
    this.sincePrune += 1;
    if (this.sincePrune < PRUNE_EVERY) return;
    this.sincePrune = 0;

    let dropped = 0;
    this.pendingBuffers.forEach((buffer, key) => {
      // 正在抽的不能删：那批消息失败了还要放回这个缓冲区
      if (buffer.isExtracting || now - buffer.lastSeen < IDLE_DROP_MS) return;
      this.pendingBuffers.delete(key);
      dropped += 1;
    });
    if (dropped > 0) {
      this.saveState(now);
      printLog(`[MemoryExtract] 清掉 ${dropped} 个闲置缓冲区，还剩 ${this.pendingBuffers.size} 个`);
    }
    this.phraseUsers.forEach((entry, key) => {
      if (now - entry.lastSeen >= MEME_WINDOW_MS) this.phraseUsers.delete(key);
    });
  }

  /**
   * 处理群消息：
   * - 若该消息 @了bot，将该用户加入追踪
   * - 若已追踪，累积有信息量的消息；达到阈值且过了冷却后异步触发抽取
   */
  onMessage(
    groupId: number,
    userId: number,
    nickName: string,
    message: string,
    isMentionMe: boolean,
    messageId: number,
    observedAt: number,
  ) {
    this.ensureTracked();
    memoryStore.noteNickName(groupId, userId, nickName, this.db());

    // 昵称是单独传给抽取的，`[昵称]说：` 这截前缀 30 条加起来是白烧的 token
    const { body } = splitSpeakerPrefix(message);
    const text = body.trim();
    const now = Date.now();
    this.notePhrase(userId, text, now);

    // 被拉黑的
    if (this.isBlocked(userId)) {
      return;
    }

    let stateDirty = false;
    if (isMentionMe && !this.trackedUsers.has(userId)) {
      this.trackedUsers.add(userId);
      stateDirty = true;
    }
    if (!this.trackedUsers.has(userId)) return;

    this.prune(now);

    const key = groupScopedAutoMemory() ? `${groupId}:${userId}` : String(userId);
    if (!this.pendingBuffers.has(key)) {
      this.pendingBuffers.set(key, {
        messages: [],
        nickName,
        isExtracting: false,
        lastText: '',
        lastSeen: now,
        nextExtractAt: 0,
        emptyStreak: 0,
        skipped: 0,
      });
    }

    const buffer = this.pendingBuffers.get(key)!;
    buffer.nickName = nickName; // 保持最新昵称
    buffer.lastSeen = now;

    // 表情、复读、太短的话直接不收：抽不出东西，却要占一个触发名额。
    // 只看本人说的那句，引文是别人的话，不能拿别人的字数把「？？」放行
    if (informativeLength(text) < MIN_INFORMATIVE_CHARS || text === buffer.lastText
      || !isSelfMemoryCandidate(text) || this.isMeme(text)) {
      buffer.skipped += 1;
      if (stateDirty) this.saveState(now);
      return;
    }
    buffer.lastText = text;

    buffer.messages.push({
      groupId, messageId, observedAt, text,
    });
    const cap = this.maxBuffer();
    if (buffer.messages.length > cap) {
      buffer.messages.splice(0, buffer.messages.length - cap);
    }

    const triggered = this.maybeExtract(userId, key, now);
    if (!triggered) this.saveState(now);
  }

  /** 三道闸都过了才真的发请求 */
  private maybeExtract(userId: number, key: string, now: number): boolean {
    const buffer = this.pendingBuffers.get(key)!;
    if (buffer.isExtracting) return false;
    if (buffer.messages.length < this.thresholdFor(buffer)) return false;
    if (now < buffer.nextExtractAt) return false;

    // 攒下的窗口整块取走，只把最近的一批送去抽取：
    // 会退避到这一步说明这个人的记忆已经饱和，越靠后的消息越值钱，旧的丢掉不心疼
    // 收下时还不是梗的句子，可能后来被别人复读成了梗
    const window = buffer.messages.splice(0, buffer.messages.length).filter((m) => !this.isMeme(m.text));
    if (window.length === 0) {
      this.saveState(now);
      return false;
    }
    const batch = window.slice(-EXTRACT_BATCH);
    buffer.nextExtractAt = now + this.cooldownMs();
    this.saveState(now);
    this.triggerExtract(userId, key, batch, window.length).catch(() => { });
    return true;
  }

  /** 后台异步抽取，不阻塞主流程 */
  private async triggerExtract(
    userId: number,
    key: string,
    messages: EvidenceMessage[],
    windowSize: number,
  ) {
    const buffer = this.pendingBuffers.get(key)!;
    const { nickName, skipped } = buffer;
    buffer.isExtracting = true;
    buffer.skipped = 0;

    try {
      // alias 不送：这批全是本人的发言，从里面抽不出「别人怎么叫他」，
      // 送过去只是让每次 prompt 多背 8 条
      const db = this.db();
      const existing = memoryStore.listUserMemories(userId, db)
        .filter((m) => ['trait', 'episode'].includes(m.kind) && !m.verified && !m.pinned && usableMemory(m) && visibleInGroup(m, messages[0].groupId))
        .map((m) => ({
          id: m.id, kind: m.kind, text: m.text, pinned: m.pinned,
        }));

      printLog(`[MemoryExtract] 开始抽取用户 ${nickName}(${userId}) 的记忆，`
        + `送 ${messages.length} 条${windowSize > messages.length ? `（窗口 ${windowSize} 条）` : ''}`
        + `${skipped > 0 ? `，过滤掉 ${skipped} 条无信息量消息` : ''}`);
      const ops = await extractMemory(nickName, messages.map((m) => m.text), existing);

      // 这批在路上时可能刚被拉黑，结果直接丢掉，不写库也不放回缓冲区
      if (this.isBlocked(userId)) {
        printLog(`[MemoryExtract] 用户 ${nickName}(${userId}) 已在黑名单，丢弃本批抽取结果`);
        return;
      }

      if (ops === null) {
        // 请求失败：把这批消息放回缓冲区头部，等下次一起重试，而不是无声丢弃。
        // 冷却也退回一个短重试间隔——失败不该白吃掉几个小时
        buffer.messages.unshift(...messages);
        const cap = this.maxBuffer();
        if (buffer.messages.length > cap) {
          buffer.messages.splice(0, buffer.messages.length - cap);
        }
        buffer.nextExtractAt = Math.min(buffer.nextExtractAt, Date.now() + RETRY_DELAY_MS);
        printError(`[MemoryExtract] 抽取用户 ${nickName}(${userId}) 失败，消息已放回缓冲区等待重试`);
        return;
      }

      // 单群批次记录来源群；跨群混合批次不随意归到最后一个群，记为跨群来源。
      const sourceGroups = new Set(messages.map((m) => m.groupId));
      const sourceGroupId = sourceGroups.size === 1 ? messages[0].groupId : null;
      const foreignNames = db.prepare(
        'SELECT DISTINCT nick FROM group_user_profile WHERE user_id != ? AND nick != ?',
      ).all(userId, nickName) as { nick: string }[];
      const safeOps = ops.filter((op) => {
        if (op.op === 'DELETE') return true;
        if ((op.confidence ?? 0.6) < 0.7 || !op.text || RELATIVE_TIME_RE.test(op.text)) return false;
        // 其他群友被写成句子主语时，不把整条事实归给当前用户。
        return !/^(?:他|她|对方|某人|群友)/.test(op.text)
          && !foreignNames.some(({ nick }) => nick.length >= 2 && op.text!.startsWith(nick));
      });
      const result = memoryStore.applyOps(userId, sourceGroupId, safeOps, db);

      // 只是把已知的事又说了一遍不算学到东西，这种轮次照样该退避
      const learned = result.added.length + result.updated.length + result.deleted.length;
      buffer.emptyStreak = learned > 0 ? 0 : Math.min(buffer.emptyStreak + 1, MAX_BACKOFF_STEPS);
      if (learned === 0) {
        printLog(`[MemoryExtract] ${nickName}(${userId}) 本轮没有新记忆`
          + `${result.reaffirmed > 0 ? `（${result.reaffirmed} 条被再次印证）` : ''}`
          + `，阈值升到 ${this.thresholdFor(buffer)}`);
        return;
      }

      const evicted = memoryStore.evict(userId, db);

      // 淘汰掉的不用再算向量
      const doomed = new Set(evicted);
      const changed = [...new Set([...result.added, ...result.updated])].filter((id) => !doomed.has(id));
      const evidenceBatch = memoryStore.attachEvidence(changed, userId, messages, db);
      if (this.dbProvider === getMemoryDb) enqueueEmbedding(changed);

      printLog(`[MemoryExtract] ${nickName}(${userId}) 记忆更新：`
        + `新增 ${result.added.length}、更新 ${result.updated.length}、删除 ${result.deleted.length}`
        + `${result.reaffirmed > 0 ? `、再次印证 ${result.reaffirmed}` : ''}`
        + `${result.blocked > 0 ? `、挡下 ${result.blocked} 次对钉住条目的改动` : ''}`
        + `${evicted.length > 0 ? `、淘汰 ${evicted.length}` : ''}`
        + `${evidenceBatch === null ? '' : `、证据批次 ${evidenceBatch}`}`);
    } catch (e) {
      printError(`[MemoryExtract] 抽取用户 ${userId} 失败: ${e}`);
    } finally {
      buffer.isExtracting = false;
      this.saveState();
    }
  }
}

export default new MemoryExtractor();
