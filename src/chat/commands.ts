import bot from '@/bot';
import { botConfig } from '@/config';
import { getLlmQuota, type LlmQuotaResponse } from '@/service/llm';
import type { GroupMessageData, PrivateMessageData } from '@/types/event';
import { hasAtUser, transformCQCodes } from '@/utils/msgCode';
import { printLog } from '@/utils/print';

const QUOTA_CMD_RE = /^\/quota(?:\s+(refresh|-r))?$/i;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

export interface ParsedQuotaCommand {
  refresh: boolean;
  explicitTarget: boolean;
}

/** 仅允许 config.json 中配置的 botConfig.adminUserIds 执行管理指令 */
export function isAdminUser(userId: number): boolean {
  const admins = botConfig.adminUserIds;
  return Array.isArray(admins) && admins.includes(userId);
}

/** 解析 `/quota`（支持群内 `@bot /quota` 与可选 `refresh` / `-r` 参数） */
export function parseQuotaCommand(rawMessage: string, selfId?: number): ParsedQuotaCommand | null {
  const explicitTarget = selfId === undefined ? true : hasAtUser(rawMessage, selfId);
  const body = selfId === undefined
    ? rawMessage.trim()
    : transformCQCodes(rawMessage, (cq) => (
      cq.type === 'at' && cq.data.get('qq') === String(selfId) ? '' : null
    )).trim();
  const match = body.match(QUOTA_CMD_RE);
  if (!match) return null;
  return { refresh: Boolean(match[1]), explicitTarget };
}

function formatBeijingTime(ts: number): string {
  const bj = new Date(ts + BEIJING_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(bj.getUTCMonth() + 1)}/${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
}

function formatCountdown(ms: number): string {
  if (ms <= 60_000) return '即将重置';
  const totalMin = Math.floor(ms / 60_000);
  const days = Math.floor(totalMin / (24 * 60));
  const hours = Math.floor((totalMin % (24 * 60)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `约 ${days}d${hours}h 后`;
  if (hours > 0) return mins > 0 ? `约 ${hours}h${mins}m 后` : `约 ${hours}h 后`;
  return `约 ${mins}m 后`;
}

function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

function formatPercent(fraction: number): string {
  const pct = Math.round(fraction * 1000) / 10;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

function formatBucketLabel(id: string): string {
  const lower = id.trim().toLowerCase();
  if (lower === '5h' || lower === '5-hour limit' || lower.endsWith('-5h')) return '5h 额度';
  if (lower === 'weekly' || lower === 'weekly limit' || lower.endsWith('-weekly')) return '周额度';
  return id;
}

/** 格式化服务端返回的上游额度与当日用量摘要 */
export function formatQuotaMessage(data: LlmQuotaResponse, now = Date.now()): string {
  const lines: string[] = [`上游额度情况${data.cached ? '（缓存）' : ''}`];

  if (data.quota.groups.length > 0) {
    for (const group of data.quota.groups) {
      lines.push(`• ${group.description}`);
      for (const bucket of group.buckets) {
        const remain = bucket.remainingFraction === null ? '未知' : formatPercent(bucket.remainingFraction);
        let resetSuffix = '';
        if (bucket.resetTime) {
          const resetTs = Date.parse(bucket.resetTime);
          if (Number.isFinite(resetTs)) {
            resetSuffix = `（重置：${formatBeijingTime(resetTs)}，${formatCountdown(resetTs - now)}）`;
          }
        } else if (bucket.remainingFraction === 1) {
          resetSuffix = '（未开始计时）';
        }
        lines.push(`  - ${formatBucketLabel(bucket.id)}：剩余 ${remain}${resetSuffix}`);
      }
    }
  } else if (data.quota.summaryText) {
    lines.push(data.quota.summaryText);
  } else {
    lines.push('• 未返回具体额度分组信息');
  }

  if (data.quota.credits !== null) {
    lines.push(`• 附加额度余额：${data.quota.credits}`);
  }

  if (data.today) {
    const { today } = data;
    const searchPart = today.searches > 0
      ? `（搜索 ${today.searchTurns} 轮 / ${today.searches} 次）`
      : '';
    const cacheRate = today.input > 0
      ? ` / ${Math.round((today.cached / today.input) * 100)}%`
      : '';
    lines.push(`今日用量（${today.date} JST）：`);
    lines.push(`• 回复 ${today.turns} 轮${searchPart}`);
    lines.push(`• Token：输入 ${formatTokenCount(today.input)}（缓存 ${formatTokenCount(today.cached)}${cacheRate}）｜输出 ${formatTokenCount(today.output)}`);
  }

  if (data.models) {
    lines.push(`当前模型：回复 ${data.models.reply}｜重排 ${data.models.memoryEvidence}`);
  }

  return lines.join('\n');
}

async function runQuotaCommand(refresh: boolean): Promise<{ ok: boolean; reply: string }> {
  const res = await getLlmQuota(refresh);
  if (!res.ok) {
    return { ok: false, reply: `获取上游额度失败：${res.error}` };
  }
  return { ok: true, reply: formatQuotaMessage(res.data) };
}

/** 拦截私聊管理指令；非指令同步返回 null，不改变普通消息路径 */
export function tryHandlePrivateCommand(data: PrivateMessageData): Promise<void> | null {
  const cmd = parseQuotaCommand(data.message);
  if (!cmd) return null;

  return (async () => {
    if (!isAdminUser(data.user_id)) {
      printLog(`[Command] 拒绝非管理员私聊 /quota user=${data.user_id}`);
      await bot.sendPrivateMsg(data.user_id, '仅管理员可使用 /quota');
      return;
    }
    const { ok, reply } = await runQuotaCommand(cmd.refresh);
    printLog(`[Command] private /quota user=${data.user_id} refresh=${cmd.refresh} ok=${ok}`);
    await bot.sendPrivateMsg(data.user_id, reply);
  })();
}

/** 拦截群聊管理指令；非指令同步返回 null，非管理员未 @ 时静默忽略 */
export function tryHandleGroupCommand(data: GroupMessageData): Promise<void> | null {
  const cmd = parseQuotaCommand(data.message, data.self_id);
  if (!cmd) return null;

  return (async () => {
    if (!isAdminUser(data.user_id)) {
      if (cmd.explicitTarget) {
        printLog(`[Command] 拒绝非管理员群聊 /quota group=${data.group_id} user=${data.user_id}`);
        await bot.sendGroupMsg(data.group_id, '仅管理员可使用 /quota', data.user_id);
      }
      return;
    }
    const { ok, reply } = await runQuotaCommand(cmd.refresh);
    printLog(`[Command] group /quota group=${data.group_id} user=${data.user_id} refresh=${cmd.refresh} ok=${ok}`);
    await bot.sendGroupMsg(data.group_id, reply, data.user_id);
  })();
}
