import type { FormattedMessage } from '@/types/message';
import { stripSpeakerPrefix } from '@/memory/segment';

export const CONTEXT_SIZE = 20;
const FOLLOW_UP = /刚才|刚刚|之前说|接着|继续|然后呢|所以呢|所以我|上一个|那我|那你|那还|这个呢|那个呢|怎么办|为什么呢/;
const EXCHANGE_TTL = 30 * 60 * 1000;

/** 只看最新发言本身，不匹配引用、转述、疑问或后面仍有内容的句子。 */
export function explicitlyClosed(last?: FormattedMessage): boolean {
  if (last?.role !== 'user' || last.isMentionMe) return false;
  const body = stripSpeakerPrefix(last.message).trim();
  return /^(?:不过|算了|好了)?[，,\s]*(?:我(?:也)?不想(?:说|聊)了|别再问了|先别打扰我|请别打扰我|别插嘴)[。！!.…\s]*$/.test(body);
}

/** 已掉出滑动窗口的触发消息更早，补在开头。保留窗口内的改口、撤回和插话顺序。 */
export function replyHistory(history: FormattedMessage[], targets: FormattedMessage[]) {
  const required = new Set(targets.slice(-CONTEXT_SIZE));
  const missing = [...required].filter((m) => !history.includes(m));
  const ordered = [...missing, ...history];
  let excess = ordered.length - CONTEXT_SIZE;
  return ordered.filter((m) => {
    if (excess <= 0 || required.has(m)) return true;
    excess -= 1;
    return false;
  });
}

interface Exchange {
  userId: number;
  time: number;
  question: string;
  answer: string;
}

/** 只为明确的同群单人追问保留最近问答，不持久化额外画像。 */
export class RecentExchanges {
  private groups = new Map<number, Exchange[]>();

  remember(groupId: number, targets: FormattedMessage[], answer: string, time = Date.now()) {
    const last = targets.at(-1);
    if (!last || targets.some((m) => m.userId !== last.userId)) return;
    const entries = (this.groups.get(groupId) ?? []).filter((e) => e.userId !== last.userId && time - e.time < EXCHANGE_TTL);
    const question = targets.map((m) => m.message).join(' ').slice(-240);
    entries.push({
      userId: last.userId, time, question, answer: answer.slice(0, 240),
    });
    this.groups.set(groupId, entries.slice(-8));
  }

  recall(groupId: number, targets: FormattedMessage[], history: FormattedMessage[], now = Date.now()): FormattedMessage[] {
    const last = targets.at(-1);
    if (!last || targets.some((m) => m.userId !== last.userId) || !FOLLOW_UP.test(stripSpeakerPrefix(last.message))) return [];
    const prev = this.groups.get(groupId)?.find((e) => e.userId === last.userId);
    if (!prev || now - prev.time >= EXCHANGE_TTL || history.some((m) => m.role === 'assistant' && m.message.startsWith(prev.answer))) return [];
    return [
      {
        role: 'user', userId: last.userId, isMentionMe: false, message: `（稍早的对话）${prev.question}`,
      },
      {
        role: 'assistant', userId: 0, isMentionMe: false, message: prev.answer,
      },
    ];
  }

  clear() {
    this.groups.clear();
  }
}
