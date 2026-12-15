import fs from 'fs';
import http from 'http';
import {
  BOTS, HOST, MEMORY_DIR, PORT, TOKEN, UPSTREAMS, getBotMetas,
} from './config';
import {
  buildSessionCookie, checkAuth, isAuthRequired, readJsonBody, sendJson, verifyToken,
} from './auth';
import {
  handleLogStream, listBotArchivesAsync, readAllLines, readArchivePage, readMergedLogPage,
  resolveTarget, startLogWatchers,
} from './logs';
import {
  buildZip, listBackups, resolveBackupFile, sendGzip, sendMemoryDbSnapshot, startBackupScheduler,
  syncableFiles, triggerManualBackup,
} from './backup';
import {
  doRestartBot, doUpdateAll, doUpdateBot, getBusyBotIds, getPm2Status,
} from './ops';
import { fetchUpstreamJson, proxyToUpstream } from './proxy';
import { serveStaticFile } from './static';

function stripTokenQuery(url: URL): string {
  const params = new URLSearchParams(url.search);
  params.delete('token');
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const { pathname } = url;

  // 登录页与静态前端资源（不含业务数据）
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    const queryToken = url.searchParams.get('token');
    if (queryToken && isAuthRequired() && verifyToken(queryToken)) {
      url.searchParams.delete('token');
      const nextLocation = `/${url.search ? url.search : ''}`;
      res.writeHead(302, {
        Location: nextLocation,
        'Set-Cookie': buildSessionCookie(req, false),
      });
      res.end();
      return;
    }
    if (serveStaticFile(res, 'index.html')) return;
    res.writeHead(500).end('console ui missing');
    return;
  }

  if (req.method === 'GET' && (pathname.startsWith('/styles/') || pathname.startsWith('/js/') || pathname === '/favicon.svg')) {
    if (serveStaticFile(res, pathname.slice(1))) return;
    res.writeHead(404).end('not found');
    return;
  }

  // 认证状态与登录/登出
  if (pathname === '/api/auth/me' && req.method === 'GET') {
    sendJson(res, 200, {
      authenticated: checkAuth(req, url),
      authRequired: isAuthRequired(),
    });
    return;
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const token = typeof body.token === 'string' ? body.token : '';
      if (!verifyToken(token)) {
        sendJson(res, 401, { error: '访问令牌不正确' });
        return;
      }
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildSessionCookie(req, false) });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'invalid request' });
    }
    return;
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildSessionCookie(req, true) });
    return;
  }

  // 以下接口全部需要鉴权
  if (!checkAuth(req, url)) {
    if (pathname.startsWith('/api/')) {
      sendJson(res, 401, { error: 'unauthorized' });
    } else {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' }).end('unauthorized');
    }
    return;
  }

  // 上游反代：Nonoka AI
  if (pathname.startsWith('/api/ai/')) {
    const subPath = `/api/${pathname.slice('/api/ai/'.length)}${stripTokenQuery(url)}`;
    proxyToUpstream(req, res, UPSTREAMS.ai, subPath);
    return;
  }

  // 上游反代：Assistant Bot
  if (pathname.startsWith('/api/assistant/')) {
    const subPath = `/api/${pathname.slice('/api/assistant/'.length)}${stripTokenQuery(url)}`;
    proxyToUpstream(req, res, UPSTREAMS.assistant, subPath);
    return;
  }

  // 聚合总览
  if (pathname === '/api/overview' && req.method === 'GET') {
    const forcePm2 = url.searchParams.get('refresh') === '1';
    const [aiStatus, aiConsolidation, assistantStatus, pm2] = await Promise.all([
      fetchUpstreamJson<{ ws: { api: boolean; event: boolean } }>(UPSTREAMS.ai, '/api/status'),
      fetchUpstreamJson<{ backlog: { windows: number; memories: number; oldestDate: number | null }; runs: unknown[] }>(
        UPSTREAMS.ai,
        '/api/memory/consolidation',
      ),
      fetchUpstreamJson<Record<string, unknown>>(UPSTREAMS.assistant, '/api/status'),
      getPm2Status(forcePm2),
    ]);

    sendJson(res, 200, {
      bots: getBotMetas(),
      busyBots: getBusyBotIds(),
      ai: {
        online: aiStatus.online,
        error: aiStatus.online ? undefined : aiStatus.error,
        status: aiStatus.online ? aiStatus.data : null,
        consolidation: aiConsolidation.online ? aiConsolidation.data : null,
      },
      assistant: {
        online: assistantStatus.online,
        error: assistantStatus.online ? undefined : assistantStatus.error,
        status: assistantStatus.online ? assistantStatus.data : null,
      },
      pm2,
      backups: listBackups(),
    });
    return;
  }

  // PM2 进程状态
  if (pathname === '/api/ops/pm2' && req.method === 'GET') {
    const force = url.searchParams.get('refresh') === '1';
    sendJson(res, 200, {
      ...(await getPm2Status(force)),
      bots: getBotMetas(),
      busyBots: getBusyBotIds(),
    });
    return;
  }

  // 重启单个 Bot
  if (pathname === '/api/ops/restart' && req.method === 'POST') {
    const target = resolveTarget(url);
    if (!target || target === 'all') {
      sendJson(res, 400, { error: '请指定要重启的机器人' });
      return;
    }
    const started = doRestartBot(target);
    if (!started) {
      sendJson(res, 409, { error: `${target.label} 已有运维任务在执行中或未配置进程名` });
      return;
    }
    sendJson(res, 202, { ok: true, message: `已触发重启 ${target.label}` });
    return;
  }

  // 代码更新（新接口 + 兼容旧 /update）
  if ((pathname === '/api/ops/update' || pathname === '/update') && req.method === 'POST') {
    const target = resolveTarget(url);
    if (!target) {
      if (pathname === '/update') res.writeHead(404).end('未知机器人');
      else sendJson(res, 404, { error: '未知机器人' });
      return;
    }
    if (target === 'all') {
      doUpdateAll();
    } else {
      doUpdateBot(target);
    }
    if (pathname === '/update') {
      res.writeHead(202, { 'Content-Type': 'text/plain; charset=utf-8' }).end('更新已触发，请查看日志');
    } else {
      sendJson(res, 202, { ok: true, message: '更新已触发，请查看输出日志' });
    }
    return;
  }

  // 备份列表、手动触发、单份下载
  if (pathname === '/api/ops/backups' && req.method === 'GET') {
    sendJson(res, 200, listBackups());
    return;
  }

  if (pathname === '/api/ops/backups/trigger' && req.method === 'POST') {
    const result = triggerManualBackup();
    sendJson(res, result.ok ? 200 : 409, result);
    return;
  }

  if (pathname === '/api/ops/backups/download' && req.method === 'GET') {
    const name = url.searchParams.get('file') || '';
    const abs = resolveBackupFile(name);
    if (!abs) {
      sendJson(res, 404, { error: '备份文件不存在' });
      return;
    }
    const stat = fs.statSync(abs);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}"`,
      'Content-Length': stat.size,
    });
    fs.createReadStream(abs).pipe(res);
    return;
  }

  // ---- 原有日志与记忆同步接口（保持路径与返回格式兼容） ----
  if (pathname === '/bots' && req.method === 'GET') {
    sendJson(res, 200, getBotMetas());
    return;
  }

  if (pathname === '/memory-archive' && req.method === 'GET') {
    if (!fs.existsSync(MEMORY_DIR)) {
      res.writeHead(404).end('data/memory 目录不存在');
      return;
    }
    try {
      const zipBuf = buildZip(MEMORY_DIR, (rel) => rel.startsWith('backups/'));
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="memory-${stamp}.zip"`,
        'Content-Length': zipBuf.length,
      });
      res.end(zipBuf);
    } catch (err) {
      res.writeHead(500).end(`打包失败: ${err}`);
    }
    return;
  }

  if (pathname === '/memory-manifest' && req.method === 'GET') {
    const list = syncableFiles().flatMap(({ abs, rel }) => {
      try {
        const st = fs.statSync(abs);
        return [{ path: rel, size: st.size, mtime: Math.floor(st.mtimeMs) }];
      } catch {
        return [];
      }
    });
    sendJson(res, 200, list);
    return;
  }

  if (pathname === '/memory-file' && req.method === 'GET') {
    const found = syncableFiles().find((f) => f.rel === url.searchParams.get('path'));
    if (!found) {
      res.writeHead(404).end('not found');
      return;
    }
    sendGzip(res, found.abs);
    return;
  }

  if (pathname === '/memory-db' && req.method === 'GET') {
    sendMemoryDbSnapshot(res);
    return;
  }

  if (pathname === '/api/logs/tail' && req.method === 'GET') {
    const target = resolveTarget(url);
    if (!target) {
      sendJson(res, 404, { error: '未知机器人' });
      return;
    }
    const limitRaw = Number(url.searchParams.get('limit') || 200);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 200;
    const cursor = url.searchParams.get('cursor');
    const page = await readMergedLogPage(target, limit, cursor);
    sendJson(res, 200, page);
    return;
  }

  if (pathname === '/api/logs/archive' && req.method === 'GET') {
    const target = resolveTarget(url);
    if (!target || target === 'all') {
      sendJson(res, 400, { error: '请指定有效的机器人' });
      return;
    }
    const name = url.searchParams.get('file') || '';
    const archives = await listBotArchivesAsync(target);
    const found = archives.find((a) => a.name === name);
    if (!found) {
      sendJson(res, 404, { error: '未找到该归档日志' });
      return;
    }
    const limitRaw = Number(url.searchParams.get('limit') || 200);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 200;
    const cursor = url.searchParams.get('cursor');
    const page = await readArchivePage(found.abs, limit, cursor);
    sendJson(res, 200, page);
    return;
  }

  if (pathname === '/archives' && req.method === 'GET') {
    const target = resolveTarget(url);
    if (!target) {
      res.writeHead(404).end('未知机器人');
      return;
    }
    const entries = target === 'all'
      ? (await Promise.all(BOTS.map(listBotArchivesAsync))).flat()
      : await listBotArchivesAsync(target);
    const list = entries
      .sort((a, b) => b.mtime - a.mtime)
      .map(({
        bot, botLabel, name, tag, mtime, size,
      }) => ({
        bot, botLabel, name, tag, mtime, size,
      }));
    sendJson(res, 200, list);
    return;
  }

  if (pathname === '/archive' && req.method === 'GET') {
    const target = resolveTarget(url);
    if (!target || target === 'all') {
      res.writeHead(400).end('请指定有效的机器人');
      return;
    }
    const name = url.searchParams.get('file') || '';
    const archives = await listBotArchivesAsync(target);
    const found = archives.find((a) => a.name === name);
    if (!found) {
      res.writeHead(404).end('未找到该归档日志');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(readAllLines(found.abs).join('\n'));
    return;
  }

  if (pathname === '/stream' && req.method === 'GET') {
    const target = resolveTarget(url);
    if (!target) {
      res.writeHead(404).end('未知机器人');
      return;
    }
    const rawTail = url.searchParams.get('tail') ?? url.searchParams.get('limit');
    const parsedTail = rawTail !== null && rawTail !== '' ? Number(rawTail) : undefined;
    const tail = parsedTail !== undefined && Number.isFinite(parsedTail) ? parsedTail : undefined;
    const batch = url.searchParams.get('format') === 'batch';
    handleLogStream(req, res, target, { tail, batch });
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: 'not found' });
  } else {
    res.writeHead(404).end('not found');
  }
}

export function startConsoleServer() {
  startLogWatchers();
  startBackupScheduler();

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error('[console] request error:', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.end();
    });
  });

  server.listen(PORT, HOST, () => {
    const summary = BOTS.map((b) => `${b.id}(${b.files.join(', ')})`).join(' | ');
    console.log(`[console] http://${HOST}:${PORT}  tailing: ${summary}`);
    console.log(`[console] upstreams: ai=${UPSTREAMS.ai.baseUrl} | assistant=${UPSTREAMS.assistant.baseUrl}`);
    if (!TOKEN) console.log('[console] 警告：未设置 LOG_TOKEN，任何人可访问，建议设置');
  });

  return server;
}
