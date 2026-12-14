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
assert.equal('blockContext' in demo.botConfig.aiReply.behavior, false);
demo.botConfig.aiReply.behavior = { compactContext: true, markTargets: true };
const file = path.join(temp, 'config.json');
fs.writeFileSync(file, JSON.stringify(demo));
process.chdir(temp);
try {
  const { handleConfigRoute } = await import('../src/panel/routes/config');
  const url = new URL('http://localhost/api/config');
  const request = async (aiReply?: unknown, post = false, status = 200) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ botConfig: { aiReply } }))]),
      { method: post ? 'POST' : 'GET' });
    let response = '';
    const res = {
      writeHead: (code: number) => assert.equal(code, status),
      end: (data: string) => { response = data; },
    };
    await handleConfigRoute(req as IncomingMessage, res as unknown as ServerResponse, url);
    assert.doesNotMatch(response, /secret-sentinel|compactContext|markTargets/);
    return JSON.parse(response);
  };
  const initial = await request();
  assert.equal(initial.botConfig.aiReply.enable, true);
  assert.equal('behavior' in initial.botConfig.aiReply, false);
  const updated = await request({ enable: false, blackList: [123], initiativeList: [456], voiceList: [789] }, true);
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.botConfig.aiReply, { enable: false, blackList: [123], initiativeList: [456], voiceList: [789] });
  await request({ enable: true, blackList: ['bad'], initiativeList: [], voiceList: [] }, true, 400);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.botConfig.aiReply.behavior, { compactContext: true, markTargets: true });
  assert.equal(saved.botConfig.nonokaService.apiKey, 'secret-sentinel');
  console.log('✓ 面板配置读写正常、敏感字段脱敏、保留 behavior 配置、非法群号被拒绝');
} finally {
  process.chdir(root);
  fs.unlinkSync(file);
  if (!fs.readdirSync(temp).length) fs.rmdirSync(temp);
}
