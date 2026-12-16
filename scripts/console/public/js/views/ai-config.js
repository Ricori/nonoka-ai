import {
  apiFetch, apiPost, confirmDialog, createTagInput, el, renderOfflineBanner, toast,
} from '../api.js';

function readInt(input, label, min, max) {
  const n = Number(input.value.trim());
  if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
    const range = max !== undefined ? `${min}~${max} 的整数` : (min === 0 ? '非负整数' : '正整数');
    toast(`${label}必须为${range}`, false);
    return null;
  }
  return n;
}

export function mountAiConfig(root, ctx) {
  let fields = null;
  let knownGroups = [];

  async function save() {
    if (!fields) return;
    const imgDailyLimit = readInt(fields.imgDailyLimit, '每群每日出图上限', 1);
    if (imgDailyLimit === null) return;
    const imgCooldown = readInt(fields.imgCooldown, '出图冷却秒数', 0);
    if (imgCooldown === null) return;
    const imgSize = fields.imgSize.value.trim();
    if (!/^\d+x\d+$/.test(imgSize)) {
      toast('出图尺寸格式应为 宽x高（如 1024x1024）', false);
      return;
    }
    const searchDailyLimit = readInt(fields.searchDailyLimit, '每群每日搜索上限', 1);
    if (searchDailyLimit === null) return;
    const remMaxPerGroup = readInt(fields.remMaxPerGroup, '单群待触发上限', 1, 100);
    if (remMaxPerGroup === null) return;
    const remMaxPerUser = readInt(fields.remMaxPerUser, '单人单群上限', 1, 20);
    if (remMaxPerUser === null) return;
    const remMaxSpanDays = readInt(fields.remMaxSpanDays, '最长提前天数', 1, 30);
    if (remMaxSpanDays === null) return;
    const mentionRounds = readInt(fields.mentionRounds, '点名工具轮次', 0, 10);
    if (mentionRounds === null) return;
    const initRounds = readInt(fields.initRounds, '主动插话工具轮次', 0, 10);
    if (initRounds === null) return;
    const extractThreshold = readInt(fields.extractThreshold, '记忆抽取消息阈值', 1);
    if (extractThreshold === null) return;
    const extractCooldownMin = readInt(fields.extractCooldownMin, '记忆抽取冷却分钟数', 0);
    if (extractCooldownMin === null) return;

    try {
      const payload = {
        botConfig: {
          adminUserIds: fields.adminUsers.getValues(),
          aiReply: {
            enable: fields.enable.checked,
            blackList: fields.blackTags.getValues(),
            initiativeList: fields.initTags.getValues(),
            voiceList: fields.voiceTags.getValues(),
            memory: {
              groupScopedAutoMemory: fields.groupScopedAutoMemory.checked,
              toolRounds: {
                mention: mentionRounds,
                initiative: initRounds,
              },
              blackUserIds: fields.memBlackUsers.getValues(),
              extractThreshold,
              extractCooldownMin,
            },
            imageGen: {
              enable: fields.imgEnable.checked,
              whiteGroupIds: fields.imgWhiteTags.getValues(),
              dailyLimit: imgDailyLimit,
              cooldownSec: imgCooldown,
              size: imgSize,
            },
            search: {
              enable: fields.searchEnable.checked,
              whiteGroupIds: fields.searchWhiteTags.getValues(),
              dailyLimit: searchDailyLimit,
            },
            reminder: {
              enable: fields.remEnable.checked,
              whiteGroupIds: fields.remWhiteTags.getValues(),
              maxPendingPerGroup: remMaxPerGroup,
              maxPendingPerUser: remMaxPerUser,
              maxSpanDays: remMaxSpanDays,
            },
          },
        },
      };
      const res = await apiPost('/api/ai/config', payload);
      fill(res);
      toast('Nonoka AI 配置已保存并生效');
    } catch (e) {
      toast(`保存失败: ${e.message}`, false);
    }
  }

  async function cleanChat() {
    const ok = await confirmDialog({
      title: '清理会话缓存',
      body: '将清空内存中群聊和私聊的短期对话上下文，不影响已持久化的记忆库与聊天记录。确定继续吗？',
      confirmText: '确认清理',
      danger: true,
    });
    if (!ok) return;
    try {
      await apiPost('/api/ai/chat/clean');
      toast('短期会话缓存已清空');
    } catch (e) {
      toast(`清理失败: ${e.message}`, false);
    }
  }

  ctx.setHeader('回复配置', 'Nonoka AI 开关、工具额度与记忆策略（热生效）', [
    el('button', { class: 'btn danger', onClick: cleanChat }, '清理会话缓存'),
    el('button', { class: 'btn', onClick: () => load() }, '刷新'),
    el('button', { class: 'btn primary', onClick: save }, '保存并生效'),
  ]);

  function fill(cfg) {
    const ar = cfg.botConfig?.aiReply || {};
    const ig = ar.imageGen || {};
    const sr = ar.search || {};
    const rm = ar.reminder || {};
    const mem = ar.memory || {};

    fields.enable.checked = !!ar.enable;
    fields.adminUsers.setValues(cfg.botConfig?.adminUserIds || []);
    fields.blackTags.setValues(ar.blackList || []);
    fields.initTags.setValues(ar.initiativeList || []);
    fields.voiceTags.setValues(ar.voiceList || []);

    fields.imgEnable.checked = ig.enable !== false;
    fields.imgDailyLimit.value = String(ig.dailyLimit ?? 15);
    fields.imgCooldown.value = String(ig.cooldownSec ?? 120);
    fields.imgSize.value = ig.size || '1024x1024';
    fields.imgWhiteTags.setValues(ig.whiteGroupIds || []);

    fields.searchEnable.checked = sr.enable !== false;
    fields.searchDailyLimit.value = String(sr.dailyLimit ?? 20);
    fields.searchWhiteTags.setValues(sr.whiteGroupIds || []);

    fields.remEnable.checked = rm.enable !== false;
    fields.remMaxPerGroup.value = String(rm.maxPendingPerGroup ?? 10);
    fields.remMaxPerUser.value = String(rm.maxPendingPerUser ?? 3);
    fields.remMaxSpanDays.value = String(rm.maxSpanDays ?? 7);
    fields.remWhiteTags.setValues(rm.whiteGroupIds || []);

    fields.groupScopedAutoMemory.checked = !!mem.groupScopedAutoMemory;
    fields.mentionRounds.value = String(mem.toolRounds?.mention ?? 2);
    fields.initRounds.value = String(mem.toolRounds?.initiative ?? 1);
    fields.extractThreshold.value = String(mem.extractThreshold ?? 6);
    fields.extractCooldownMin.value = String(mem.extractCooldownMin ?? 120);
    fields.memBlackUsers.setValues(mem.blackUserIds || []);
  }

  function renderForm(cfg) {
    root.innerHTML = '';

    const numInput = (min, placeholder, max) => el('input', {
      type: 'number',
      min: String(min),
      ...(max !== undefined ? { max: String(max) } : {}),
      step: '1',
      class: 'input mono',
      placeholder: String(placeholder),
    });

    fields = {
      enable: el('input', { type: 'checkbox' }),
      adminUsers: createTagInput({ placeholder: '输入管理员 QQ 号回车添加，可粘贴逗号分隔列表…', numericOnly: true }),
      blackTags: createTagInput({ placeholder: '输入群号回车添加，可粘贴逗号分隔列表…', numericOnly: true }),
      initTags: createTagInput({ placeholder: '输入群号回车添加…', numericOnly: true }),
      voiceTags: createTagInput({ placeholder: '输入群号回车添加…', numericOnly: true }),
      imgEnable: el('input', { type: 'checkbox' }),
      imgDailyLimit: numInput(1, 15),
      imgCooldown: numInput(0, 120),
      imgSize: el('input', { class: 'input mono', placeholder: '1024x1024' }),
      imgWhiteTags: createTagInput({ placeholder: '输入群号回车添加；留空则全群可用…', numericOnly: true }),
      searchEnable: el('input', { type: 'checkbox' }),
      searchDailyLimit: numInput(1, 20),
      searchWhiteTags: createTagInput({ placeholder: '输入群号回车添加；留空则全群可用…', numericOnly: true }),
      remEnable: el('input', { type: 'checkbox' }),
      remMaxPerGroup: numInput(1, 10, 100),
      remMaxPerUser: numInput(1, 3, 20),
      remMaxSpanDays: numInput(1, 7, 30),
      remWhiteTags: createTagInput({ placeholder: '输入群号回车添加；留空则全群可用…', numericOnly: true }),
      groupScopedAutoMemory: el('input', { type: 'checkbox' }),
      mentionRounds: numInput(0, 2, 10),
      initRounds: numInput(0, 1, 10),
      extractThreshold: numInput(1, 6),
      extractCooldownMin: numInput(0, 120),
      memBlackUsers: createTagInput({ placeholder: '输入 QQ 号回车添加…', numericOnly: true }),
    };

    const quickRow = (targetTags) => {
      if (!knownGroups.length) return null;
      const chips = knownGroups.slice(0, 12).map((g) => el('button', {
        type: 'button',
        class: 'btn sm ghost',
        style: { fontFamily: 'var(--mono)', border: '1px solid var(--border)' },
        onClick: () => targetTags.add(String(g.groupId)),
      }, `+ ${g.groupId}`));
      return el('div', { class: 'chip-list', style: { marginTop: '8px' } }, ...chips);
    };

    const fieldBox = (label, input) => el(
      'div',
      {},
      el('label', { class: 'hint', style: { display: 'block', marginBottom: '5px' } }, label),
      input,
    );

    const basicCard = el(
      'div',
      { class: 'card' },
      el(
        'div',
        { class: 'card-head' },
        el('span', { class: 'section-num' }, '01'),
        el('h2', {}, 'AI 回复开关与群列表'),
      ),
      el('p', { class: 'card-desc' }, '修改后立刻写入 config.json 并热生效。WebSocket、后端服务地址与第三方密钥不经面板读写。'),
      el(
        'div',
        { class: 'form-row' },
        el('label', {}, '启用总开关'),
        el(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
          el('label', { class: 'switch' }, fields.enable, el('span', { class: 'slider' })),
          el('span', { class: 'hint' }, '关闭后 Nonoka AI 将暂停所有群聊与私聊回复'),
        ),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '管理员 QQ'),
        el(
          'div',
          {},
          fields.adminUsers.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '仅名单内的 QQ 可执行 /quota 等管理指令（支持私聊与群聊）'),
        ),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '黑名单群号'),
        el(
          'div',
          {},
          fields.blackTags.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '黑名单内的群完全不触发回复'),
          quickRow(fields.blackTags),
        ),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '主动发言群号'),
        el(
          'div',
          {},
          fields.initTags.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '开启主动插话，同时启用该群的记忆抽取与定期巩固'),
          quickRow(fields.initTags),
        ),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '语音回复群号'),
        el(
          'div',
          {},
          fields.voiceTags.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '开启后在合适场景优先发送 TTS 语音'),
          quickRow(fields.voiceTags),
        ),
      ),
    );

    const imageGenCard = el(
      'div',
      { class: 'card' },
      el(
        'div',
        { class: 'card-head' },
        el('span', { class: 'section-num' }, '02'),
        el('h2', {}, '画图工具（ImageGen）'),
        el('span', { class: 'sp' }),
        el('label', { class: 'switch' }, fields.imgEnable, el('span', { class: 'slider' })),
      ),
      el('p', { class: 'card-desc' }, '控制模型调用画图/改图工具的开关、每群每日额度、冷却时间与白名单。'),
      el(
        'div',
        { class: 'grid-3', style: { marginBottom: '14px' } },
        fieldBox('每群每日上限（次）', fields.imgDailyLimit),
        fieldBox('同群冷却（秒）', fields.imgCooldown),
        fieldBox('出图尺寸', fields.imgSize),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '白名单群号'),
        el(
          'div',
          {},
          fields.imgWhiteTags.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '留空则所有开启 AI 回复的群均可画图；填写后仅白名单群可用'),
          quickRow(fields.imgWhiteTags),
        ),
      ),
    );

    const searchCard = el(
      'div',
      { class: 'card' },
      el(
        'div',
        { class: 'card-head' },
        el('span', { class: 'section-num' }, '03'),
        el('h2', {}, '联网搜索（Search）'),
        el('span', { class: 'sp' }),
        el('label', { class: 'switch' }, fields.searchEnable, el('span', { class: 'slider' })),
      ),
      el('p', { class: 'card-desc' }, '控制回复时是否允许联网检索外部事实（主动插话在工具轮次 > 0 时同步启用）。'),
      el(
        'div',
        { class: 'form-row' },
        el('label', {}, '每群每日上限（次）'),
        el('div', { style: { maxWidth: '220px' } }, fields.searchDailyLimit),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '白名单群号'),
        el(
          'div',
          {},
          fields.searchWhiteTags.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '留空则所有开启 AI 回复的群均可搜索；填写后仅白名单群可用'),
          quickRow(fields.searchWhiteTags),
        ),
      ),
    );

    const memoryCard = el(
      'div',
      { class: 'card' },
      el(
        'div',
        { class: 'card-head' },
        el('span', { class: 'section-num' }, '04'),
        el('h2', {}, '记忆与工具轮次（Memory）'),
      ),
      el('p', { class: 'card-desc' }, '调整回复允许的工具调用轮次、自动记忆抽取频率与黑名单。'),
      el(
        'div',
        { class: 'form-row' },
        el('label', {}, '按群隔离自动记忆'),
        el(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
          el('label', { class: 'switch' }, fields.groupScopedAutoMemory, el('span', { class: 'slider' })),
          el('span', { class: 'hint' }, '开启后自动抽取的记忆按来源群隔离，手工确认或置顶的档案继续共享'),
        ),
      ),
      el(
        'div',
        { class: 'grid-4', style: { marginBottom: '14px' } },
        fieldBox('点名工具轮次（0~10）', fields.mentionRounds),
        fieldBox('主动插话工具轮次（0~10）', fields.initRounds),
        fieldBox('抽取消息阈值（条）', fields.extractThreshold),
        fieldBox('同人抽取冷却（分钟）', fields.extractCooldownMin),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '记忆黑名单 QQ'),
        el(
          'div',
          {},
          fields.memBlackUsers.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '名单内的 QQ 不再抽取或更新记忆，与「记忆管理」页同步'),
        ),
      ),
    );

    const reminderCard = el(
      'div',
      { class: 'card' },
      el(
        'div',
        { class: 'card-head' },
        el('span', { class: 'section-num' }, '05'),
        el('h2', {}, '定时提醒（Reminder）'),
        el('span', { class: 'sp' }),
        el('label', { class: 'switch' }, fields.remEnable, el('span', { class: 'slider' })),
      ),
      el('p', { class: 'card-desc' }, '群聊点名时支持单次定时提醒与到点唤醒查讯；仅允许本人设置与取消，不支持循环打卡。'),
      el(
        'div',
        { class: 'grid-3', style: { marginBottom: '14px' } },
        fieldBox('单群待触发上限（条）', fields.remMaxPerGroup),
        fieldBox('单人单群上限（条）', fields.remMaxPerUser),
        fieldBox('最长提前天数（天）', fields.remMaxSpanDays),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '白名单群号'),
        el(
          'div',
          {},
          fields.remWhiteTags.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '留空则所有开启 AI 回复的群均可使用定时提醒；填写后仅白名单群可用'),
          quickRow(fields.remWhiteTags),
        ),
      ),
    );

    root.appendChild(basicCard);
    root.appendChild(imageGenCard);
    root.appendChild(searchCard);
    root.appendChild(memoryCard);
    root.appendChild(reminderCard);
    fill(cfg);
  }

  async function load() {
    root.innerHTML = '<div class="card empty-state">正在读取 Nonoka AI 配置…</div>';
    try {
      const [cfg, groupsRes] = await Promise.all([
        apiFetch('/api/ai/config'),
        apiFetch('/api/ai/memory/groups').catch(() => ({ groups: [] })),
      ]);
      knownGroups = groupsRes.groups || [];
      renderForm(cfg);
    } catch (e) {
      root.innerHTML = '';
      if (e.offline) {
        root.appendChild(renderOfflineBanner('Nonoka AI', e.message));
      } else {
        root.appendChild(el('div', { class: 'card empty-state' }, `加载失败：${e.message}`));
      }
    }
  }

  load();
  return () => {};
}
