import http from 'http';
import bot from '@/bot';
import { botConfig, updateBotConfig } from '@/config';
import messageStorage from '@/chat/storage/message';
import { IMAGE_GEN_DEFAULTS } from '@/tools/imageGen';
import { REMINDER_DEFAULTS } from '@/tools/reminder';
import { SEARCH_DEFAULTS } from '@/tools/search';
import { printLog } from '@/utils/print';
import { readJsonBody, sendJson } from '../http';

const MEMORY_DEFAULTS = {
  groupScopedAutoMemory: false,
  toolRounds: { mention: 2, initiative: 1 },
  extractThreshold: 6,
  extractCooldownMin: 120,
} as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function parseIdList(v: unknown): number[] | null {
  if (!Array.isArray(v)) return null;
  const nums = v.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n <= 0)) return null;
  return [...new Set(nums)];
}

function parseIntInRange(v: unknown, min: number, max?: number): number | null {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) return null;
  if (max !== undefined && n > max) return null;
  return n;
}

function parseImageGen(raw: unknown) {
  if (!isPlainObject(raw)) return { error: 'imageGen 配置格式无效' };
  if (typeof raw.enable !== 'boolean') return { error: '画图开关必须为布尔值' };
  const whiteGroupIds = parseIdList(raw.whiteGroupIds ?? []);
  if (!whiteGroupIds) return { error: '画图白名单群号必须为正整数数组' };
  const dailyLimit = parseIntInRange(raw.dailyLimit, 1);
  if (dailyLimit === null) return { error: '每群每日出图上限必须为正整数' };
  const cooldownSec = parseIntInRange(raw.cooldownSec, 0);
  if (cooldownSec === null) return { error: '出图冷却秒数必须为非负整数' };
  const size = typeof raw.size === 'string' ? raw.size.trim() : '';
  if (!/^\d+x\d+$/.test(size)) return { error: '出图尺寸格式应为 宽x高（如 1024x1024）' };
  return {
    value: {
      enable: raw.enable,
      whiteGroupIds,
      dailyLimit,
      cooldownSec,
      size,
    },
  };
}

function parseSearch(raw: unknown) {
  if (!isPlainObject(raw)) return { error: 'search 配置格式无效' };
  if (typeof raw.enable !== 'boolean') return { error: '搜索开关必须为布尔值' };
  const whiteGroupIds = parseIdList(raw.whiteGroupIds ?? []);
  if (!whiteGroupIds) return { error: '搜索白名单群号必须为正整数数组' };
  const dailyLimit = parseIntInRange(raw.dailyLimit, 1);
  if (dailyLimit === null) return { error: '每群每日搜索上限必须为正整数' };
  return {
    value: {
      enable: raw.enable,
      whiteGroupIds,
      dailyLimit,
    },
  };
}

function parseReminder(raw: unknown) {
  if (!isPlainObject(raw)) return { error: 'reminder 配置格式无效' };
  if (typeof raw.enable !== 'boolean') return { error: '定时提醒开关必须为布尔值' };
  const whiteGroupIds = parseIdList(raw.whiteGroupIds ?? []);
  if (!whiteGroupIds) return { error: '定时提醒白名单群号必须为正整数数组' };
  const maxPendingPerGroup = parseIntInRange(raw.maxPendingPerGroup, 1, 100);
  if (maxPendingPerGroup === null) return { error: '单群待触发上限必须为 1~100 的整数' };
  const maxPendingPerUser = parseIntInRange(raw.maxPendingPerUser, 1, 20);
  if (maxPendingPerUser === null) return { error: '单人单群上限必须为 1~20 的整数' };
  const maxSpanDays = parseIntInRange(raw.maxSpanDays, 1, 30);
  if (maxSpanDays === null) return { error: '最长提前天数必须为 1~30 的整数' };
  return {
    value: {
      enable: raw.enable,
      whiteGroupIds,
      maxPendingPerGroup,
      maxPendingPerUser,
      maxSpanDays,
    },
  };
}

function parseMemory(raw: unknown) {
  if (!isPlainObject(raw)) return { error: 'memory 配置格式无效' };
  if (typeof raw.groupScopedAutoMemory !== 'boolean') {
    return { error: '自动记忆按群隔离开关必须为布尔值' };
  }
  const rounds = isPlainObject(raw.toolRounds) ? raw.toolRounds : null;
  const mention = rounds ? parseIntInRange(rounds.mention, 0, 10) : null;
  const initiative = rounds ? parseIntInRange(rounds.initiative, 0, 10) : null;
  if (mention === null || initiative === null) {
    return { error: '工具调用轮次必须为 0~10 的整数' };
  }
  const extractThreshold = parseIntInRange(raw.extractThreshold, 1);
  if (extractThreshold === null) return { error: '记忆抽取消息阈值必须为正整数' };
  const extractCooldownMin = parseIntInRange(raw.extractCooldownMin, 0);
  if (extractCooldownMin === null) return { error: '记忆抽取冷却分钟数必须为非负整数' };
  const blackUserIds = raw.blackUserIds === undefined ? undefined : parseIdList(raw.blackUserIds);
  if (raw.blackUserIds !== undefined && !blackUserIds) {
    return { error: '记忆黑名单 QQ 号必须为正整数数组' };
  }
  return {
    value: {
      groupScopedAutoMemory: raw.groupScopedAutoMemory,
      toolRounds: { mention, initiative },
      extractThreshold,
      extractCooldownMin,
      ...(blackUserIds ? { blackUserIds } : {}),
    },
  };
}

