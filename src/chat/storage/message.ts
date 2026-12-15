import fs from 'fs';
import path from 'path';
import type { FormattedMessage } from '@/types/message';
import { printError } from '@/utils/print';
import { STICKER_MARK } from '@/utils/msgCode';
import { backupDateKey, CHAT_BACKUP_DIR } from '@/memory/backup';
import { CONTEXT_SIZE, RecentExchanges } from '../context';

export { backupDateKey, CHAT_BACKUP_DIR };

const BACKUP_RETRY_DELAYS = [50, 150, 300, 600, 1000];
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

function isRetryableFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && RETRYABLE_FS_CODES.has(code);
}

/**
 * bot 自己的发言在备份日志里额外标注触发方式、工具调用次数与点名注入条数：
 * `[0][主动 0.12]内容`、`[0][被动][工具 2][点名 1]内容`。
 * 供离线统计区分主动插话与被 @ 应答，以及核对工具/点名的触发频率。
 *
 * 旧日志里的 `[旧账 N]` 是同一个位置上的前身（关键词预注入时代），解析侧仍然认它
 */
function backupTriggerMark(msg: FormattedMessage): string {
  const marks: string[] = [];
  if (msg.initiative !== undefined) {
    marks.push(msg.initiative ? `[主动 ${msg.chance ?? 0}]` : '[被动]');
  }
  if (msg.toolCalls) marks.push(`[工具 ${msg.toolCalls}]`);
  if (msg.mentionHits) marks.push(`[点名 ${msg.mentionHits}]`);
  return marks.join('');
}

export class MessageStorage {
  readonly exchanges = new RecentExchanges();

  constructor(private readonly backupDir = CHAT_BACKUP_DIR) {}

  /** 私聊消息对话记录 (key: qq) */
  private privateChatConversations = new Map<number, FormattedMessage[]>();

  /** 群消息对话记录  (key: groupId) */
  private groupChatConversations = new Map<number, FormattedMessage[]>();

  // 跟随会话数组的生命周期。即使群友刷屏挤掉了旧回复，也要等两次实际回复。
  private stickerWait = new WeakMap<FormattedMessage[], number>();

  /** 瞬时文件锁重试队列，按文件保序暂存未落盘行 */
  private pendingBackups = new Map<string, { lines: string[]; attempt: number }>();

  canSendSticker(kind: 'group' | 'private', id: number) {
    const messages = (kind === 'group' ? this.groupChatConversations : this.privateChatConversations).get(id);
    return !messages || !this.stickerWait.get(messages);
  }

  /** 获取传给模型的最近上下文，最多 20 条 */
  private getRecentContext(history: FormattedMessage[]): FormattedMessage[] {
    return history.slice(-CONTEXT_SIZE);
  }

  private writeBackupFile(file: string, content: string) {
    if (!fs.existsSync(this.backupDir)) fs.mkdirSync(this.backupDir, { recursive: true });
    fs.appendFileSync(file, content, 'utf8');
  }

  private scheduleBackupRetry(file: string) {
    const pending = this.pendingBackups.get(file);
    if (!pending) return;
    const delay = BACKUP_RETRY_DELAYS[pending.attempt];
    pending.attempt += 1;
    setTimeout(() => this.flushPendingBackup(file), delay);
  }

  private flushPendingBackup(file: string) {
    const pending = this.pendingBackups.get(file);
    if (!pending) return;
    try {
      this.writeBackupFile(file, pending.lines.join(''));
      this.pendingBackups.delete(file);
    } catch (e) {
      if (isRetryableFsError(e) && pending.attempt < BACKUP_RETRY_DELAYS.length) {
        this.scheduleBackupRetry(file);
        return;
      }
      this.pendingBackups.delete(file);
      printError('[MessageStorage] 备份群聊记录失败', e);
    }
  }

  /** 单条顺序追加，清缓存或重启不需要再补写尾部。续行缩进防止被解析为新消息。 */
  private backupGroupMessage(groupId: number, msg: FormattedMessage) {
    const day = backupDateKey(new Date(Number.isFinite(msg.timestamp) ? msg.timestamp! : Date.now()));
    const file = path.join(this.backupDir, `${groupId}_${day}.txt`);
    const body = msg.message.replace(/\r\n?|\n/g, '\n ');
    const line = `[${msg.userId}]${backupTriggerMark(msg)}${body}\n`;

    const pending = this.pendingBackups.get(file);
    if (pending) {
      pending.lines.push(line);
      return;
    }

    try {
      this.writeBackupFile(file, line);
    } catch (e) {
      if (isRetryableFsError(e)) {
        // Windows 瞬时文件锁常见于实时扫描，暂存同文件队列按序重试
        this.pendingBackups.set(file, { lines: [line], attempt: 0 });
        this.scheduleBackupRetry(file);
        return;
      }
      printError('[MessageStorage] 备份群聊记录失败', e);
    }
  }

  /** 向指定会话记录中追加消息并裁剪 */
  private appendChatMessage(
    store: Map<number, FormattedMessage[]>,
    key: number,
    msg: FormattedMessage,
  ) {
    if (!store.has(key)) {
      store.set(key, []);
    }
    const history = store.get(key)!;

    history.push(msg);
    if (msg.role === 'assistant') {
      const wait = this.stickerWait.get(history) ?? 0;
      if (msg.message.search(STICKER_MARK) >= 0) this.stickerWait.set(history, 2);
      else if (wait) this.stickerWait.set(history, wait - 1);
    }

    if (history.length > CONTEXT_SIZE) history.shift();
  }

  /** 添加某qq私聊会话记录 */
  addPrivateChatMessage(userId: number, msg: FormattedMessage) {
    this.appendChatMessage(this.privateChatConversations, userId, msg);
  }

  /** 获取某qq私聊会话记录 */
  getPrivateChatMessage(userId: number): FormattedMessage[] {
    return this.getRecentContext(this.privateChatConversations.get(userId) || []);
  }

  /** 添加某群会话记录 */
  addGroupChatConversations(groupId: number, msg: FormattedMessage) {
    this.backupGroupMessage(groupId, msg);
    this.appendChatMessage(this.groupChatConversations, groupId, msg);
  }

  /** 获取某群会话记录 */
  getGroupChatConversations(groupId: number): FormattedMessage[] {
    return this.getRecentContext(this.groupChatConversations.get(groupId) || []);
  }


  /** 清理所有会话缓存 */
  cleanChatConversations() {
    this.exchanges.clear();
    this.privateChatConversations.clear();
    this.groupChatConversations.clear();
  }
}

export default new MessageStorage();
