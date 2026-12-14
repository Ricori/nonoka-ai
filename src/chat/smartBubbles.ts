import { stripSpeakerPrefix } from '@/memory/segment';
import { stickerCode } from './stickerMap';

export interface SmartPacing {
  initiative: boolean;
  allowSticker: boolean;
  help?: boolean;
}

const CHAT_TARGET = 20;
const HELP_TARGET = 32;
const MAX_TEXT = 3;
const HELP = /教教?我|教一下|帮我(?:看|算|查|改|翻译|分析)|请教|求助|求解|举个?例|解释一下|详细说|具体步骤|(?:怎么|如何)(?:算|写|读|说|用|解|设置|配置|安装|修|排查|翻译|操作)|报错/;

/** 只看本轮点名或私聊正文，历史、昵称和引用里的提问不影响发送。 */
export function smartPacing(targets: string[], allowSticker: boolean): SmartPacing {
  const help = targets.some((message) => HELP.test(stripSpeakerPrefix(message)));
  return { initiative: !targets.length, allowSticker, help };
}

// 保护代码、网址、引号内的原话和方括号标记，包括内部的 ||。
const TOKENS = /\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\x60\n]*\x60|https?:\/\/[^\s|]+|「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"|（[^）]*）|\([^)]*\)|\[表情[:：]([^\]\n]*)\]|\[[^\]\n]*\]|\|\||\r?\n/g;
const TURN = /^(?:不过|可是|但是|要不然|要是|结果|其实|算了|那还是|等等)/;
const PROTECTED = /[\x60「『“"（(]|\[|https?:\/\/|[A-Za-z]{3,}\s+[A-Za-z]/;
const BREAK = /[，。！？；…]+\s*|\s+|(?=不过|但是|要不然|那还是)/gu;

// 仅收拢短句中明显相连的两半，保留问答、改口、引文和笑点前的停顿。
function joinShort(left: string, right: string): string | null {
  if ([...left, ...right].length >= CHAT_TARGET || PROTECTED.test(left + right)
    || /[。！？!?…吗么]$/.test(left) || TURN.test(right) || /^(?:…|才不|不对|才怪)/.test(right)) return null;
  if (/(?:因为|如果|只要|为了|有点|稍微|真的很)$/.test(left)
    || /^(?:的话|而已|就能|就可以)/.test(right)) return left + right;
  if (/(?:一点|一下|一次)$/.test(left) && /^也不是不行/.test(right)) return left + right;
  if (/^(?:所以|就会|也要|也得|也可以|[\p{Script=Han}]{1,2}也(?:要|会|能|绝对))/u.test(right)
    || (/[啦吧呀嘛]$/.test(left) && /^(?:快|记得|早点|别忘了)/.test(right))) return `${left} ${right}`;
  return null;
}

function naturalBreak(text: string, alreadySplit: boolean, help: boolean): string[] | null {
  // 较长的技术内容、引用和链接交给显式分隔符。找不到停顿时整句保留。
  if (text.length > 256 || [...text].length <= (help ? HELP_TARGET : CHAT_TARGET)) return null;
  if (PROTECTED.test(text)) return null;
  let best: string[] | null = null;
  let score = Infinity;
  Array.from(text.matchAll(BREAK)).forEach((match) => {
    const pos = match.index! + match[0].length;
    const left = text.slice(0, pos).trim();
    const right = text.slice(pos).trim();
    const a = [...left].length;
    const b = [...right].length;
    if (a < 4 || b < 4 || /^[，。！？；…]/.test(right)) return;
    if (/[\da-zA-Z]$/.test(left) && /^[\da-zA-Z]/.test(right)) return;
    if (!match[0] && (!/[啦呢呀嘛吧了啊哦诶哇的]$/.test(left) || /\s/.test(text))) return;
    const step = /^(?:再|然后|接着|最后|第二步|第三步|例如|比如)/.test(right);
    const strong = TURN.test(right) || /[。！？；]/.test(match[0]) || (help && step);
    if (help && !strong) return;
    if (alreadySplit && !strong && Math.min(a, b) < 6) return;
    const cost = Math.max(a, b) - (strong ? 5 : 0) - (/[啦呢呀嘛吧啊哦]$/.test(left) ? 3 : 0);
    if (cost < score) {
      best = [left, right];
      score = cost;
    }
  });
  return best;
}

/** 优先使用模型的断句，修复短句碎片，再给长句找停顿。表情在正文之后单独发送。 */
export function smartBubbles(text: string, pacing: SmartPacing): string[] {
  if (text.trim() === '[SKIP]') return [];
  const parts: string[] = [];
  let sticker = '';
  let current = '';
  let start = 0;
  for (const match of text.matchAll(TOKENS)) {
    const token = match[0];
    current += text.slice(start, match.index);
    start = match.index! + token.length;
    if (match[1] !== undefined) {
      if (!sticker && pacing.allowSticker && !pacing.initiative && !pacing.help) sticker = stickerCode(match[1].trim());
    } else if (token === '||' || token.endsWith('\n')) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += token;
    }
  }
  current += text.slice(start);
  if (current.trim()) parts.push(current.trim());
  if (pacing.initiative) return parts.length ? [parts.join(' ')] : [];

  if (parts.length === 2 && !pacing.help) {
    const joined = joinShort(parts[0], parts[1]);
    if (joined) parts.splice(0, 2, joined);
  }
  if (parts.length > MAX_TEXT) parts.splice(MAX_TEXT - 1, Infinity, parts.slice(MAX_TEXT - 1).join(' '));
  while (parts.length < MAX_TEXT) {
    const candidates = parts.map((part, index) => ({ index, part })).sort((a, b) => b.part.length - a.part.length);
    const didSplit = candidates.some(({ part, index }) => {
      const split = naturalBreak(part, parts.length > 1, !!pacing.help);
      if (!split) return false;
      parts.splice(index, 1, ...split);
      return true;
    });
    if (!didSplit) break;
  }
  if (sticker && parts.length) parts.push(sticker);
  return parts;
}
