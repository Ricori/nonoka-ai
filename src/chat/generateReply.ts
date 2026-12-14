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
import { canSearch, noteSearchUsed } from '@/tools/search';
import messageStorage from './storage/message';
import { compactGroupHistory, explicitlyClosed, replyHistory } from './context';
import { compactTool } from './compactTools';
import groupProfileStorage from './storage/groupProfile';
import { sendSegmentedReply } from './replySender';
import {
  formatAssistantMessage, formatDrawNoticeMessage,
  formatInitiativePromptMessage, formatUserMemoryPromptMessage,
} from './format';

/** 按群配置与当前状态组装本轮可用工具集，不重复下发暂不可用的绘图工具 */
function buildTools(groupId: number, srcImgUrl?: string): ToolDef[] {
  // 还在画的这一轮不给画图工具——不该排队画第二张
  const canDraw = isImageGenEnabled(groupId) && !isDrawing(groupId);
  const tools = [
    ...MEMORY_TOOLS,
    ...(canDraw ? getImageTools(!!srcImgUrl) : []),
  ];
  return botConfig.aiReply.behavior?.compactContext ? tools.map(compactTool) : tools;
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

/**
 * 每次回复允许模型调几轮召回工具。
 *
 * 旧账不再由关键词启发式预先塞进 prompt，改成模型自己按需去查——
 * 它才是最好的查询生成器：同义扩展、指代消解、意图推断都是免费的。
 * 主动插话给 0 轮：随口插一句不值得多花一次网络往返
 */
const DEFAULT_TOOL_ROUNDS = { mention: 1, initiative: 0 };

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
  const { behavior } = botConfig.aiReply;
  const marked = !!behavior?.markTargets && !isInitiativeReply;
  const window = messageStorage.getGroupChatConversations(groupId);
  if (isInitiativeReply && behavior?.allowInitiativeSkip && explicitlyClosed(window.at(-1))) {
    printLog('[GenerateReply] outcome=initiative_skip_local');
    return null;
  }
  const compact = !!behavior?.compactContext;
  const history = marked || compact ? replyHistory(window, targets) : window;
  const recent = window.slice(-5).filter((m) => m.role === 'user' && m.userId !== 0);
  const mentions = recent.filter((m) => m.isMentionMe);
  const focused = marked ? targets : mentions;

  // 近期发言的人只注认人必需的部分（叫法、关系），印象让模型用 recall_memory 按需查
  const recentUserIds = [...new Set(
    history.slice(-10).filter((m) => m.role === 'user').map((m) => m.userId),
  )];

  // 全量档案只给这轮真正相关的人：说话的对象（主动插话没有，改成最近几个发言的人），加上被点到名的人
  const fullUserIds = isInitiativeReply
    ? recentUserIds.slice(-INITIATIVE_FULL_USERS)
    : [...new Set((focused.length ? focused : recent.slice(-1)).map((m) => m.userId))];
  const mentionedUserIds = getMentionedUserIds(groupId, history, new Set(fullUserIds));
  if (mentionedUserIds.length > 0) {
    printLog(`[GenerateReply] ${groupId} 认出被提到的群友: ${mentionedUserIds.join(', ')}`);
  }

  const promptHistory = compact ? compactGroupHistory(history, targets) : history;
  const active = targets.length ? targets : history.slice(-1);
  const needsProfile = active.some((m) => /是谁|认识|印象|关系|记得|喜欢什么|介绍一下|怎么称呼|还记|哪位/.test(m.message));
  const userMemoryContext = memoryStore.getMemoryContext(
    groupId,
    [...fullUserIds, ...mentionedUserIds],
    recentUserIds,
    undefined,
    compact && !needsProfile ? new Set(active.map((m) => m.userId)) : undefined,
  );
  const userMemoryPrompt = formatUserMemoryPromptMessage(userMemoryContext, marked, compact);

  // 档案行接在会话历史之后：稳定内容在前、易变内容在后
  const previous = behavior?.recentExchanges ? messageStorage.exchanges.recall(groupId, targets, history) : [];
  const messages = [
    ...previous,
    ...promptHistory.map((m) => (marked && targets.includes(m)
      ? { ...m, message: `【本轮提问】${m.message}`, imgUrl: m.imgUrl ?? m.refImgUrl }
      : m)),
    ...(userMemoryPrompt ? [userMemoryPrompt] : []),
  ];
  if (isInitiativeReply) {
    messages.push(formatInitiativePromptMessage(behavior?.allowInitiativeSkip));
  } else if (marked) {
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

  const context = getGroupContext(groupId);
  const rounds = getToolRounds(isInitiativeReply);
  const target = focused.at(-1);
  const srcImgUrl = target?.imgUrl ?? target?.refImgUrl;

  let toolCalls = 0;
  // 主动插话不开启联网搜索，避免额外延迟与额度消耗
  const enableSearch = !isInitiativeReply && canSearch(groupId);
  // 轮数为 0 时只请求一次文字回复。
  const reply = await getLLMReplyWithTools(
    messages,
    context,
    buildTools(groupId, srcImgUrl),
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
    const allowed = isInitiativeReply && behavior?.allowInitiativeSkip;
    printLog(`[GenerateReply] outcome=${allowed ? 'initiative_skip' : 'invalid_skip'}`);
    return null;
  }
  return {
    ...formatAssistantMessage(reply.text, isInitiativeReply, initiativeChance, toolCalls, mentionedUserIds.length),
    replyProfile: reply.replyProfile,
  };
}
