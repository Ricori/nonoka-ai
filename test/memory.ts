import { botConfig } from '@/config';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import axios from 'axios';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createMemoryDb, getMeta, setMeta } from '@/memory/db';
import memoryStore from '@/memory/store';
import { isSelfMemoryCandidate, MemoryExtractor } from '@/memory/extract';
import { buildJointChatQueries, recallChat, recallMemory } from '@/memory/retrieve';
import { recallChatEvidence, recallMemoryEvidence } from '@/memory/recallEvidence';
import { formatEvidence } from '@/memory/evidence';
import { formatAmbiguousName } from '@/memory/tools';
import { saveEmbeddings, searchSimilar } from '@/memory/vector';
import { ingestChatBackups, ingestRecentForGroup, parseBackupLine } from '@/memory/ingest';
import { segment } from '@/memory/segment';
import { backupDateKey, CHAT_BACKUP_DIR } from '@/memory/backup';

/** 用绝不会撞上真实群的号造样本，跑完就删 */
const FAKE_GROUP = 88888888;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nonoka-memory-'));
const db = createMemoryDb(path.join(dir, 'test.db'));
const vec = Float32Array.from([1, 0, 0]);
const today = Number(backupDateKey());
const fixture = path.join(CHAT_BACKUP_DIR, `${FAKE_GROUP}_${today}.txt`);
assert.ok(!fs.existsSync(fixture), `样本文件已存在，先手动清理：${fixture}`);
let seq = 0;

function line(group: number, user: number, body: string): number {
  const id = Number(db.prepare('INSERT INTO chat_line(group_id,user_id,date_key,seq,text) VALUES(?,?,?,?,?)')
    .run(group, user, today, ++seq, `[测试]说：${body}`).lastInsertRowid);
  db.prepare('INSERT INTO chat_fts(rowid,seg) VALUES(?,?)').run(id, segment(body));
  return id;
}