/** 只暴露面板可编辑的 AI 回复配置，不泄露 wsConfig / nonokaService */
function redactConfig() {
  const {
    enable, blackList, initiativeList, voiceList = [],
    memory = {}, imageGen = {}, search = {}, reminder = {},
  } = botConfig.aiReply;
  return {
    botConfig: {
      adminUserIds: botConfig.adminUserIds ?? [],
      aiReply: {
        enable,
        blackList,
        initiativeList,
        voiceList,
        memory: {
          groupScopedAutoMemory: !!memory.groupScopedAutoMemory,
          toolRounds: {
            mention: memory.toolRounds?.mention ?? MEMORY_DEFAULTS.toolRounds.mention,
            initiative: memory.toolRounds?.initiative ?? MEMORY_DEFAULTS.toolRounds.initiative,
          },
          blackUserIds: memory.blackUserIds ?? [],
          extractThreshold: memory.extractThreshold ?? MEMORY_DEFAULTS.extractThreshold,
          extractCooldownMin: memory.extractCooldownMin ?? MEMORY_DEFAULTS.extractCooldownMin,
        },
        imageGen: {
          enable: imageGen.enable ?? IMAGE_GEN_DEFAULTS.enable,
          whiteGroupIds: imageGen.whiteGroupIds ?? [],
          dailyLimit: imageGen.dailyLimit ?? IMAGE_GEN_DEFAULTS.dailyLimit,
          cooldownSec: imageGen.cooldownSec ?? IMAGE_GEN_DEFAULTS.cooldownSec,
          size: imageGen.size ?? IMAGE_GEN_DEFAULTS.size,
        },
        search: {
          enable: search.enable ?? SEARCH_DEFAULTS.enable,
          whiteGroupIds: search.whiteGroupIds ?? [],
          dailyLimit: search.dailyLimit ?? SEARCH_DEFAULTS.dailyLimit,
        },
        reminder: {
          enable: reminder.enable ?? REMINDER_DEFAULTS.enable,
          whiteGroupIds: reminder.whiteGroupIds ?? [],
          maxPendingPerGroup: reminder.maxPendingPerGroup ?? REMINDER_DEFAULTS.maxPendingPerGroup,
          maxPendingPerUser: reminder.maxPendingPerUser ?? REMINDER_DEFAULTS.maxPendingPerUser,
          maxSpanDays: reminder.maxSpanDays ?? REMINDER_DEFAULTS.maxSpanDays,
        },
      },
    },
  };
}

/** 处理运行状态、AI 回复配置与会话缓存清理接口 */
export async function handleConfigRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<boolean> {
  if (url.pathname === '/api/status' && req.method === 'GET') {
    sendJson(res, 200, { ws: bot.getConnectingState() });
    return true;
  }

  if (url.pathname === '/api/config' && req.method === 'GET') {
    sendJson(res, 200, redactConfig());
    return true;
  }

  if (url.pathname === '/api/config' && req.method === 'POST') {
    const body = await readJsonBody(req, res);
    if (!body) return true;

    const bc = isPlainObject(body.botConfig) ? body.botConfig : null;
    const ar = bc && isPlainObject(bc.aiReply) ? bc.aiReply : null;
    if (!bc || !ar || typeof ar.enable !== 'boolean') {
      sendJson(res, 400, { error: 'invalid config shape' });
      return true;
    }

    const parsedAdminUserIds = bc.adminUserIds !== undefined ? parseIdList(bc.adminUserIds) : undefined;
    if (bc.adminUserIds !== undefined && !parsedAdminUserIds) {
      sendJson(res, 400, { error: '管理员 QQ 号必须为正整数数组' });
      return true;
    }

    const blackList = parseIdList(ar.blackList);
    const initiativeList = parseIdList(ar.initiativeList);
    const voiceList = parseIdList(ar.voiceList ?? []);
    if (!blackList || !initiativeList || !voiceList) {
      sendJson(res, 400, { error: '群号列表必须为正整数数组' });
      return true;
    }

    const parsedMemory = ar.memory === undefined ? null : parseMemory(ar.memory);
    const parsedImageGen = ar.imageGen === undefined ? null : parseImageGen(ar.imageGen);
    const parsedSearch = ar.search === undefined ? null : parseSearch(ar.search);
    const parsedReminder = ar.reminder === undefined ? null : parseReminder(ar.reminder);
    const firstError = parsedMemory?.error ?? parsedImageGen?.error ?? parsedSearch?.error ?? parsedReminder?.error;
    if (firstError) {
      sendJson(res, 400, { error: firstError });
      return true;
    }

    // 只覆写传入的面板字段，省略的子块保留 config.json 原值
    updateBotConfig((current) => ({
      ...current,
      ...(parsedAdminUserIds ? { adminUserIds: parsedAdminUserIds } : {}),
      aiReply: {
        ...current.aiReply,
        enable: ar.enable as boolean,
        blackList,
        initiativeList,
        voiceList,
        ...(parsedMemory?.value ? { memory: { ...current.aiReply.memory, ...parsedMemory.value } } : {}),
        ...(parsedImageGen?.value ? { imageGen: { ...current.aiReply.imageGen, ...parsedImageGen.value } } : {}),
        ...(parsedSearch?.value ? { search: parsedSearch.value } : {}),
        ...(parsedReminder?.value ? { reminder: parsedReminder.value } : {}),
      },
    }));
    printLog('[AdminPanel] 配置已通过管理面板更新');
    sendJson(res, 200, { ok: true, ...redactConfig() });
    return true;
  }

  if (url.pathname === '/api/chat/clean' && req.method === 'POST') {
    messageStorage.cleanChatConversations();
    printLog('[AdminPanel] 已手动清理内存会话缓存');
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}
