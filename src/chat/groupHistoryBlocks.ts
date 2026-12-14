import type { FormattedMessage } from '@/types/message';

const BLOCK_TTL = 30 * 60 * 1000;

/** 相邻请求沿用同一个历史起点。达到上限时整块移走，绝不裁掉本轮原有的消息。 */
export class GroupHistoryBlocks {
  private heads = new Map<number, { messages: FormattedMessage[], time: number }>();

  constructor(private readonly maxExtra = 8, private readonly maxChars = 320) {}

  select(groupId: number, current: FormattedMessage[], enabled: boolean, now = Date.now()) {
    if (!enabled || !current.length) {
      this.heads.delete(groupId);
      return current;
    }
    const last = this.heads.get(groupId);
    let selected = current;
    if (last && now - last.time < BLOCK_TTL) {
      // 必须是同一批消息对象连续重叠，不能按文字匹配复读，也不能跨过缺失的触发消息。
      const start = last.messages.indexOf(current[0]);
      if (start > 0 && start <= this.maxExtra
        && last.messages.slice(start).every((m, i) => m === current[i])) {
        const extra = last.messages.slice(0, start);
        if (!extra.some((m) => m.imgUrl || m.refImgUrl)
          && extra.reduce((n, m) => n + m.message.length, 0) <= this.maxChars) {
          selected = [...extra, ...current];
        }
      }
    }
    this.heads.set(groupId, { messages: selected, time: now });
    return selected;
  }

  clear() {
    this.heads.clear();
  }
}
