import crypto from 'crypto';
import type http from 'http';
import { TOKEN } from './config';

const SESSION_COOKIE = 'nonoka_console_session';
const SESSION_TTL_SEC = 30 * 24 * 60 * 60;

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** 基于访问令牌派生稳定会话签名，服务重启后已登录浏览器无需重新输入 */
function expectedSessionValue(): string {
  return crypto.createHmac('sha256', TOKEN).update('nonoka-console-session-v1').digest('hex');
}

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

export function isAuthRequired(): boolean {
  return TOKEN.length > 0;
}

export function verifyToken(candidate: string | null | undefined): boolean {
  if (!TOKEN) return true;
  if (!candidate) return false;
  return timingSafeEqualStr(candidate.trim(), TOKEN);
}

export function extractBearer(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.toLowerCase().startsWith('bearer ')) return null;
  return auth.slice(7).trim() || null;
}

export function checkAuth(req: http.IncomingMessage, url: URL): boolean {
  if (!TOKEN) return true;
  const headerToken = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : null;
  const bearerToken = extractBearer(req);
  const queryToken = url.searchParams.get('token');
  if (verifyToken(headerToken) || verifyToken(bearerToken) || verifyToken(queryToken)) {
    return true;
  }
  const cookies = parseCookies(req.headers.cookie);
  const session = cookies[SESSION_COOKIE];
  if (!session) return false;
  return timingSafeEqualStr(session, expectedSessionValue());
}

export function buildSessionCookie(req: http.IncomingMessage, clear = false): string {
  const isSecure = req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `${SESSION_COOKIE}=${clear ? '' : encodeURIComponent(expectedSessionValue())}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${clear ? 0 : SESSION_TTL_SEC}`,
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

export function sendJson(res: http.ServerResponse, status: number, payload: unknown, headers: http.OutgoingHttpHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

export function readJsonBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('invalid json'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}
