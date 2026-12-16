import { mock } from 'node:test';
import axios from 'axios';
import bot from '@/bot';
import { botConfig } from '@/config';
import { handleGroupMessage } from '@/chat/group';
import { handlePrivateMessage } from '@/chat/private';
import { formatQuotaMessage, parseQuotaCommand } from '@/chat/commands';
import { sendSegmentedReply } from '@/chat/replySender';
import { smartBubbles, smartPacing } from '@/chat/smartBubbles';
import { explicitlyClosed, RecentExchanges } from '@/chat/context';
import { measureTurn, noteDelivery, noteResponse } from '@/utils/replyMetrics';
import { summarize } from '../scripts/chatStats';
import { compactTool } from '@/chat/compactTools';
import { MEMORY_TOOLS } from '@/memory/tools';
import { getImageTools } from '@/tools/imageGen';
import { REMINDER_TOOL } from '@/tools/reminder';
import { SessionQueue } from '@/chat/sessionQueue';
import { generateGroupReply } from '@/chat/generateReply';
import { getLLMReplyWithTools } from '@/service/llm';
import { sendSegmentedVoice } from '@/service/tts';
import memory from '@/memory/store';
import alias from '@/memory/identity/aliasIndex';
import storage from '@/chat/storage/message';
import type { GroupMessageData, PrivateMessageData } from '@/types/event';
import type { FormattedMessage } from '@/types/message';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageStorage } from '@/chat/storage/message';
import { formatAssistantMessage } from '@/chat/format';

const pacing = { initiative: false, allowSticker: true };
{
  const full = [...MEMORY_TOOLS, ...getImageTools(true), REMINDER_TOOL];
  const before = structuredClone(full);
  const compact = full.map(compactTool);
  const schema = (tools: typeof full) => JSON.stringify(tools, (key,v) => key === 'description' ? undefined : v);
  assert.deepEqual(full,before);
  assert.equal(schema(compact),schema(full));
  assert.equal(compact.length,5);
  for (const [i,tool] of compact.entries()) assert.ok(JSON.stringify(tool).length < JSON.stringify(full[i]).length);
  assert.match(compact.find(t=>t.name==='draw_image')!.description,/勿声称完成/);
  const other = { ...full[0], name: 'unrecognized' };
  assert.equal(compactTool(other),other);
  console.log('✓ 精简工具不改变参数约束且缩短描述');
}
{
  const logged: string[] = [];
  const capture = mock.method(console, 'log', (line: string) => logged.push(line));
  try {
    await Promise.all([
      measureTurn('mention', async () => {
        noteResponse({ metrics: { samples: [
          { outcome: 'tool_use', input: 100, cached: 80, output: 20, reasoning: 8, args: 'sensitive' },
        ] } });
        await Promise.resolve();
        noteResponse({ metrics: { samples: [
          { outcome: 'text', input: 200, cached: 0, output: 30, reasoning: 12, searches: 2 },
        ] } });
        noteDelivery('sensitive||[表情: 得意]', true);
      }),
      measureTurn('initiative', async () => {
        noteResponse({ metrics: { model: 'sensitive', samples: [{ outcome: 'allowed_skip', input: 0, cached: 0 }] } });
      }),
      measureTurn('private', async () => {
        noteResponse({ text: 'sensitive' });
        noteDelivery('sensitive');
      }),
    ]);
  } finally {
    capture.mock.restore();
  }
  assert.equal(logged.length, 3);
  assert.doesNotMatch(logged.join(''), /sensitive/);
  const stats = summarize(logged.map((s) => JSON.parse(s.slice('[ChatMetrics] '.length))));
  assert.deepEqual([stats.firstHits, stats.firstMeasured, stats.hits, stats.measured, stats.nonCached], [1, 1, 1, 2, 220]);
  assert.deepEqual([stats.input, stats.output, stats.reasoning, stats.expected, stats.partial, stats.complete], [300, 50, 20, 2, 1, 1]);
  assert.deepEqual([stats.searches, stats.searchTurns, stats.searchRate], [2, 1, '33.3%']);
  assert.equal(stats.turnsWithoutMetrics, 1);
  assert.deepEqual([stats.stickerRate, stats.avgChars], ['50.0%', 9]);
  console.log('✓ 真实请求按会话隔离，区分首轮、工具、沉默和部分发送，忽略未知缓存，统计不含正文');
}
const longText = '才不要呢 乃乃香可是随时都能当可靠前辈的人 才不当妹妹';
const splitText = ['才不要呢', '乃乃香可是随时都能当可靠前辈的人 才不当妹妹'];
assert.deepEqual(smartBubbles(longText, pacing), splitText);
assert.deepEqual(smartBubbles('乃乃香才不是只会搬推的机器呢 肚子里明明装着一整个文学部的话题库好吧', pacing),
  ['乃乃香才不是只会搬推的机器呢', '肚子里明明装着一整个文学部的话题库好吧']);
