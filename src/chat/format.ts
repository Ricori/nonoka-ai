import { getImgs, hasImage } from '@/utils/function';
import { hasAtUser, transformCQCodes } from '@/utils/msgCode';
import { BOT_NAME_ALIASES } from '@/constants';
import { SimpleMessageData } from '@/types/event';
import { FormattedMessage } from '@/types/message';

/** 将消息中的CQ码转换为对 LLM 友好的占位文本 */
function clean(rawText: string, cleanImage = false) {
  const text = transformCQCodes(rawText, (cq) => {
    switch (cq.type) {
      case 'face': return '[表情]';
      case 'video': return '[视频]';
      case 'record': return '[语音]';
      case 'forward': return '[聊天记录]';
      case 'json': {
        const desc = (cq.data.get('data') || '').match(/"desc"\s*:\s*"([^"]+)"/);
        return desc ? `分享了文章《${desc[1]}》` : '[卡片消息]';
      }
      case 'at':
      case 'reply':
        return '';
      case 'image':
        // 非 cleanImage 时保留原始图片CQ码，由后续逻辑决定去留
        return cleanImage ? '[图片]' : null;
      default:
        return null;
    }
  });
  return text.trimStart();
}


type ImgInfo = { file?: string, file_size?: string, summary?: string, sub_type?: string };

/** 表情判定：光看大小不够，大于50kb的动图/商城表情也得算表情，不算「图片」 */
function isStickerImg(img: ImgInfo) {
  // sub_type 非 0 即表情包/商城表情/收藏表情/贴图，正常照片是 0（或没这字段）
  if (img.sub_type && img.sub_type !== '0') return true;
  // QQ 只给表情带 summary（[动画表情]、商城表情名等），正常图片是空或 [图片]
  if (img.summary && img.summary !== '[图片]') return true;
  // 动图基本都是表情，体积再大也一样
  if (/\.gif$/i.test(img.file || '')) return true;
  return Number(img.file_size || 0) < 50 * 1024;
}

/** 取被引用消息里的图片URL。改图要拿它当底图，正文里那句 `[之前的图片]` 只是给模型看的占位 */
function getRefImgUrl(replyMessage?: SimpleMessageData): string | undefined {
  if (!replyMessage || !hasImage(replyMessage.message)) return undefined;
  const img = getImgs(replyMessage.message, true)[0];
  return isStickerImg(img) ? undefined : img.url;
}

export function formatMessage(
  params: {
    selfId: number,
    userId: number,
    nickName: string,
    rawMessage: string,
    replyMessage?: SimpleMessageData,
    cleanImage: boolean
  },
): FormattedMessage {
  const {
    selfId, userId, nickName, rawMessage, replyMessage, cleanImage = false,
  } = params;

  let isMentionMe = hasAtUser(rawMessage, selfId);

  // 包含名字（或别名）也算被提到
  if (BOT_NAME_ALIASES.some((alias) => rawMessage.includes(alias))) {
    isMentionMe = true;
  }

  let prefix = '';

  // 四个 return 分支都要带上，别只加在其中一个
  const ref = getRefImgUrl(replyMessage);
  const refImgUrl = ref ? { refImgUrl: ref } : {};

  if (replyMessage) {
    const isBot = replyMessage.sender.user_id === selfId; // 是否引用自己的消息
    if (isBot) {
      isMentionMe = true;
    }
    prefix = `[${nickName}]回复了${isBot ? '我' : replyMessage.sender.nickname || ''}的消息`;
    const rtext = transformCQCodes(clean(replyMessage.message), (cq) => (cq.type === 'image' ? '[之前的图片]' : null));
    prefix += `(${rtext.slice(0, 90)})，说：`;
  } else {
    prefix = `[${nickName}]${isMentionMe ? '提到我' : ''}说：`;
  }


  if (!hasImage(rawMessage)) {
    return {
      role: 'user', userId, isMentionMe, message: prefix + clean(rawMessage), ...refImgUrl,
    };
  }

  if (cleanImage) {
    return {
      role: 'user', userId, isMentionMe, message: prefix + clean(rawMessage, true), ...refImgUrl,
    };
  }

  const img = getImgs(rawMessage, true)[0];

  if (isStickerImg(img)) {
    // 判定为表情的降成纯文本
    const text = transformCQCodes(clean(rawMessage), (cq) => (cq.type === 'image' ? '[表情]' : null)).trim();
    return {
      role: 'user', userId, isMentionMe, message: prefix + text, ...refImgUrl,
    };
  }

  return {
    role: 'user',
    userId,
    isMentionMe,
    message: prefix + clean(rawMessage, true),
    imgUrl: img.url,
    ...refImgUrl,
  };
}


