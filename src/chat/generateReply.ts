import {
  getLLMReplyWithTools, type ChatReply, type ToolDef,
} from '@/service/llm';
import bot from '@/bot';
import { botConfig } from '@/config';
import { printLog } from '@/utils/print';
import type { FormattedMessage } from '@/types/message';
import memoryStore from '@/memory/store';
import { MEMORY_TOOLS, runMemoryTool } from '@/memory/tools';
import { getMentionedUserIds } from '@/memory/identity/mention';
import {
  getDrawNotice, getImageTools, isDrawing, isImageGenEnabled, isImageTool, runImageTool,
} from '@/tools/imageGen';
import {
  formatBeijingShort, getReminderNotice, isReminderEnabled, isReminderTool, REMINDER_TOOL,
  runReminderTool, type ReminderRecord, type ReminderRequester,
} from '@/tools/reminder';
import { canSearch, noteSearchUsed } from '@/tools/search';
import messageStorage from './storage/message';
import { explicitlyClosed, replyHistory } from './context';
import { compactTool } from './compactTools';
import groupProfileStorage from './storage/groupProfile';
import { sendSegmentedReply } from './replySender';
import {
  formatAssistantMessage, formatDrawNoticeMessage,
  formatInitiativePromptMessage, formatReminderNoticeMessage,
  formatReminderWakeupMessage, formatUserMemoryPromptMessage,
} from './format';

/** 按群配置与当前状态组装本轮可用工具集：主动插话仅给记忆工具，不触发画图或定时提醒 */
function buildTools(groupId: number, srcImgUrl?: string, isInitiativeReply = false): ToolDef[] {
  // 还在画的这一轮不给画图工具——不该排队画第二张；主动插话也不开放画图与提醒
  const canDraw = !isInitiativeReply && isImageGenEnabled(groupId) && !isDrawing(groupId);
  const canRemind = !isInitiativeReply && isReminderEnabled(groupId);
  const tools = [
    ...MEMORY_TOOLS,
    ...(canDraw ? getImageTools(!!srcImgUrl) : []),
    ...(canRemind ? [REMINDER_TOOL] : []),
  ];
  return tools.map(compactTool);
}

/** 从本轮提问消息提取提问者身份，供 reminder 工具锁定提醒对象 */
function extractRequesters(groupId: number, targets: FormattedMessage[]): ReminderRequester[] {
  const seen = new Map<number, string>();
  for (const m of targets) {
    if (m.role === 'user' && m.userId > 0) {
      const match = m.message.match(/^\[([^\]]+)\]/);
      const nick = match?.[1]?.trim() || memoryStore.getNickName(m.userId, groupId) || String(m.userId);
      seen.set(m.userId, nick);
    }
  }
  return [...seen.entries()].map(([userId, nick]) => ({ userId, nick }));
}

/** 会主动插话、却还没写群档案的群，先按陌生群对待，免得把主场的语气带过去 */
const DEFAULT_PROFILE_TEXT = '陌生群，关系空白：少说话，语气收敛，优先只回应直接向你说话的人';

/** 取注入 system 的群环境描述：有档案用档案，
 *  没档案但会主动插话的群用保守默认文案，其余（只在被 @ 时回复）不注入 */
function getGroupContext(groupId: number): string | undefined {
  const { profileText } = groupProfileStorage.getProfile(groupId);
  if (profileText) return profileText;
  if (botConfig.aiReply.initiativeList.includes(groupId)) return DEFAULT_PROFILE_TEXT;
  return undefined;
}

/** 默认工具轮次：点名给 2 轮支持查档案+画图/补查，主动插话给 1 轮支持偶发翻旧账与联网查事实 */
const DEFAULT_TOOL_ROUNDS = { mention: 2, initiative: 1 };

function getToolRounds(isInitiativeReply: boolean): number {
  const key = isInitiativeReply ? 'initiative' : 'mention';
  return botConfig.aiReply.memory?.toolRounds?.[key] ?? DEFAULT_TOOL_ROUNDS[key];
}