assert.deepEqual(smartBubbles('那当然 交给乃乃香啦', pacing), ['那当然 交给乃乃香啦']);
assert.deepEqual(smartBubbles('真有的话就快跑啊不过带路的事还是交给前辈吧', pacing), ['真有的话就快跑啊', '不过带路的事还是交给前辈吧']);
assert.deepEqual(smartBubbles('结果出来了，今天轮到乃乃香来当文学部的部长了', pacing), ['结果出来了，', '今天轮到乃乃香来当文学部的部长了']);
assert.deepEqual(smartBubbles('甲 || 乙\n丙 || 丁', pacing), ['甲', '乙', '丙 丁']);
assert.deepEqual(smartBubbles('甲 || 乙 || [表情: 得意]', { ...pacing, initiative: true }), ['甲 乙']);
assert.deepEqual(smartBubbles('[SKIP]', pacing), []);
assert.deepEqual(smartBubbles('[表情: 观察]', pacing), []);
assert.deepEqual(smartBubbles('稍微教一点 || 也不是不行啦', pacing), ['稍微教一点也不是不行啦']);
assert.deepEqual(smartBubbles('知道了吧 || 快去睡觉啦', pacing), ['知道了吧 快去睡觉啦']);
assert.deepEqual(smartBubbles('才不要呢 || ……布丁什么口味的', pacing), ['才不要呢', '……布丁什么口味的']);
assert.deepEqual(smartBubbles('认真的吗 || 也可以这样吗', pacing), ['认真的吗', '也可以这样吗']);
assert.deepEqual(smartBubbles('写诗怎么会输 || 不过删文件确实比不过', pacing), ['写诗怎么会输', '不过删文件确实比不过']);
const help = smartPacing(['[小明]提到我说：教我敬语'], true);
assert.equal(help.help, true);
assert.equal(smartPacing(['[求助]回复了A的消息(这题怎么算)，说：好厉害'], true).help, false);
assert.equal(smartPacing([], true).initiative, true);
const explanation = '先把两段时间都换成分钟 早出发十分钟加上晚到十分钟就是二十分钟';
assert.deepEqual(smartBubbles(explanation + ' || [表情: 得意]', help), [explanation]);
assert.deepEqual(smartBubbles('先打开应用的设置页面，找到最下面的语言选项 然后选择日语，保存后重新打开应用', help),
  ['先打开应用的设置页面，找到最下面的语言选项', '然后选择日语，保存后重新打开应用']);
assert.deepEqual(smartBubbles('写成 10 + 10 = 20 分钟 || 两段时间都算进去', help),
  ['写成 10 + 10 = 20 分钟', '两段时间都算进去']);
