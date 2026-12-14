import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { pipeline } from 'stream';
import type http from 'http';
import Database from 'better-sqlite3';
import {
  BACKUP_DAYS, BACKUP_DIR, BACKUP_KEEP, DB_FILE, MEMORY_DIR,
} from './config';

/** CRC32 查表（zip 格式要求） */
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

function toDosTime(date: Date): { time: number; dosDate: number } {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0xf) << 5) | (date.getDate() & 0x1f);
  return { time, dosDate };
}

export interface WalkedFile {
  abs: string;
  rel: string;
}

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
export function syncableFiles(): WalkedFile[] {
  return walkFiles(MEMORY_DIR).filter((f) => !f.rel.startsWith('backups/') && !f.rel.startsWith('nonoka.db'));
}

export function sendGzip(res: http.ServerResponse, abs: string, done: () => void = () => { }) {
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'gzip',
    'X-Original-Size': fs.statSync(abs).size,
  });
  pipeline(fs.createReadStream(abs), zlib.createGzip(), res, () => done());
}

export function buildZip(dir: string, skip: (rel: string) => boolean = () => false): Buffer {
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

export function sendMemoryDbSnapshot(res: http.ServerResponse) {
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
  sendGzip(res, tmp, () => fs.rm(tmp, { force: true, maxRetries: 10, retryDelay: 500 }, () => { }));
}

const AUTO_BACKUP_RE = /^nonoka-auto-(\d{8})-(\d{6})\.db$/;
const MANUAL_BACKUP_RE = /^nonoka-manual-(\d{8})-(\d{6})\.db$/;
let backupRunning = false;

function parseStampTime(d: string, t: string): number {
  return new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4)}`).getTime();
}

function autoBackups(): { name: string; time: number }[] {
  let names: string[];
  try {
    names = fs.readdirSync(BACKUP_DIR);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const m = AUTO_BACKUP_RE.exec(name);
    if (!m) return [];
    return [{ name, time: parseStampTime(m[1], m[2]) }];
  }).sort((a, b) => b.time - a.time);
}

export interface BackupFileMeta {
  name: string;
  size: number;
  mtime: number;
  kind: 'auto' | 'manual' | 'other';
}

export function listBackups(): {
  dbExists: boolean;
  dbSize: number;
  dbMtime: number;
  intervalDays: number;
  keepCount: number;
  nextAutoAt: number | null;
  running: boolean;
  files: BackupFileMeta[];
} {
  let dbExists = false;
  let dbSize = 0;
  let dbMtime = 0;
  try {
    const st = fs.statSync(DB_FILE);
    dbExists = true;
    dbSize = st.size;
    dbMtime = st.mtimeMs;
  } catch {
    /* 库不存在 */
  }

  let files: BackupFileMeta[] = [];
  try {
    const entries = fs.readdirSync(BACKUP_DIR, { withFileTypes: true });
    files = entries
      .filter((e) => e.isFile() && !e.name.endsWith('.tmp') && /\.(db|sqlite|zip|gz)$/i.test(e.name))
      .map((e) => {
        const abs = path.join(BACKUP_DIR, e.name);
        const st = fs.statSync(abs);
        const autoMatch = AUTO_BACKUP_RE.exec(e.name);
        const manualMatch = MANUAL_BACKUP_RE.exec(e.name);
        const kind: BackupFileMeta['kind'] = autoMatch ? 'auto' : manualMatch ? 'manual' : 'other';
        const mtime = autoMatch
          ? parseStampTime(autoMatch[1], autoMatch[2])
          : manualMatch
            ? parseStampTime(manualMatch[1], manualMatch[2])
            : st.mtimeMs;
        return {
          name: e.name,
          size: st.size,
          mtime,
          kind,
        };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    files = [];
  }

  const latestAuto = autoBackups()[0];
  const nextAutoAt = BACKUP_DAYS > 0 && dbExists
    ? (latestAuto ? latestAuto.time + BACKUP_DAYS * 86400000 : Date.now())
    : null;

  return {
    dbExists,
    dbSize,
    dbMtime,
    intervalDays: BACKUP_DAYS,
    keepCount: BACKUP_KEEP,
    nextAutoAt,
    running: backupRunning,
    files,
  };
}

export function resolveBackupFile(name: string): string | null {
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) return null;
  const listed = listBackups().files.find((f) => f.name === name);
  if (!listed) return null;
  return path.join(BACKUP_DIR, listed.name);
}

function createBackup(prefix: 'auto' | 'manual'): { ok: boolean; name?: string; size?: number; error?: string } {
  if (backupRunning) return { ok: false, error: '已有备份任务在执行中' };
  if (!fs.existsSync(DB_FILE)) return { ok: false, error: 'nonoka.db 不存在' };

  backupRunning = true;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const name = `nonoka-${prefix}-${stamp}.db`;
  const target = path.join(BACKUP_DIR, name);
  const tmp = `${target}.tmp`;
  let db: Database.Database | null = null;
  try {
    db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 10000');
    db.prepare('VACUUM INTO ?').run(tmp);
    fs.renameSync(tmp, target);
    if (prefix === 'auto') {
      autoBackups().slice(BACKUP_KEEP).forEach((b) => fs.rmSync(path.join(BACKUP_DIR, b.name), { force: true }));
    }
    const size = fs.statSync(target).size;
    console.log(`[console] 记忆库已备份：${target}（${(size / 1048576).toFixed(1)} MB）`);
    return { ok: true, name, size };
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[console] 记忆库备份失败：${msg}`);
    return { ok: false, error: msg };
  } finally {
    db?.close();
    backupRunning = false;
  }
}

export function triggerManualBackup() {
  return createBackup('manual');
}

export function backupIfDue() {
  if (!(BACKUP_DAYS > 0) || !fs.existsSync(DB_FILE)) return;
  const latest = autoBackups()[0];
  if (latest && Date.now() - latest.time < BACKUP_DAYS * 86400000) return;
  createBackup('auto');
}

export function startBackupScheduler() {
  setTimeout(backupIfDue, 60 * 1000);
  setInterval(backupIfDue, 60 * 60 * 1000);
}
