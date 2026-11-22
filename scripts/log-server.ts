/**
 * 轻量日志网页服务：tail 两个机器人（nonoka-ai / nonoka-assistant-bot）的 PM2 日志，用 SSE 实时推到浏览器，并支持分别或一键更新代码。
 * 除复用项目里的 better-sqlite3 做数据库备份外只用 Node 内置模块，独立于机器人进程运行。
 *
 * 用法：
 *   npx tsx scripts/log-server.ts
 * 环境变量：
 *   LOG_PORT               监听端口，默认 9615
 *   LOG_HOST               绑定地址，默认 0.0.0.0（对外可访问）
 *   LOG_TOKEN              访问令牌，建议设置；设置后需用 ?token=xxx 访问
 *   LOG_TAIL               初次连接回放的行数，默认 500
 *   LOG_FILES              nonoka-ai 要 tail 的文件（逗号分隔），默认 logs/out.log,logs/error.log
 *   LOG_UPDATE_APPS        nonoka-ai 更新时 reload 的 PM2 应用名（逗号分隔），默认 nonoka-ai
 *   ASSISTANT_ROOT         nonoka-assistant-bot 目录，默认 ../nonoka-assistant-bot
 *   ASSISTANT_LOG_FILES    nonoka-assistant-bot 要 tail 的文件（逗号分隔），默认 logs/out.log,logs/error.log
 *   ASSISTANT_UPDATE_APPS  nonoka-assistant-bot 更新时 reload 的 PM2 应用名（逗号分隔），默认 nonoka-assistant-bot
 *   LOG_DB_BACKUP_DAYS     记忆库自动备份间隔天数，默认 10，0 关闭
 *   LOG_DB_BACKUP_KEEP     自动备份保留份数，默认 3
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import os from 'os';
import { pipeline } from 'stream';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 主机器人目录（scripts 的上一级） */
const ROOT = path.resolve(__dirname, '..');
/** 第二个机器人目录（默认同级 ../nonoka-assistant-bot） */
const ASSISTANT_ROOT = path.resolve(ROOT, process.env.ASSISTANT_ROOT || '../nonoka-assistant-bot');
/** 要打包下载的记忆目录（仅 nonoka-ai） */
const MEMORY_DIR = path.resolve(ROOT, 'data', 'memory');

const PORT = Number(process.env.LOG_PORT || 9615);
const HOST = process.env.LOG_HOST || '0.0.0.0';
const TOKEN = process.env.LOG_TOKEN || '';
const TAIL_LINES = Number(process.env.LOG_TAIL || 500);

function parseList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

interface BotRuntime {
  id: string;
  label: string;
  root: string;
  files: string[];
  updateApps: string[];
  hasMemory: boolean;
  clients: Set<http.ServerResponse>;
}

/** 注意：updateApps 里不要写 nonoka-ai-log，否则会把本服务自己重启掉导致更新中断 */
const BOTS: BotRuntime[] = [
  {
    id: 'nonoka-ai',
    label: 'Nonoka AI',
    root: ROOT,
    files: parseList(process.env.LOG_FILES || 'logs/out.log,logs/error.log').map((f) => path.resolve(ROOT, f)),
    updateApps: parseList(process.env.LOG_UPDATE_APPS || 'nonoka-ai'),
    hasMemory: true,
    clients: new Set(),
  },
  {
    id: 'nonoka-assistant-bot',
    label: 'Assistant Bot',
    root: ASSISTANT_ROOT,
    files: parseList(process.env.ASSISTANT_LOG_FILES || 'logs/out.log,logs/error.log').map((f) => path.resolve(ASSISTANT_ROOT, f)),
    updateApps: parseList(process.env.ASSISTANT_UPDATE_APPS || 'nonoka-assistant-bot'),
    hasMemory: false,
    clients: new Set(),
  },
];

const BOT_MAP = new Map<string, BotRuntime>(BOTS.map((b) => [b.id, b]));
/** 正在更新的机器人 ID 集合，避免并发重复触发 */
const updatingBots = new Set<string>();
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
function broadcastBot(bot: BotRuntime, tag: string, line: string) {
  const singleText = `[${tag}] ${line}`;
  const allText = `[${bot.id}][${tag}] ${line}`;
  for (const res of bot.clients) writeSse(res, singleText);
  for (const res of allClients) writeSse(res, allText);
}

