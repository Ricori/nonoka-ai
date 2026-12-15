import { printLog } from '@/utils/print';
import type { ToolDef } from '@/service/llm';
import { getMemoryDb, type MemoryDatabase } from './db';
import { ingestRecentForGroup } from './ingest';
import aliasIndex from './identity/aliasIndex';
import { recallChatEvidence, recallMemoryEvidence } from './recallEvidence';
import { formatEvidence } from './evidence';
import memoryStore from './store';
import { HISTORY_DAYS } from './policy';

/**
 * 给模型用的召回工具。
 *
 * 参数收的是**名字**不是 QQ 号——模型不知道 userId，但知道群友昵称，
 * 由 `aliasIndex.resolve()` 把名字解析成 userId，直接复用已经调好的认人逻辑
 */

/** 一次工具调用最多返回几条，多了会把上下文撑爆 */
const TOOL_LIMIT = 5;

/** 名字解析不出人时的兜底文案，得让模型知道是没认出人而不是没记录 */
const UNKNOWN_NAME = (name: string) => `没有找到叫「${name}」的群友，可能是名字记错了。`;

export const MEMORY_TOOLS: ToolDef[] = [
  {
    name: 'recall_memory',
    description: '查你对群友的长期印象和档案（他是谁、在做什么、喜欢什么、和你什么关系）。'
      + '当话题涉及某个群友本人、或者有人问「XX是谁」「XX怎么样了」时用。',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要查什么，用自然语言描述，例如「专业和学校」「喜欢的游戏」' },
        about: { type: 'string', description: '要查哪位群友的档案，填群里对他的称呼。不填就在所有人里找' },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: '换几种说法再找：同义词、别名、具体名称、群里的叫法，例如查「拉面店」时给 ["一兰", "豚骨", "面馆"]。不要重复 query 里已有的词',
        },
        overview: { type: 'boolean', description: '仅在需要整体人物介绍时设 true；查询学校、工作等具体事实时不要开启' },
      },
      required: ['query'],
    },
  },
  {
    name: 'recall_chat',
    description: '翻群里以前说过的话。当话题让你想确认「这事之前是不是聊过」「谁提过这个」，'
      + '或者有人提到过去的事而你需要具体内容时用。',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要找什么内容，用自然语言描述，例如「上次说的那家拉面店」' },
        speaker: { type: 'string', description: '限定是谁说的，填群里对他的称呼。不填就查所有人' },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: '换几种说法再找：同义词、别名、具体名称、群里的叫法，例如查「拉面店」时给 ["一兰", "豚骨", "面馆"]。不要重复 query 里已有的词',
        },
        days: { type: 'number', description: '往前翻多少天，默认及上限均为 45。更早的原文已归档，不保证记得' },
      },
      required: ['query'],
    },
  },
];

/** 名字 -> userId。认不出返回空数组 */
function resolveName(groupId: number, name: string): number[] {
  return aliasIndex.resolve(groupId, name, true);
}

/** 撞名时列出候选群内昵称，让模型下一轮可直接指定 */
export function formatAmbiguousName(
  groupId: number,
  userIds: number[],
  suffix = '',
  db: MemoryDatabase = getMemoryDb(),
): string {
  const names: string[] = [];
  const seen = new Set<string>();
  const latestNick = db.prepare(
    "SELECT nick FROM chat_line WHERE group_id = ? AND user_id = ? AND nick IS NOT NULL AND nick != '' ORDER BY id DESC LIMIT 1",
  );
  userIds.forEach((id) => {
    const nick = memoryStore.getNickName(id, groupId, db)
      ?? (latestNick.get(groupId, id) as { nick: string } | undefined)?.nick;
    if (nick && !seen.has(nick)) {
      seen.add(nick);
      names.push(nick);
    }
  });
  const hint = names.length > 1 ? `（可能是：${names.join('、')}）` : '';
  return `这个称呼对应多位群友${hint}，请提供完整昵称${suffix}。`;
}

