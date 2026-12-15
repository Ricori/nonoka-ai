import http from 'http';
import { reminderStore, type ReminderStore } from '@/tools/reminder';
import { printLog } from '@/utils/print';
import { readJsonBody, sendJson } from '../http';

function parsePositiveInt(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** 处理定时提醒查询与手动取消接口，鉴权由调用方完成 */
export async function handleReminderRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  store: ReminderStore = reminderStore,
): Promise<boolean> {
  if (url.pathname === '/api/reminders' && req.method === 'GET') {
    const rawStatus = url.searchParams.get('status');
    const status = rawStatus === 'all' ? 'all' : 'pending';
    const rawGroup = url.searchParams.get('groupId');
    const groupId = rawGroup ? parsePositiveInt(rawGroup) : undefined;
    if (rawGroup && !groupId) {
      sendJson(res, 400, { error: '群号非法' });
      return true;
    }
    const rawLimit = url.searchParams.get('limit');
    const parsedLimit = rawLimit ? parsePositiveInt(rawLimit) : 100;
    const limit = parsedLimit ? Math.min(parsedLimit, 200) : 100;

    const items = store.listForPanel({ status, groupId: groupId ?? undefined, limit });
    sendJson(res, 200, {
      items,
      pendingCount: store.countAllPending(),
    });
    return true;
  }

  if (url.pathname === '/api/reminders/cancel' && req.method === 'POST') {
    const body = await readJsonBody(req, res);
    if (!body) return true;
    const id = parsePositiveInt(body.id);
    if (!id) {
      sendJson(res, 400, { error: '提醒 ID 非法' });
      return true;
    }
    const cancelled = store.cancel(id);
    if (!cancelled) {
      sendJson(res, 404, { error: '提醒不存在或已结束，无法取消' });
      return true;
    }
    printLog(`[AdminPanel] 已取消提醒 #${cancelled.id}（群 ${cancelled.groupId} / ${cancelled.nick}）：${cancelled.task}`);
    sendJson(res, 200, { ok: true, item: cancelled });
    return true;
  }

  return false;
}
