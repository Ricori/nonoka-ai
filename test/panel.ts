import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

// 单独进程、临时配置，绝不读写正式配置。
const root = process.cwd();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nonoka-panel-'));
const demo = JSON.parse(fs.readFileSync(path.join(root, 'config_demo.json'), 'utf8'));
demo.botConfig.adminUserIds = [10001];
demo.botConfig.nonokaService.apiKey = 'secret-sentinel';
assert.equal('behavior' in demo.botConfig.aiReply, false);
assert.equal('count' in demo.botConfig.aiReply.search, false);
const file = path.join(temp, 'config.json');
fs.writeFileSync(file, JSON.stringify(demo));
process.chdir(temp);
try {
  const { handleConfigRoute } = await import('../src/panel/routes/config');
  const url = new URL('http://localhost/api/config');
  const request = async (aiReply?: unknown, post = false, status = 200, extraBotConfig?: Record<string, unknown>) => {
    const req = Object.assign(
      Readable.from([Buffer.from(JSON.stringify({ botConfig: { ...extraBotConfig, aiReply } }))]),
      { method: post ? 'POST' : 'GET' },
    );
    let response = '';
    const res = {
      writeHead: (code: number) => assert.equal(code, status),
      end: (data: string) => { response = data; },
    };
    await handleConfigRoute(req as IncomingMessage, res as unknown as ServerResponse, url);
    assert.doesNotMatch(response, /secret-sentinel/);
    return JSON.parse(response);
  };

  const initial = await request();
  assert.deepEqual(initial.botConfig.adminUserIds, [10001]);
  assert.equal(initial.botConfig.aiReply.enable, true);
  assert.equal('behavior' in initial.botConfig.aiReply, false);
  assert.deepEqual(initial.botConfig.aiReply.imageGen, {
    enable: false, whiteGroupIds: [], dailyLimit: 15, cooldownSec: 120, size: '1024x1024',
  });
  assert.deepEqual(initial.botConfig.aiReply.search, {
    enable: true, whiteGroupIds: [], dailyLimit: 20,
  });
  assert.deepEqual(initial.botConfig.aiReply.reminder, {
    enable: true, whiteGroupIds: [], maxPendingPerGroup: 10, maxPendingPerUser: 3, maxSpanDays: 7,
  });
  assert.deepEqual(initial.botConfig.aiReply.memory, {
    groupScopedAutoMemory: false,
    toolRounds: { mention: 2, initiative: 1 },
    blackUserIds: [],
    extractThreshold: 6,
    extractCooldownMin: 120,
  });

  // 省略子配置块时保留原值
  const updated = await request({ enable: false, blackList: [123], initiativeList: [456], voiceList: [789] }, true);
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.botConfig.adminUserIds, [10001]);
  assert.equal(updated.botConfig.aiReply.enable, false);
  assert.deepEqual(updated.botConfig.aiReply.blackList, [123]);
  assert.equal(updated.botConfig.aiReply.imageGen.dailyLimit, 15);

  // 全量更新所有可配置项
  const full = await request({
    enable: true,
    blackList: [123],
    initiativeList: [456],
    voiceList: [789],
    memory: {
      groupScopedAutoMemory: true,
      toolRounds: { mention: 2, initiative: 1 },
      blackUserIds: [999, 999],
      extractThreshold: 12,
      extractCooldownMin: 180,
    },
    imageGen: { enable: true, whiteGroupIds: [111, 111], dailyLimit: 20, cooldownSec: 30, size: '1024x1536' },
    search: { enable: false, whiteGroupIds: [222, 222], dailyLimit: 35 },
    reminder: { enable: false, whiteGroupIds: [333, 333], maxPendingPerGroup: 15, maxPendingPerUser: 4, maxSpanDays: 14 },
  }, true, 200, { adminUserIds: [20002, 20002] });
  assert.deepEqual(full.botConfig.adminUserIds, [20002]);
  assert.deepEqual(full.botConfig.aiReply.imageGen, {
    enable: true, whiteGroupIds: [111], dailyLimit: 20, cooldownSec: 30, size: '1024x1536',
  });
  assert.deepEqual(full.botConfig.aiReply.search, {
    enable: false, whiteGroupIds: [222], dailyLimit: 35,
  });
  assert.deepEqual(full.botConfig.aiReply.reminder, {
    enable: false, whiteGroupIds: [333], maxPendingPerGroup: 15, maxPendingPerUser: 4, maxSpanDays: 14,
  });
  assert.deepEqual(full.botConfig.aiReply.memory, {
    groupScopedAutoMemory: true,
    toolRounds: { mention: 2, initiative: 1 },
    blackUserIds: [999],
    extractThreshold: 12,
    extractCooldownMin: 180,
  });

  // 各类非法参数拒绝
  const base = { enable: true, blackList: [], initiativeList: [], voiceList: [] };
  await request(base, true, 400, { adminUserIds: ['bad'] });
  await request({ ...base, blackList: ['bad'] }, true, 400);
  await request({ ...base, imageGen: { enable: true, whiteGroupIds: [], dailyLimit: 0, cooldownSec: 30, size: '1024x1024' } }, true, 400);
  await request({ ...base, imageGen: { enable: true, whiteGroupIds: [], dailyLimit: 15, cooldownSec: -1, size: '1024x1024' } }, true, 400);
  await request({ ...base, imageGen: { enable: true, whiteGroupIds: [], dailyLimit: 15, cooldownSec: 30, size: 'large' } }, true, 400);
  await request({ ...base, search: { enable: true, whiteGroupIds: [], dailyLimit: 0 } }, true, 400);
  await request({
    ...base,
    reminder: { enable: true, whiteGroupIds: [], maxPendingPerGroup: 0, maxPendingPerUser: 3, maxSpanDays: 7 },
  }, true, 400);
  await request({
    ...base,
    reminder: { enable: true, whiteGroupIds: [], maxPendingPerGroup: 10, maxPendingPerUser: 3, maxSpanDays: 31 },
  }, true, 400);
  await request({
    ...base,
    memory: { groupScopedAutoMemory: false, toolRounds: { mention: 11, initiative: 0 }, extractThreshold: 10, extractCooldownMin: 60 },
  }, true, 400);

  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.botConfig.aiReply.imageGen, {
    enable: true, whiteGroupIds: [111], dailyLimit: 20, cooldownSec: 30, size: '1024x1536',
  });
  assert.deepEqual(saved.botConfig.aiReply.search, {
    enable: false, whiteGroupIds: [222], dailyLimit: 35,
  });
  assert.equal(saved.botConfig.nonokaService.apiKey, 'secret-sentinel');
  assert.deepEqual(saved.botConfig.adminUserIds, [20002]);
  console.log('✓ 面板配置全项读写正常、省略子块保留原值、敏感字段脱敏、非法参数被拒绝');
} finally {
  process.chdir(root);
  fs.unlinkSync(file);
  if (!fs.readdirSync(temp).length) fs.rmdirSync(temp);
}