const INITIATIVE_FULL_USERS = 5;

export async function generateGroupReply(
  groupId: number,
  targets: FormattedMessage[],
  initiativeChance: number | null = null,
): Promise<(FormattedMessage & Pick<ChatReply, 'replyProfile'>) | null> {
  const isInitiativeReply = !targets.length;
  const marked = !isInitiativeReply;
  const window = messageStorage.getGroupChatConversations(groupId);
  if (isInitiativeReply && explicitlyClosed(window.at(-1))) {
    printLog('[GenerateReply] outcome=initiative_skip_local');
    return null;
  }
  const history = replyHistory(window, targets);
  const recent = window.slice(-5).filter((m) => m.role === 'user' && m.userId !== 0);

  // 近期发言的人只注认人必需的部分（叫法、关系），印象让模型用 recall_memory 按需查
  const recentUserIds = [...new Set(
    history.slice(-10).filter((m) => m.role === 'user').map((m) => m.userId),
  )];

  // 全量档案只给这轮真正相关的人：说话的对象（主动插话没有，改成最近几个发言的人），加上被点到名的人
  const fullUserIds = isInitiativeReply
    ? recentUserIds.slice(-INITIATIVE_FULL_USERS)
    : [...new Set((targets.length ? targets : recent.slice(-1)).map((m) => m.userId))];
  const mentionedUserIds = getMentionedUserIds(groupId, history, new Set(fullUserIds));
  if (mentionedUserIds.length > 0) {
    printLog(`[GenerateReply] ${groupId} 认出被提到的群友: ${mentionedUserIds.join(', ')}`);
  }

  const userMemoryContext = memoryStore.getMemoryContext(
    groupId,
    [...fullUserIds, ...mentionedUserIds],
    recentUserIds,
  );
  const userMemoryPrompt = formatUserMemoryPromptMessage(userMemoryContext, marked);

  // 档案行接在会话历史之后：稳定内容在前、易变内容在后
  const previous = messageStorage.exchanges.recall(groupId, targets, history);
  const messages = [
    ...previous,
    ...history.map((m) => (marked && targets.includes(m)
      ? { ...m, message: `【本轮提问】${m.message}`, imgUrl: m.imgUrl ?? m.refImgUrl }
      : m)),
    ...(userMemoryPrompt ? [userMemoryPrompt] : []),
  ];
  if (isInitiativeReply) {
    messages.push(formatInitiativePromptMessage());
  } else {
    messages.push({
      role: 'user',
      userId: 0,
      isMentionMe: false,
      message: `（System：请回应标有【本轮提问】的 ${targets.length} 条发言，按时间顺序理解上下文，提问者后续改口或取消时以最新意图为准。${
        previous.length ? '若在追问，接着稍早的对话和语气聊，话题变化时以新问题为准。' : ''
      }${fullUserIds.length > 1 ? '多位群友提问时分清各自的问题。' : ''}）`,
    });
  }

  // 出图状态注入。「还在画」让它别催自己，「已发出」让它别再喊还在画、别重复画，「画崩了」让它别假装图已经交了
  const drawNotice = getDrawNotice(groupId);
  if (drawNotice) {
    messages.push(formatDrawNoticeMessage(drawNotice));
  }

  // 提问者已有待触发提醒时附轻量摘要，方便取消或改时间
  const requesters = isInitiativeReply ? [] : extractRequesters(groupId, targets);
  if (!isInitiativeReply && requesters.length) {
    const reminderNotice = getReminderNotice(groupId, requesters.map((r) => r.userId));
    if (reminderNotice) messages.push(formatReminderNoticeMessage(reminderNotice));
  }

  const context = getGroupContext(groupId);
  const rounds = getToolRounds(isInitiativeReply);
  const target = targets.at(-1);
  const srcImgUrl = target?.imgUrl ?? target?.refImgUrl;

  let toolCalls = 0;
  // 工具轮次 > 0 时按群额度开启联网搜索（含主动插话），与点名回复共享同一搜索会话缓存
  const enableSearch = rounds > 0 && canSearch(groupId);
  // 轮数为 0 时只请求一次文字回复。
  const reply = await getLLMReplyWithTools(
    messages,
    context,
    buildTools(groupId, srcImgUrl, isInitiativeReply),
    (name, input) => {
      toolCalls += 1;
      if (isImageTool(name)) {
        return runImageTool(groupId, name, input, {
          srcImgUrl,
          onSay: async (text) => {
            const sent = await sendSegmentedReply(text, (msg) => bot.sendGroupMsg(groupId, msg));
            if (sent) messageStorage.addGroupChatConversations(groupId, formatAssistantMessage(sent));
          },
        });
      }
      if (isReminderTool(name)) {
        return runReminderTool(groupId, input, { requesters });
      }
      return runMemoryTool(groupId, name, input);
    },
    rounds,
    isInitiativeReply,
    `group:${groupId}`,
    {
      enableSearch,
      onSearchUsed: (count) => {
        toolCalls += count;
        noteSearchUsed(groupId, count);
      },
    },
  );

  if (!reply) return null;
  if (reply.text.trim() === '[SKIP]') {
    printLog(`[GenerateReply] outcome=${isInitiativeReply ? 'initiative_skip' : 'invalid_skip'}`);
    return null;
  }
  return {
    ...formatAssistantMessage(reply.text, isInitiativeReply, initiativeChance, toolCalls, mentionedUserIds.length),
    replyProfile: reply.replyProfile,
  };
}