export function formatAssistantMessage(
  text: string,
  initiative?: boolean,
  chance?: number | null,
  toolCalls = 0,
  mentionHits = 0,
): FormattedMessage {
  return {
    role: 'assistant',
    userId: 0,
    isMentionMe: false,
    message: text,
    ...(initiative === undefined ? {} : { initiative }),
    // 概率是浮点乘出来的，截断到 4 位免得日志里全是长尾数
    ...(chance === undefined || chance === null ? {} : { chance: Number(chance.toFixed(4)) }),
    ...(toolCalls > 0 ? { toolCalls } : {}),
    ...(mentionHits > 0 ? { mentionHits } : {}),
  };
}

export function formatInitiativePromptMessage(): FormattedMessage {
  return {
    role: 'user',
    userId: 0,
    isMentionMe: false,
    message: '（System：群友并没有@你，通常请顺着当下话题简短插一句，不熟也可以好奇追问。只有明显不宜打扰，如正在倾诉隐私或明确要求安静时，才只输出 [SKIP]）',
  };
}


/**
 * 出图状态提示（还在画 / 已发出 / 画崩了），正文由 imageGen/tools.ts 的 getDrawNotice 给出。
 * 不写死回复文案，交给模型自己用乃乃香的语气说
 */
export function formatDrawNoticeMessage(notice: string): FormattedMessage {
  return {
    role: 'user',
    userId: 0,
    isMentionMe: false,
    message: `（System：${notice}）`,
  };
}

/** 提问者当前在本群的待触发提醒摘要，方便对方要求取消或改时间 */
export function formatReminderNoticeMessage(notice: string): FormattedMessage {
  return {
    role: 'user',
    userId: 0,
    isMentionMe: false,
    message: `（System：${notice}）`,
  };
}

/** 定时任务到期时的唤醒提示：引导乃乃香结合当前聊天与实时查询完成托付 */
export function formatReminderWakeupMessage(params: {
  nick: string;
  task: string;
  contextNote: string;
  createdAtText: string;
}): FormattedMessage {
  const note = params.contextNote ? `（当时背景：${params.contextNote}）` : '';
  return {
    role: 'user',
    userId: 0,
    isMentionMe: false,
    message: `（System：【定时提醒到期】你在北京时间 ${params.createdAtText} 答应过 [${params.nick}]：${params.task}${note}。`
      + '请结合上面最新的群聊记录自然开口完成这次提醒，系统会自动在第一条消息前 @ 对方，不要自己写 @。'
      + '若需要了解最新动态（如开播、赛况、天气、维护状态等）可直接联网查询后再说；'
      + '若从最新聊天看出事情明显已经办妥或对方已取消，可顺嘴打趣收尾，或仅在明显不宜打扰时输出 [SKIP]。）',
  };
}

export function formatUserMemoryPromptMessage(userMemoryContext: string, marked = false): FormattedMessage | null {
  if (userMemoryContext === '') return null;
  return {
    role: 'user',
    userId: 0,
    isMentionMe: false,
    message: `（System：【群友档案】自然运用，勿提档案或逐条复述。\n${userMemoryContext}${marked ? '' : '\n回复上面最后一位群友'}）`,
  };
}
