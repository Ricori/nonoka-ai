import { botConfig } from '@/config';
import { getMemoryDb, type MemoryDatabase } from '@/memory/db';
import type { ToolDef } from '@/service/llm';
import { printLog } from '@/utils/print';

export type ReminderStatus = 'pending' | 'sent' | 'skipped' | 'cancelled' | 'expired';

export interface ReminderRecord {
  id: number;
  groupId: number;
  userId: number;
  nick: string;
  task: string;
  contextNote: string;
  fallback: string;
  triggerAt: number;
  status: ReminderStatus;
  createdAt: number;
  finishedAt: number | null;
}

export interface ReminderRequester {
  userId: number;
  nick: string;
}

export interface ReminderToolContext {
  requesters: ReminderRequester[];
  now?: number;
  store?: ReminderStore;
}

/** 单群待触发默认上限 */
const DEFAULT_MAX_PENDING_PER_GROUP = 10;

/** 单人单群待触发默认上限 */
const DEFAULT_MAX_PENDING_PER_USER = 3;

/** 单次最长提前天数 */
const DEFAULT_MAX_SPAN_DAYS = 7;

/** 过期补发宽限期（10 分钟）：超过说明停机过久，标为 expired 不再打扰 */
export const REMINDER_EXPIRE_GRACE_MS = 10 * 60 * 1000;

/** 供配置面板展示的默认值 */
export const REMINDER_DEFAULTS = {
  enable: true,
  maxPendingPerGroup: DEFAULT_MAX_PENDING_PER_GROUP,
  maxPendingPerUser: DEFAULT_MAX_PENDING_PER_USER,
  maxSpanDays: DEFAULT_MAX_SPAN_DAYS,
} as const;

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_DELAY_MS = 45 * 1000;
const SAME_MINUTE_GAP_MS = 60 * 1000;
const MAX_TASK_LEN = 80;
const MAX_NOTE_LEN = 120;
const MAX_FALLBACK_LEN = 60;
const MAX_FALLBACK_PARTS = 2;

interface ReminderRow {
  id: number;
  group_id: number;
  user_id: number;
  nick: string;
  task: string;
  context_note: string;
  fallback: string;
  trigger_at: number;
  status: ReminderStatus;
  created_at: number;
  finished_at: number | null;
}

function toRecord(row: ReminderRow): ReminderRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    userId: row.user_id,
    nick: row.nick,
    task: row.task,
    contextNote: row.context_note,
    fallback: row.fallback,
    triggerAt: row.trigger_at,
    status: row.status,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

/** 提醒持久化存储，默认走 nonoka.db，测试可注入临时库 */
export class ReminderStore {
  constructor(private readonly resolveDb: () => MemoryDatabase = getMemoryDb) {}

  private db() {
    return this.resolveDb();
  }

