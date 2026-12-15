import fs from 'fs';
import { execFile, spawn } from 'child_process';
import { BOTS, type BotRuntime } from './config';
import { broadcastBot } from './logs';

/** 正在执行更新或重启的机器人 ID 集合，防止并发冲突 */
const busyBots = new Set<string>();

interface CommandStep {
  cmd: string;
  args: string[];
}

export function getBusyBotIds(): string[] {
  return [...busyBots];
}

function runSteps(bot: BotRuntime, tag: string, steps: CommandStep[], successMsg: string, done: (ok: boolean) => void) {
  const line = (s: string) => broadcastBot(bot, tag, s);
  let idx = 0;
  const next = () => {
    if (idx >= steps.length) {
      line(successMsg);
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
        line(`❌ 命令退出码 ${code}，操作中止`);
        finish(false);
      }
    });
  };
  next();
}

export function doUpdateBot(bot: BotRuntime, done: (ok: boolean) => void = () => { }): boolean {
  if (busyBots.has(bot.id)) {
    broadcastBot(bot, 'update', `⚠️ ${bot.label} 已有运维任务在执行中，忽略本次请求`);
    done(false);
    return false;
  }
  if (!fs.existsSync(bot.root)) {
    broadcastBot(bot, 'update', `❌ 目录不存在: ${bot.root}`);
    done(false);
    return false;
  }
  busyBots.add(bot.id);
  broadcastBot(bot, 'update', `🚀 开始更新 ${bot.label}（${bot.root}）…`);
  const steps: CommandStep[] = [
    { cmd: 'git', args: ['pull'] },
    ...bot.updateApps.map((app) => ({ cmd: 'pm2', args: ['reload', app] })),
  ];
  runSteps(bot, 'update', steps, `✅ ${bot.label} 更新完成`, (ok) => {
    busyBots.delete(bot.id);
    done(ok);
  });
  return true;
}

export function doUpdateAll(done: () => void = () => { }) {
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

export function doRestartBot(bot: BotRuntime, done: (ok: boolean) => void = () => { }): boolean {
  if (busyBots.has(bot.id)) {
    broadcastBot(bot, 'update', `⚠️ ${bot.label} 已有运维任务在执行中，忽略本次请求`);
    done(false);
    return false;
  }
  if (!bot.updateApps.length) {
    broadcastBot(bot, 'update', `❌ ${bot.label} 未配置 PM2 应用名`);
    done(false);
    return false;
  }
  busyBots.add(bot.id);
  broadcastBot(bot, 'update', `🔄 开始重启 ${bot.label}…`);
  const steps: CommandStep[] = bot.updateApps.map((app) => ({ cmd: 'pm2', args: ['restart', app] }));
  runSteps(bot, 'update', steps, `✅ ${bot.label} 重启完成`, (ok) => {
    busyBots.delete(bot.id);
    done(ok);
  });
  return true;
}

export interface Pm2ProcessInfo {
  name: string;
  pmId: number;
  pid: number;
  status: string;
  cpu: number;
  memory: number;
  uptimeMs: number;
  restarts: number;
  managedBotId: string | null;
}

interface RawPm2Item {
  name?: string;
  pm_id?: number;
  pid?: number;
  monit?: { cpu?: number; memory?: number };
  pm2_env?: {
    status?: string;
    pm_uptime?: number;
    restart_time?: number;
  };
}

let pm2Cache: { at: number; value: { available: boolean; error?: string; processes: Pm2ProcessInfo[] } } | null = null;

/** 查询 PM2 进程列表，带 3 秒短缓存避免高频触发子进程开销 */
export async function getPm2Status(force = false): Promise<{
  available: boolean;
  error?: string;
  processes: Pm2ProcessInfo[];
}> {
  if (!force && pm2Cache && Date.now() - pm2Cache.at < 3000) {
    return pm2Cache.value;
  }

  const appToBot = new Map<string, string>();
  for (const bot of BOTS) {
    for (const app of bot.updateApps) appToBot.set(app, bot.id);
  }

  const result = await new Promise<{ available: boolean; error?: string; processes: Pm2ProcessInfo[] }>((resolve) => {
    execFile(
      process.platform === 'win32' ? 'pm2.cmd' : 'pm2',
      ['jlist'],
      { timeout: 6000, windowsHide: true, shell: process.platform === 'win32' },
      (err, stdout) => {
        if (err) {
          resolve({ available: false, error: '当前环境未检测到运行中的 PM2', processes: [] });
          return;
        }
        try {
          const text = stdout.trim();
          const start = text.indexOf('[');
          const raw = JSON.parse(start >= 0 ? text.slice(start) : '[]') as RawPm2Item[];
          const now = Date.now();
          const processes: Pm2ProcessInfo[] = raw
            .filter((item) => item && item.name)
            .map((item) => {
              const name = String(item.name);
              const status = item.pm2_env?.status || 'unknown';
              const startedAt = Number(item.pm2_env?.pm_uptime || 0);
              return {
                name,
                pmId: Number(item.pm_id ?? -1),
                pid: Number(item.pid ?? 0),
                status,
                cpu: Number(item.monit?.cpu ?? 0),
                memory: Number(item.monit?.memory ?? 0),
                uptimeMs: status === 'online' && startedAt > 0 ? Math.max(0, now - startedAt) : 0,
                restarts: Number(item.pm2_env?.restart_time ?? 0),
                managedBotId: appToBot.get(name) ?? null,
              };
            });
          resolve({ available: true, processes });
        } catch {
          resolve({ available: false, error: 'PM2 状态解析失败', processes: [] });
        }
      },
    );
  });

  pm2Cache = { at: Date.now(), value: result };
  return result;
}
