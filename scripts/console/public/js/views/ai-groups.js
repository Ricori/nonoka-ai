import {
  apiFetch, apiPost, el, fmtDate, renderOfflineBanner, toast,
} from '../api.js';

export function mountAiGroups(root, ctx) {
  let groups = [];
  let aiConfig = { blackList: [], initiativeList: [], voiceList: [] };
  let selectedId = null;
  let searchText = '';

  ctx.setHeader('群档案', '按群配置主动插话系数与环境氛围描述', [
    el('button', { class: 'btn', onClick: () => load() }, '刷新'),
  ]);

  function flagsFor(groupId) {
    const out = [];
    if (aiConfig.blackList.includes(groupId)) out.push({ text: '黑名单', cls: 'err' });
    if (aiConfig.initiativeList.includes(groupId)) out.push({ text: '主动', cls: 'ok' });
    if (aiConfig.voiceList.includes(groupId)) out.push({ text: '语音', cls: 'info' });
    return out;
  }

  function render() {
    root.innerHTML = '';

    const filtered = groups.filter((g) => !searchText || String(g.groupId).includes(searchText) || (g.profileText || '').toLowerCase().includes(searchText.toLowerCase()));
    if (!selectedId && filtered.length) selectedId = filtered[0].groupId;
    const active = groups.find((g) => g.groupId === selectedId) || filtered[0] || null;
    if (active) selectedId = active.groupId;

    // 左侧列表
    const searchInput = el('input', {
      class: 'input mono',
      placeholder: '搜索群号或档案关键字…',
      value: searchText,
      onInput: (e) => {
        searchText = e.target.value.trim();
        renderListOnly();
      },
    });
    const listWrap = el('div', { class: 'list-scroll' });

    function renderListOnly() {
      listWrap.innerHTML = '';
      const q = searchText.toLowerCase();
      const rows = groups.filter((g) => !q || String(g.groupId).includes(q) || (g.profileText || '').toLowerCase().includes(q));
      if (!rows.length) {
        listWrap.appendChild(el('div', { class: 'empty-state' }, '没有匹配的群'));
        return;
      }
      for (const g of rows) {
        const flags = flagsFor(g.groupId);
        const btn = el(
          'button',
          {
            type: 'button',
            class: `list-item-btn ${g.groupId === selectedId ? 'active' : ''}`,
            onClick: () => {
              selectedId = g.groupId;
              render();
            },
          },
          el(
            'div',
            { class: 'list-item-title' },
            el('span', { style: { fontFamily: 'var(--mono)' } }, String(g.groupId)),
            el('span', { class: `tag-badge ${g.updatedAt ? 'ok' : ''}` }, g.updatedAt ? '已建档' : '未建档'),
          ),
          el(
            'div',
            { class: 'list-item-meta' },
            el('span', {}, g.lines ? `${g.lines} 条记录` : '无记录'),
            ...flags.map((f) => el('span', { class: `tag-badge ${f.cls}` }, f.text)),
          ),
        );
        listWrap.appendChild(btn);
      }
    }
    renderListOnly();

    const left = el('div', { class: 'list-card' }, searchInput, listWrap);

    // 右侧编辑器
    const right = el('div', { class: 'card', style: { marginBottom: 0 } });
    if (!active) {
      right.appendChild(el('div', { class: 'empty-state' }, '暂无已知群聊'));
    } else {
      const rangeInput = el('input', {
        type: 'range',
        min: '0',
        max: '3',
        step: '0.1',
        value: String(active.chanceScale ?? 1),
        style: { flex: 1, accentColor: 'var(--accent)' },
      });
      const numInput = el('input', {
        class: 'input mono',
        type: 'number',
        min: '0',
        max: '3',
        step: '0.1',
        value: String(active.chanceScale ?? 1),
        style: { width: '92px' },
      });
      rangeInput.addEventListener('input', () => { numInput.value = rangeInput.value; });
      numInput.addEventListener('input', () => { rangeInput.value = numInput.value; });

      const textArea = el('textarea', {
        class: 'textarea',
        rows: 7,
        maxLength: 500,
        placeholder: '描述这个群的氛围、常见话题、能否放开玩笑等。整段注入 system prompt。',
        value: active.profileText || '',
      });
      const counter = el('span', { class: 'hint' }, `${(active.profileText || '').length} / 500 字`);
      textArea.addEventListener('input', () => {
        counter.textContent = `${textArea.value.length} / 500 字`;
      });

      const saveBtn = el('button', {
        class: 'btn primary',
        onClick: async () => {
          saveBtn.disabled = true;
          try {
            await apiPost('/api/ai/memory/group', {
              groupId: active.groupId,
              chanceScale: Number(numInput.value),
              profileText: textArea.value,
            });
            toast(`群 ${active.groupId} 档案已保存`);
            await load();
          } catch (e) {
            toast(`保存失败: ${e.message}`, false);
          } finally {
            saveBtn.disabled = false;
          }
        },
      }, '保存群档案');

      const flags = flagsFor(active.groupId);
      right.append(
        el(
          'div',
          { class: 'card-head' },
          el('h2', { style: { fontFamily: 'var(--mono)' } }, `群 ${active.groupId}`),
          ...flags.map((f) => el('span', { class: `tag-badge ${f.cls}` }, f.text)),
          el('span', { class: 'sp' }),
          el('span', { class: 'hint' }, active.updatedAt ? `上次修改 ${fmtDate(active.updatedAt)}` : '尚未创建档案'),
          saveBtn,
        ),
        el(
          'div',
          { class: 'form-row' },
          el('label', {}, '主动插话系数'),
          el(
            'div',
            {},
            el('div', { style: { display: 'flex', alignItems: 'center', gap: '12px' } }, rangeInput, numInput),
            el('div', { class: 'hint', style: { marginTop: '4px' } }, '1.0 为默认频率，0 表示完全不主动插话，上限 3.0'),
          ),
        ),
        el(
          'div',
          { class: 'form-row top' },
          el('label', {}, '群环境描述'),
          el(
            'div',
            {},
            textArea,
            el('div', { style: { display: 'flex', justifyContent: 'space-between', marginTop: '6px' } },
              el('span', { class: 'hint' }, '该群已有 ' + (active.lines || 0) + ' 条聊天记录'),
              counter),
          ),
        ),
      );
    }

    root.appendChild(el('div', { class: 'split-pane' }, left, right));
  }

  async function load() {
    root.innerHTML = '<div class="card empty-state">正在读取群档案…</div>';
    try {
      const [gRes, cRes] = await Promise.all([
        apiFetch('/api/ai/memory/groups'),
        apiFetch('/api/ai/config').catch(() => ({ botConfig: { aiReply: {} } })),
      ]);
      groups = gRes.groups || [];
      const ar = cRes.botConfig?.aiReply || {};
      aiConfig = {
        blackList: ar.blackList || [],
        initiativeList: ar.initiativeList || [],
        voiceList: ar.voiceList || [],
      };
      render();
    } catch (e) {
      root.innerHTML = '';
      root.appendChild(e.offline
        ? renderOfflineBanner('Nonoka AI', e.message)
        : el('div', { class: 'card empty-state' }, `加载失败：${e.message}`));
    }
  }

  load();
  return () => {};
}
