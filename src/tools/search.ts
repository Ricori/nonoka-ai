import { botConfig } from '@/config';
import { printLog } from '@/utils/print';

/** 每群每日联网搜索上限 */
const DEFAULT_DAILY_LIMIT = 20;

/** 供配置面板展示的默认值 */
export const SEARCH_DEFAULTS = {
  enable: true,
  dailyLimit: DEFAULT_DAILY_LIMIT,
} as const;

function getConfig() {
  return botConfig.aiReply.search ?? {};
}

/** 本群是否允许联网搜索；配置省略时默认开启，关闭需显式写 enable: false */
export function isSearchEnabled(groupId: number): boolean {
  const { enable = true, whiteGroupIds } = getConfig();
  if (!enable) return false;
  return !whiteGroupIds?.length || whiteGroupIds.includes(groupId);
}

/** 各群当日搜索计数，仅存内存，重启清零 */
const quota = new Map<number, { date: string, count: number }>();

function today(): string {
  return new Date().toLocaleDateString();
}

function getDailyLimit(): number {
  const { dailyLimit = DEFAULT_DAILY_LIMIT } = getConfig();
  return dailyLimit;
}

export function getSearchUsage(groupId: number): { used: number, limit: number } {
  const limit = getDailyLimit();
  const record = quota.get(groupId);
  const used = record && record.date === today() ? record.count : 0;
  return { used, limit };
}

/** 检查本群当前是否可开启联网搜索（含白名单与日额度判断） */
export function canSearch(groupId: number): boolean {
  if (!isSearchEnabled(groupId)) return false;
  const { used, limit } = getSearchUsage(groupId);
  return used < limit;
}

/** 记录服务端本轮实际执行的内置搜索次数 */
export function noteSearchUsed(groupId: number, delta: number): void {
  if (!Number.isSafeInteger(delta) || delta <= 0) return;
  const date = today();
  const record = quota.get(groupId);
  const count = (record && record.date === date ? record.count : 0) + delta;
  quota.set(groupId, { date, count });
  printLog(`[Search] group=${groupId} +${delta} (${count}/${getDailyLimit()})`);
}
