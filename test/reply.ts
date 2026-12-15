import assert from 'node:assert/strict';
import { botConfig } from '@/config';
import type { FormattedMessage } from '@/types/message';
import { GroupReplyTrigger, scoreMoment } from '@/chat/trigger';
import { matchAlias, normalizeAlias, normalizeText } from '@/memory/identity/nameMatch';
import { canSearch, getSearchUsage, noteSearchUsed } from '@/tools/search';
import { sanitizePrompt } from '@/service/imageGen';
import { readCaption } from '@/tools/imageGen';

const user = (message: string, isMentionMe = false): FormattedMessage => ({
  role: 'user', userId: 1, isMentionMe, message,
});

// -------- 主动插话门控 --------
{
  const plain = Array.from({ length: 20 }, () => user('[甲]说：今天吃什么'));
  const hot = [...plain.slice(5), ...Array.from({ length: 4 }, () => user('[甲]提到我说：在吗', true)), user('[甲]说：hh')];
  const selfTalk = [...plain.slice(5), ...Array.from({ length: 5 }, (): FormattedMessage => ({
    role: 'assistant', userId: 0, isMentionMe: false, message: '嗯嗯',
  }))];
  assert.ok(scoreMoment(hot) > 1);
  assert.equal(scoreMoment(selfTalk), 0);

  const t = new GroupReplyTrigger();
  let sumBase = 0; let sumChance = 0; let hotChance = 0;
  for (let i = 1; i <= 400; i += 1) {
    const r = t.evaluate(-1, i % 2 ? hot : plain, i * 1000);
    if (i > 100) {
      sumBase += r.baseChance; sumChance += r.chance;
      if (i % 2) hotChance += r.chance;
    }
  }
  assert.ok(Math.abs(sumChance / sumBase - 1) < 0.05, `预算偏差 ${sumChance / sumBase}`);
  assert.ok(hotChance > sumChance * 0.7);

  let last = 1;
  for (let i = 0; i < 200; i += 1) {
    last = t.rollInitiative(-2, plain, i * 1000, () => 0)?.chance ?? 0;
    if (last > 0) t.recordHit(-2, i * 1000);
  }
  assert.equal(last, 0);

  // 主动插话后无人 @ 时，关键词加成不被衰减清零；@ 热度仍正常衰减
  const kwMsg = [...plain.slice(1), user('[甲]说：想吃便利店布丁')];
  t.recordHit(-3, 1_000_000);
  const kwAfterInit = t.evaluate(-3, kwMsg, 2_000_000);
  assert.ok(kwAfterInit.baseChance >= 0.25, `关键词加成被误衰减: ${kwAfterInit.baseChance}`);

  // 昵称、引文、分享卡片、否定表达、复读机不触发关键词加成
  for (const noise of [
    [user('[嘿嘿，我的女儿可爱吧！]说：今天天气不错')],
    [user('[甲]回复了乙的消息(好可爱的小狗)，说：确实')],
    [user('[甲]说：分享了文章《奶茶测评》')],
    [user('[甲]说：我对啤酒味很不感冒，这局也不算数')],
    [user('[甲]说：就喜欢甜的'), user('[乙]说：就喜欢甜的')],
  ]) {
    const r = t.evaluate(-6, noise, 2_000_000);
    assert.ok(r.baseChance <= 0.02, `噪音消息误触发关键词加成: ${noise.at(-1)?.message} -> ${r.baseChance}`);
  }

  t.noteMention(-4, 1_000_000);
  const hotBefore = t.evaluate(-4, plain, 1_010_000).baseChance;
  t.recordHit(-4, 1_010_000);
  const hotDecayed = t.evaluate(-4, plain, 1_040_000).baseChance;
  assert.ok(hotDecayed < hotBefore, `@ 热度未衰减: ${hotBefore} -> ${hotDecayed}`);

  // 冷清时段 1 次正常命中不立刻压低概率，连中 2 次仍会刹停
  const quiet = [user('[甲]说：午安')];
  const q1 = t.evaluate(-5, quiet, 1_000_000);
  t.recordHit(-5, 1_000_000);
  const q2 = t.evaluate(-5, quiet, 1_010_000);
  assert.ok(Math.abs(q2.chance - q1.chance) < 1e-6, `冷清时段首击被过度压低: ${q1.chance} -> ${q2.chance}`);
  t.recordHit(-5, 1_010_000);
  const q3 = t.evaluate(-5, quiet, 1_020_000);
  assert.equal(q3.chance, 0);

  console.log('✓ 插话门控：预算守恒、概率挪向群友找 bot 的时刻、bot 自说自话不加分、超预算后压到 0、关键词防误触发且不被误衰减');
}

