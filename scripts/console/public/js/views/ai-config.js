import {
  apiFetch, apiPost, confirmDialog, createTagInput, el, renderOfflineBanner, toast,
} from '../api.js';

export function mountAiConfig(root, ctx) {
  let enableInput;
  let blackTags;
  let initTags;
  let voiceTags;
  let knownGroups = [];

  async function save() {
    try {
      const payload = {
        botConfig: {
          aiReply: {
            enable: enableInput.checked,
            blackList: blackTags.getValues(),
            initiativeList: initTags.getValues(),
            voiceList: voiceTags.getValues(),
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

  ctx.setHeader('回复配置', 'Nonoka AI 开关与群策略（热生效）', [
    el('button', { class: 'btn danger', onClick: cleanChat }, '清理会话缓存'),
    el('button', { class: 'btn', onClick: () => load() }, '刷新'),
    el('button', { class: 'btn primary', onClick: save }, '保存并生效'),
  ]);

  function fill(cfg) {
    const ar = cfg.botConfig?.aiReply || {};
    enableInput.checked = !!ar.enable;
    blackTags.setValues(ar.blackList || []);
    initTags.setValues(ar.initiativeList || []);
    voiceTags.setValues(ar.voiceList || []);
  }

  function renderForm(cfg) {
    root.innerHTML = '';

    enableInput = el('input', { type: 'checkbox' });
    blackTags = createTagInput({ placeholder: '输入群号回车添加，可粘贴逗号分隔列表…', numericOnly: true });
    initTags = createTagInput({ placeholder: '输入群号回车添加…', numericOnly: true });
    voiceTags = createTagInput({ placeholder: '输入群号回车添加…', numericOnly: true });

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

    const card = el(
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
          el('label', { class: 'switch' }, enableInput, el('span', { class: 'slider' })),
          el('span', { class: 'hint' }, '关闭后 Nonoka AI 将暂停所有群聊与私聊回复'),
        ),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '黑名单群号'),
        el(
          'div',
          {},
          blackTags.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '黑名单内的群完全不触发回复'),
          quickRow(blackTags),
        ),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '主动发言群号'),
        el(
          'div',
          {},
          initTags.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '开启主动插话，同时启用该群的记忆抽取与定期巩固'),
          quickRow(initTags),
        ),
      ),
      el(
        'div',
        { class: 'form-row top' },
        el('label', {}, '语音回复群号'),
        el(
          'div',
          {},
          voiceTags.el,
          el('div', { class: 'hint', style: { marginTop: '5px' } }, '开启后在合适场景优先发送 TTS 语音'),
          quickRow(voiceTags),
        ),
      ),
    );

    root.appendChild(card);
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