export type ReminderReplyResult =
  | { kind: 'reply'; message: FormattedMessage & Pick<ChatReply, 'replyProfile'> }
  | { kind: 'skip' }
  | { kind: 'failed' };

/** 定时任务到期唤醒：带上当前群聊窗口、当事人档案与联网/记忆查询能力，禁用 reminder 防套娃 */
export async function generateReminderReply(reminder: ReminderRecord): Promise<ReminderReplyResult> {
  const { groupId, userId, nick } = reminder;
  const history = messageStorage.getGroupChatConversations(groupId);
  const recentUserIds = [...new Set(
    history.slice(-10).filter((m) => m.role === 'user' && m.userId > 0).map((m) => m.userId),
  )];
  const fullUserIds = [...new Set([userId, ...recentUserIds.slice(-3)])];
  const userMemoryContext = memoryStore.getMemoryContext(groupId, fullUserIds, recentUserIds);
  const userMemoryPrompt = formatUserMemoryPromptMessage(userMemoryContext, true);

  const messages: FormattedMessage[] = [
    ...history,
    ...(userMemoryPrompt ? [userMemoryPrompt] : []),
    formatReminderWakeupMessage({
      nick,
      task: reminder.task,
      contextNote: reminder.contextNote,
      createdAtText: formatBeijingShort(reminder.createdAt),
    }),
  ];

  const context = getGroupContext(groupId);
  const rounds = getToolRounds(false) > 0 ? 1 : 0;
  const enableSearch = rounds > 0 && canSearch(groupId);
  const tools = MEMORY_TOOLS.map(compactTool);

  let toolCalls = 0;
  const reply = await getLLMReplyWithTools(
    messages,
    context,
    tools,
    (name, input) => {
      toolCalls += 1;
      return runMemoryTool(groupId, name, input);
    },
    rounds,
    true,
    `group:${groupId}`,
    {
      enableSearch,
      onSearchUsed: (count) => {
        toolCalls += count;
        noteSearchUsed(groupId, count);
      },
    },
  );

  if (!reply) return { kind: 'failed' };
  if (reply.text.trim() === '[SKIP]') {
    printLog(`[GenerateReminder] group=${groupId} id=${reminder.id} outcome=skip`);
    return { kind: 'skip' };
  }
  return {
    kind: 'reply',
    message: {
      ...formatAssistantMessage(reply.text, false, null, toolCalls),
      replyProfile: reply.replyProfile,
    },
  };
}
