export interface FormattedMessage {
  /** OneBot 消息 ID 和毫秒时间戳，只用于本地会话调度与备份 */
  messageId?: number;
  timestamp?: number;
  /** 消息角色 */
  role: 'user' | 'assistant';
  /** 消息的userId */
  userId: number;
  /** 是否提到了bot */
  isMentionMe: boolean;
  /** 文本消息 */
  message: string;
  /** 图片URL */
  imgUrl?: string;
  /** 被引用消息里的图片URL。只在 bot 本地用（改图取底图），不会下发给服务端 */
  refImgUrl?: string;
  /** bot 群聊发言的触发方式：true 为主动插话，false 为被 @ / 被回复后的应答 */
  initiative?: boolean;
  /** 主动插话当次实际使用的触发概率 */
  chance?: number;
  /** 这次回复模型主动调了几次召回工具，0 次时不带此字段 */
  toolCalls?: number;
  /** 这次回复额外认出并注入了几位被提到但没发言的群友，0 或未注入时不带此字段 */
  mentionHits?: number;
}