// -------- 认人 --------
{
  const hit = (message: string, nickName: string) => matchAlias(normalizeText(message), normalizeAlias(nickName)) > 0;
  assert.equal(hit('乃乃香你好', '乃乃香'), false);
  assert.equal(hit('乃乃香你好', '乃乃香爸爸'), false);
  assert.equal(hit('智乃老师又开始了吗', '千野智乃'), true);
  assert.equal(hit('小雏说话', '朔洇雏子'), false);
  assert.equal(hit('azusa 唱得好', 'azu'), false);
  assert.equal(hit('今天好热', '有一种下班的预感'), false);
  console.log('✓ 认人：bot 名不认成群友，省略姓能认，相近名/英文片段/日常词不误命中');
}

// -------- 画图 prompt 年龄清理 --------
{
  assert.equal(sanitizePrompt('动画风格，15岁高一少女，金色双马尾'), '动画风格，少女，金色双马尾');
  const en = sanitizePrompt('A cute 15-year-old anime girl with twin-tails, wearing a high school uniform. Soft lighting.');
  assert.ok(!/15|year[\s-]?old|high[\s-]?school/i.test(en), en);
  assert.ok(en.includes('anime girl') && en.includes('uniform'), en);
  console.log('✓ 画图 prompt：中英文年龄与年级都被抹掉，主体不误伤');
}

// -------- 画图配文 --------
{
  assert.equal(readCaption(' 牛蛙来了 || 真的吃得下吗 '), '牛蛙来了 || 真的吃得下吗');
  assert.equal(readCaption('牛蛙来了\n真的吃得下吗'), '牛蛙来了 || 真的吃得下吗');
  assert.equal(readCaption('\n牛蛙来了\n'), '牛蛙来了');
  assert.equal(readCaption('牛蛙来了 || 真的吃得下吗 || [表情: 得意]'), '牛蛙来了 || 真的吃得下吗 || [表情: 得意]');
  const invalid = [
    undefined, 42, '', ' || ', '[表情: 得意]', '字'.repeat(61),
    '[CQ:at,qq=all] 来看', 'https://example.com/a.png',
    '第一句 || 第二句 || 第三句', '牛蛙来了 || [表情: 得意] || [表情: 害羞] || [表情: 好]',
  ];
  for (const raw of invalid) assert.equal(readCaption(raw), null);
  console.log('✓ 画图配文：正常内容直接用，缺失、过长、分段过多、只有表情或带链接时走兜底');
}

// -------- 搜索每群开关与日额度 --------
{
  botConfig.aiReply.search = {
    enable: true, whiteGroupIds: [], dailyLimit: 2,
  };
  assert.equal(canSearch(70007), true);
  noteSearchUsed(70007, 1);
  assert.equal(canSearch(70007), true);
  noteSearchUsed(70007, 1);
  assert.equal(canSearch(70007), false);
  assert.deepEqual(getSearchUsage(70007), { used: 2, limit: 2 });
  // 按群隔离
  assert.equal(canSearch(80008), true);
  // 白名单与总开关
  botConfig.aiReply.search = { enable: true, whiteGroupIds: [80008], dailyLimit: 2 };
  assert.equal(canSearch(80008), true);
  assert.equal(canSearch(90009), false);
  botConfig.aiReply.search = { enable: false, whiteGroupIds: [], dailyLimit: 2 };
  assert.equal(canSearch(80008), false);
  console.log('✓ 搜索额度：按群隔离、超额停用、白名单与开关生效');
}