assert.deepEqual(smartBubbles('知道了 || [表情: 得意]', { ...pacing, allowSticker: false }), ['知道了']);
assert.deepEqual(smartBubbles('好 [表情: toString] || [表情: 未知]', pacing), ['好']);
const sticker = smartBubbles('好[表情：得意] || [表情: 观察]', pacing);
assert.equal(sticker.length, 2);
assert.equal(sticker[0], '好');
assert.match(sticker[1], /deyi\.jpg/);
for (const body of [
  '地址是 https://example.com/abc?q=1.5&x=2 前辈先收藏',
  '你说的是「文学部部长 || 还是副部长」对吧',
  '这里用 `a || b` 可以在第一个值为空时选第二个',
  '这句话很长但没有明显的停顿所以直接保留所有的文字',
]) assert.deepEqual(smartBubbles(body, pacing), [body]);
assert.deepEqual(smartBubbles('总共是 1.5 kg 也就是 1500 g', pacing), ['总共是 1.5 kg', '也就是 1500 g']);
console.log('✓ 智能分句 优先在停顿和转折分句，保留引用、代码、网址及数字，主动插话只发一条');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'nonoka-chat-'));
try {
  const dir = path.join(temp, 'chat');
  const store = new MessageStorage(dir);
  const timestamp = Date.parse('2026-10-31T23:59:59Z');
  for (const n of [1, 19, 20, 39, 40, 59, 60]) {
    for (let i = 0; i < n; i++) {
      store.addGroupChatConversations(n, { role: 'user', userId: 1, isMentionMe: false, message: String(i), timestamp });
    }
    assert.equal(store.getGroupChatConversations(n).length, Math.min(n, 20));
    store.cleanChatConversations();
    assert.equal(store.getGroupChatConversations(n).length, 0);
    const rows = fs.readFileSync(path.join(dir, `${n}_20261031.txt`), 'utf8').trim().split('\n');
    assert.deepEqual(rows, Array.from({ length: n }, (_, i) => `[1]${i}`));
  }
  store.addPrivateChatMessage(1, formatAssistantMessage('private'));
  store.addGroupChatConversations(1, {
    ...formatAssistantMessage('hello\r\n[2]continuation', false, null, 1), timestamp: timestamp + 1000,
  });
  assert.equal(fs.readFileSync(path.join(dir, '1_20261101.txt'), 'utf8'), '[0][被动][工具 1]hello\n [2]continuation\n');
  assert.equal(fs.readdirSync(dir).length, 8);
  store.addPrivateChatMessage(1, formatAssistantMessage('收到||[表情: 得意]'));
  assert.equal(store.canSendSticker('private', 1), false);
  assert.equal(store.canSendSticker('private', 2), true);
  assert.equal(store.canSendSticker('group', 1), true);
  for (let i = 0; i < 25; i++) store.addPrivateChatMessage(1, {
    role: 'user', userId: 1, message: '打岔', isMentionMe: false,
  });
  store.addPrivateChatMessage(1, formatAssistantMessage('知道啦'));
  assert.equal(store.canSendSticker('private', 1), false);
  store.addPrivateChatMessage(1, formatAssistantMessage('真的'));
  assert.equal(store.canSendSticker('private', 1), true);
  store.addGroupChatConversations(1, formatAssistantMessage('[表情]'));
  assert.equal(store.canSendSticker('group', 1), false);
  store.cleanChatConversations();
  assert.equal(store.canSendSticker('group', 1), true);

  // 瞬时 EBUSY 期间后续消息进入同文件队列，解锁后按原顺序补写不丢不乱
  const origAppend = fs.appendFileSync.bind(fs);
  let lockLeft = 2;
  const appendMock = mock.method(fs, 'appendFileSync', (...args: Parameters<typeof fs.appendFileSync>) => {
    if (lockLeft > 0) {
      lockLeft -= 1;
      const err = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
      err.code = 'EBUSY';
      throw err;
    }
    return origAppend(...args);
  });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    store.addGroupChatConversations(99, { role: 'user', userId: 1, isMentionMe: false, message: 'first', timestamp });
    store.addGroupChatConversations(99, { role: 'user', userId: 2, isMentionMe: false, message: 'second', timestamp });
    mock.timers.tick(50);
    store.addGroupChatConversations(99, { role: 'user', userId: 3, isMentionMe: false, message: 'third', timestamp });
    mock.timers.tick(150);
    assert.equal(
      fs.readFileSync(path.join(dir, '99_20261031.txt'), 'utf8'),
      '[1]first\n[2]second\n[3]third\n',
    );
  } finally {
    mock.timers.reset();
    appendMock.mock.restore();
  }
  console.log('✓ 群聊逐条落盘、裁剪和清理不漏不重、UTC 跨日、续行、私聊隔离与 EBUSY 保序重试');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

