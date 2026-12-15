import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import zlib from 'zlib';
import type http from 'http';
import {
  BOTS, BOT_MAP, TAIL_LINES, type BotRuntime,
} from './config';

const gunzipAsync = promisify(zlib.gunzip);

const CHUNK_SIZE = 64 * 1024;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const ARCHIVE_CACHE_TTL_MS = 10_000;
const GZ_CACHE_TTL_MS = 60_000;
const GZ_CACHE_MAX = 4;
const PRUNE_SLACK_MS = 5 * 60 * 1000;

interface SseClient {
  res: http.ServerResponse;
  ready: boolean;
  pending: string[];
  recentTail: Set<string>;
}

/** 订阅「全部」合并日志流的 SSE 客户端 */
const allClients = new Set<SseClient>();
const botClients = new Map<string, Set<SseClient>>();

function getBotClientSet(botId: string): Set<SseClient> {
  let set = botClients.get(botId);
  if (!set) {
    set = new Set();
    botClients.set(botId, set);
  }
  return set;
}

function writeRawSse(res: http.ServerResponse, line: string) {
  if (res.writableEnded) return;
  try {
    res.write(`data: ${line.replace(/\n/g, '\\n')}\n\n`);
  } catch {
    /* 连接已关闭时忽略，由 req.on('close') 清理 */
  }
}

function pushClientLine(client: SseClient, text: string) {
  if (client.res.writableEnded) return;
  if (!client.ready) {
    client.pending.push(text);
    if (client.pending.length > 500) client.pending.shift();
    return;
  }
  writeRawSse(client.res, text);
}

/** 广播某机器人的一条日志到该机器人订阅者和「全部」订阅者 */
export function broadcastBot(bot: BotRuntime, tag: string, line: string) {
  const singleText = `[${tag}] ${line}`;
  const allText = `[${bot.id}][${tag}] ${line}`;
  for (const client of getBotClientSet(bot.id)) pushClientLine(client, singleText);
  for (const client of allClients) pushClientLine(client, allText);
}

/** 解析 ?bot= 参数：缺省返回默认机器人，all 返回 'all'，非法返回 null */
export function resolveTarget(url: URL): BotRuntime | 'all' | null {
  const raw = url.searchParams.get('bot');
  if (!raw) return BOTS[0];
  if (raw === 'all') return 'all';
  return BOT_MAP.get(raw) ?? null;
}