interface UpdateStep {
  cmd: string;
  args: string[];
}

/** 在指定目录顺序执行一组命令，输出实时广播到对应机器人日志流 */
function runSteps(bot: BotRuntime, steps: UpdateStep[], done: (ok: boolean) => void) {
  const line = (s: string) => broadcastBot(bot, 'update', s);
  let idx = 0;
  const next = () => {
    if (idx >= steps.length) {
      line(`✅ ${bot.label} 更新完成`);
      done(true);
      return;
    }
    const { cmd, args } = steps[idx++];
    line(`$ ${cmd} ${args.join(' ')}`);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      done(ok);
    };
    // Windows 下 git / pm2 常是 .cmd，需要 shell 才能找到
    const child = spawn(cmd, args, { cwd: bot.root, shell: true });
    child.stdout.on('data', (d) => d.toString('utf8').split(/\r?\n/).filter(Boolean).forEach(line));
    child.stderr.on('data', (d) => d.toString('utf8').split(/\r?\n/).filter(Boolean).forEach(line));
    child.on('error', (err) => {
      line(`❌ 执行失败: ${err.message}`);
      finish(false);
    });
    child.on('close', (code) => {
      if (settled) return;
      if (code === 0) {
        next();
      } else {
        line(`❌ 命令退出码 ${code}，更新中止`);
        finish(false);
      }
    });
  };
  next();
}

/** 对单个机器人执行「git pull + pm2 reload」 */
function doUpdateBot(bot: BotRuntime, done: (ok: boolean) => void) {
  if (updatingBots.has(bot.id)) {
    broadcastBot(bot, 'update', `⚠️ ${bot.label} 已有更新任务在执行中，忽略本次请求`);
    done(false);
    return;
  }
  if (!fs.existsSync(bot.root)) {
    broadcastBot(bot, 'update', `❌ 目录不存在: ${bot.root}`);
    done(false);
    return;
  }
  updatingBots.add(bot.id);
  broadcastBot(bot, 'update', `🚀 开始更新 ${bot.label}（${bot.root}）…`);
  const steps: UpdateStep[] = [
    { cmd: 'git', args: ['pull'] },
    ...bot.updateApps.map((app) => ({ cmd: 'pm2', args: ['reload', app] })),
  ];
  runSteps(bot, steps, (ok) => {
    updatingBots.delete(bot.id);
    done(ok);
  });
}

/** 顺序更新全部机器人（单个失败不阻塞其余机器人） */
function doUpdateAll(done: () => void) {
  let idx = 0;
  const next = () => {
    if (idx >= BOTS.length) {
      done();
      return;
    }
    doUpdateBot(BOTS[idx++], () => next());
  };
  next();
}

/** 读取一个文件的全部文本行，自动识别 .gz（pm2-logrotate 压缩后的归档） */
function readAllLines(file: string): string[] {
  try {
    const buf = fs.readFileSync(file);
    const text = file.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
    return text.split(/\r?\n/).filter((l) => l.length > 0);
  } catch {
    return [];
  }
}

/** 读取文件最后 n 行（用于初次连接回放） */
function readLastLines(file: string, n: number): string[] {
  return readAllLines(file).slice(-n);
}

interface ArchiveEntry {
  bot: string;
  botLabel: string;
  name: string;
  abs: string;
  tag: string;
  mtime: number;
}

/** 列出某个实时日志文件对应的归档（pm2-logrotate 切分出来的旧文件），新的排前面 */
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
      try {
        mtime = fs.statSync(abs).mtimeMs;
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
      };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

function listBotArchives(bot: BotRuntime): ArchiveEntry[] {
  return bot.files.flatMap((file) => listFileArchives(bot, file));
}

/** 凑够最近 n 行：实时文件不够时，往前翻归档补齐（避免刚切分完看起来突然没日志了） */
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

/** 从一行日志里提取时间戳（兼容 PM2 前缀与 [YYYY-MM-DD HH:mm:ss] 格式） */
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

