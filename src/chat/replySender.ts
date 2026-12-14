import { calculateTypingDelay, sleep } from '@/utils/function';
import { STICKER_MARK, transformCQCodes } from '@/utils/msgCode';
import { dropStickerPlaceholder, processStickerTag, stickerLabel } from './stickerMap';
import { smartBubbles, type SmartPacing } from './smartBubbles';

export type { SmartPacing } from './smartBubbles';

/** 按顺序等 OneBot 回执。失败时只返回已确认的前缀，历史不保存本地表情文件路径。 */
export async function sendSegmentedReply(
  text: string,
  send: (msg: string) => Promise<number | undefined>,
  pacing?: SmartPacing,
  onDelivery?: (sent: string, partial: boolean) => void,
) {
  const sent: string[] = [];
  const body = dropStickerPlaceholder(text);
  const messages = pacing ? smartBubbles(body, pacing)
    : body.split('||').map((part) => processStickerTag(part).trim()).filter(Boolean);
  for (const msg of messages) {
    const visible = transformCQCodes(msg, (cq) => (cq.type === 'image' ? stickerLabel(cq.data.get('file')) : ''));
    if (sent.length) await sleep(Math.min(3500, calculateTypingDelay(visible.replace(STICKER_MARK, '[表情]'))));
    if (await send(msg) === undefined) break;
    sent.push(visible);
  }
  const confirmed = sent.join('||');
  onDelivery?.(confirmed, sent.length < messages.length);
  return confirmed;
}
