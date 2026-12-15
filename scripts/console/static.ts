import fs from 'fs';
import path from 'path';
import type http from 'http';
import { PUBLIC_DIR } from './config';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

export function serveStaticFile(res: http.ServerResponse, relPath: string): boolean {
  const normalized = path.posix.normalize(`/${relPath}`).replace(/^\/+/, '');
  if (!normalized || normalized.startsWith('..')) return false;
  const abs = path.resolve(PUBLIC_DIR, normalized);
  if (!abs.startsWith(PUBLIC_DIR + path.sep) && abs !== PUBLIC_DIR) return false;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
    if (!stat.isFile()) return false;
  } catch {
    return false;
  }

  const ext = path.extname(abs).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(abs).pipe(res);
  return true;
}
