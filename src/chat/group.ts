import bot from '@/bot';
import { botConfig } from '@/config';
import { GroupMessageData, SimpleMessageData } from '@/types/event';
import { getReplyMsgId, hasReply } from '@/utils/function';
import type { FormattedMessage } from '@/types/message';
import { printLog } from '@/utils/print';
import { getRecordCode } from '@/utils/msgCode';
import { sendSegmentedVoice } from '@/service/tts';
import memoryExtractor from '@/memory/extract';
import aliasIndex from '@/memory/identity/aliasIndex';
import { isDrawing } from '@/tools/imageGen';
import { measureTurn, noteCancelled, noteDelivery } from '@/utils/replyMetrics';
import messageStorage from './storage/message';
import { formatMessage } from './format';
import { sendSegmentedReply, type SmartPacing } from './replySender';
import { smartPacing } from './smartBubbles';
import { dropStickerPlaceholder } from './stickerMap';
import { GroupReplyTrigger } from './trigger';
import { generateGroupReply } from './generateReply';
import { SessionQueue } from './sessionQueue';

interface GroupTurn {
  target?: FormattedMessage;
  chance: number | null;
  started: number;
}

function enabled(id: number) {
  return botConfig.aiReply.enable && !botConfig.aiReply.blackList.includes(id);
}

class GroupChatHandler {
  /** 主动插话触发策略（群级状态） */
  private trigger = new GroupReplyTrigger();

  private replies = new SessionQueue<GroupTurn>(
    (id, turns) => measureTurn(turns.some((t) => t.target) ? 'mention' : 'initiative', () => this.processReply(id, turns)),
    () => (botConfig.aiReply.behavior?.dynamicDebounce ? 3500 : Infinity),
  );

  // 引用查询并行发起，同群按接收顺序入库，避免后来的普通消息抢先入队。
  private incoming = new Map<number, Promise<void>>();

  handle(data: GroupMessageData) {
    const id = data.group_id;
    if (!enabled(id)) return Promise.resolve();
    const ref = hasReply(data.message) ? bot.getMessageFromId(getReplyMsgId(data.message)) : undefined;
    const previous = this.incoming.get(id) ?? Promise.resolve();
    const task = previous.then(async () => this.accept(data, await ref));
    const tail = task.catch(() => {}).finally(() => {
      if (this.incoming.get(id) === tail) this.incoming.delete(id);
    });
    this.incoming.set(id, tail);
    return task;
  }

  private accept(data: GroupMessageData, replyMessage?: SimpleMessageData) {
    if (!enabled(data.group_id)) return;
    const {
      message, message_id: messageId, time, user_id: userId, self_id: selfId, group_id: groupId, sender,
    } = data;
    const nickName = sender.nickname || `${userId}`;

    const formattedMessage = formatMessage({
      selfId,
      userId,
      nickName,
      rawMessage: message,
      replyMessage,
      cleanImage: false,
    });

    formattedMessage.messageId = messageId;
    formattedMessage.timestamp = time > 1e12 ? time : time * 1000;
    messageStorage.addGroupChatConversations(groupId, formattedMessage);

    // 昵称索引：改名当天就能认出新名字，所有群都收
    aliasIndex.note(groupId, userId, nickName);

    const initiative = botConfig.aiReply.initiativeList.includes(groupId);
    if (formattedMessage.isMentionMe) {
      this.trigger.noteMention(groupId);
      let delay = 3500;
      if (botConfig.aiReply.behavior?.dynamicDebounce) delay = /[?？!！。]$/.test(message.trim()) ? 850 : 1500;
      this.replies.enqueue(groupId, { target: formattedMessage, chance: null, started: Date.now() }, delay);
    } else if (initiative && !this.replies.busy(groupId) && !isDrawing(groupId)) {
      const hit = this.trigger.rollInitiative(groupId, messageStorage.getGroupChatConversations(groupId));
      if (hit) this.replies.enqueue(groupId, { chance: hit.chance, started: Date.now() }, 3500);
    }

    if (initiative) {
      memoryExtractor.onMessage(
        groupId,
        userId,
        nickName,
        formattedMessage.message,
        formattedMessage.isMentionMe,
        messageId,
        formattedMessage.timestamp,
      );
    }
  }

  private async processReply(groupId: number, turns: GroupTurn[]) {
    const targets = turns.flatMap((t) => (t.target ? [t.target] : []));
    const initiative = !targets.length;
    const turn = turns.find((t) => t.target) ?? turns[0];
    const skip = () => !enabled(groupId) || (initiative && (
      this.replies.hasPending(groupId) || isDrawing(groupId) || !botConfig.aiReply.initiativeList.includes(groupId)
    ));
    if (skip()) return;
    const started = Date.now();
    const reply = await generateGroupReply(groupId, targets, turn.chance);
    const generated = Date.now();
    const timing = [
      `group=${groupId}`,
      `mode=${initiative ? 'initiative' : 'mention'}`,
      `targets=${targets.length}`,
      `wait_ms=${started - turn.started}`,
      `generate_ms=${generated - started}`,
    ].join(' ');
    if (!reply || skip()) {
      if (reply) noteCancelled();
      printLog(`[GroupChat] ${timing} sent=false reason=${reply ? 'cancelled' : 'no_reply'}`);
      return;
    }

    const send = (text: string) => bot.sendGroupMsg(groupId, text);
    const { replyProfile, ...message } = reply;
    const pacing = replyProfile === 'smart'
      ? smartPacing(targets.map((m) => m.message), messageStorage.canSendSticker('group', groupId)) : undefined;
    const sent = botConfig.aiReply.voiceList?.includes(groupId)
      ? await this.sendVoice(groupId, reply.message, pacing)
      : await sendSegmentedReply(reply.message, send, pacing, noteDelivery);
    if (sent) {
      messageStorage.addGroupChatConversations(groupId, { ...message, message: sent });
      if (initiative) this.trigger.recordHit(groupId);
      else if (botConfig.aiReply.behavior?.recentExchanges) messageStorage.exchanges.remember(groupId, targets, sent);
    }
    const content = (sent || reply.message).replace(/\r?\n/g, '\\n');
    printLog(`[GroupChat] ${timing} send_ms=${Date.now() - generated} sent=${!!sent} reply=${content}`);
  }

  private async sendVoice(groupId: number, text: string, pacing?: SmartPacing): Promise<string> {
    const message = dropStickerPlaceholder(text).replace(/\[表情[:：]\s*(.*?)\]/g, '').replace(/\|\|/g, ' ').trim();
    const send = (msg: string) => bot.sendGroupMsg(groupId, msg);
    if (!message) return sendSegmentedReply(text, send, pacing, noteDelivery);

    const { sent, rest } = await sendSegmentedVoice(message, (audio) => send(getRecordCode(audio)), { lang: 'zh' });
    if (!sent) return sendSegmentedReply(text, send, pacing, noteDelivery);
    if (rest && await send(rest) === undefined) {
      const partial = message.slice(0, -rest.length);
      noteDelivery(partial, true);
      return partial;
    }
    noteDelivery(message);
    return message;
  }
}

const groupChatHandler = new GroupChatHandler();

export function handleGroupMessage(data: GroupMessageData) {
  return groupChatHandler.handle(data);
}