/** 汇总所有来源最近的日志行，按时间排序后只保留最近 n 条 */
function readMergedTail(sources: TailSource[], n: number): MergedLine[] {
  const merged: MergedLine[] = [];
  sources.forEach(({ bot, file, prefix }, fileIdx) => {
    let lastTime: number | null = null;
    readLastLinesWithHistory(bot, file, n).forEach((line, idx) => {
      // 没有时间戳的行（如多行堆栈续行）沿用同文件上一行的时间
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

/** CRC32 查表（zip 格式要求，Node 内置 zlib 不直接提供 crc32，自己算） */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** JS Date -> DOS 日期/时间（zip 头部字段要求的格式） */
function toDosTime(date: Date): { time: number; dosDate: number } {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0xf) << 5) | (date.getDate() & 0x1f);
  return { time, dosDate };
}

interface WalkedFile {
  abs: string;
  rel: string;
}

/** 递归收集目录下所有文件，返回相对路径列表 */
function walkFiles(dir: string, base: string = dir): WalkedFile[] {
  const out: WalkedFile[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(abs, base));
    } else if (entry.isFile()) {
      out.push({ abs, rel: path.relative(base, abs).split(path.sep).join('/') });
    }
  }
  return out;
}

/** 增量同步的文件范围：备份不传，库文件走 /memory-db 一致性快照 */
function syncableFiles(): WalkedFile[] {
  return walkFiles(MEMORY_DIR).filter((f) => !f.rel.startsWith('backups/') && !f.rel.startsWith('nonoka.db'));
}

/** gzip 流式发送文件，发完回调。X-Original-Size 给客户端算进度 */
function sendGzip(res: http.ServerResponse, abs: string, done: () => void = () => { }) {
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'gzip',
    'X-Original-Size': fs.statSync(abs).size,
  });
  pipeline(fs.createReadStream(abs), zlib.createGzip(), res, () => done());
}