try {
  // v1~v8 已压平进 v9 基线，新库自动迁移到 v10：停在老版本的库直接拒绝
  const legacyPath = path.join(dir, 'legacy.db');
  const legacyDb = createMemoryDb(legacyPath);
  assert.equal(getMeta(legacyDb, 'schema_version'), '10');
  setMeta(legacyDb, 'schema_version', '8');
  legacyDb.close();
  assert.throws(() => createMemoryDb(legacyPath), /低于基线 v9/);
  console.log('✓ 新库自动迁移至最新 schema，老库拒绝打开');

  assert.deepEqual(parseBackupLine('[111][雨漫]说：我周末要去爬山\r'), {
    userId: 111, nick: '雨漫', text: '[雨漫]说：我周末要去爬山', body: '我周末要去爬山',
  });
  assert.equal(parseBackupLine('[0][主动 0.0312]爬山啊')?.text, '爬山啊');
  assert.equal(parseBackupLine('[0][被动][工具 2][点名 1]秋叶原确实好逛')?.text, '秋叶原确实好逛');
  fs.mkdirSync(CHAT_BACKUP_DIR, { recursive: true });
  // 第二条正文自带换行：续行要接回上一条
  fs.writeFileSync(fixture, '[111][雨漫]说：去秋叶原买手办\n[222][hina]说：这家店好吃\n报名链接在群公告\n');
  assert.equal(ingestChatBackups(db, [FAKE_GROUP]).lines, 2);
  assert.equal(ingestChatBackups(db, [FAKE_GROUP]).lines, 0);
  fs.appendFileSync(fixture, '[0][主动 0.12]秋叶原确实好逛\n');
  assert.equal(ingestChatBackups(db, [FAKE_GROUP]).lines, 1);
  // recall_chat 前按群实时补导今天的新消息，消除定时巩固间隔内的盲区
  fs.appendFileSync(fixture, '[333][小樱]说：刚发现涉谷新开了抹茶甜品店\n');
  assert.equal(ingestRecentForGroup(FAKE_GROUP, db), 1);
  assert.equal(ingestRecentForGroup(FAKE_GROUP, db), 0);
  const recentHits = await recallChat(FAKE_GROUP, { query: '抹茶甜品店', semantic: false }, db);
  assert.equal(recentHits.length, 1);
  assert.match(recentHits[0].text, /抹茶甜品店/);
  const rows = db.prepare('SELECT user_id, text FROM chat_line WHERE group_id = ? ORDER BY id').all(FAKE_GROUP) as { user_id: number, text: string }[];
  assert.deepEqual(rows.map((r) => r.text), [
    '[雨漫]说：去秋叶原买手办',
    '[hina]说：这家店好吃 报名链接在群公告',
    '秋叶原确实好逛',
    '[小樱]说：刚发现涉谷新开了抹茶甜品店',
  ]);
  console.log('✓ 备份行解析剥掉触发标记，续行接回，全量与单群实时导入幂等');

  line(2, 1, '松风餐厅晚上六点开门');
  line(3, 1, '松风餐厅订座电话：021-77778888');
  const phoneHits = await recallChat(2, { query: '松风餐厅订座电话', semantic: false }, db);
  assert.ok(phoneHits.length > 0);
  assert.ok(phoneHits.every((h) => !h.text.includes('77778888')));
  console.log('✓ 跨群记录不可见');

  const id = memoryStore.applyOps(1, 1, [{ op: 'ADD', kind: 'trait', text: '住在广州' }], db).added[0];
  saveEmbeddings(db, 'memory', [{ refId: id, vec, sourceText: '住在广州' }]);
  assert.equal(searchSimilar(db, 'memory', vec, 5).length, 1);
  memoryStore.applyOps(1, 1, [{ op: 'UPDATE', id, text: '住在上海' }], db);
  assert.equal(searchSimilar(db, 'memory', vec, 5).length, 0);
  assert.equal(saveEmbeddings(db, 'memory', [{ refId: id, vec, sourceText: '住在广州' }]), 0);
  memoryStore.applyOps(1, 1, [{ op: 'DELETE', id }], db);
  assert.equal(saveEmbeddings(db, 'memory', [{ refId: id, vec, sourceText: '住在上海' }]), 0);
  console.log('✓ 自动更新/删除立即摘除向量，网络迟到结果不能写回');

  const normal = memoryStore.applyOps(2, 1, [{ op: 'ADD', kind: 'trait', text: '喜欢爬山' }], db).added[0];
  const blocked = memoryStore.applyOps(2, 1, [
    { op: 'ADD', kind: 'alias', text: '别人的名字' },
    { op: 'ADD', kind: 'relation', text: '是小王的同桌' },
    { op: 'UPDATE', id: normal, kind: 'alias', text: '张三' },
    { op: 'ADD', kind: 'trait', text: '昵称是张三' },
  ], db);
  assert.equal(blocked.blocked, 4);
  console.log('✓ 身份条目不能自动新增、改型或伪装');

  const ids = Array.from({ length: 3 }, (_, i) => line(1, 10, `射击游戏正在讨论${i}`));
  const opts = { query: '射击游戏', speakerIds: [10], semantic: false };
  const mustNotCall = async () => { throw Error('must not call'); };
  assert.equal((await recallChatEvidence(1, { ...opts, speakerIds: [20] }, db, mustNotCall)).status, 'none');
  const degraded = await recallChatEvidence(1, { ...opts, limit: 2 }, db, async () => null);
  assert.equal(degraded.status, 'unverified');
  assert.ok(degraded.hits.length > 0 && degraded.hits.length <= 2);
  assert.ok(degraded.hits.every((h) => ids.includes(h.id)));
  assert.ok(formatEvidence(degraded, (h) => `[${h.userId}]`).includes('未经核验'));
  const kept = memoryStore.addMemory({ ownerId: 31, kind: 'trait', text: '持有GHI300耳机' }, db);
  const degradedMemory = await recallMemoryEvidence(1, { query: '耳机型号是什么', aboutUserIds: [31], semantic: false }, db, async () => { throw Error('timeout'); });
  assert.equal(degradedMemory.status, 'unverified');
  assert.equal(degradedMemory.hits[0].id, kept);
  console.log('✓ 说话人边界保持；重排不可用时退回本地检索结果并标为未核验');

  // 邻居上下文跳过中间水话，保留前 2 后 1；重排只收紧邻前后各 1 条；输出带回上下文且不要求输出编号
  line(4, 11, '大家周五晚饭想去哪家吃');
  line(4, 12, '我记得之前有人提过涩谷那家');
  line(4, 13, '哈哈哈');
  line(4, 13, '[图片]');
  const anchorId = line(4, 14, '银月食堂的蛋包饭超好吃');
  line(4, 15, '[表情]');
  line(4, 16, '不过银月周五好像要排队');
  const ctxHits = await recallChat(4, { query: '银月食堂蛋包饭', semantic: false }, db);
  assert.equal(ctxHits[0].id, anchorId);
  assert.equal(ctxHits[0].context?.length, 3);
  assert.match(ctxHits[0].context![0], /^前文：.*周五晚饭/);
  assert.match(ctxHits[0].context![1], /^前文：.*涩谷那家/);
  assert.match(ctxHits[0].context![2], /^后文：.*要排队/);

  let sentContext: string[] | undefined;
  const verified = await recallChatEvidence(4, { query: '银月食堂蛋包饭', semantic: false }, db, async (_q, candidates) => {
    const target = candidates.find((c) => c.id === anchorId);
    sentContext = target?.source?.context;
    return JSON.stringify({ decisions: [{ id: anchorId, status: 'supported', quote: '银月食堂的蛋包饭超好吃' }] });
  });
  assert.equal(sentContext?.length, 2);
  assert.match(sentContext![0], /^前文：.*涩谷那家/);
  assert.match(sentContext![1], /^后文：.*要排队/);
  const rendered = formatEvidence(verified, (h) => `${h.date} [${h.nick ?? h.userId}]`);
  assert.match(rendered, /不要输出证据编号/);
  assert.doesNotMatch(rendered, /引用证据编号/);
  assert.match(rendered, /上下文：前文：.*周五晚饭.*后文：.*要排队/);
  console.log('✓ 邻居上下文跳过水话并传给主模型，重排上下文保持 2 条上限');

  // 多词 AND 联合检索：过滤查询元词，两个高频词各自单路 Top30 被挤满时，共现长句仍能被 AND 路捞回
  const travelJoint = buildJointChatQueries('群里聊过的日本旅游');
  assert.equal(travelJoint.length, 1);
  assert.match(travelJoint[0].match, /日本/);
  assert.match(travelJoint[0].match, /旅游/);
  assert.doesNotMatch(travelJoint[0].match, /聊过|群里/);
  assert.ok(buildJointChatQueries('推荐那部悬疑电影').some((q) => q.match.includes(' AND ')));
  for (let i = 0; i < 35; i++) {
    line(5, 21, `推荐${i}`);
    line(5, 22, `电影${i}`);
  }
  const jointBody = '关于上次群主顺手推荐过的那部电影其实我后来周末专门找出来完整看完了觉得节奏和结局都很棒';
  const jointId = line(5, 23, jointBody);
  const jointHits = await recallChat(5, { query: '推荐的电影', semantic: false }, db);
  assert.ok(jointHits.some((h) => h.id === jointId), '多词 AND 路应捞回被高频单路挤出 Top30 的共现行');
  console.log('✓ 多词 FTS AND 联合路防高频词漏召回');

  // 称呼歧义时返回候选昵称列表（兼顾 group_user_profile 与 chat_line.nick 兜底）
  memoryStore.noteNickName(6, 501, '小明A', db);
  db.prepare('INSERT INTO chat_line(group_id,user_id,date_key,seq,nick,text) VALUES(?,?,?,?,?,?)')
    .run(6, 502, today, ++seq, '小明B', '[小明B]说：测试');
  assert.match(formatAmbiguousName(6, [501, 502], '', db), /可能是：小明A、小明B/);
  memoryStore.noteNickName(6, 503, '小明A', db);
  assert.doesNotMatch(formatAmbiguousName(6, [501, 503], '', db), /可能是：/);
  console.log('✓ 称呼歧义提示给出候选昵称并在同名时自动省略');

  const previous = botConfig.aiReply.memory;
  botConfig.aiReply.memory = { ...previous, groupScopedAutoMemory: true };
  memoryStore.noteNickName(1, 78, '测试者', db);
  memoryStore.noteNickName(2, 78, '测试者', db);
  const local = memoryStore.applyOps(78, 1, [{ op: 'ADD', kind: 'episode', text: '报名了松林音乐节' }], db).added[0];
  const shared = memoryStore.addMemory({ ownerId: 78, kind: 'alias', text: '小七' }, db);
  saveEmbeddings(db, 'memory', [{ refId: local, vec }]);
  assert.match(memoryStore.getMemoryContext(1, [78], [], db), /音乐节/);
  assert.doesNotMatch(memoryStore.getMemoryContext(2, [78], [], db), /音乐节/);
  memoryStore.noteNickName(1, 79, '小茶', db);
  memoryStore.addMemory({ ownerId: 79, kind: 'alias', text: '茶茶' }, db);
  memoryStore.addMemory({ ownerId: 79, kind: 'relation', text: '同班同学' }, db);
  memoryStore.applyOps(79, 1, ['喜欢布丁', '擅长钢琴', '养了一只猫', '在练习游泳'].map((text) => ({
    op: 'ADD' as const, kind: 'trait' as const, text,
  })), db);
  const fullLine = memoryStore.getMemoryContext(1, [79, 79], [79], db);
  const briefLine = memoryStore.getMemoryContext(1, [], [79], db);
  assert.equal(fullLine.split('\n').length, 1);
  assert.ok(fullLine.length > briefLine.length);
  assert.match(briefLine, /茶茶.*同班同学/);
  assert.doesNotMatch(memoryStore.getMemoryContext(2, [78], [], db), /音乐节/);
  assert.match(memoryStore.getMemoryContext(1, [78], [], db), /小七/);
  const scopeOpts = { query: '松林音乐节', aboutUserIds: [78], queryVec: vec };
  assert.equal((await recallMemory(1, scopeOpts, db))[0].id, local);
  assert.deepEqual(await recallMemory(2, scopeOpts, db), []);
  assert.deepEqual((await recallMemory(2, { ...scopeOpts, overview: true }, db)).map((h) => h.id), [shared]);
  memoryStore.applyOps(78, 2, [{ op: 'DELETE', id: local }], db);
  assert.ok(memoryStore.getMemory(local, db));
  botConfig.aiReply.memory = { ...previous, groupScopedAutoMemory: false };
  assert.match(memoryStore.getMemoryContext(2, [78], [], db), /音乐节/);
  botConfig.aiReply.memory = previous;
  console.log('✓ 自动记忆按群隔离覆盖注入、字面、语义、概览和写入，手工档案仍共享');

  // 本人陈述候选过滤：覆盖常见前置词、副词和自指名词，排除感叹“我去”、转述、他人关系、过长段子和问句
  for (const good of [
    '其实我住在东京',
    '平时我都是打r290的',
    '我手机没下op',
    '我家玻璃展示柜装好了',
    '我去了七八家wego',
    '我还没去京都',
    '等我续下在留就搞个台签去台湾玩',
  ]) {
    assert.equal(isSelfMemoryCandidate(good), true, `应命中本人陈述: ${good}`);
  }
  for (const bad of [
    '我去，手滑把自拍发群了',
    '我也是听朋友说的',
    '我高中同学现在在实习',
    '我不知道有没有时间打',
    '我要开播吗',
    '我喜欢吃布丁吗？',
    `我要感谢我的头皮${'哈哈'.repeat(80)}`,
  ]) {
    assert.equal(isSelfMemoryCandidate(bad), false, `应过滤非事实噪音: ${bad}`);
  }

  // 抽取缓冲区持久化：重启后恢复未满阈值的候选消息和追踪用户，攒满即触发抽取
  const prevMemCfg = botConfig.aiReply.memory;
  botConfig.aiReply.memory = { ...prevMemCfg, extractThreshold: 4, extractCooldownMin: 0 };
  const extractedBatches: string[][] = [];
  const postMock = mock.method(axios, 'post', async (_url: string, body: { messages: string[] }) => {
    extractedBatches.push(body.messages);
    return { data: { ops: [{ op: 'ADD', kind: 'trait', text: '住在东京', confidence: 0.9 }] } };
  });
  try {
    const ext1 = new MemoryExtractor(() => db);
    ext1.onMessage(1, 900, '小夏', '[小夏]提到我说：其实我住在东京', true, 1, Date.now());
    ext1.onMessage(1, 900, '小夏', '[小夏]说：我手机没下op', false, 2, Date.now());
    assert.equal(extractedBatches.length, 0);

    // 新实例模拟进程重启，不重新 @ 也仍被追踪并保留前 2 条缓冲
    const ext2 = new MemoryExtractor(() => db);
    ext2.onMessage(1, 900, '小夏', '[小夏]说：平时我都是打r290的', false, 3, Date.now());
    ext2.onMessage(1, 900, '小夏', '[小夏]说：我还没去京都', false, 4, Date.now());
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    assert.equal(extractedBatches.length, 1);
    assert.equal(extractedBatches[0].length, 4);
    assert.ok(memoryStore.listUserMemories(900, db).some((m) => m.text === '住在东京'));
  } finally {
    postMock.mock.restore();
    botConfig.aiReply.memory = prevMemCfg;
  }
  console.log('✓ 候选过滤兼顾召回与去噪，抽取缓冲与追踪状态重启后不丢失');
} finally {
  db.close();
  fs.rmSync(fixture, { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
}