/** 本地执行一次工具调用，任何情况都返回一段给模型看的文本，不抛异常 */
export async function runMemoryTool(groupId: number, name: string, rawInput: unknown): Promise<string> {
  const input = (rawInput ?? {}) as {
    query?: string, about?: string, speaker?: string, days?: number, overview?: boolean, keywords?: unknown,
  };
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  // 模型偶尔会把数组写成一个逗号串，两种都认
  const rawKeywords = typeof input.keywords === 'string' ? input.keywords.split(/[,，、]/) : input.keywords;
  const keywords = Array.isArray(rawKeywords)
    ? rawKeywords.filter((k): k is string => typeof k === 'string' && k.trim() !== '') : [];
  const kwLog = keywords.length ? `, keywords=${keywords.join('/')}` : '';
  // 每条出口都要留日志：只在成功时打印的话，「认不出名字」这种失败在日志里是隐形的
  if (!query) {
    printLog(`[MemoryTool] ${name} -> 缺少 query`);
    return '缺少 query 参数。';
  }

  try {
    if (name === 'recall_memory') {
      const about = input.about?.trim();
      const aboutUserIds = about ? resolveName(groupId, about) : undefined;
      if (about && aboutUserIds!.length === 0) {
        printLog(`[MemoryTool] recall_memory(${query}, about=${about}) -> 名字未解析`);
        return UNKNOWN_NAME(about);
      }
      if (aboutUserIds && aboutUserIds.length > 1) {
        const msg = formatAmbiguousName(groupId, aboutUserIds, '，暂不混合他们的档案');
        printLog(`[MemoryTool] recall_memory(${query}, about=${about}) -> 名字歧义 (${aboutUserIds.join(',')})`);
        return msg;
      }

      const result = await recallMemoryEvidence(groupId, {
        query, keywords, aboutUserIds, limit: TOOL_LIMIT, overview: input.overview === true,
      });
      printLog(`[MemoryTool] recall_memory(${query}${about ? `, about=${about}` : ''}${kwLog}) -> ${result.hits.length} 条，证据状态=${result.status}`);
      return formatEvidence(result, (h) => {
        const nick = memoryStore.getNickName(h.ownerId, groupId);
        return nick ? `[${nick}]` : `人物${h.ownerId}`;
      });
    }

    if (name === 'recall_chat') {
      const speaker = input.speaker?.trim();
      const speakerIds = speaker ? resolveName(groupId, speaker) : undefined;
      if (speaker && speakerIds!.length === 0) {
        printLog(`[MemoryTool] recall_chat(${query}, speaker=${speaker}) -> 名字未解析`);
        return UNKNOWN_NAME(speaker);
      }
      if (speakerIds && speakerIds.length > 1) {
        const msg = formatAmbiguousName(groupId, speakerIds);
        printLog(`[MemoryTool] recall_chat(${query}, speaker=${speaker}) -> 名字歧义 (${speakerIds.join(',')})`);
        return msg;
      }

      // 补导今昨两天备份，消除定时巩固间隔内的检索盲区
      ingestRecentForGroup(groupId);

      const days = typeof input.days === 'number' && input.days > 0 ? Math.min(input.days, HISTORY_DAYS) : undefined;
      const result = await recallChatEvidence(groupId, {
        query, keywords, speakerIds, days, limit: TOOL_LIMIT,
      });
      // 按来源计数，用来判断语义路到底贡献了多少字面路给不了的结果
      const via = (kind: string) => result.hits.filter((h) => h.via === kind).length;
      printLog(`[MemoryTool] recall_chat(${query}${speaker ? `, speaker=${speaker}` : ''}${kwLog}) -> ${result.hits.length} 条，证据状态=${result.status}`
        + `（字面 ${via('literal')} / 语义 ${via('semantic')} / 两路 ${via('both')}）`);
      return formatEvidence(result, (h) => `${h.date} [${h.nick ?? h.userId}]`);
    }

    printLog(`[MemoryTool] 未知的工具 ${name}`);
    return `未知的工具 ${name}。`;
  } catch (e) {
    // 工具挂了不该让整轮回复失败，告诉模型查不到就行
    printLog(`[MemoryTool] ${name} 执行失败: ${e}`);
    return '查询出错了，这次没有拿到结果。';
  }
}