/** 用内置 zlib（deflate raw）手写一个最小可用的 zip 打包器，避免引入第三方依赖 */
function buildZip(dir: string, skip: (rel: string) => boolean = () => false): Buffer {
  const files = walkFiles(dir).filter((f) => !skip(f.rel));
  const chunks: Buffer[] = [];
  const centralRecords: Buffer[] = [];
  let offset = 0;

  for (const { abs, rel } of files) {
    const content = fs.readFileSync(abs);
    const { time, dosDate } = toDosTime(fs.statSync(abs).mtime);
    const crc = crc32(content);
    const compressed = zlib.deflateRawSync(content);
    const nameBuf = Buffer.from(rel, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(time, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    chunks.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(time, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(content.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralRecords.push(Buffer.concat([centralHeader, nameBuf]));
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralRecords);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, centralDir, end]);
}

/** 监听单个文件的增量内容 */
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
    // 日志轮转：文件被截断，重头读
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

  // fs.watch 在某些平台对追加不灵敏，配合轮询兜底
  try {
    const watcher = fs.watch(file, { persistent: true }, onChange);
    watcher.on('error', () => {
      /* 文件轮转或被删除时避免未捕获异常，靠轮询兜底 */
    });
  } catch {
    /* 文件可能还不存在，靠轮询 */
  }
  setInterval(onChange, 1000);
}

function getBotMetas() {
  return BOTS.map((b) => ({
    id: b.id,
    label: b.label,
    updateApps: b.updateApps,
    hasMemory: b.hasMemory,
    exists: fs.existsSync(b.root),
  }));
}

function renderPage(): string {
  const botsJson = JSON.stringify(getBotMetas()).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nonoka Logs</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 13px/1.5 ui-monospace, Consolas, Menlo, monospace;
         background: #0d1117; color: #c9d1d9; }
  header { position: sticky; top: 0; display: flex; flex-wrap: wrap; gap: 10px; align-items: center;
           padding: 10px 14px; background: #161b22; border-bottom: 1px solid #30363d; }
  header b { color: #58a6ff; }
  header .sp { flex: 1; min-width: 12px; }
  header button, header input, header select { font: inherit; color: #c9d1d9; background: #21262d;
           border: 1px solid #30363d; border-radius: 6px; padding: 4px 10px; }
  header button { cursor: pointer; }
  header button:disabled { opacity: 0.55; cursor: not-allowed; }
  .tabs { display: inline-flex; gap: 4px; background: #0d1117; padding: 2px; border: 1px solid #30363d; border-radius: 8px; }
  .tabs button { border: none; background: transparent; border-radius: 6px; padding: 3px 10px; color: #8b949e; }
  .tabs button.active { background: #1f6feb; color: #fff; }
  .tabs button.missing { text-decoration: line-through; opacity: 0.65; }
  #status { font-size: 12px; }
  #status.ok { color: #3fb950; }
  #status.off { color: #f85149; }
  #log { padding: 8px 14px; white-space: pre-wrap; word-break: break-word; }
  #log .err { color: #ff7b72; }
  #log .upd { color: #79c0ff; }
  #log .bot-ai { color: #58a6ff; font-weight: 600; }
  #log .bot-asst { color: #d2a8ff; font-weight: 600; }
  #log .line:hover { background: #161b22; }
</style>
</head>
<body>
<header>
  <b>Nonoka</b> 日志
  <div id="botTabs" class="tabs"></div>
  <span id="status" class="off">● 连接中…</span>
  <span class="sp"></span>
  <input id="filter" placeholder="过滤关键字…" />
  <select id="archiveSelect"><option value="">实时</option></select>
  <button id="update">更新代码</button>
  <button id="memoryBackup">下载记忆备份</button>
  <button id="autoscroll">自动滚动: 开</button>
  <button id="clear">清屏</button>
</header>
<div id="log"></div>
<script>
  const BOTS = ${botsJson};
  const logEl = document.getElementById('log');
  const statusEl = document.getElementById('status');
  const filterEl = document.getElementById('filter');
  const autoBtn = document.getElementById('autoscroll');
  const updateBtn = document.getElementById('update');
  const memoryBtn = document.getElementById('memoryBackup');
  const archiveSelect = document.getElementById('archiveSelect');
  const botTabsEl = document.getElementById('botTabs');

  const params = new URLSearchParams(location.search);
  const token = params.get('token') || '';
  const validIds = new Set([...BOTS.map((b) => b.id), 'all']);
  let currentBot = validIds.has(params.get('bot')) ? params.get('bot') : BOTS[0].id;
  let auto = true, filter = '';
  let es = null;

  function apiUrl(pathname, extra = {}) {
    const q = new URLSearchParams();
    if (token) q.set('token', token);
    for (const [k, v] of Object.entries(extra)) {
      if (v != null && v !== '') q.set(k, v);
    }
    const qs = q.toString();
    return pathname + (qs ? '?' + qs : '');
  }

  function currentBotObj() {
    return BOTS.find((b) => b.id === currentBot) || null;
  }

  function syncToolbar() {
    for (const btn of botTabsEl.children) {
      btn.classList.toggle('active', btn.dataset.bot === currentBot);
    }
    const bot = currentBotObj();
    updateBtn.textContent = bot ? ('更新 ' + bot.label) : '更新全部';
    memoryBtn.style.display = (!bot || bot.hasMemory) ? '' : 'none';
    document.title = (bot ? bot.label : '全部机器人') + ' - Nonoka Logs';
  }

  function renderTabs() {
    botTabsEl.innerHTML = '';
    const items = [...BOTS.map((b) => ({ id: b.id, label: b.label, exists: b.exists })), { id: 'all', label: '全部', exists: true }];
    for (const item of items) {
      const btn = document.createElement('button');
      btn.dataset.bot = item.id;
      btn.textContent = item.label;
      if (!item.exists) {
        btn.classList.add('missing');
        btn.title = '机器人目录不存在，请检查环境变量配置';
      }
      btn.onclick = () => selectBot(item.id);
      botTabsEl.appendChild(btn);
    }
    syncToolbar();
  }

  function selectBot(botId) {
    if (botId === currentBot && es && !archiveSelect.value) return;
    currentBot = botId;
    const u = new URL(location.href);
    u.searchParams.set('bot', currentBot);
    history.replaceState(null, '', u.toString());
    syncToolbar();
    if (es) { es.close(); es = null; }
    logEl.innerHTML = '';
    archiveSelect.value = '';
    loadArchives();
    connect();
  }

  autoBtn.onclick = () => { auto = !auto; autoBtn.textContent = '自动滚动: ' + (auto ? '开' : '关'); };
  document.getElementById('clear').onclick = () => { logEl.innerHTML = ''; };

  updateBtn.onclick = async () => {
    const bot = currentBotObj();
    const msg = bot
      ? ('确定要对 ' + bot.label + ' 执行 git pull 并 reload (' + bot.updateApps.join(', ') + ') 吗？')
      : ('确定要对全部机器人（' + BOTS.map((b) => b.label).join('、') + '）执行 git pull 并 reload 吗？');
    if (!confirm(msg)) return;
    // 若当前在看历史归档，切回实时流以便看到更新进度
    if (archiveSelect.value) {
      archiveSelect.value = '';
      logEl.innerHTML = '';
      connect();
    }
    updateBtn.disabled = true;
    const targetBot = currentBot;
    updateBtn.textContent = '更新中…';
    try {
      const res = await fetch(apiUrl('/update', { bot: targetBot }), { method: 'POST' });
      if (!res.ok) alert('触发失败: ' + res.status + ' ' + (await res.text()));
    } catch (e) {
      alert('触发失败: ' + e.message);
    } finally {
      setTimeout(() => { updateBtn.disabled = false; syncToolbar(); }, 5000);
    }
  };

  memoryBtn.onclick = () => {
    const a = document.createElement('a');
    a.href = apiUrl('/memory-archive');
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  filterEl.oninput = () => {
    filter = filterEl.value.toLowerCase();
    for (const div of logEl.children) {
      div.style.display = (!filter || div.dataset.text.includes(filter)) ? '' : 'none';
    }
  };

  function makeLineEl(text, isLive) {
    const div = document.createElement('div');
    const isErr = (isLive ? /\\[error\\.log\\]|❌|error|fail|exception/i : /error|fail|exception/i).test(text);
    const isUpd = isLive && !isErr && /\\[update\\]/.test(text);
    div.className = 'line' + (isErr ? ' err' : (isUpd ? ' upd' : ''));
    const m = isLive && currentBot === 'all' ? text.match(/^(\\[[^\\]]+\\])(.*)$/) : null;
    if (m) {
      const badge = document.createElement('span');
      badge.className = m[1] === '[nonoka-ai]' ? 'bot-ai' : 'bot-asst';
      badge.textContent = m[1];
      div.appendChild(badge);
      div.appendChild(document.createTextNode(m[2]));
    } else {
      div.textContent = text;
    }
    div.dataset.text = text.toLowerCase();
    if (filter && !div.dataset.text.includes(filter)) div.style.display = 'none';
    return div;
  }

  function append(text) {
    logEl.appendChild(makeLineEl(text, true));
    while (logEl.childElementCount > 5000) logEl.removeChild(logEl.firstChild);
    if (auto) window.scrollTo(0, document.body.scrollHeight);
  }

  /** 静态展示一份归档日志的全部内容（不受 5000 行裁剪限制，只读不追加） */
  function renderArchive(lines) {
    logEl.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const text of lines) frag.appendChild(makeLineEl(text, false));
    logEl.appendChild(frag);
    window.scrollTo(0, document.body.scrollHeight);
  }

  function connect() {
    if (es) { es.close(); es = null; }
    statusEl.textContent = '● 连接中…';
    statusEl.className = 'off';
    const targetBot = currentBot;
    es = new EventSource(apiUrl('/stream', { bot: targetBot }));
    es.onopen = () => {
      if (targetBot !== currentBot) return;
      statusEl.textContent = '● 已连接';
      statusEl.className = 'ok';
    };
    es.onmessage = (e) => {
      if (targetBot !== currentBot) return;
      append(e.data.replace(/\\\\n/g, '\\n'));
    };
    es.onerror = () => {
      if (targetBot !== currentBot) return;
      statusEl.textContent = '● 断开，重连中…';
      statusEl.className = 'off';
    };
  }

  async function loadArchives() {
    const reqBot = currentBot;
    try {
      const res = await fetch(apiUrl('/archives', { bot: reqBot }));
      const list = await res.json();
      if (reqBot !== currentBot) return;
      const cur = archiveSelect.value;
      archiveSelect.innerHTML = '<option value="">实时</option>';
      for (const a of list) {
        const opt = document.createElement('option');
        opt.value = a.bot + '/' + a.name;
        opt.textContent = (reqBot === 'all' ? '[' + a.botLabel + ']' : '') + '[' + a.tag + '] ' + a.name;
        archiveSelect.appendChild(opt);
      }
      archiveSelect.value = cur;
    } catch {
      /* 归档列表加载失败不影响实时日志，忽略 */
    }
  }

  archiveSelect.onchange = async () => {
    const val = archiveSelect.value;
    if (!val) {
      logEl.innerHTML = '';
      if (!es) connect();
      return;
    }
    if (es) { es.close(); es = null; }
    statusEl.textContent = '● 历史日志（只读）';
    statusEl.className = 'off';
    const slash = val.indexOf('/');
    const botId = slash >= 0 ? val.slice(0, slash) : currentBot;
    const name = slash >= 0 ? val.slice(slash + 1) : val;
    const reqVal = val;
    try {
      const res = await fetch(apiUrl('/archive', { bot: botId, file: name }));
      if (archiveSelect.value !== reqVal) return;
      if (!res.ok) { alert('加载失败: ' + res.status + ' ' + (await res.text())); return; }
      const text = await res.text();
      renderArchive(text.split(/\\r?\\n/).filter(Boolean));
    } catch (e) {
      alert('加载失败: ' + e.message);
    }
  };

  renderTabs();
  loadArchives();
  connect();
</script>
</body>
</html>`;
}

function checkAuth(req: http.IncomingMessage): boolean {
  if (!TOKEN) return true;
  const url = new URL(req.url ?? '', 'http://x');
  return url.searchParams.get('token') === TOKEN;
}

/** 解析 ?bot= 参数：缺省返回默认机器人，all 返回 'all'，非法返回 null */
function resolveTarget(url: URL): BotRuntime | 'all' | null {
  const raw = url.searchParams.get('bot');
  if (!raw) return BOTS[0];
  if (raw === 'all') return 'all';
  return BOT_MAP.get(raw) ?? null;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '', 'http://x');

  if (url.pathname === '/bots') {
    if (!checkAuth(req)) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(getBotMetas()));
    return;
  }

  if (url.pathname === '/update') {
    if (!checkAuth(req)) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end('method not allowed');
      return;
    }
    const target = resolveTarget(url);
    if (!target) {
      res.writeHead(404).end('未知机器人');
      return;
    }
    if (target === 'all') {
      doUpdateAll(() => { });
    } else {
      doUpdateBot(target, () => { });
    }
    res.writeHead(202, { 'Content-Type': 'text/plain; charset=utf-8' }).end('更新已触发，请查看日志');
    return;
  }

  if (url.pathname === '/memory-archive') {
    if (!checkAuth(req)) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    if (!fs.existsSync(MEMORY_DIR)) {
      res.writeHead(404).end('data/memory 目录不存在');
      return;
    }
    let zipBuf: Buffer;
    try {
      // 备份目录动辄几百 MB，整个读进内存打包会撑爆，要备份自己去服务器上拿
      zipBuf = buildZip(MEMORY_DIR, (rel) => rel.startsWith('backups/'));
    } catch (err) {
      res.writeHead(500).end(`打包失败: ${err}`);
      return;
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="memory-${stamp}.zip"`,
      'Content-Length': zipBuf.length,
    });
    res.end(zipBuf);
    return;
  }

  if (url.pathname === '/memory-manifest') {
    if (!checkAuth(req)) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    const list = syncableFiles().flatMap(({ abs, rel }) => {
      try {
        const st = fs.statSync(abs);
        return [{ path: rel, size: st.size, mtime: Math.floor(st.mtimeMs) }];
      } catch {
        return [];
      }
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(list));
    return;
  }

  if (url.pathname === '/memory-file') {
    if (!checkAuth(req)) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    // 只允许清单里的文件，防止路径穿越
    const found = syncableFiles().find((f) => f.rel === url.searchParams.get('path'));
    if (!found) {
      res.writeHead(404).end('not found');
      return;
    }
    sendGzip(res, found.abs);
    return;
  }

  if (url.pathname === '/memory-db') {
    if (!checkAuth(req)) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    // 直接拷 db+wal 可能撕裂，用 VACUUM INTO 出一份一致快照再发
    const tmp = path.join(os.tmpdir(), `nonoka-sync-${Date.now()}.db`);
    let db: Database.Database | null = null;
    try {
      db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
      db.pragma('busy_timeout = 10000');
      db.prepare('VACUUM INTO ?').run(tmp);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      res.writeHead(500).end(`快照失败: ${err}`);
      return;
    } finally {
      db?.close();
    }
    // Windows 上句柄可能还没关，删除带重试
    sendGzip(res, tmp, () => fs.rm(tmp, { force: true, maxRetries: 10, retryDelay: 500 }, () => { }));
    return;
  }

  if (url.pathname === '/archives') {
    if (!checkAuth(req)) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    const target = resolveTarget(url);
    if (!target) {
      res.writeHead(404).end('未知机器人');
      return;
    }
    const entries = target === 'all' ? BOTS.flatMap(listBotArchives) : listBotArchives(target);
    const list = entries
      .sort((a, b) => b.mtime - a.mtime)
      .map(({
        bot, botLabel, name, tag, mtime,
      }) => ({
        bot, botLabel, name, tag, mtime,
      }));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(list));
    return;
  }

  if (url.pathname === '/archive') {
    if (!checkAuth(req)) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    const target = resolveTarget(url);
    if (!target || target === 'all') {
      res.writeHead(400).end('请指定有效的机器人');
      return;
    }
    const name = url.searchParams.get('file') || '';
    // 只允许读取枚举出来的归档文件，防止路径穿越
    const found = listBotArchives(target).find((a) => a.name === name);
    if (!found) {
      res.writeHead(404).end('未找到该归档日志');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(readAllLines(found.abs).join('\n'));
    return;
  }

  if (url.pathname === '/stream') {
    if (!checkAuth(req)) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    const target = resolveTarget(url);
    if (!target) {
      res.writeHead(404).end('未知机器人');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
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
    return;
  }

  if (url.pathname === '/') {
    if (!checkAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end('需要 token，请用 ?token=xxx 访问');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(renderPage());
    return;
  }

  res.writeHead(404).end('not found');
});

// ========== 记忆库定期备份 ==========

const DB_FILE = path.join(MEMORY_DIR, 'nonoka.db');
const BACKUP_DIR = path.join(MEMORY_DIR, 'backups');
const BACKUP_DAYS = Number(process.env.LOG_DB_BACKUP_DAYS ?? 10);
const BACKUP_KEEP = Math.max(1, Number(process.env.LOG_DB_BACKUP_KEEP ?? 3));
/** 自动备份的文件名，时间戳写在名字里：按名字判断是否到期，拷贝/同步改了 mtime 也不受影响 */
const AUTO_BACKUP_RE = /^nonoka-auto-(\d{8})-(\d{6})\.db$/;

function autoBackups(): { name: string, time: number }[] {
  let names: string[];
  try {
    names = fs.readdirSync(BACKUP_DIR);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const m = AUTO_BACKUP_RE.exec(name);
    if (!m) return [];
    const [d, t] = [m[1], m[2]];
    const time = new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4)}`).getTime();
    return [{ name, time }];
  }).sort((a, b) => b.time - a.time);
}

/** 到期就备份一次。VACUUM INTO 在只读连接上生成一致的压缩快照，不锁机器人的写入，WAL 里的数据也会带上 */
function backupIfDue() {
  if (!(BACKUP_DAYS > 0) || !fs.existsSync(DB_FILE)) return;
  const latest = autoBackups()[0];
  if (latest && Date.now() - latest.time < BACKUP_DAYS * 86400000) return;

  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const target = path.join(BACKUP_DIR, `nonoka-auto-${stamp}.db`);
  // 先写临时名再改名，中途失败不会留下一份看着像成功的残缺备份
  const tmp = `${target}.tmp`;
  let db: Database.Database | null = null;
  try {
    db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 10000');
    db.prepare('VACUUM INTO ?').run(tmp);
    fs.renameSync(tmp, target);
    autoBackups().slice(BACKUP_KEEP).forEach((b) => fs.rmSync(path.join(BACKUP_DIR, b.name), { force: true }));
    console.log(`[log-server] 记忆库已备份：${target}（${(fs.statSync(target).size / 1048576).toFixed(1)} MB）`);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    console.error(`[log-server] 记忆库备份失败：${err}`);
  } finally {
    db?.close();
  }
}

BOTS.forEach((bot) => bot.files.forEach((file) => watchFile(bot, file)));
// 启动后稍等再查，避开和机器人同时启动时的迁移；之后每小时看一次是否到期
setTimeout(backupIfDue, 60 * 1000);
setInterval(backupIfDue, 60 * 60 * 1000);
server.listen(PORT, HOST, () => {
  const summary = BOTS.map((b) => `${b.id}(${b.files.join(', ')})`).join(' | ');
  console.log(`[log-server] http://${HOST}:${PORT}  tailing: ${summary}`);
  if (!TOKEN) console.log('[log-server] 警告：未设置 LOG_TOKEN，任何人可访问，建议设置');
});
