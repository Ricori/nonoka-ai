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
demo.botConfig.nonokaService.apiKey = 'secret-sentinel';
assert.equal(demo.botConfig.aiReply.behavior.blockContext, false);
demo.botConfig.aiReply.behavior = { compactContext: true, markTargets: true };
const file = path.join(temp, 'config.json');
fs.writeFileSync(file, JSON.stringify(demo));
process.chdir(temp);
try {
  const { handleConfigRoute } = await import('../src/panel/routes/config');
  const { default: storage } = await import('../src/chat/storage/message');
  const url = new URL('http://localhost/api/config');
  const request = async (behavior?: unknown, post = false, status = 200) => {
    const aiReply = { enable: true, blackList: [], initiativeList: [], voiceList: [], behavior };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ botConfig: { aiReply } }))]),
      { method: post ? 'POST' : 'GET' });
    let response = '';
    const res = {
      writeHead: (code: number) => assert.equal(code, status),
      end: (data: string) => { response = data; },
    };
    await handleConfigRoute(req as IncomingMessage, res as unknown as ServerResponse, url);
    assert.doesNotMatch(response, /secret-sentinel|compactContext|markTargets/);
    return JSON.parse(response).botConfig?.aiReply.behavior.blockContext;
  };
  assert.equal(await request(), false);
  assert.equal(await request({ blockContext: true }, true), true);
  const group = [1, 2, 3].map((n) => ({ role: 'user' as const, message: String(n), userId: 1, isMentionMe: false }));
  storage.blocks.select(1, group, true);
  assert.equal(await request({ blockContext: false, markTargets: false }, true), false);
  assert.equal(await request(undefined, true), false);
  await request({ blockContext: 'false' }, true, 400);
  await request(null, true, 400);
  assert.equal(await request(), false);
  assert.equal(await request({ blockContext: true }, true), true);
  assert.equal(storage.blocks.select(1, group.slice(1), true).length, 2);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.botConfig.aiReply.behavior, { compactContext: true, markTargets: true, blockContext: true });
  assert.equal(saved.botConfig.nonokaService.apiKey, 'secret-sentinel');
  console.log('✓ 面板分块开关可保存和恢复，保留其他配置，旧版请求兼容，错误类型被拒绝');
} finally {
  process.chdir(root);
  fs.unlinkSync(file);
  if (!fs.readdirSync(temp).length) fs.rmdirSync(temp);
}
