import bot from '@/bot';
import { botConfig } from '@/config';
import { PrivateMessageData } from '@/types/event';
import type { FormattedMessage } from '@/types/message';
import { getLLMReply } from '@/service/llm';
import { printLog } from '@/utils/print';
import { measureTurn, noteCancelled, noteDelivery } from '@/utils/replyMetrics';
import messageStorage from './storage/message';
import { sendSegmentedReply } from './replySender';
import { smartPacing } from './smartBubbles';
import { formatAssistantMessage, formatMessage } from './format';
import { SessionQueue } from './sessionQueue';
import { CONTEXT_SIZE } from './context';

async function processPrivate(userId: number, batch: FormattedMessage[]) {
  if (!botConfig.aiReply.enable) return;
  batch.forEach((message) => messageStorage.addPrivateChatMessage(userId, message));
  const reply = await getLLMReply(messageStorage.getPrivateChatMessage(userId), undefined, `private:${userId}`);
  if (!reply || reply.text.trim() === '[SKIP]') return;
  if (!botConfig.aiReply.enable) {
    noteCancelled();
    return;
  }
  const pacing = reply.replyProfile === 'smart'
    ? smartPacing(batch.map((m) => m.message), messageStorage.canSendSticker('private', userId)) : undefined;
  const sent = await sendSegmentedReply(reply.text, (msg) => bot.sendPrivateMsg(userId, msg), pacing, noteDelivery);
  if (sent) messageStorage.addPrivateChatMessage(userId, formatAssistantMessage(sent));
  const content = (sent || reply.text).replace(/\r?\n/g, '\\n');
  printLog(`[PrivateChat] user=${userId} sent=${!!sent} reply=${content}`);
}

const replies = new SessionQueue<FormattedMessage>(
  (id, batch) => measureTurn('private', () => processPrivate(id, batch)),
  1500,
  () => (botConfig.aiReply.behavior?.mergePrivate ? CONTEXT_SIZE : 1),
);

export function handlePrivateMessage(data: PrivateMessageData) {
  if (!botConfig.aiReply.enable) return;
  const message = formatMessage({
    selfId: data.self_id,
    userId: data.user_id,
    nickName: data.sender.nickname || String(data.user_id),
    rawMessage: data.message,
    cleanImage: false,
  });
  replies.enqueue(data.user_id, message, botConfig.aiReply.behavior?.mergePrivate ? 450 : 0);
}
