import http from 'http';
import crypto from 'crypto';
import { printError, printLog } from '@/utils/print';
import { handleConfigRoute } from './routes/config';
import { handleMemoryRoute } from './routes/memory';
import { handleReminderRoute } from './routes/reminder';

const CONSOLE_PORT = Number(process.env.CONSOLE_PORT || 9615);

/** 旧端口仅保留 API 与极简引导页，界面已收敛至统一控制台 */
function renderMovedPage(targetHash: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nonoka AI API</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
         background: #f4f7f5; color: #1a2e2a; font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
  .card { max-width: 420px; width: 100%; background: #fff; border: 1px solid #dfe8e4; border-radius: 14px; padding: 26px 24px; }
  h1 { margin: 0 0 8px; font-size: 17px; }
  p { margin: 0 0 18px; color: #5f726e; font-size: 13px; }
  a { display: inline-block; padding: 8px 16px; border-radius: 8px; background: #16806d; color: #fff; text-decoration: none; font-weight: 600; }
</style>
</head>
<body>
  <div class="card">
    <h1>管理界面已迁移至统一控制台</h1>
    <p>本端口现仅作为 Nonoka AI 的内部 API 服务运行，请前往统一控制台进行配置、记忆库管理与日志查看。</p>
    <a id="go" href="#">前往统一控制台</a>
  </div>
  <script>
    const u = new URL(location.href);
    u.port = '${CONSOLE_PORT}';
    u.pathname = '/';
    u.search = '';
    u.hash = '${targetHash}';
    document.getElementById('go').href = u.toString();
  </script>
</body>
</html>`;
}

export class AdminPanel {
  private server?: http.Server;

  start() {
    const port = Number(process.env.ADMIN_PORT || 9616);
    const host = process.env.ADMIN_HOST || '127.0.0.1';
    const envToken = process.env.ADMIN_TOKEN;
    const isLocal = host === '127.0.0.1' || host === 'localhost';

    if (!envToken && !isLocal) {
      printError('[AdminPanel] 拒绝启动：绑定非本地地址时必须通过 ADMIN_TOKEN 环境变量设置固定令牌。');
      return;
    }

    const token = envToken || crypto.randomBytes(16).toString('hex');
    if (!envToken) {
      printLog(`[AdminPanel] 未设置 ADMIN_TOKEN，已生成临时令牌（重启后失效）: ${token}`);
    }

    this.server = http.createServer((req, res) => {
      this.handle(req, res, token).catch((error) => {
        printError('[AdminPanel Error]', error);
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error' }));
      });
    });
    this.server.listen(port, host, () => {
      printLog(`[AdminPanel] API ready on http://${host}:${port}`);
    });
  }

  stop() {
    this.server?.close();
  }

  private checkAuth(req: http.IncomingMessage, url: URL, token: string) {
    const headerToken = req.headers['x-admin-token'];
    const queryToken = url.searchParams.get('token');
    return headerToken === token || queryToken === token;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, token: string) {
    const url = new URL(req.url || '/', 'http://x');

    if ((url.pathname === '/' || url.pathname === '/memory') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderMovedPage(url.pathname === '/memory' ? '#/ai-memory' : '#/ai-config'));
      return;
    }

    if (!this.checkAuth(req, url, token)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (await handleConfigRoute(req, res, url)) return;
    if (await handleMemoryRoute(req, res, url)) return;
    if (await handleReminderRoute(req, res, url)) return;

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  }
}
