import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import axios from 'axios';
import bot from '@/bot';
import { botConfig } from '@/config';
import { handleGroupReminder } from '@/chat/group';
import storage from '@/chat/storage/message';
import { createMemoryDb, getMeta } from '@/memory/db';
import memory from '@/memory/store';
import { handleReminderRoute } from '@/panel/routes/reminder';
import { tickDueReminders } from '@/tasks/reminder';
import {
  formatBeijingTime, getReminderNotice, parseTriggerAt, readFallback, ReminderStore, runReminderTool,
} from '@/tools/reminder';
import type { FormattedMessage } from '@/types/message';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nonoka-reminder-'));
const dbFile = path.join(temp, 'nonoka.db');
const db = createMemoryDb(dbFile);

try {
  assert.equal(getMeta(db, 'schema_version'), '10');
  const store = new ReminderStore(() => db);

  // 1. 时间解析（相对时间、默认北京时间、显式东京时间、跨日、非法边界）
  const baseNow = Date.parse('2026-12-16T11:00:00+08:00'); // 北京时间 11:00（东京时间 12:00）
  {
    const rel = parseTriggerAt(20, undefined, baseNow);
    assert.ok('triggerAt' in rel);
    assert.equal(rel.triggerAt, baseNow + 20 * 60_000);
    assert.equal(formatBeijingTime(rel.triggerAt), '2026-12-16 11:20');

    // 未带时区默认按北京时间 +08:00
    const bj = parseTriggerAt(undefined, '2026-12-16 21:00', baseNow);
    assert.ok('triggerAt' in bj);
    assert.equal(bj.triggerAt, Date.parse('2026-12-16T21:00:00+08:00'));

    // 显式 +09:00 按日本时间解析（东京 21:00 = 北京 20:00）
    const jp = parseTriggerAt(undefined, '2026-12-16 21:00+09:00', baseNow);
    assert.ok('triggerAt' in jp);
    assert.equal(formatBeijingTime(jp.triggerAt), '2026-12-16 20:00');

    // 仅 HH:mm 已过则顺延到次日
    const nextDay = parseTriggerAt(undefined, '09:30', baseNow);
    assert.ok('triggerAt' in nextDay);
    assert.equal(formatBeijingTime(nextDay.triggerAt), '2026-12-17 09:30');

    // 边界拒绝：不足 1 分钟、超过 7 天、已过去、非法日期
    assert.ok('error' in parseTriggerAt(0.5, undefined, baseNow));
    assert.ok('error' in parseTriggerAt(8 * 24 * 60, undefined, baseNow));
    assert.ok('error' in parseTriggerAt(undefined, '2026-12-16 10:00', baseNow));
    assert.ok('error' in parseTriggerAt(undefined, '2026-02-31 12:00', baseNow));
    console.log('✓ 相对时间、北京时间缺省、显式时区与边界校验正常');
  }

  // 2. 兜底台词消毒
  {
    assert.equal(readFallback('时间到啦 || 快去抢票', '抢票'), '时间到啦 || 快去抢票');
    assert.match(readFallback('[CQ:at,qq=all] 抢票啦', '抢票'), /^时间到啦/);
    assert.match(readFallback('点这里 https://example.com', '抢票'), /^时间到啦/);
    console.log('✓ 兜底台词拦截 CQ 码与链接');
  }

  // 3. 工具 CRUD、本人隔离、限额、防同分钟扎堆
  const prevReminderCfg = botConfig.aiReply.reminder;
  botConfig.aiReply.reminder = {
    enable: true,
    whiteGroupIds: [],
    maxPendingPerGroup: 4,
    maxPendingPerUser: 2,
    maxSpanDays: 7,
  };
  try {
    const groupId = 10001;
    const alice = { userId: 101, nick: '爱丽丝' };
    const bob = { userId: 102, nick: '鲍勃' };

    const r1 = await runReminderTool(groupId, {
      action: 'set',
      delay_minutes: 20,
      task: '叫前辈去抢票',
      context_note: '演唱会今晚开票',
      fallback: '到点啦 || 前辈快去抢票',
    }, { requesters: [alice], now: baseNow, store });
    assert.match(r1, /已记下提醒 #1.*2026-12-16 11:20.*爱丽丝/);

    // 同人同一分钟扎堆拒绝
    const dup = await runReminderTool(groupId, {
      action: 'set',
      delay_minutes: 20,
      task: '再来一条',
    }, { requesters: [alice], now: baseNow, store });
    assert.match(dup, /同一分钟/);

    // CQ 码内容拒绝
    const badTask = await runReminderTool(groupId, {
      action: 'set',
      delay_minutes: 30,
      task: '[CQ:at,qq=all] 集合',
    }, { requesters: [alice], now: baseNow, store });
    assert.match(badTask, /CQ 码/);

    // 第二条成功
    const r2 = await runReminderTool(groupId, {
      action: 'set',
      at: '21:00',
      task: '提醒看直播',
    }, { requesters: [alice], now: baseNow, store });
    assert.match(r2, /已记下提醒 #2.*2026-12-16 21:00/);

    // 触发单人上限（2 条）
    const overUser = await runReminderTool(groupId, {
      action: 'set',
      delay_minutes: 90,
      task: '第三条',
    }, { requesters: [alice], now: baseNow, store });
    assert.match(overUser, /已达上限/);

    // 鲍勃不能取消爱丽丝的提醒
    const crossCancel = await runReminderTool(groupId, {
      action: 'cancel',
      id: 1,
    }, { requesters: [bob], now: baseNow, store });
    assert.match(crossCancel, /没有找到/);

    // 鲍勃新建 1 条后可省略 id 自动取消
    const bobSet = await runReminderTool(groupId, {
      action: 'set',
      delay_minutes: 40,
      task: '取快递',
    }, { requesters: [bob], now: baseNow, store });
    assert.match(bobSet, /已记下提醒 #3/);
    const bobCancel = await runReminderTool(groupId, {
      action: 'cancel',
    }, { requesters: [bob], now: baseNow, store });
    assert.match(bobCancel, /已取消提醒 #3/);

    // list 与 notice 正常输出
    const listText = await runReminderTool(groupId, { action: 'list' }, { requesters: [alice], now: baseNow, store });
    assert.match(listText, /#1.*叫前辈去抢票/);
    assert.match(listText, /#2.*提醒看直播/);
    const notice = getReminderNotice(groupId, [alice.userId], store);
    assert.ok(notice && notice.includes('#1') && notice.includes('#2'));

    // 触发单群上限（4 条：爱丽丝 2 + 鲍勃 2，再加查理应被拒绝）
    await runReminderTool(groupId, { action: 'set', delay_minutes: 50, task: 'B1' }, { requesters: [bob], now: baseNow, store });
    await runReminderTool(groupId, { action: 'set', delay_minutes: 60, task: 'B2' }, { requesters: [bob], now: baseNow, store });
    const overGroup = await runReminderTool(groupId, {
      action: 'set',
      delay_minutes: 70,
      task: 'C1',
    }, { requesters: [{ userId: 103, nick: '查理' }], now: baseNow, store });
    assert.match(overGroup, /本群待触发提醒已满/);
    console.log('✓ reminder 工具新建/查看/取消、限额、本人隔离与防刷校验通过');
  } finally {
    botConfig.aiReply.reminder = prevReminderCfg;
  }

  // 4. 面板接口查询与手动取消
  {
    const reqPanel = async (pathname: string, method = 'GET', body?: unknown, expectCode = 200) => {
      const req = Object.assign(
        Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
        { method },
      );
      let raw = '';
      const res = {
        writeHead: (code: number) => assert.equal(code, expectCode),
        end: (data: string) => { raw = data; },
      };
      const handled = await handleReminderRoute(
        req as IncomingMessage,
        res as unknown as ServerResponse,
        new URL(`http://localhost${pathname}`),
        store,
      );
      assert.equal(handled, true);
      return JSON.parse(raw);
    };

    const pending = await reqPanel('/api/reminders?status=pending&groupId=10001');
    assert.equal(pending.items.length, 4);
    assert.equal(pending.pendingCount, 4);

    const cancelled = await reqPanel('/api/reminders/cancel', 'POST', { id: 4 });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.item.status, 'cancelled');

    await reqPanel('/api/reminders/cancel', 'POST', { id: 4 }, 404);
    console.log('✓ 管理面板提醒查询与手动取消接口正常');
  }

  // 5. 到点唤醒（Agent 正常回复 + 禁用 reminder 工具防套娃 + 拼 @ + 回写历史 + SKIP + fallback 降级 + 过期清理）
  {
    const prevAi = { ...botConfig.aiReply };
    const prevSvc = { ...botConfig.nonokaService };
    Object.assign(botConfig.aiReply, { enable: true, blackList: [], initiativeList: [], voiceList: [] });
    botConfig.aiReply.search = { enable: true, whiteGroupIds: [], dailyLimit: 20 };
    botConfig.nonokaService = { baseUrl: 'http://127.0.0.1:1', apiKey: 'test' };

    const history: FormattedMessage[] = [
      { role: 'user', userId: 101, isMentionMe: false, message: '[爱丽丝]说：好紧张要开票了' },
    ];
    mock.method(memory, 'getMemoryContext', () => 'mock');
    mock.method(storage, 'getGroupChatConversations', () => history.slice(-20));
    mock.method(storage, 'addGroupChatConversations', (_id: number, msg: FormattedMessage) => history.push(msg));

    const sentMsgs: string[] = [];
    mock.method(bot, 'sendGroupMsg', async (_id: number, msg: string) => {
      sentMsgs.push(msg);
      return 1;
    });

    const llmRequests: {
      tools?: { name: string }[];
      enableSearch?: boolean;
      allowInitiativeSkip?: boolean;
      messages: { message: string }[];
    }[] = [];
    let nextResponse: { text: string } | null = { text: '时间到啦 爱丽丝前辈快冲' };
    mock.method(axios, 'post', async (_url: string, body: {
      tools?: { name: string }[];
      enableSearch?: boolean;
      allowInitiativeSkip?: boolean;
      messages: { message: string }[];
    }) => {
      llmRequests.push(body);
      return { data: nextResponse };
    });

    try {
      const now = Date.now();
      const dueAgent = store.create({
        groupId: 20001,
        userId: 101,
        nick: '爱丽丝',
        task: '叫前辈去抢票',
        contextNote: '演唱会开票',
        fallback: '到点啦 || 抢票时间到',
        triggerAt: now - 5_000,
        createdAt: now - 20 * 60_000,
      });

      await handleGroupReminder(dueAgent, store);
      assert.equal(store.get(dueAgent.id)?.status, 'sent');
      assert.equal(llmRequests.length, 1);
      assert.equal(llmRequests[0].enableSearch, true);
      assert.equal(llmRequests[0].allowInitiativeSkip, true);
      // 唤醒时不得下发 reminder 工具，防止无限套娃
      assert.equal(llmRequests[0].tools?.some((t) => t.name === 'reminder'), false);
      assert.match(llmRequests[0].messages.at(-1)!.message, /定时提醒到期/);
      assert.equal(sentMsgs[0], '[CQ:at,qq=101] 时间到啦 爱丽丝前辈快冲');
      assert.equal(history.at(-1)?.message, '时间到啦 爱丽丝前辈快冲');

      // 模型从聊天记录判断已办完，返回 [SKIP]
      nextResponse = { text: '[SKIP]' };
      const dueSkip = store.create({
        groupId: 20001,
        userId: 101,
        nick: '爱丽丝',
        task: '提醒吃饭',
        contextNote: '',
        fallback: '快吃饭啦',
        triggerAt: now - 3_000,
        createdAt: now - 10 * 60_000,
      });
      const sentBeforeSkip = sentMsgs.length;
      await handleGroupReminder(dueSkip, store);
      assert.equal(store.get(dueSkip.id)?.status, 'skipped');
      assert.equal(sentMsgs.length, sentBeforeSkip);

      // LLM 返回空（超时/失败）时自动走 fallback 兜底
      nextResponse = null;
      const dueFallback = store.create({
        groupId: 20001,
        userId: 102,
        nick: '鲍勃',
        task: '看直播',
        contextNote: '',
        fallback: '直播要开啦',
        triggerAt: now - 2_000,
        createdAt: now - 10 * 60_000,
      });
      await handleGroupReminder(dueFallback, store);
      assert.equal(store.get(dueFallback.id)?.status, 'sent');
      assert.equal(sentMsgs.at(-1), '[CQ:at,qq=102] 直播要开啦');

      // 超过 10 分钟宽限期的过期任务直接标 expired，不唤醒也不发送
      const expired = store.create({
        groupId: 20001,
        userId: 102,
        nick: '鲍勃',
        task: '很早以前的提醒',
        contextNote: '',
        fallback: '早过了',
        triggerAt: now - 15 * 60_000,
        createdAt: now - 60 * 60_000,
      });
      const dispatched = await tickDueReminders({
        now,
        store,
        isConnected: () => true,
        dispatch: async () => { assert.fail('过期提醒不应被派发'); },
      });
      assert.equal(dispatched, 0);
      assert.equal(store.get(expired.id)?.status, 'expired');
      console.log('✓ 到点唤醒、防套娃工具隔离、@ 投递与历史回写、SKIP、fallback 降级与过期清理全部通过');
    } finally {
      Object.assign(botConfig.aiReply, prevAi);
      Object.assign(botConfig.nonokaService, prevSvc);
      mock.restoreAll();
    }
  }
} finally {
  db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
