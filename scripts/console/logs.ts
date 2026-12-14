import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import type http from 'http';
import {
  BOTS, BOT_MAP, TAIL_LINES, type BotRuntime,
} from './config';

/** 订阅「全部」合并日志流的 SSE 客户端 */
const allClients = new Set<http.ServerResponse>();

function writeSse(res: http.ServerResponse, line: string) {
  if (res.writableEnded) return;
  try {
    res.write(`data: ${line.replace(/\n/g, '\\n')}\n\n`);
  } catch {
    /* 连接已关闭时忽略，由 req.on('close') 清理 */
  }
}

/** 广播某机器人的一条日志到该机器人订阅者和「全部」订阅者 */
export function broadcastBot(bot: BotRuntime, tag: string, line: string) {
  const singleText = `[${tag}] ${line}`;
  const allText = `[${bot.id}][${tag}] ${line}`;
  for (const res of bot.clients) writeSse(res, singleText);
  for (const res of allClients) writeSse(res, allText);
}

/** 解析 ?bot= 参数：缺省返回默认机器人，all 返回 'all'，非法返回 null */
export function resolveTarget(url: URL): BotRuntime | 'all' | null {
  const raw = url.searchParams.get('bot');
  if (!raw) return BOTS[0];
  if (raw === 'all') return 'all';
  return BOT_MAP.get(raw) ?? null;
}

/** 读取一个文件的全部文本行，自动识别 .gz（pm2-logrotate 压缩后的归档） */
export function readAllLines(file: string): string[] {
  try {
    const buf = fs.readFileSync(file);
    const text = file.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    return text.split(/\r?\n/).filter((l) => l.length > 0);
  } catch {
    return [];
  }
}

function readLastLines(file: string, n: number): string[] {
  return readAllLines(file).slice(-n);
}

export interface ArchiveEntry {
  bot: string;
  botLabel: string;
  name: string;
  abs: string;
  tag: string;
  mtime: number;
  size: number;
}

function listFileArchives(bot: BotRuntime, file: string): ArchiveEntry[] {
  const dir = path.dirname(file);
  const base = path.basename(file, '.log');
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((name) => name.startsWith(`${base}__`) && (name.endsWith('.log') || name.endsWith('.log.gz')))
    .map((name) => {
      const abs = path.join(dir, name);
      let mtime = 0;
      let size = 0;
      try {
        const st = fs.statSync(abs);
        mtime = st.mtimeMs;
        size = st.size;
      } catch {
        /* 文件可能刚好被删，忽略 */
      }
      return {
        bot: bot.id,
        botLabel: bot.label,
        name,
        abs,
        tag: path.basename(file),
        mtime,
        size,
      };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

export function listBotArchives(bot: BotRuntime): ArchiveEntry[] {
  return bot.files.flatMap((file) => listFileArchives(bot, file));
}

function readLastLinesWithHistory(bot: BotRuntime, file: string, n: number): string[] {
  let lines = readLastLines(file, n);
  const archives = listFileArchives(bot, file);
  for (const { abs } of archives) {
    if (lines.length >= n) break;
    const need = n - lines.length;
    lines = readAllLines(abs).slice(-need).concat(lines);
  }
  return lines;
}

function extractTime(line: string): number | null {
  const m = line.match(/^\[?(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?)/);
  if (!m) return null;
  const t = Date.parse(m[1].replace(' ', 'T'));
  return Number.isNaN(t) ? null : t;
}

interface TailSource {
  bot: BotRuntime;
  file: string;
  prefix: string;
}

interface MergedLine {
  prefix: string;
  line: string;
  time: number | null;
  fileIdx: number;
  idx: number;
}

function readMergedTail(sources: TailSource[], n: number): MergedLine[] {
  const merged: MergedLine[] = [];
  sources.forEach(({ bot, file, prefix }, fileIdx) => {
    let lastTime: number | null = null;
    readLastLinesWithHistory(bot, file, n).forEach((line, idx) => {
      const time = extractTime(line) ?? lastTime;
      if (time != null) lastTime = time;
      merged.push({ prefix, line, time, fileIdx, idx });
    });
  });
  merged.sort((a, b) => {
    if (a.time != null && b.time != null) return a.time - b.time || a.fileIdx - b.fileIdx || a.idx - b.idx;
    if (a.time == null && b.time == null) {
      return a.fileIdx - b.fileIdx || a.idx - b.idx;
    }
    return a.time == null ? -1 : 1;
  });
  return merged.slice(-n);
}

function watchFile(bot: BotRuntime, file: string) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    size = 0;
  }

  const tag = path.basename(file);
  let reading = false;

  const onChange = () => {
    if (reading) return;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return;
    }
    if (stat.size < size) size = 0;
    if (stat.size <= size) return;

    const start = size;
    const end = stat.size;
    size = end;
    reading = true;

    const stream = fs.createReadStream(file, { start, end: end - 1 });
    let buf = '';
    stream.on('data', (chunk) => {
      buf += chunk.toString('utf8');
    });
    stream.on('end', () => {
      reading = false;
      buf
        .split(/\r?\n/)
        .filter((l) => l.length > 0)
        .forEach((l) => broadcastBot(bot, tag, l));
    });
    stream.on('error', () => {
      reading = false;
      if (size === end) size = start;
    });
  };

  try {
    const watcher = fs.watch(file, { persistent: true }, onChange);
    watcher.on('error', () => {
      /* 文件轮转或被删除时靠轮询兜底 */
    });
  } catch {
    /* 文件可能还不存在，靠轮询 */
  }
  setInterval(onChange, 1000);
}

export function startLogWatchers() {
  BOTS.forEach((bot) => bot.files.forEach((file) => watchFile(bot, file)));
}

export function handleLogStream(req: http.IncomingMessage, res: http.ServerResponse, target: BotRuntime | 'all') {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');

  const sources: TailSource[] = target === 'all'
    ? BOTS.flatMap((bot) => bot.files.map((file) => ({ bot, file, prefix: `[${bot.id}][${path.basename(file)}]` })))
    : target.files.map((file) => ({ bot: target, file, prefix: `[${path.basename(file)}]` }));

  for (const { prefix, line } of readMergedTail(sources, TAIL_LINES)) {
    writeSse(res, `${prefix} ${line}`);
  }

  const bucket = target === 'all' ? allClients : target.clients;
  bucket.add(res);
  const ka = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 25000);
  req.on('close', () => {
    clearInterval(ka);
    bucket.delete(res);
  });
}
