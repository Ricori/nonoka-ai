import bot from '@/bot';
import { botConfig } from '@/config';
import { GroupMessageData, SimpleMessageData } from '@/types/event';
import { getReplyMsgId, hasReply } from '@/utils/function';
import type { FormattedMessage } from '@/types/message';
import { printLog } from '@/utils/print';
import { getAtCode, getRecordCode } from '@/utils/msgCode';
import { sendSegmentedVoice } from '@/service/tts';
import memoryExtractor from '@/memory/extract';
import aliasIndex from '@/memory/identity/aliasIndex';
import { isDrawing } from '@/tools/imageGen';
import {
  REMINDER_EXPIRE_GRACE_MS, reminderStore, type ReminderRecord, type ReminderStore,
} from '@/tools/reminder';
import { measureTurn, noteCancelled, noteDelivery } from '@/utils/replyMetrics';
import messageStorage from './storage/message';
import { formatAssistantMessage, formatMessage } from './format';
import { tryHandleGroupCommand } from './commands';
import { sendSegmentedReply, type SmartPacing } from './replySender';
import { smartPacing } from './smartBubbles';
import { dropStickerPlaceholder } from './stickerMap';
import { GroupReplyTrigger } from './trigger';
import { generateGroupReply, generateReminderReply } from './generateReply';
import { SessionQueue } from './sessionQueue';

interface GroupTurn {
  target?: FormattedMessage;
  reminder?: ReminderRecord;
  reminderDone?: () => void;
  reminderStore?: ReminderStore;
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
    (id, turns) => this.processBatch(id, turns),
    3500,
  );

  // 引用查询并行发起，同群按接收顺序入库，避免后来的普通消息抢先入队。
  private incoming = new Map<number, Promise<void>>();

  handle(data: GroupMessageData) {
    const commandTask = tryHandleGroupCommand(data);
    if (commandTask) return commandTask;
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
      const delay = /[?？!！。]$/.test(message.trim()) ? 850 : 1500;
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

  enqueueReminder(reminder: ReminderRecord, store: ReminderStore = reminderStore): Promise<void> {
    return new Promise((resolve) => {
      this.replies.enqueue(reminder.groupId, {
        reminder,
        reminderDone: resolve,
        reminderStore: store,
        chance: null,
        started: Date.now(),
      }, 0);
    });
  }

  private async processBatch(groupId: number, turns: GroupTurn[]) {
    const reminderTurns = turns.filter((t): t is GroupTurn & { reminder: ReminderRecord } => !!t.reminder);
    const chatTurns = turns.filter((t) => !t.reminder);

    try {
      if (chatTurns.length) {
        const mode = chatTurns.some((t) => t.target) ? 'mention' : 'initiative';
        await measureTurn(mode, () => this.processReply(groupId, chatTurns));
      }
      for (const turn of reminderTurns) {
        try {
          await measureTurn('reminder', () => this.processReminder(groupId, turn.reminder, turn.reminderStore ?? reminderStore));
        } finally {
          turn.reminderDone?.();
        }
      }
    } catch (error) {
      // 确保异常路径也不会悬挂 reminderDone
      reminderTurns.forEach((turn) => turn.reminderDone?.());
      throw error;
    }
  }

  private async processReminder(groupId: number, reminder: ReminderRecord, store: ReminderStore) {
    const latest = store.get(reminder.id);
    if (!latest || latest.status !== 'pending') return;

    const now = Date.now();
    if (!enabled(groupId)) {
      store.finish(reminder.id, 'expired', now);
      printLog(`[Reminder] group=${groupId} id=${reminder.id} expired (group disabled)`);
      return;
    }

    if (now - latest.triggerAt > REMINDER_EXPIRE_GRACE_MS) {
      store.finish(reminder.id, 'expired', now);
      printLog(`[Reminder] group=${groupId} id=${reminder.id} expired (past grace window)`);
      return;
    }

    const started = Date.now();
    const result = await generateReminderReply(latest);
    const generated = Date.now();

    if (result.kind === 'skip') {
      store.finish(reminder.id, 'skipped', generated);
      printLog(`[Reminder] group=${groupId} id=${reminder.id} generate_ms=${generated - started} outcome=skipped`);
      return;
    }

    // 醒来期间若被用户/面板取消，不再投递
    if (store.get(reminder.id)?.status !== 'pending') return;

    const isFallback = result.kind === 'failed';
    const replyText = isFallback ? latest.fallback : result.message.message;
    const pacing = !isFallback && result.message.replyProfile === 'smart'
      ? smartPacing([`[${latest.nick}]说：${latest.task}`], messageStorage.canSendSticker('group', groupId))
      : undefined;

    let first = true;
    const atPrefix = `${getAtCode(String(latest.userId))} `;
    const sendWithAt = (msg: string) => {
      const out = first ? `${atPrefix}${msg}` : msg;
      first = false;
      return bot.sendGroupMsg(groupId, out);
    };

    const sent = await sendSegmentedReply(replyText, sendWithAt, pacing, noteDelivery);
    if (sent) {
      store.finish(reminder.id, 'sent', Date.now());
      if (isFallback) {
        messageStorage.addGroupChatConversations(groupId, formatAssistantMessage(sent));
      } else {
        const { replyProfile, ...msg } = result.message;
        messageStorage.addGroupChatConversations(groupId, { ...msg, message: sent });
      }
    }
    const content = (sent || replyText).replace(/\r?\n/g, '\\n');
    printLog(
      `[Reminder] group=${groupId} id=${reminder.id} mode=${isFallback ? 'fallback' : 'agent'} `
      + `generate_ms=${generated - started} send_ms=${Date.now() - generated} sent=${!!sent} reply=${content}`,
    );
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
      else messageStorage.exchanges.remember(groupId, targets, sent);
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

export function handleGroupReminder(reminder: ReminderRecord, store: ReminderStore = reminderStore) {
  return groupChatHandler.enqueueReminder(reminder, store);
}