// 用真实的聊天编排，替换网络、群档案查询及磁盘写入。推进虚拟时间只触发防抖。
const tick = async (ms = 0) => {
  mock.timers.tick(ms);
  await new Promise((resolve) => { setImmediate(resolve); });
};
const groupEvent = (id: number, userId = 1, mention = true) => ({
  group_id: -100,
  self_id: 100,
  user_id: userId,
  message_id: id,
  time: Date.now(),
  message: `${mention ? '[CQ:at,qq=100]' : ''}Q${id}?`,
  sender: { nickname: `U${userId}` },
} as GroupMessageData);

mock.timers.enable({ apis: ['setTimeout', 'Date'] });
try {
  Object.assign(botConfig.aiReply, { enable: true, blackList: [], initiativeList: [], voiceList: [] });
  botConfig.nonokaService = { baseUrl: 'http://127.0.0.1:1', apiKey: 'test' };
  mock.method(alias, 'resolve', () => []);
  mock.method(memory, 'getMemoryContext', () => 'mock');
  const history: FormattedMessage[] = [];
  mock.method(storage, 'getGroupChatConversations', () => history.slice(-20));
  mock.method(storage, 'addGroupChatConversations', (_id: number, msg: FormattedMessage) => history.push(msg));
  const calls: {
    sessionKey?: string,
    messages: string[],
    images: string[],
    canSkip?: boolean,
    enableSearch?: boolean,
    allowTools?: boolean,
    tools?: { name: string, description: string }[],
    reply: (text: string, replyProfile?: string) => void,
  }[] = [];
  mock.method(axios, 'post', (_url: string, body: {
    sessionKey?: string,
    messages: FormattedMessage[],
    allowInitiativeSkip?: boolean,
    enableSearch?: boolean,
    allowTools?: boolean,
    tools?: { name: string, description: string }[],
  }) => new Promise((resolve) => {
    calls.push({
      sessionKey: body.sessionKey,
      canSkip: body.allowInitiativeSkip,
      enableSearch: body.enableSearch,
      allowTools: body.allowTools,
      tools: body.tools,
      messages: body.messages.map((item) => item.message),
      images: body.messages.flatMap((item) => (item.imgUrl ? [item.imgUrl] : [])),
      reply: (text, replyProfile) => resolve({ data: { text, replyProfile } }),
    });
  }));
  const sent: string[] = [];
  mock.method(bot, 'sendGroupMsg', async (_id: number, msg: string) => {
    sent.push(msg);
    return msg === 'fail' ? undefined : 1;
  });
  await handleGroupMessage(groupEvent(1));
  for (let i = 2; i < 25; i++) await handleGroupMessage(groupEvent(i, 2, false));
  await tick(850);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionKey, 'group:-100');
  assert.match(calls[0].messages[0], /【本轮提问】.*Q1\?/);
  assert.match(calls[0].messages.at(-3)!, /Q24\?/);
  assert.equal(calls[0].messages.filter((m) => m.includes('Q1?')).length, 1);
  await handleGroupMessage(groupEvent(25));
  await handleGroupMessage(groupEvent(26, 2));
  await tick(4000);
  assert.equal(calls.length, 1);
  calls[0].reply('fail');
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(history.some((m) => m.role === 'assistant'), false);
  assert.match(calls[1].messages.at(-1)!, /2 条发言/);
  calls[1].reply('ok');
  await tick();
  assert.equal(history.at(-1)?.message, 'ok');
  assert.deepEqual(sent, ['fail', 'ok']);
  console.log('✓ 触发消息被挤出窗口仍能定位，生成中追加多个 @ 会补答，失败不写历史');

  mock.method(bot, 'sendPrivateMsg', async (_id: number, msg: string) => sent.push(msg));
  const privateEvent = (id: number) => groupEvent(id, 3, false) as unknown as PrivateMessageData;
  handlePrivateMessage(privateEvent(31));
  handlePrivateMessage(privateEvent(32));
  await tick(450);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].messages.length, 2);
  assert.equal(calls[2].canSkip, undefined);
  handlePrivateMessage(privateEvent(33));
  await tick(500);
  assert.equal(calls.length, 3);
  calls[2].reply('A32');
  await tick();
  assert.deepEqual(calls[3].messages.slice(-2), ['A32', '[U3]说：Q33?']);
  calls[3].reply('A33');
  await tick();
  assert.deepEqual(sent.slice(-2), ['A32', 'A33']);
  console.log('✓ 私聊短消息合并，同一用户串行，下一轮包含上一轮实际回复');

  const passive = generateGroupReply(-100, []);
  assert.equal(calls.at(-1)!.canSkip, true);
  calls.at(-1)!.reply('[SKIP]');
  assert.equal(await passive, null);
  const quoted = { role: 'user' as const, userId: 3, isMentionMe: true, message: '[丙]提到我说：图片？', refImgUrl: 'https://example.invalid/a' };
  assert.ok(calls.at(-1)!.messages.some((m) => m.includes('[SKIP]')));
  const pending = generateGroupReply(-100, [quoted]);
  assert.equal(calls.at(-1)!.canSkip, false);
  assert.equal(calls.at(-1)!.images.at(-1), quoted.refImgUrl);
  calls.at(-1)!.reply('ok');
  assert.equal((await pending)?.message, 'ok');
  console.log('✓ 主动插话可沉默，引用图片跟随触发者传入识图');

  // 主动插话给 1 轮时：开放记忆工具 + 联网搜索，不给画图工具；给 0 轮时关闭工具与搜索；工具描述始终精简
  const prevMem = botConfig.aiReply.memory;
  const prevImg = botConfig.aiReply.imageGen;
  const prevSearch = botConfig.aiReply.search;
  botConfig.aiReply.imageGen = { enable: true, whiteGroupIds: [], dailyLimit: 15, cooldownSec: 30, size: '1024x1024' };
  botConfig.aiReply.search = { enable: true, whiteGroupIds: [], dailyLimit: 20 };
  botConfig.aiReply.memory = { ...prevMem, toolRounds: { mention: 2, initiative: 1 } };
  const initWithTools = generateGroupReply(-100, []);
  const initCall = calls.at(-1)!;
  assert.equal(initCall.allowTools, true);
  assert.equal(initCall.enableSearch, true);
  assert.deepEqual(initCall.tools?.map((t) => t.name), ['recall_memory', 'recall_chat']);
  assert.equal(initCall.tools?.[0].description, compactTool(MEMORY_TOOLS[0]).description);
  initCall.reply('顺口接一句');
  await initWithTools;

  const mentionCompactTools = generateGroupReply(-100, [quoted]);
  const mentionCall = calls.at(-1)!;
  assert.equal(mentionCall.allowTools, true);
  assert.equal(mentionCall.enableSearch, true);
  assert.ok(mentionCall.tools?.some((t) => t.name === 'draw_image'));
  assert.ok(mentionCall.tools?.some((t) => t.name === 'reminder'));
  assert.equal(mentionCall.tools?.[0].description, compactTool(MEMORY_TOOLS[0]).description);
  mentionCall.reply('收到');
  await mentionCompactTools;

  botConfig.aiReply.memory = { ...prevMem, toolRounds: { mention: 2, initiative: 0 } };
  const initNoTools = generateGroupReply(-100, []);
  const initOffCall = calls.at(-1)!;
  assert.equal(initOffCall.allowTools, false);
  assert.equal(initOffCall.enableSearch, undefined);
  assert.equal(initOffCall.tools, undefined);
  initOffCall.reply('嗯');
  await initNoTools;
  botConfig.aiReply.memory = prevMem;
  botConfig.aiReply.imageGen = prevImg;
  botConfig.aiReply.search = prevSearch;
  console.log('✓ 主动插话按轮次开放记忆与搜索并屏蔽画图，工具描述默认精简');
  const closed = { role: 'user' as const, userId: 3, isMentionMe: false, message: '[丙]说：不过我也不想说了' };
  history.push(closed);
  const beforeSkip = calls.length;
  assert.equal(explicitlyClosed(closed), true);
  assert.equal(await generateGroupReply(-100, []), null);
  assert.equal(calls.length, beforeSkip);
  assert.equal(explicitlyClosed({ ...closed, isMentionMe: true }), false);
  for (const message of ['[丙]说：我不想说了？', '[丙]说：我不想说了 还是聊别的吧', '[丙]回复了丁的消息(别插嘴)，说：然后呢']) {
    assert.equal(explicitlyClosed({ ...closed, message }), false);
  }
  console.log('✓ 明确收口时跳过主动请求，直接点名、疑问和引用不受影响');

  history.push(quoted, { ...quoted, isMentionMe: false, message: '算了 不用了' });
  const revised = generateGroupReply(-100, [quoted]);
  assert.match(calls.at(-1)!.messages.at(-4)!, /【本轮提问】/);
  assert.equal(calls.at(-1)!.messages.at(-3), '算了 不用了');
  assert.doesNotMatch(calls.at(-1)!.messages.join(''), /\[SKIP\]/);
  calls.at(-1)!.reply('知道啦');
  await revised;
  console.log('✓ 保留改口顺序，点名对话不混入主动沉默提示');

  const requestStart = calls.length;
  const sentStart = sent.length;
  await handleGroupMessage(groupEvent(44));
  await tick(3500);
  calls.at(-1)!.reply(longText, 'smart');
  await tick();
  await tick(4000);
  assert.deepEqual(sent.slice(sentStart), splitText);
  assert.equal(history.at(-1)?.message, splitText.join('||'));
  handlePrivateMessage(privateEvent(45));
  await tick(450);
  calls.at(-1)!.reply(longText, 'smart');
  await tick();
  await tick(4000);
  assert.deepEqual(sent.slice(-2), splitText);
  handlePrivateMessage(privateEvent(46));
  await tick(450);
  calls.at(-1)!.reply(longText);
  await tick();
  assert.equal(sent.at(-1), longText);
  assert.equal(calls.length - requestStart, 3);
  const helpStart = sent.length;
  await handleGroupMessage({ ...groupEvent(47), message: '[CQ:at,qq=100]这题怎么算' });
  await tick(3500);
  calls.at(-1)!.reply(explanation + ' || [表情: 得意]', 'smart');
  await tick();
  await tick(4000);
  handlePrivateMessage({ ...privateEvent(48), message: '这题怎么算' });
  await tick(450);
  calls.at(-1)!.reply(explanation + ' || [表情: 得意]', 'smart');
  await tick();
  await tick(4000);
  assert.deepEqual(sent.slice(helpStart), [explanation, explanation]);
  assert.equal(calls.length - requestStart, 5);
  const withSticker = sendSegmentedReply('好的 || [表情: 得意]', async () => 1, pacing);
  await tick();
  await tick(4000);
  assert.equal(await withSticker, '好的||[表情: 得意]');
  const failedSticker = sendSegmentedReply('好的 || [表情: 得意]', async (m) => (m === '好的' ? 1 : undefined), pacing);
  await tick();
  await tick(4000);
  assert.equal(await failedSticker, '好的');
  // 原有发送方式同样保留名字，被随机丢弃的表情不记录。
  for (const [roll, saved] of [[0.9, '好的||[表情: 观察]'], [0.1, '好的']] as const) {
    const random = mock.method(Math, 'random', () => roll);
    const plain = sendSegmentedReply('好的||[表情: 观察]', async () => 1);
    await tick();
    await tick(4000);
    assert.equal(await plain, saved);
    random.mock.restore();
  }
  for (const mode of [pacing, undefined]) {
    const bodies: string[] = [];
    const literal = sendSegmentedReply('好的 || [表情]', async (m) => bodies.push(m), mode);
    await tick();
    await tick(4000);
    assert.equal(await literal, '好的');
    assert.deepEqual(bodies, ['好的']);
  }
  console.log('✓ 群聊和私聊按标记自动分句，不多调模型，表情只记录成功回执');

  const partial = sendSegmentedReply('one||two||three', async (m) => (m === 'one' ? 0 : undefined));
  await tick();
  await tick(4000);
  assert.equal(await partial, 'one');
  mock.method(axios, 'post', async () => ({ data: Buffer.from('audio') }));
  const voice = await sendSegmentedVoice('voice', async () => undefined);
  assert.deepEqual(voice, { sent: 0, rest: 'voice' });
  console.log('✓ 分段发送失败只保留已确认部分，语音无回执时保留文本');

  const timeouts: number[] = [];
  const tool = { name: 'recall_chat', input_schema: {}, description: 'test' };
  const use = { stopReason: 'tool_use', toolUse: [{ name: tool.name, id: 'a', input: {} }] };
  let executions = 0;
  let searchCounted = 0;
  mock.method(axios, 'post', async (_url: string, body: { enableSearch?: boolean }, options: { timeout: number }) => {
    timeouts.push(options.timeout);
    if (timeouts.length === 1) {
      assert.equal(body.enableSearch, true);
      mock.timers.tick(80000);
    } else {
      assert.equal(body.enableSearch, undefined);
    }
    return { data: timeouts.length === 2 ? { text: 'answer', replyProfile: 'smart', searches: 1 } : use };
  });
  const run = async () => { executions += 1; return 'ok'; };
  assert.deepEqual(await getLLMReplyWithTools([quoted], undefined, [tool], run, 1, false, undefined, {
    enableSearch: true,
    onSearchUsed: (n) => { searchCounted += n; },
  }), { text: 'answer', replyProfile: 'smart' });
  assert.deepEqual(timeouts, [100000, 40000]);
  assert.equal(searchCounted, 1);
  assert.equal(await getLLMReplyWithTools([quoted], undefined, [tool], run, 0), null);
  assert.equal(executions, 1);
  console.log('✓ 工具轮共享生成预算，透传 enableSearch 与搜索计数，禁用工具时拒绝上游意外调用');

  const recent = new RecentExchanges();
  const question = { role: 'user' as const, userId: 1, isMentionMe: true, message: '[甲]提到我说：买什么键盘？' };
  const follow = { ...question, message: '[甲]提到我说：那我怎么办？' };
  recent.remember(1, [question], '先试试手感', 0);
  assert.equal(recent.recall(1, [follow], [], 1).length, 2);
  assert.deepEqual(recent.recall(1, [follow], [formatAssistantMessage('先试试手感')], 1), []);
  assert.deepEqual(recent.recall(2, [follow], [], 1), []);
  assert.deepEqual(recent.recall(1, [{ ...follow, userId: 2 }], [], 1), []);
  assert.deepEqual(recent.recall(1, [question], [], 1), []);
  assert.deepEqual(recent.recall(1, [follow], [], 1800000), []);
  console.log('✓ 追问仅补同群同人已出窗口的问答，超时或换话题不注入');

  const batches: number[][] = [];
  const queue = new SessionQueue<number>(async (id, batch) => { batches.push(batch); });
  for (let i = 0; i < 23; i++) queue.enqueue(1, i, 100);
  queue.enqueue(2, 99, 10);
  await tick(10);
  assert.deepEqual(batches, [[99]]);
  await tick(100);
  assert.deepEqual(batches.map((b) => b.length), [1, 20, 3]);
  assert.equal(queue.busy(1), false);
  console.log('✓ 会话互不阻塞，超出上下文的待办分批执行，空闲队列回收');

  // 管理员 /quota 指令（私聊与群聊权限、缓存刷新、格式化与失败提示）
  assert.deepEqual(parseQuotaCommand('/quota'), { refresh: false, explicitTarget: true });
  assert.deepEqual(parseQuotaCommand(' /QUOTA refresh '), { refresh: true, explicitTarget: true });
  assert.deepEqual(parseQuotaCommand('[CQ:at,qq=100] /quota -r', 100), { refresh: true, explicitTarget: true });
  assert.deepEqual(parseQuotaCommand('/quota', 100), { refresh: false, explicitTarget: false });
  assert.equal(parseQuotaCommand('[CQ:at,qq=200] /quota', 100), null);
  assert.equal(parseQuotaCommand('/quota extra', 100), null);

  const sampleQuota = {
    fetchedAt: '2026-12-16T14:00:00.000Z',
    cached: false,
    models: { reply: 'reply-model', memoryEvidence: 'rerank-model' },
    quota: {
      groups: [{
        description: 'Model Group A',
        buckets: [
          { id: '5-hour limit', remainingFraction: 0.85, resetTime: '2026-12-16T18:10:00.000Z' },
          { id: 'weekly limit', remainingFraction: 1, resetTime: null },
        ],
      }],
      credits: 42,
      summaryText: null,
    },
    today: {
      date: '2026-12-16',
      turns: 12,
      searchTurns: 3,
      searches: 4,
      input: 45200,
      cached: 32100,
      output: 3800,
      reasoning: 1000,
      searchInput: 10000,
      searchCached: 5000,
      searchOutput: 900,
    },
  };
  const formattedQuota = formatQuotaMessage(sampleQuota, Date.parse('2026-12-16T14:00:00.000Z'));
  assert.match(formattedQuota, /Model Group A/);
  assert.match(formattedQuota, /5h 额度：剩余 85%（重置：12\/17 02:10，约 4h10m 后）/);
  assert.match(formattedQuota, /周额度：剩余 100%（未开始计时）/);
  assert.match(formattedQuota, /附加额度余额：42/);
  assert.match(formattedQuota, /回复 12 轮（搜索 3 轮 \/ 4 次）/);
  assert.match(formattedQuota, /输入 45\.2k（缓存 32\.1k \/ 71%）｜输出 3\.8k/);

  const prevAdmins = botConfig.adminUserIds;
  const prevEnable = botConfig.aiReply.enable;
  botConfig.adminUserIds = [777];
  // 即使 AI 回复暂停，管理员仍可使用 /quota
  botConfig.aiReply.enable = false;
  const quotaUrls: string[] = [];
  let quotaShouldFail = false;
  const getMock = mock.method(axios, 'get', async (url: string) => {
    quotaUrls.push(url);
    if (quotaShouldFail) {
      const err = Object.assign(new Error('Request failed'), { response: { status: 502, data: { error: 'upstream quota failed' } } });
      throw err;
    }
    return { data: sampleQuota };
  });
  const cmdPrivateSent: { userId: number; msg: string }[] = [];
  const cmdGroupSent: { groupId: number; msg: string; atUser?: number | string }[] = [];
  const privMock = mock.method(bot, 'sendPrivateMsg', async (userId: number, msg: string) => {
    cmdPrivateSent.push({ userId, msg });
    return 1;
  });
  const grpMock = mock.method(bot, 'sendGroupMsg', async (groupId: number, msg: string, atUser?: number | string) => {
    cmdGroupSent.push({ groupId, msg, atUser });
    return 1;
  });
  try {
    // 非管理员私聊与群聊 @：拒绝且不调用服务端接口；群聊未 @：静默忽略
    await handlePrivateMessage({ ...privateEvent(50), user_id: 888, message: '/quota' });
    await handleGroupMessage({ ...groupEvent(51, 888, false), message: '/quota' });
    await handleGroupMessage({ ...groupEvent(52, 888, true), message: '[CQ:at,qq=100] /quota' });
    assert.equal(quotaUrls.length, 0);
    assert.deepEqual(cmdPrivateSent, [{ userId: 888, msg: '仅管理员可使用 /quota' }]);
    assert.deepEqual(cmdGroupSent, [{ groupId: -100, msg: '仅管理员可使用 /quota', atUser: 888 }]);

    // 管理员私聊 /quota 与群聊 /quota refresh
    await handlePrivateMessage({ ...privateEvent(53), user_id: 777, message: '/quota' });
    await handleGroupMessage({ ...groupEvent(54, 777, false), message: '/quota refresh' });
    assert.deepEqual(quotaUrls, [
      'http://127.0.0.1:1/api/llm/quota',
      'http://127.0.0.1:1/api/llm/quota?refresh=1',
    ]);
    assert.match(cmdPrivateSent.at(-1)!.msg, /上游额度情况/);
    assert.equal(cmdGroupSent.at(-1)!.atUser, 777);
    assert.match(cmdGroupSent.at(-1)!.msg, /上游额度情况/);

    // 服务端异常时向管理员返回清晰报错
    quotaShouldFail = true;
    await handlePrivateMessage({ ...privateEvent(55), user_id: 777, message: '/quota' });
    assert.equal(cmdPrivateSent.at(-1)!.msg, '获取上游额度失败：upstream quota failed');
  } finally {
    getMock.mock.restore();
    privMock.mock.restore();
    grpMock.mock.restore();
    botConfig.adminUserIds = prevAdmins;
    botConfig.aiReply.enable = prevEnable;
  }
  console.log('✓ 管理员 /quota 指令权限隔离、格式化、刷新与错误提示正常');
} finally {
  mock.restoreAll();
  mock.timers.reset();
}
