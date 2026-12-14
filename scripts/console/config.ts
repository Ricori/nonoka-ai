import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import type http from 'http';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export const ROOT = path.resolve(__dirname, '../..');
export const ASSISTANT_ROOT = path.resolve(ROOT, process.env.ASSISTANT_ROOT || '../nonoka-assistant-bot');
export const MEMORY_DIR = path.resolve(ROOT, 'data', 'memory');
export const DB_FILE = path.join(MEMORY_DIR, 'nonoka.db');
export const BACKUP_DIR = path.join(MEMORY_DIR, 'backups');
export const PUBLIC_DIR = path.join(__dirname, 'public');

export const PORT = Number(process.env.LOG_PORT || 9615);
export const HOST = process.env.LOG_HOST || '0.0.0.0';
export const TOKEN = (process.env.LOG_TOKEN || '').trim();
export const TAIL_LINES = Number(process.env.LOG_TAIL || 500);
export const BACKUP_DAYS = Number(process.env.LOG_DB_BACKUP_DAYS ?? 10);
export const BACKUP_KEEP = Math.max(1, Number(process.env.LOG_DB_BACKUP_KEEP ?? 3));

export function parseList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

interface EcosystemApp {
  name?: string;
  env?: Record<string, unknown>;
}

/** 仅作环境变量缺省时的本地兜底读取，不把结果暴露到前端 */
function readEcosystemEnv(dir: string, appName: string): Record<string, string> {
  const file = path.join(dir, 'ecosystem.config.cjs');
  if (!fs.existsSync(file)) return {};
  try {
    const mod = require(file) as { apps?: EcosystemApp[] };
    const app = mod?.apps?.find((item) => item?.name === appName);
    if (!app?.env) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(app.env)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
  } catch {
    return {};
  }
}

const aiFallbackEnv = readEcosystemEnv(ROOT, 'nonoka-ai');
const assistantFallbackEnv = readEcosystemEnv(ASSISTANT_ROOT, 'nonoka-assistant-bot');

export interface UpstreamConfig {
  id: 'ai' | 'assistant';
  label: string;
  baseUrl: string;
  token: string;
}

export const UPSTREAMS: Record<'ai' | 'assistant', UpstreamConfig> = {
  ai: {
    id: 'ai',
    label: 'Nonoka AI',
    baseUrl: (
      process.env.AI_API_URL
      || `http://127.0.0.1:${aiFallbackEnv.ADMIN_PORT || 9616}`
    ).replace(/\/+$/, ''),
    token: (process.env.AI_ADMIN_TOKEN || process.env.ADMIN_TOKEN || aiFallbackEnv.ADMIN_TOKEN || '').trim(),
  },
  assistant: {
    id: 'assistant',
    label: 'Assistant Bot',
    baseUrl: (
      process.env.ASSISTANT_API_URL
      || `http://127.0.0.1:${assistantFallbackEnv.ADMIN_PORT || 9617}`
    ).replace(/\/+$/, ''),
    token: (
      process.env.ASSISTANT_ADMIN_TOKEN
      || process.env.ADMIN_TOKEN
      || assistantFallbackEnv.ADMIN_TOKEN
      || ''
    ).trim(),
  },
};

export interface BotRuntime {
  id: string;
  label: string;
  root: string;
  files: string[];
  updateApps: string[];
  hasMemory: boolean;
  clients: Set<http.ServerResponse>;
}

/** updateApps 不要包含本控制台进程，避免自重启导致更新中断 */
export const BOTS: BotRuntime[] = [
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

export const BOT_MAP = new Map<string, BotRuntime>(BOTS.map((b) => [b.id, b]));

export function getBotMetas() {
  return BOTS.map((b) => ({
    id: b.id,
    label: b.label,
    updateApps: b.updateApps,
    hasMemory: b.hasMemory,
    exists: fs.existsSync(b.root),
  }));
}