  create(input: {
    groupId: number;
    userId: number;
    nick: string;
    task: string;
    contextNote: string;
    fallback: string;
    triggerAt: number;
    createdAt: number;
  }): ReminderRecord {
    const info = this.db().prepare(`
      INSERT INTO reminder (group_id, user_id, nick, task, context_note, fallback, trigger_at, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      input.groupId,
      input.userId,
      input.nick,
      input.task,
      input.contextNote,
      input.fallback,
      input.triggerAt,
      input.createdAt,
    );
    return {
      id: Number(info.lastInsertRowid),
      groupId: input.groupId,
      userId: input.userId,
      nick: input.nick,
      task: input.task,
      contextNote: input.contextNote,
      fallback: input.fallback,
      triggerAt: input.triggerAt,
      status: 'pending',
      createdAt: input.createdAt,
      finishedAt: null,
    };
  }

  get(id: number): ReminderRecord | null {
    const row = this.db().prepare('SELECT * FROM reminder WHERE id = ?').get(id) as ReminderRow | undefined;
    return row ? toRecord(row) : null;
  }

  listPending(groupId: number, userId?: number): ReminderRecord[] {
    const rows = userId === undefined
      ? this.db().prepare(
        "SELECT * FROM reminder WHERE group_id = ? AND status = 'pending' ORDER BY trigger_at ASC, id ASC",
      ).all(groupId) as ReminderRow[]
      : this.db().prepare(
        "SELECT * FROM reminder WHERE group_id = ? AND user_id = ? AND status = 'pending' ORDER BY trigger_at ASC, id ASC",
      ).all(groupId, userId) as ReminderRow[];
    return rows.map(toRecord);
  }

  listPendingForUsers(groupId: number, userIds: number[]): ReminderRecord[] {
    if (!userIds.length) return [];
    const unique = [...new Set(userIds)];
    const placeholders = unique.map(() => '?').join(', ');
    const rows = this.db().prepare(
      `SELECT * FROM reminder WHERE group_id = ? AND status = 'pending' AND user_id IN (${placeholders}) ORDER BY trigger_at ASC, id ASC`,
    ).all(groupId, ...unique) as ReminderRow[];
    return rows.map(toRecord);
  }

  countPending(groupId: number, userId?: number): number {
    const row = userId === undefined
      ? this.db().prepare("SELECT COUNT(*) AS cnt FROM reminder WHERE group_id = ? AND status = 'pending'").get(groupId) as { cnt: number }
      : this.db().prepare("SELECT COUNT(*) AS cnt FROM reminder WHERE group_id = ? AND user_id = ? AND status = 'pending'").get(groupId, userId) as { cnt: number };
    return row.cnt;
  }

  countAllPending(): number {
    const row = this.db().prepare("SELECT COUNT(*) AS cnt FROM reminder WHERE status = 'pending'").get() as { cnt: number };
    return row.cnt;
  }

  listDue(now: number, limit = 20): ReminderRecord[] {
    const rows = this.db().prepare(
      "SELECT * FROM reminder WHERE status = 'pending' AND trigger_at <= ? ORDER BY trigger_at ASC, id ASC LIMIT ?",
    ).all(now, limit) as ReminderRow[];
    return rows.map(toRecord);
  }

  /** 供管理面板查询：pending 按到期时间升序，历史按创建/完成倒序 */
  listForPanel(options: { status?: 'pending' | 'all'; groupId?: number; limit?: number } = {}): ReminderRecord[] {
    const { status = 'pending', groupId, limit = 100 } = options;
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (status === 'pending') clauses.push("status = 'pending'");
    if (groupId !== undefined) {
      clauses.push('group_id = ?');
      params.push(groupId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const order = status === 'pending'
      ? 'ORDER BY trigger_at ASC, id ASC'
      : "ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC, trigger_at DESC, id DESC";
    params.push(limit);
    const rows = this.db().prepare(`SELECT * FROM reminder ${where} ${order} LIMIT ?`).all(...params) as ReminderRow[];
    return rows.map(toRecord);
  }

  cancel(id: number, scope?: { groupId: number; userId: number }, at = Date.now()): ReminderRecord | null {
    const existing = this.get(id);
    if (!existing || existing.status !== 'pending') return null;
    if (scope && (existing.groupId !== scope.groupId || existing.userId !== scope.userId)) return null;
    const info = this.db().prepare(
      "UPDATE reminder SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'pending'",
    ).run(at, id);
    if (info.changes === 0) return null;
    return { ...existing, status: 'cancelled', finishedAt: at };
  }

  finish(id: number, status: 'sent' | 'skipped' | 'expired', at = Date.now()): boolean {
    const info = this.db().prepare(
      "UPDATE reminder SET status = ?, finished_at = ? WHERE id = ? AND status = 'pending'",
    ).run(status, at, id);
    return info.changes > 0;
  }
}

export const reminderStore = new ReminderStore();

function getConfig() {
  return botConfig.aiReply.reminder ?? {};
}

function getLimits() {
  const cfg = getConfig();
  return {
    maxPendingPerGroup: cfg.maxPendingPerGroup ?? DEFAULT_MAX_PENDING_PER_GROUP,
    maxPendingPerUser: cfg.maxPendingPerUser ?? DEFAULT_MAX_PENDING_PER_USER,
    maxSpanDays: cfg.maxSpanDays ?? DEFAULT_MAX_SPAN_DAYS,
  };
}

/** 本群是否开启定时提醒；配置省略时默认开启 */
export function isReminderEnabled(groupId: number): boolean {
  const { enable = true, whiteGroupIds } = getConfig();
  if (!enable) return false;
  return !whiteGroupIds?.length || whiteGroupIds.includes(groupId);
}

/** 格式化为北京时间 YYYY-MM-DD HH:mm */
export function formatBeijingTime(ms: number): string {
  const d = new Date(ms + BEIJING_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** 格式化为北京时间 MM-DD HH:mm */
export function formatBeijingShort(ms: number): string {
  return formatBeijingTime(ms).slice(5);
}

/** 人可读的相对时长（用于回显给模型确认） */
export function formatRelativeDuration(deltaMs: number): string {
  const totalMin = Math.max(1, Math.round(deltaMs / 60_000));
  const days = Math.floor(totalMin / (24 * 60));
  const hours = Math.floor((totalMin % (24 * 60)) / 60);
  const mins = totalMin % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  if (mins > 0 || !parts.length) parts.push(`${mins} 分钟`);
  return `${parts.join(' ')}后`;
}

/** 按给定偏移组装毫秒时间戳，并校验日期分量未被自动进位 */
function buildUtcFromParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  offsetMin: number,
): number | null {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    return null;
  }
  return check.getTime() - offsetMin * 60_000;
}

function parseTimezoneOffsetMin(raw?: string): number | null {
  if (!raw) return 8 * 60; // 默认北京时间 UTC+8
  if (raw === 'Z' || raw === 'z') return 0;
  const m = raw.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  if (hh > 14 || mm > 59) return null;
  return sign * (hh * 60 + mm);
}

/**
 * 解析触发时间：
 * - 优先 delay_minutes（无时区歧义）
 * - 否则解析 at（缺省按北京时间 UTC+8；支持 YYYY-MM-DD HH:mm / MM-DD HH:mm / HH:mm 与显式时区偏移）
 */
export function parseTriggerAt(
  rawDelay: unknown,
  rawAt: unknown,
  now = Date.now(),
  maxSpanDays = DEFAULT_MAX_SPAN_DAYS,
): { triggerAt: number } | { error: string } {
  const maxSpanMs = maxSpanDays * DAY_MS;

  if (rawDelay !== undefined && rawDelay !== null && rawDelay !== '') {
    const mins = Number(rawDelay);
    if (!Number.isFinite(mins) || mins <= 0) {
      return { error: 'delay_minutes 必须是大于 0 的数字。' };
    }
    if (mins < 1) {
      return { error: '提醒时间太短了，至少需要提前 1 分钟。' };
    }
    const deltaMs = Math.round(mins * 60_000);
    if (deltaMs > maxSpanMs) {
      return { error: `太久了记不住，最多只能设 ${maxSpanDays} 天以内的单次提醒。` };
    }
    return { triggerAt: now + deltaMs };
  }

  if (typeof rawAt !== 'string' || !rawAt.trim()) {
    return { error: '请提供 delay_minutes（多少分钟后）或 at（具体时间）。' };
  }

  const normalized = rawAt.trim().replace(/：/g, ':').replace(/\//g, '-');
  const bjNow = new Date(now + BEIJING_OFFSET_MS);
  const bjYear = bjNow.getUTCFullYear();
  const bjMonth = bjNow.getUTCMonth() + 1;
  const bjDay = bjNow.getUTCDate();

  let triggerAt: number | null = null;

  // 1. YYYY-MM-DD HH:mm(:ss)?(Z|[+-]HH:?MM)?
  const full = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(Z|z|[+-]\d{2}:?\d{2})?$/);
  if (full) {
    const offset = parseTimezoneOffsetMin(full[7]);
    if (offset !== null) {
      triggerAt = buildUtcFromParts(
        Number(full[1]),
        Number(full[2]),
        Number(full[3]),
        Number(full[4]),
        Number(full[5]),
        Number(full[6] ?? 0),
        offset,
      );
    }
  }

  // 2. MM-DD HH:mm(:ss)?(Z|[+-]HH:?MM)?
  if (triggerAt === null) {
    const md = normalized.match(/^(\d{1,2})-(\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(Z|z|[+-]\d{2}:?\d{2})?$/);
    if (md) {
      const offset = parseTimezoneOffsetMin(md[6]);
      if (offset !== null) {
        let candidate = buildUtcFromParts(
          bjYear,
          Number(md[1]),
          Number(md[2]),
          Number(md[3]),
          Number(md[4]),
          Number(md[5] ?? 0),
          offset,
        );
        // 12 月底定 1 月初：跨年自动顺延到下一年
        if (candidate !== null && candidate < now - 30 * DAY_MS) {
          candidate = buildUtcFromParts(
            bjYear + 1,
            Number(md[1]),
            Number(md[2]),
            Number(md[3]),
            Number(md[4]),
            Number(md[5] ?? 0),
            offset,
          );
        }
        triggerAt = candidate;
      }
    }
  }

  // 3. HH:mm(:ss)?(Z|[+-]HH:?MM)?
  if (triggerAt === null) {
    const hm = normalized.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(Z|z|[+-]\d{2}:?\d{2})?$/);
    if (hm) {
      const offset = parseTimezoneOffsetMin(hm[4]);
      if (offset !== null) {
        let candidate = buildUtcFromParts(
          bjYear,
          bjMonth,
          bjDay,
          Number(hm[1]),
          Number(hm[2]),
          Number(hm[3] ?? 0),
          offset,
        );
        if (candidate !== null && candidate <= now) {
          candidate += DAY_MS;
        }
        triggerAt = candidate;
      }
    }
  }

  if (triggerAt === null) {
    return { error: '无法解析时间格式，请用 delay_minutes 或「YYYY-MM-DD HH:mm」（如 2026-12-16 21:00）。' };
  }

  const deltaMs = triggerAt - now;
  if (deltaMs <= 0) {
    return { error: '这个时间已经过去了，请确认是不是设错了日期或时区。' };
  }
  if (deltaMs < MIN_DELAY_MS) {
    return { error: '提醒时间太短了，至少需要提前 1 分钟。' };
  }
  if (deltaMs > maxSpanMs) {
    return { error: `太久了记不住，最多只能设 ${maxSpanDays} 天以内的单次提醒。` };
  }

  return { triggerAt };
}

function hasUnsafeCode(text: string): boolean {
  return /\[CQ:|https?:\/\//i.test(text);
}

function cleanSingleLine(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s*\r?\n\s*/g, ' ').trim().slice(0, maxLen);
}

/** 校验兜底台词：长度 ≤ 60、最多 2 段正文、不含 CQ 码和链接 */
export function readFallback(raw: unknown, task: string): string {
  const defaultFallback = `时间到啦 || 之前让乃乃香提醒的「${task.slice(0, 24)}」`;
  if (typeof raw !== 'string') return defaultFallback;
  const parts = raw
    .trim()
    .replace(/\s*\r?\n\s*/g, ' || ')
    .split('||')
    .map((p) => p.trim())
    .filter(Boolean);
  const textParts = parts.filter((p) => /[\p{L}\p{N}]/u.test(p.replace(/\[[^\]]*\]/g, '')));
  if (!textParts.length || textParts.length > MAX_FALLBACK_PARTS || parts.length > MAX_FALLBACK_PARTS + 1) {
    return defaultFallback;
  }
  const text = parts.join(' || ');
  if (text.length > MAX_FALLBACK_LEN || hasUnsafeCode(text)) return defaultFallback;
  return text;
}

export const REMINDER_TOOL: ToolDef = {
  name: 'reminder',
  description: '管理本群的单次定时提醒或定时查询任务（仅支持单次、1 分钟～7 天，不支持循环/每天打卡）。'
    + '群友明确托你过一会儿或某个时间叫他、提醒他、或到点帮查一件事再通知他时使用。'
    + '支持 action=set（新建）、list（查看对方当前待触发提醒）、cancel（取消提醒；改时间时先 cancel 再 set）。'
    + '到点时系统会自动唤醒你结合当时的群聊记录（必要时可联网查最新情况）来回复并 @ 对方，现在不要提前执行提醒内容。'
    + '注意时区：系统【当前时间】是东京时间（比北京时间快 1 小时），群友说具体钟点且未注明时区时默认按北京时间（+08:00）理解；相对时间优先填 delay_minutes。',
  input_schema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['set', 'list', 'cancel'],
        description: '操作类型：set 新建提醒，list 查看提问者在本群的待触发提醒，cancel 取消指定提醒。',
      },
      delay_minutes: {
        type: 'number',
        description: 'action=set 时可选：多少分钟后触发（如「20分钟后」填 20）。相对时间优先用此字段，无时区歧义。',
      },
      at: {
        type: 'string',
        description: 'action=set 时可选：绝对触发时间，推荐「YYYY-MM-DD HH:mm」或「HH:mm」。未带时区后缀时按北京时间（+08:00）解析；若群友明确说日本时间请附 +09:00。',
      },
      task: {
        type: 'string',
        description: 'action=set 时必填：到点要提醒或要查的事，简短明确（80 字内），如「叫前辈去抢演唱会票」「查一下某游戏维护完了没并通知前辈」。',
      },
      context_note: {
        type: 'string',
        description: 'action=set 时可选：当时的简短背景备注（120 字内），方便几小时或几天后唤醒时还记得前因后果。',
      },
      fallback: {
        type: 'string',
        description: 'action=set 时可选：到点服务异常时的兜底台词（乃乃香口吻，60 字内，可用 || 分两条，不要自己写 @）。',
      },
      id: {
        type: 'number',
        description: 'action=cancel 时要取消的提醒 ID；对方本群仅有一条待触发提醒时可省略。',
      },
      for_user: {
        type: 'string',
        description: '仅在多人同时向你提问时选填：目标提问者的群昵称，用于区分是谁托付的提醒。',
      },
    },
    required: ['action'],
  },
};

export function isReminderTool(name: string): boolean {
  return name === REMINDER_TOOL.name;
}

/** 提醒对象只从本轮提问者中选，严禁替任意第三人设定或取消 */
function pickRequester(requesters: ReminderRequester[], rawForUser: unknown): ReminderRequester | null {
  if (!requesters.length) return null;
  if (requesters.length === 1) return requesters[0];
  if (typeof rawForUser === 'string' && rawForUser.trim()) {
    const query = rawForUser.trim().toLowerCase();
    const exact = requesters.find((r) => r.nick.toLowerCase() === query);
    if (exact) return exact;
    const partial = requesters.find(
      (r) => r.nick.toLowerCase().includes(query) || query.includes(r.nick.toLowerCase()),
    );
    if (partial) return partial;
  }
  return requesters[requesters.length - 1];
}

/** 本轮提问者在本群有待触发提醒时，生成轻量摘要供改时间/取消使用 */
export function getReminderNotice(
  groupId: number,
  userIds: number[],
  store: ReminderStore = reminderStore,
): string | null {
  if (!isReminderEnabled(groupId) || !userIds.length) return null;
  const rows = store.listPendingForUsers(groupId, userIds);
  if (!rows.length) return null;
  const items = rows.slice(0, 6).map(
    (r) => `#${r.id} [${r.nick}] 北京时间 ${formatBeijingShort(r.triggerAt)}「${r.task}」`,
  );
  return `本轮提问者在本群已有待触发提醒：${items.join('；')}。若对方想取消或改时间可直接按 id 操作。`;
}

export async function runReminderTool(
  groupId: number,
  rawInput: unknown,
  ctx: ReminderToolContext,
): Promise<string> {
  const store = ctx.store ?? reminderStore;
  const now = ctx.now ?? Date.now();

  if (!isReminderEnabled(groupId)) {
    printLog(`[ReminderTool] group=${groupId} -> 本群未开启定时提醒`);
    return '本群目前没有开启定时提醒功能，自然婉拒对方即可。';
  }

  const requester = pickRequester(ctx.requesters, (rawInput as Record<string, unknown>)?.for_user);
  if (!requester) {
    printLog(`[ReminderTool] group=${groupId} -> 缺少提问者身份`);
    return '没有定位到要提醒哪位群友，请让对方直接 @ 你说一声。';
  }

  const input = (rawInput ?? {}) as Record<string, unknown>;
  const action = typeof input.action === 'string' ? input.action.trim() : '';

  if (action === 'list') {
    const list = store.listPending(groupId, requester.userId);
    if (!list.length) {
      return `[${requester.nick}] 目前在本群没有待触发的提醒。`;
    }
    const lines = list.map((r) => `#${r.id} 北京时间 ${formatBeijingTime(r.triggerAt)}（${formatRelativeDuration(r.triggerAt - now)}）：${r.task}`);
    return `[${requester.nick}] 在本群的待触发提醒（共 ${list.length} 条）：\n${lines.join('\n')}`;
  }

  if (action === 'cancel') {
    const rawId = input.id;
    let targetId = typeof rawId === 'number' && Number.isInteger(rawId) && rawId > 0 ? rawId : null;
    if (!targetId && typeof rawId === 'string' && /^\d+$/.test(rawId.trim())) {
      targetId = Number(rawId.trim());
    }

    if (!targetId) {
      const mine = store.listPending(groupId, requester.userId);
      if (mine.length === 0) {
        return `[${requester.nick}] 在本群没有可取消的待触发提醒。`;
      }
      if (mine.length > 1) {
        const lines = mine.map((r) => `#${r.id} 北京时间 ${formatBeijingShort(r.triggerAt)}「${r.task}」`).join('；');
        return `[${requester.nick}] 有多条待触发提醒，需要确认取消哪一条：${lines}`;
      }
      targetId = mine[0].id;
    }

    const cancelled = store.cancel(targetId, { groupId, userId: requester.userId }, now);
    if (!cancelled) {
      return `没有找到 [${requester.nick}] 可取消的提醒 #${targetId}（可能已触发、已取消，或不是本人的提醒）。`;
    }
    printLog(`[ReminderTool] cancel #${cancelled.id} group=${groupId} user=${requester.userId} task=${cancelled.task}`);
    return `已取消提醒 #${cancelled.id}（原定北京时间 ${formatBeijingShort(cancelled.triggerAt)}「${cancelled.task}」）。`;
  }

  if (action !== 'set') {
    return 'action 必须是 set、list 或 cancel 之一。';
  }

  const task = cleanSingleLine(input.task, MAX_TASK_LEN);
  if (!task) return '缺少 task 参数，请写明到点要提醒或查什么事。';
  if (hasUnsafeCode(task)) return '提醒内容不能包含 CQ 码或链接。';

  const contextNote = cleanSingleLine(input.context_note, MAX_NOTE_LEN);
  if (contextNote && hasUnsafeCode(contextNote)) return '背景备注不能包含 CQ 码或链接。';

  const { maxPendingPerGroup, maxPendingPerUser, maxSpanDays } = getLimits();
  const parsed = parseTriggerAt(input.delay_minutes, input.at, now, maxSpanDays);
  if ('error' in parsed) {
    printLog(`[ReminderTool] set rejected (${groupId}/${requester.userId}): ${parsed.error}`);
    return parsed.error;
  }

  const groupPending = store.countPending(groupId);
  if (groupPending >= maxPendingPerGroup) {
    printLog(`[ReminderTool] set rejected (${groupId}): group limit ${groupPending}/${maxPendingPerGroup}`);
    return `本群待触发提醒已满（上限 ${maxPendingPerGroup} 条），暂时记不下新的了，先婉拒对方。`;
  }

  const userPending = store.listPending(groupId, requester.userId);
  if (userPending.length >= maxPendingPerUser) {
    printLog(`[ReminderTool] set rejected (${groupId}/${requester.userId}): user limit ${userPending.length}/${maxPendingPerUser}`);
    return `[${requester.nick}] 在本群的待触发提醒已达上限（${maxPendingPerUser} 条），可以先取消旧的再设新的。`;
  }

  if (userPending.some((r) => Math.abs(r.triggerAt - parsed.triggerAt) < SAME_MINUTE_GAP_MS)) {
    return `[${requester.nick}] 在这个时间点附近已经有一条提醒了，不要把多条提醒扎堆定在同一分钟。`;
  }

  const fallback = readFallback(input.fallback, task);
  const created = store.create({
    groupId,
    userId: requester.userId,
    nick: requester.nick,
    task,
    contextNote,
    fallback,
    triggerAt: parsed.triggerAt,
    createdAt: now,
  });

  const bjText = formatBeijingTime(created.triggerAt);
  const relText = formatRelativeDuration(created.triggerAt - now);
  printLog(`[ReminderTool] set #${created.id} group=${groupId} user=${requester.userId}(${requester.nick}) at=${bjText} task=${created.task}`);

  return `已记下提醒 #${created.id}：将在北京时间 ${bjText}（约 ${relText}）提醒 [${requester.nick}]「${created.task}」。`
    + '到点时系统会自动唤醒你结合当时的群聊记录回复并 @ 对方（需要查信息届时也可联网查）。'
    + '现在自然答应下来并随口确认一下时间即可，不要提前执行提醒内容。';
}
