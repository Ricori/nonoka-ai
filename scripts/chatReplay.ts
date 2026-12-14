import fs from 'node:fs';
import path from 'node:path';
import { compactGroupHistory, CONTEXT_SIZE, replyHistory } from '@/chat/context';
import type { FormattedMessage } from '@/types/message';
import { CHAT_BACKUP_DIR } from '@/memory/backup';

/** 离线回放只统计消息位置。备份没有生成起点，不能据此推断答错率。 */
const dir = path.resolve(process.argv[2] || CHAT_BACKUP_DIR);
const files = fs.readdirSync(dir).filter((f) => /^\d+_\d{8}\.txt$/.test(f));
const dates = files.map((f) => f.slice(-12, -4)).sort();
if (!dates.length) throw new Error('没有找到聊天备份文件');
const days = Number(process.argv[3] ?? 30);
if (!Number.isInteger(days) || days < 1) throw new Error('天数必须是正整数');
const end = dates.at(-1)!;
const start = new Date(Date.UTC(+end.slice(0, 4), +end.slice(4, 6) - 1, +end.slice(6) - days + 1))
  .toISOString().slice(0, 10).replace(/-/g, '');
const stats = {
  start,
  end,
  files: 0,
  rows: 0,
  passive: 0,
  identifiable: 0,
  differentSpeaker: 0,
  multiple: 0,
  outsideLastFive: 0,
  targetRetained: 0,
  chronological: 0,
  compactTargetRetained: 0,
  compactChronological: 0,
  shorterWindows: 0,
  originalMessages: 0,
  compactMessages: 0,
  initiative: 0,
  eligible: 0,
  followed: 0,
};

for (const file of files.filter((f) => f.slice(-12, -4) >= start)) {
  stats.files++;
  const rows: FormattedMessage[] = [];
  const raw = fs.readFileSync(path.join(dir, file), 'utf8');
  for (const [, id, message] of raw.matchAll(/^\[(\d+)\](.*)/gm)) {
    rows.push({
      role: id === '0' ? 'assistant' : 'user',
      userId: Number(id),
      isMentionMe: id !== '0' && /^\[[^\]]*\](?:提到我说：|回复了我的消息)/.test(message),
      message,
    });
  }
  stats.rows += rows.length;
  const position = new Map(rows.map((row, index) => [row, index]));
  let targets: FormattedMessage[] = [];
  rows.forEach((m, i) => {
    if (m.role === 'user') {
      if (m.isMentionMe) targets.push(m);
      return;
    }
    if (m.message.startsWith('[主动')) {
      stats.initiative++;
      if (i + 6 < rows.length) {
        stats.eligible++;
        if (rows.slice(i + 1, i + 7).some((r) => r.isMentionMe)) stats.followed++;
      }
    } else if (m.message.startsWith('[被动]')) {
      stats.passive++;
      const last = targets.at(-1);
      if (last) {
        stats.identifiable++;
        if (rows[i - 1].userId !== last.userId) stats.differentSpeaker++;
        if (targets.length > 1) stats.multiple++;
        const history = rows.slice(Math.max(0, i - CONTEXT_SIZE), i);
        if (!history.slice(-5).includes(last)) stats.outsideLastFive++;
        const batch = targets.slice(-CONTEXT_SIZE);
        const replay = replyHistory(history, batch);
        const compact = compactGroupHistory(replay, batch);
        stats.originalMessages += replay.length;
        stats.compactMessages += compact.length;
        if (compact.length < replay.length) stats.shorterWindows++;
        if (batch.every((t) => compact.includes(t) && compact.indexOf(t) === compact.lastIndexOf(t))) {
          stats.compactTargetRetained++;
        }
        if (compact.every((t, j) => !j || position.get(compact[j - 1])! < position.get(t)!)) stats.compactChronological++;
        if (batch.every((t) => replay.includes(t) && replay.indexOf(t) === replay.lastIndexOf(t))) {
          stats.targetRetained++;
        }
        if (replay.every((t, j) => !j || position.get(replay[j - 1])! < position.get(t)!)) stats.chronological++;
      }
    }
    targets = [];
  });
}
console.log(JSON.stringify(stats, null, 2));
