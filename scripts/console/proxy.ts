import http from 'http';
import https from 'https';
import type { UpstreamConfig } from './config';
import { sendJson } from './auth';

/** 透传请求到上游 Bot API，支持普通 JSON 与 SSE 流 */
export function proxyToUpstream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstream: UpstreamConfig,
  upstreamPathWithQuery: string,
) {
  const target = new URL(upstreamPathWithQuery, upstream.baseUrl);
  const isHttps = target.protocol === 'https:';
  const client = isHttps ? https : http;
  const isSse = target.pathname.endsWith('/stream');

  const headers: http.OutgoingHttpHeaders = {};
  if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
  if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
  if (req.headers.accept) headers.accept = req.headers.accept;
  if (upstream.token) headers['x-admin-token'] = upstream.token;

  const proxyReq = client.request(
    target,
    {
      method: req.method,
      headers,
      timeout: isSse ? 0 : 15000,
    },
    (proxyRes) => {
      const status = proxyRes.statusCode || 502;
      const respHeaders: http.OutgoingHttpHeaders = {};
      for (const key of ['content-type', 'cache-control', 'connection', 'x-accel-buffering']) {
        const val = proxyRes.headers[key];
        if (val !== undefined) respHeaders[key] = val;
      }
      if (isSse) {
        respHeaders['cache-control'] = 'no-cache, no-transform';
        respHeaders.connection = 'keep-alive';
      }
      res.writeHead(status, respHeaders);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on('timeout', () => {
    proxyReq.destroy(new Error('upstream timeout'));
  });

  proxyReq.on('error', (err) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(res, 503, {
      error: `${upstream.label} 当前离线或无法连接`,
      offline: true,
      target: upstream.id,
      detail: err.message,
    });
  });

  // req 的 close 在请求体读完时就会触发，判断客户端断开要看 res
  res.on('close', () => {
    if (!res.writableFinished && !proxyReq.destroyed) proxyReq.destroy();
  });

  if (req.method === 'GET' || req.method === 'HEAD') {
    proxyReq.end();
  } else {
    req.pipe(proxyReq);
  }
}

export async function fetchUpstreamJson<T>(
  upstream: UpstreamConfig,
  pathname: string,
  timeoutMs = 3000,
): Promise<{ online: true; data: T } | { online: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {};
    if (upstream.token) headers['x-admin-token'] = upstream.token;
    const res = await fetch(`${upstream.baseUrl}${pathname}`, {
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { online: false, error: `HTTP ${res.status}${body ? `: ${body.slice(0, 80)}` : ''}` };
    }
    const data = await res.json() as T;
    return { online: true, data };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { online: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}