/** 读取一个文件的全部文本行，自动识别 .gz（保留给兼容接口使用） */
export function readAllLines(file: string): string[] {
  try {
    const buf = fs.readFileSync(file);
    const text = file.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    return text.split(/\r?\n/).filter((l) => l.length > 0);
  } catch {
    return [];
  }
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

interface ArchiveCacheItem {
  expiresAt: number;
  entries: ArchiveEntry[];
}

const archiveCache = new Map<string, ArchiveCacheItem>();

interface LightArchiveItem {
  name: string;
  abs: string;
  mtime: number | null;
}

const lightArchiveCache = new Map<string, { expiresAt: number; entries: LightArchiveItem[] }>();

/** 从 pm2-logrotate 文件名 `base__YYYY-MM-DD_HH-MM-SS.log(.gz)` 解析归档时间 */
function parseArchiveTimeFromName(name: string): number | null {
  const m = name.match(/__(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.log(?:\.gz)?$/);
  if (!m) return null;
  const ts = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`);
  return Number.isNaN(ts) ? null : ts;
}

/** 轻量归档索引（基于文件名时间排序，避免每次翻页对上百个归档做 stat） */
async function listFileArchivesLight(bot: BotRuntime, file: string): Promise<LightArchiveItem[]> {
  const key = `${bot.id}:${file}`;
  const cached = lightArchiveCache.get(key);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.entries;

  const dir = path.dirname(file);
  const base = path.basename(file, '.log');
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return [];
  }

  const entries: LightArchiveItem[] = names
    .filter((name) => name.startsWith(`${base}__`) && (name.endsWith('.log') || name.endsWith('.log.gz')))
    .map((name) => ({
      name,
      abs: path.join(dir, name),
      mtime: parseArchiveTimeFromName(name),
    }))
    .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0) || b.name.localeCompare(a.name));

  lightArchiveCache.set(key, { expiresAt: now + ARCHIVE_CACHE_TTL_MS, entries });
  return entries;
}

async function listFileArchivesAsync(bot: BotRuntime, file: string): Promise<ArchiveEntry[]> {
  const key = `${bot.id}:${file}`;
  const cached = archiveCache.get(key);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.entries;

  const dir = path.dirname(file);
  const base = path.basename(file, '.log');
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return [];
  }

  const matched = names.filter(
    (name) => name.startsWith(`${base}__`) && (name.endsWith('.log') || name.endsWith('.log.gz')),
  );

  const tag = path.basename(file);
  const entries = await Promise.all(
    matched.map(async (name): Promise<ArchiveEntry> => {
      const abs = path.join(dir, name);
      let mtime = parseArchiveTimeFromName(name) ?? 0;
      let size = 0;
      try {
        const st = await fs.promises.stat(abs);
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
        tag,
        mtime,
        size,
      };
    }),
  );

  entries.sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
  archiveCache.set(key, { expiresAt: now + ARCHIVE_CACHE_TTL_MS, entries });
  return entries;
}

export async function listBotArchivesAsync(bot: BotRuntime): Promise<ArchiveEntry[]> {
  const lists = await Promise.all(bot.files.map((file) => listFileArchivesAsync(bot, file)));
  return lists.flat();
}

export function listBotArchives(bot: BotRuntime): ArchiveEntry[] {
  return bot.files.flatMap((file) => {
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
          /* ignore */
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
  });
}

interface IndexedLine {
  text: string;
  /** 普通文件为行首绝对字节偏移，.gz 文件为行号 */
  startOffset: number;
}

export interface TailChunkResult {
  lines: IndexedLine[];
  nextOffset: number;
  hasMore: boolean;
}

interface GzCacheEntry {
  sig: string;
  expiresAt: number;
  lines: string[];
}

const gzCache = new Map<string, GzCacheEntry>();

async function readGzLinesCached(file: string): Promise<string[]> {
  try {
    const st = await fs.promises.stat(file);
    const sig = `${st.mtimeMs}:${st.size}`;
    const now = Date.now();
    const hit = gzCache.get(file);
    if (hit && hit.sig === sig && hit.expiresAt > now) return hit.lines;

    const raw = await fs.promises.readFile(file);
    const text = (await gunzipAsync(raw)).toString('utf8');
    const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
    if (gzCache.size >= GZ_CACHE_MAX) {
      const oldestKey = gzCache.keys().next().value;
      if (oldestKey) gzCache.delete(oldestKey);
    }
    gzCache.set(file, { sig, expiresAt: now + GZ_CACHE_TTL_MS, lines });
    return lines;
  } catch {
    return [];
  }
}

/** 按字节倒序分块读取普通日志末尾 N 行，保证不在 UTF-8 字符中间截断 */
export async function readFileTailChunk(
  file: string,
  limit: number,
  beforeOffset?: number,
): Promise<TailChunkResult> {
  if (limit <= 0) return { lines: [], nextOffset: beforeOffset ?? 0, hasMore: false };

  if (file.endsWith('.gz')) {
    const all = await readGzLinesCached(file);
    const end = beforeOffset == null || beforeOffset < 0 ? all.length : Math.min(beforeOffset, all.length);
    const start = Math.max(0, end - limit);
    const lines: IndexedLine[] = [];
    for (let i = start; i < end; i += 1) {
      lines.push({ text: all[i], startOffset: i });
    }
    return { lines, nextOffset: start, hasMore: start > 0 };
  }

  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(file, 'r');
  } catch {
    return { lines: [], nextOffset: 0, hasMore: false };
  }

  try {
    const st = await fh.stat();
    const end = beforeOffset == null || beforeOffset < 0 ? st.size : Math.min(beforeOffset, st.size);
    if (end <= 0) return { lines: [], nextOffset: 0, hasMore: false };

    const chunks: Buffer[] = [];
    let pos = end;
    let totalBytes = 0;
    let nonEmptyLines = 0;
    let inLineHasNonCr = false;

    while (pos > 0 && totalBytes < MAX_SCAN_BYTES) {
      const readLen = Math.min(CHUNK_SIZE, pos);
      pos -= readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, pos);
      if (bytesRead <= 0) break;
      const slice = bytesRead === readLen ? buf : buf.subarray(0, bytesRead);
      chunks.push(slice);
      totalBytes += bytesRead;

      // 从右往左统计非空行数量，凑够 limit + 1 行（确保最前一行前有换行符）即可停读
      for (let i = slice.length - 1; i >= 0; i -= 1) {
        const b = slice[i];
        if (b === 0x0a) {
          if (inLineHasNonCr) {
            nonEmptyLines += 1;
            inLineHasNonCr = false;
          }
        } else if (b !== 0x0d) {
          inLineHasNonCr = true;
        }
      }
      if (nonEmptyLines > limit) break;
    }

    chunks.reverse();
    const combined = Buffer.concat(chunks);
    const baseOffset = pos;

    // 拆出完整行段（若 baseOffset > 0，第 0 段可能从行中截断，需跳过）
    const segments: Array<{ start: number; end: number }> = [];
    let segStart = 0;
    if (baseOffset > 0) {
      const firstNl = combined.indexOf(0x0a);
      if (firstNl < 0) {
        // 超过 MAX_SCAN_BYTES 仍无换行，直接作为单行返回
        segStart = 0;
      } else {
        segStart = firstNl + 1;
      }
    }

    for (let i = segStart; i <= combined.length; i += 1) {
      if (i === combined.length || combined[i] === 0x0a) {
        let segEnd = i;
        if (segEnd > segStart && combined[segEnd - 1] === 0x0d) segEnd -= 1;
        if (segEnd > segStart) segments.push({ start: segStart, end: segEnd });
        segStart = i + 1;
      }
    }

    if (segments.length === 0) {
      return { lines: [], nextOffset: baseOffset, hasMore: baseOffset > 0 };
    }

    const sliceStart = Math.max(0, segments.length - limit);
    const picked = segments.slice(sliceStart);
    const lines: IndexedLine[] = picked.map((seg) => ({
      text: combined.subarray(seg.start, seg.end).toString('utf8'),
      startOffset: baseOffset + seg.start,
    }));

    const nextOffset = lines[0].startOffset;
    const hasMore = sliceStart > 0 || baseOffset > 0;
    return { lines, nextOffset, hasMore };
  } finally {
    await fh.close();
  }
}

function extractTime(line: string): number | null {
  const m = line.match(/^\[?(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?)/);
  if (!m) return null;
  const t = Date.parse(m[1].replace(' ', 'T'));
  return Number.isNaN(t) ? null : t;
}

interface SourceCursor {
  /** 0 = 活跃文件，>=1 = archives[f - 1] */
  f: number;
  /** 下次往前读的截止偏移，-1 表示从文件末尾开始 */
  o: number;
  done?: boolean;
}

type CursorMap = Record<string, SourceCursor>;

function encodeCursor(map: CursorMap): string {
  return Buffer.from(JSON.stringify(map), 'utf8').toString('base64url');
}

function decodeCursor(raw?: string | null): CursorMap | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as CursorMap;
  } catch {
    return null;
  }
}

interface TailSource {
  key: string;
  bot: BotRuntime;
  file: string;
  prefix: string;
}

interface CandidateLine {
  sourceIdx: number;
  fileIndex: number;
  startOffset: number;
  prefix: string;
  line: string;
  time: number | null;
  orderInSource: number;
}

export interface LogPageResult {
  lines: string[];
  cursor: string | null;
  hasMore: boolean;
}

function buildSources(target: BotRuntime | 'all'): TailSource[] {
  if (target === 'all') {
    return BOTS.flatMap((bot) => bot.files.map((file) => ({
      key: `${bot.id}:${path.basename(file)}`,
      bot,
      file,
      prefix: `[${bot.id}][${path.basename(file)}]`,
    })));
  }
  return target.files.map((file) => ({
    key: `${target.id}:${path.basename(file)}`,
    bot: target,
    file,
    prefix: `[${path.basename(file)}]`,
  }));
}

function sortCandidates(list: CandidateLine[]) {
  list.sort((a, b) => {
    if (a.time != null && b.time != null) {
      return a.time - b.time || a.sourceIdx - b.sourceIdx || a.orderInSource - b.orderInSource;
    }
    if (a.time == null && b.time == null) {
      return a.sourceIdx - b.sourceIdx || a.orderInSource - b.orderInSource;
    }
    return a.time == null ? -1 : 1;
  });
}

function computeCutoffTime(candidates: CandidateLine[], limit: number): number | null {
  if (candidates.length < limit) return null;
  const times = candidates
    .map((c) => c.time)
    .filter((t): t is number => t != null)
    .sort((a, b) => a - b);
  if (times.length < limit) return null;
  return times[times.length - limit];
}

/** 从最新日志开始按页倒序读取多文件合并日志，按时间剪枝避免无效扫描历史归档 */
export async function readMergedLogPage(
  target: BotRuntime | 'all',
  limit: number,
  cursorStr?: string | null,
): Promise<LogPageResult> {
  const safeLimit = Math.min(1000, Math.max(1, limit));
  const sources = buildSources(target);
  const prevCursors = decodeCursor(cursorStr);

  // 并发获取每个源的轻量归档列表（基于文件名时间排序，不触发全目录 stat）
  const archiveLists = await Promise.all(sources.map((s) => listFileArchivesLight(s.bot, s.file)));

  const states: SourceCursor[] = sources.map((s, idx) => {
    const prev = prevCursors?.[s.key];
    if (prev && typeof prev.f === 'number' && typeof prev.o === 'number') {
      return { f: prev.f, o: prev.o, done: Boolean(prev.done) };
    }
    return { f: 0, o: -1, done: false };
  });

  const getFileAt = (srcIdx: number, fIdx: number): { abs: string; mtime: number | null } | null => {
    if (fIdx === 0) return { abs: sources[srcIdx].file, mtime: null };
    const entry = archiveLists[srcIdx][fIdx - 1];
    return entry ? { abs: entry.abs, mtime: entry.mtime } : null;
  };

  interface SourceReadBatch {
    lines: Array<{ fileIndex: number; startOffset: number; text: string }>;
    /** 如果全部消费完，下一步游标 */
    exhaustedCursor: SourceCursor;
  }

  const batches: SourceReadBatch[] = sources.map((_, idx) => ({
    lines: [],
    exhaustedCursor: { ...states[idx] },
  }));

  const readOneFileForSource = async (srcIdx: number, need: number) => {
    const cur = batches[srcIdx].exhaustedCursor;
    if (cur.done) return false;
    const fileInfo = getFileAt(srcIdx, cur.f);
    if (!fileInfo) {
      cur.done = true;
      return false;
    }
    const res = await readFileTailChunk(fileInfo.abs, need, cur.o < 0 ? undefined : cur.o);
    if (res.lines.length > 0) {
      const prepended = res.lines.map((item) => ({
        fileIndex: cur.f,
        startOffset: item.startOffset,
        text: item.text,
      }));
      batches[srcIdx].lines = prepended.concat(batches[srcIdx].lines);
    }
    if (res.hasMore) {
      cur.o = res.nextOffset;
    } else {
      const nextF = cur.f + 1;
      if (getFileAt(srcIdx, nextF)) {
        cur.f = nextF;
        cur.o = -1;
      } else {
        cur.f = nextF;
        cur.o = 0;
        cur.done = true;
      }
    }
    return true;
  };

  // 第一轮：并发读取每个源当前指针所在文件（仅读尾部 chunk）
  await Promise.all(sources.map((_, idx) => readOneFileForSource(idx, safeLimit)));

  const buildAllCandidates = (): CandidateLine[] => {
    const all: CandidateLine[] = [];
    batches.forEach((batch, sourceIdx) => {
      const { prefix } = sources[sourceIdx];
      let lastTime: number | null = null;
      batch.lines.forEach((item, orderInSource) => {
        const t = extractTime(item.text) ?? lastTime;
        if (t != null) lastTime = t;
        all.push({
          sourceIdx,
          fileIndex: item.fileIndex,
          startOffset: item.startOffset,
          prefix,
          line: item.text,
          time: t,
          orderInSource,
        });
      });
    });
    return all;
  };

  // 第二轮（按需）：仅对不足且归档时间未早于 cutoffTime 的源继续向更早归档补读
  for (let round = 0; round < 32; round += 1) {
    const candidates = buildAllCandidates();
    const cutoff = computeCutoffTime(candidates, safeLimit);

    const tasks: Array<Promise<boolean>> = [];
    for (let idx = 0; idx < sources.length; idx += 1) {
      const batch = batches[idx];
      const cur = batch.exhaustedCursor;
      if (cur.done || batch.lines.length >= safeLimit) continue;
      const nextFile = getFileAt(idx, cur.f);
      if (!nextFile) {
        cur.done = true;
        continue;
      }
      // 关键剪枝：合并结果已够 safeLimit 且该源下一个归档明显早于 cutoff，跳过打开旧归档
      if (cutoff != null && nextFile.mtime != null && nextFile.mtime + PRUNE_SLACK_MS < cutoff) {
        continue;
      }
      tasks.push(readOneFileForSource(idx, safeLimit - batch.lines.length));
    }
    if (tasks.length === 0) break;
    await Promise.all(tasks);
  }

  const allCandidates = buildAllCandidates();
  sortCandidates(allCandidates);

  const page = allCandidates.slice(-safeLimit);

  // 为每个源回算精确的下一页游标
  const nextCursors: CursorMap = {};
  let hasMore = false;

  sources.forEach((src, srcIdx) => {
    const batch = batches[srcIdx];
    const consumed = page.filter((c) => c.sourceIdx === srcIdx);
    if (consumed.length === 0) {
      // 若本轮根本未读到任何行，说明已耗尽，采用 exhaustedCursor；否则保留原游标等后续翻页消费
      const nextState = batch.lines.length === 0 ? batch.exhaustedCursor : states[srcIdx];
      nextCursors[src.key] = nextState;
      if (!nextState.done && getFileAt(srcIdx, nextState.f)) {
        hasMore = true;
      }
      return;
    }

    const earliestConsumedOrder = consumed.reduce(
      (min, c) => (c.orderInSource < min ? c.orderInSource : min),
      consumed[0].orderInSource,
    );

    if (earliestConsumedOrder === 0) {
      // 消费到了本轮读出的全部行，直接使用 exhaustedCursor
      nextCursors[src.key] = batch.exhaustedCursor;
      if (!batch.exhaustedCursor.done) hasMore = true;
    } else {
      // 仅消费了本轮读出的后半段，回退游标到最早被消费那行的起始位置
      const earliestItem = batch.lines[earliestConsumedOrder];
      nextCursors[src.key] = {
        f: earliestItem.fileIndex,
        o: earliestItem.startOffset,
        done: false,
      };
      hasMore = true;
    }
  });

  return {
    lines: page.map((item) => `${item.prefix} ${item.line}`),
    cursor: hasMore ? encodeCursor(nextCursors) : null,
    hasMore,
  };
}

/** 从末尾（最新）开始分页读取单个归档文件 */
export async function readArchivePage(
  file: string,
  limit: number,
  cursorStr?: string | null,
): Promise<LogPageResult> {
  const safeLimit = Math.min(1000, Math.max(1, limit));
  const beforeOffset = cursorStr != null && /^\d+$/.test(cursorStr) ? Number(cursorStr) : undefined;
  const res = await readFileTailChunk(file, safeLimit, beforeOffset);
  return {
    lines: res.lines.map((l) => l.text),
    cursor: res.hasMore ? String(res.nextOffset) : null,
    hasMore: res.hasMore,
  };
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
  let pendingRecheck = false;

  const onChange = async () => {
    if (reading) {
      pendingRecheck = true;
      return;
    }
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(file);
    } catch {
      return;
    }
    if (stat.size < size) size = 0;
    if (stat.size <= size) return;

    const start = size;
    const end = stat.size;
    size = end;
    reading = true;

    const chunks: Buffer[] = [];
    const stream = fs.createReadStream(file, { start, end: end - 1 });
    stream.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on('end', () => {
      reading = false;
      const text = Buffer.concat(chunks).toString('utf8');
      text
        .split(/\r?\n/)
        .filter((l) => l.length > 0)
        .forEach((l) => broadcastBot(bot, tag, l));
      if (pendingRecheck) {
        pendingRecheck = false;
        void onChange();
      }
    });
    stream.on('error', () => {
      reading = false;
      if (size === end) size = start;
    });
  };

  try {
    const watcher = fs.watch(file, { persistent: true }, () => {
      void onChange();
    });
    watcher.on('error', () => {
      /* 文件轮转或被删除时靠轮询兜底 */
    });
  } catch {
    /* 文件可能还不存在，靠轮询 */
  }
  setInterval(() => {
    void onChange();
  }, 1000);
}

export function startLogWatchers() {
  BOTS.forEach((bot) => bot.files.forEach((file) => watchFile(bot, file)));
}

export interface LogStreamOptions {
  tail?: number;
  batch?: boolean;
}

export function handleLogStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  target: BotRuntime | 'all',
  options: LogStreamOptions = {},
) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.write('retry: 2000\n\n');

  const tailCount = options.tail !== undefined
    ? Math.min(1000, Math.max(0, options.tail))
    : TAIL_LINES;
  const useBatch = Boolean(options.batch);

  const client: SseClient = {
    res,
    ready: tailCount === 0,
    pending: [],
    recentTail: new Set(),
  };

  const bucket = target === 'all' ? allClients : getBotClientSet(target.id);
  bucket.add(client);

  const ka = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 25000);

  let closed = false;
  req.on('close', () => {
    closed = true;
    clearInterval(ka);
    bucket.delete(client);
  });

  if (tailCount === 0) {
    if (useBatch) {
      res.write(`event: init\ndata: ${JSON.stringify({ lines: [], cursor: null, hasMore: false })}\n\n`);
    }
    return;
  }

  void readMergedLogPage(target, tailCount)
    .then((page) => {
      if (closed || res.writableEnded) return;
      if (useBatch) {
        res.write(`event: init\ndata: ${JSON.stringify(page)}\n\n`);
      } else {
        for (const line of page.lines) {
          writeRawSse(res, line);
        }
      }
      // 对初始页最后几行建立轻量集合，避免异步读取窗口内刚写入的行重复下发
      const tailSlice = page.lines.slice(-16);
      for (const line of tailSlice) client.recentTail.add(line);
      client.ready = true;
      for (const queued of client.pending) {
        if (client.recentTail.has(queued)) {
          client.recentTail.delete(queued);
          continue;
        }
        writeRawSse(res, queued);
      }
      client.pending.length = 0;
      client.recentTail.clear();
    })
    .catch(() => {
      if (closed || res.writableEnded) return;
      if (useBatch) {
        res.write(`event: init\ndata: ${JSON.stringify({ lines: [], cursor: null, hasMore: false })}\n\n`);
      }
      client.ready = true;
    });
}
