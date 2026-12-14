import {
  apiFetch, apiPost, confirmDialog, el, fmtDate, fmtDateKey, fmtDateTime, renderOfflineBanner, toast,
} from '../api.js';

const KINDS = ['trait', 'episode', 'relation', 'alias'];
const KIND_LABEL = {
  trait: 'trait 印象',
  episode: 'episode 事件',
  relation: 'relation 关系',
  alias: 'alias 别名',
};

function makeKindSelect(value = 'trait') {
  const sel = el('select', { class: 'select', style: { minWidth: '132px', padding: '5px 24px 5px 8px', fontSize: '12.5px' } });
  for (const k of KINDS) {
    sel.appendChild(el('option', { value: k }, KIND_LABEL[k]));
  }
  sel.value = value;
  return sel;
}

export function mountAiMemory(root, ctx) {
  ctx.setWide(true);
  let activeTab = 'users'; // users | blacklist | consolidation
  let users = [];
  let currentUser = null;
  let currentItems = [];
  let kindFilter = 'all';
  let blockedList = [];
  let blockedSet = new Set();
  let searchQuery = '';
  let consolidationData = null;

  ctx.setHeader('记忆库管理', '人物档案、原话证据、黑名单与定时巩固状态', [
    el('button', { class: 'btn', onClick: () => refreshCurrentTab() }, '刷新'),
  ]);

  const tabBar = el('div', { class: 'toolbar', style: { marginBottom: '16px' } });
  const bodyWrap = el('div', {});

  function renderTabs() {
    tabBar.innerHTML = '';
    const seg = el('div', { class: 'seg-tabs' });
    const defs = [
      { id: 'users', label: '人物记忆' },
      { id: 'blacklist', label: `记忆黑名单 (${blockedList.length})` },
      { id: 'consolidation', label: '巩固状态' },
    ];
    for (const d of defs) {
      seg.appendChild(el('button', {
        type: 'button',
        class: activeTab === d.id ? 'active' : '',
        onClick: () => {
          activeTab = d.id;
          renderTabs();
          refreshCurrentTab();
        },
      }, d.label));
    }
    tabBar.appendChild(seg);
  }

  function renderEvidence(box, batches) {
    box.innerHTML = '';
    if (!batches.length) {
      box.appendChild(el('div', { class: 'empty-state', style: { padding: '12px' } }, '暂无原话证据（旧记忆或管理员手动添加的记忆不会自动补证据）'));
      return;
    }
    for (const b of batches) {
      const range = b.observedFrom === b.observedTo
        ? fmtDateTime(b.observedFrom)
        : `${fmtDateTime(b.observedFrom)} ～ ${fmtDateTime(b.observedTo)}`;
      const batchEl = el(
        'div',
        { class: 'evidence-batch' },
        el('div', { class: 'evidence-head' }, `证据批次 #${b.batchId} · ${range} · 来源群 ${b.groupIds.length ? b.groupIds.join('、') : '未知'}`),
        ...b.messages.map((msg, i) => el(
          'div',
          { class: 'evidence-msg' },
          el('span', { class: 'msg-id' }, b.messageIds[i] ? `消息 #${b.messageIds[i]}` : '无消息 ID'),
          el('span', { class: 'msg-raw' }, msg),
        )),
      );
      box.appendChild(batchEl);
    }
  }

  function toggleEvidence(it, tr, btn) {
    const next = tr.nextElementSibling;
    if (next && next.classList.contains('evidence-row') && next.dataset.memoryId === String(it.id)) {
      next.hidden = !next.hidden;
      btn.textContent = next.hidden ? '原话' : '收起';
      return;
    }
    const box = el('div', { class: 'evidence-box' }, '加载原话证据中…');
    const evRow = el('tr', { class: 'evidence-row', dataset: { memoryId: String(it.id) } }, el('td', { colSpan: 7 }, box));
    tr.after(evRow);
    btn.textContent = '收起';
    apiFetch(`/api/ai/memory/evidence?id=${it.id}`)
      .then((d) => renderEvidence(box, d.evidence || []))
      .catch((e) => {
        box.textContent = `加载失败：${e.message}`;
      });
  }

  function renderUsersTab() {
    bodyWrap.innerHTML = '';

    const searchInput = el('input', {
      class: 'input',
      placeholder: '搜索 QQ 号 / 昵称 / 别名…',
      value: searchQuery,
      onKeydown: (e) => {
        if (e.key === 'Enter') searchUsers(searchInput.value);
      },
    });

    const userList = el('div', { class: 'list-scroll' });
    if (!users.length) {
      userList.appendChild(el('div', { class: 'empty-state' }, '没找到匹配的人物'));
    } else {
      for (const u of users) {
        const isBlocked = blockedSet.has(u.userId);
        userList.appendChild(
          el(
            'button',
            {
              type: 'button',
              class: `list-item-btn ${currentUser?.userId === u.userId ? 'active' : ''}`,
              onClick: () => selectUser(u),
            },
            el(
              'div',
              { class: 'list-item-title' },
              el('span', {}, u.nick || '(无昵称)'),
              el('span', { class: 'tag-badge' }, `${u.count} 条`),
            ),
            el(
              'div',
              { class: 'list-item-meta' },
              el('span', { style: { fontFamily: 'var(--mono)' } }, String(u.userId)),
              u.aliases?.length ? el('span', {}, u.aliases.join('、')) : null,
              isBlocked ? el('span', { class: 'tag-badge err' }, '已拉黑') : null,
            ),
          ),
        );
      }
    }

    const left = el(
      'div',
      { class: 'list-card' },
      el('div', { style: { display: 'flex', gap: '6px' } }, searchInput, el('button', {
        class: 'btn primary sm',
        style: { height: '35px' },
        onClick: () => searchUsers(searchInput.value),
      }, '搜')),
      userList,
    );

    // 右侧记忆工作区
    const right = el('div', { class: 'card', style: { marginBottom: 0 } });
    if (!currentUser) {
      right.appendChild(el('div', { class: 'empty-state' }, '在左侧选择一位人物查看并编辑他的记忆条目'));
    } else {
      const isBlocked = blockedSet.has(currentUser.userId);
      const kindSeg = el('div', { class: 'seg-tabs' });
      for (const k of ['all', ...KINDS]) {
        const count = k === 'all' ? currentItems.length : currentItems.filter((i) => i.kind === k).length;
        kindSeg.appendChild(el('button', {
          type: 'button',
          class: kindFilter === k ? 'active' : '',
          onClick: () => {
            kindFilter = k;
            renderUsersTab();
          },
        }, `${k === 'all' ? '全部' : k} (${count})`));
      }

      const tbody = el('tbody');
      const visible = kindFilter === 'all' ? currentItems : currentItems.filter((i) => i.kind === kindFilter);
      if (!visible.length) {
        tbody.appendChild(el('tr', {}, el('td', { colSpan: 7, class: 'empty-state' }, '该分类下没有记忆条目')));
      } else {
        for (const it of visible) {
          const quarantined = (it.kind === 'alias' || it.kind === 'relation') && !it.verified && !it.pinned;
          const tr = el('tr', { class: quarantined ? 'quarantined' : '' });
          const sel = makeKindSelect(it.kind);
          const textInput = el('input', {
            class: 'input',
            style: { padding: '5px 8px', fontSize: '13px' },
            value: it.text,
            title: it.source ? `来源：${it.source}` : '',
          });
          const confInput = el('input', {
            class: 'input mono',
            type: 'number',
            step: '0.05',
            min: '0',
            max: '1',
            style: { width: '74px', padding: '5px 7px' },
            value: String(it.confidence),
          });
          const pinInput = el('input', { type: 'checkbox', checked: !!it.pinned, style: { width: '16px', height: '16px' } });
          for (const f of [sel, textInput, confInput, pinInput]) {
            f.addEventListener('input', () => tr.classList.add('dirty'));
          }

          const evBtn = el('button', { class: 'btn sm', type: 'button', onClick: () => toggleEvidence(it, tr, evBtn) }, '原话');
          const saveBtn = el('button', {
            class: `btn sm ${quarantined ? 'primary' : ''}`,
            type: 'button',
            onClick: async () => {
              try {
                await apiPost('/api/ai/memory/update', {
                  id: it.id,
                  kind: sel.value,
                  text: textInput.value,
                  confidence: Number(confInput.value),
                  pinned: pinInput.checked,
                });
                toast(`#${it.id} 已保存`);
                reloadItems();
              } catch (e) {
                toast(`保存失败: ${e.message}`, false);
              }
            },
          }, quarantined ? '确认并保存' : '保存');
          const delBtn = el('button', {
            class: 'btn sm danger',
            type: 'button',
            onClick: async () => {
              const ok = await confirmDialog({
                title: `删除记忆 #${it.id}`,
                body: `确定要删除「${it.text}」吗？此操作不可撤销。`,
                confirmText: '删除',
                danger: true,
              });
              if (!ok) return;
              try {
                await apiPost('/api/ai/memory/delete', { id: it.id });
                toast(`#${it.id} 已删除`);
                reloadItems();
              } catch (e) {
                toast(`删除失败: ${e.message}`, false);
              }
            },
          }, '删除');

          tr.append(
            el('td', { style: { fontFamily: 'var(--mono)', color: 'var(--muted)' } }, `#${it.id}`),
            el('td', {}, sel),
            el('td', {}, textInput),
            el('td', {}, confInput),
            el('td', { style: { textAlign: 'center' } }, pinInput),
            el('td', { class: 'hint', style: { whiteSpace: 'nowrap' } },
              quarantined ? el('span', { class: 'tag-badge warn' }, '未确认 · 隔离') : `${it.hits} 次 · ${fmtDate(it.lastSeen)}`),
            el('td', { style: { whiteSpace: 'nowrap' } },
              el('div', { style: { display: 'flex', gap: '5px' } }, evBtn, saveBtn, delBtn)),
          );
          tbody.appendChild(tr);
        }
      }

      // 新增表单
      const newKind = makeKindSelect('trait');
      const newText = el('input', { class: 'input', placeholder: '新增一条记忆，例如：千果的室友' });
      const newPinned = el('input', { type: 'checkbox', checked: true, style: { width: '16px', height: '16px' } });
      const addItem = async () => {
        if (!newText.value.trim()) return;
        try {
          const d = await apiPost('/api/ai/memory/add', {
            userId: currentUser.userId,
            kind: newKind.value,
            text: newText.value,
            pinned: newPinned.checked,
          });
          newText.value = '';
          toast(d.aliasPending ? '已新增（该人未在日志露面，别名需重启生效）' : '记忆已新增');
          reloadItems();
        } catch (e) {
          toast(`新增失败: ${e.message}`, false);
        }
      };
      newText.addEventListener('keydown', (e) => { if (e.key === 'Enter') addItem(); });

      right.append(
        el(
          'div',
          { class: 'card-head' },
          el('h2', {}, `${currentUser.nick || '(无昵称)'} `),
          el('span', { class: 'pill', style: { fontFamily: 'var(--mono)' } }, String(currentUser.userId)),
          el('span', { class: 'sp' }),
          el('button', {
            class: `btn sm ${isBlocked ? '' : 'danger'}`,
            onClick: () => setBlocked(currentUser.userId, !isBlocked),
          }, isBlocked ? '解除记忆黑名单' : '加入记忆黑名单'),
        ),
        el('div', { class: 'toolbar' }, kindSeg),
        el(
          'div',
          { class: 'table-wrap' },
          el(
            'table',
            { class: 'data-table mem-table' },
            el('thead', {}, el('tr', {},
              el('th', { style: { width: '56px' } }, 'ID'),
              el('th', { style: { width: '146px' } }, '类型'),
              el('th', {}, '内容'),
              el('th', { style: { width: '86px' } }, '置信度'),
              el('th', { style: { width: '56px', textAlign: 'center' } }, '钉住'),
              el('th', { style: { width: '132px' } }, '印证 / 最近'),
              el('th', { style: { width: '192px' } }, '操作'),
            )),
            tbody,
          ),
        ),
        el(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', marginTop: '14px' } },
          newKind,
          el('div', { style: { flex: 1, minWidth: '200px' } }, newText),
          el('label', { class: 'hint', style: { display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' } }, newPinned, '钉住'),
          el('button', { class: 'btn primary', onClick: addItem }, '新增条目'),
        ),
        el('div', { class: 'hint', style: { marginTop: '8px' } }, '钉住的条目 LLM 不会改写也不会淘汰，人工填写建议保持钉住；alias 决定群友叫外号时能否准确认出。'),
      );
    }

    bodyWrap.appendChild(el('div', { class: 'split-pane' }, left, right));
  }

  function renderBlacklistTab() {
    bodyWrap.innerHTML = '';
    const input = el('input', {
      class: 'input mono',
      placeholder: '输入 QQ 号…',
      style: { maxWidth: '220px' },
    });
    const doAdd = () => {
      const uid = Number(input.value.trim());
      if (!Number.isInteger(uid) || uid <= 0) {
        toast('QQ 号必须是正整数', false);
        return;
      }
      input.value = '';
      setBlocked(uid, true);
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doAdd(); });

    const listBox = el('div', { class: 'chip-list' });
    if (!blockedList.length) {
      listBox.appendChild(el('div', { class: 'empty-state', style: { width: '100%' } }, '黑名单为空，所有人的记忆均正常抽取与更新'));
    } else {
      for (const u of blockedList) {
        listBox.appendChild(
          el(
            'span',
            { class: 'chip' },
            el('strong', { style: { fontFamily: 'var(--sans)' } }, u.nick || '(无昵称)'),
            el('span', {}, String(u.userId)),
            el('span', { class: 'hint' }, `保留 ${u.count} 条`),
            el('button', { type: 'button', onClick: () => setBlocked(u.userId, false) }, '移出'),
          ),
        );
      }
    }

    bodyWrap.appendChild(
      el(
        'div',
        { class: 'card' },
        el(
          'div',
          { class: 'card-head' },
          el('h2', {}, '记忆黑名单'),
          el('span', { class: 'sp' }),
          input,
          el('button', { class: 'btn primary', onClick: doAdd }, '加入黑名单'),
        ),
        el('p', { class: 'card-desc' }, '名单内的人不再抽取或更新记忆。已经存下的条目原样保留并照常召回，如需清空可在「人物记忆」中逐条删除。修改立刻生效，无需重启。'),
        listBox,
      ),
    );
  }

  function renderConsolidationTab() {
    bodyWrap.innerHTML = '';
    if (!consolidationData) {
      bodyWrap.appendChild(el('div', { class: 'card empty-state' }, '加载巩固状态中…'));
      return;
    }
    const b = consolidationData.backlog || { windows: 0, memories: 0, oldestDate: null };
    const runs = consolidationData.runs || [];

    const tbody = el('tbody');
    if (!runs.length) {
      tbody.appendChild(el('tr', {}, el('td', { colSpan: 6, class: 'empty-state' }, '尚无定时巩固运行记录')));
    } else {
      for (const r of runs) {
        const cls = r.status === 'success' ? 'ok' : r.status === 'failed' ? 'err' : 'warn';
        const label = r.status === 'success' ? '成功' : r.status === 'failed' ? '失败' : '运行中';
        tbody.appendChild(
          el(
            'tr',
            {},
            el('td', { style: { fontFamily: 'var(--mono)', whiteSpace: 'nowrap' } }, fmtDateTime(r.startedAt)),
            el('td', {}, el('span', { class: `pill ${cls}` }, label)),
            el('td', { class: 'num' }, `${r.pendingBefore} → ${r.pendingAfter ?? '?'}`),
            el('td', { class: 'num' }, String(r.windows)),
            el('td', { class: 'num' }, `${r.embedded} / 淘汰 ${r.evicted}`),
            el('td', { class: 'hint' }, r.error || '—'),
          ),
        );
      }
    }

    bodyWrap.append(
      el(
        'div',
        { class: 'grid-3', style: { marginBottom: '18px' } },
        el('div', { class: 'metric-card' }, el('div', { class: 'metric-label' }, '待向量化聊天窗口'), el('div', { class: 'metric-value' }, String(b.windows)), el('div', { class: 'metric-sub' }, '未建立索引的会话窗口')),
        el('div', { class: 'metric-card' }, el('div', { class: 'metric-label' }, '待向量化记忆条目'), el('div', { class: 'metric-value' }, String(b.memories)), el('div', { class: 'metric-sub' }, '新增或变更待嵌入条目')),
        el('div', { class: 'metric-card' }, el('div', { class: 'metric-label' }, '最早积压日期'), el('div', { class: 'metric-value' }, b.oldestDate ? fmtDateKey(b.oldestDate) : '无积压'), el('div', { class: 'metric-sub' }, '定时巩固按窗口推进')),
      ),
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'card-head' }, el('h2', {}, '定时巩固运行历史')),
        el(
          'div',
          { class: 'table-wrap' },
          el(
            'table',
            { class: 'data-table' },
            el('thead', {}, el('tr', {},
              el('th', {}, '开始时间'),
              el('th', {}, '状态'),
              el('th', { class: 'num' }, '待向量化变化'),
              el('th', { class: 'num' }, '新窗口'),
              el('th', { class: 'num' }, '向量化 / 淘汰'),
              el('th', {}, '备注 / 错误'),
            )),
            tbody,
          ),
        ),
      ),
    );
  }

  async function selectUser(u) {
    currentUser = u;
    kindFilter = 'all';
    await reloadItems();
  }

  async function reloadItems() {
    if (!currentUser) return;
    try {
      const d = await apiFetch(`/api/ai/memory/items?userId=${currentUser.userId}`);
      currentItems = d.items || [];
      if (activeTab === 'users') renderUsersTab();
    } catch (e) {
      toast(`加载记忆失败: ${e.message}`, false);
    }
  }

  async function searchUsers(q = '') {
    searchQuery = q;
    try {
      const d = await apiFetch(`/api/ai/memory/users?q=${encodeURIComponent(q)}`);
      users = d.users || [];
      if (users.length && (!currentUser || !users.some((u) => u.userId === currentUser.userId))) {
        currentUser = users[0];
        const itemsRes = await apiFetch(`/api/ai/memory/items?userId=${currentUser.userId}`);
        currentItems = itemsRes.items || [];
      }
      if (activeTab === 'users') renderUsersTab();
    } catch (e) {
      showError(e);
    }
  }

  async function loadBlacklist() {
    const d = await apiFetch('/api/ai/memory/blacklist');
    blockedList = d.users || [];
    blockedSet = new Set(blockedList.map((u) => u.userId));
    renderTabs();
  }

  async function setBlocked(userId, on) {
    try {
      const d = await apiPost('/api/ai/memory/blacklist', { userId, blocked: on });
      blockedList = d.users || [];
      blockedSet = new Set(blockedList.map((u) => u.userId));
      toast(on ? `${userId} 已加入记忆黑名单` : `${userId} 已移出记忆黑名单`);
      renderTabs();
      if (activeTab === 'blacklist') renderBlacklistTab();
      else if (activeTab === 'users') renderUsersTab();
    } catch (e) {
      toast(`操作失败: ${e.message}`, false);
    }
  }

  async function loadConsolidation() {
    consolidationData = await apiFetch('/api/ai/memory/consolidation');
    if (activeTab === 'consolidation') renderConsolidationTab();
  }

  function showError(e) {
    bodyWrap.innerHTML = '';
    bodyWrap.appendChild(e.offline
      ? renderOfflineBanner('Nonoka AI', e.message)
      : el('div', { class: 'card empty-state' }, `加载失败：${e.message}`));
  }

  async function refreshCurrentTab() {
    try {
      await loadBlacklist();
      if (activeTab === 'users') await searchUsers(searchQuery);
      else if (activeTab === 'blacklist') renderBlacklistTab();
      else await loadConsolidation();
    } catch (e) {
      showError(e);
    }
  }

  root.innerHTML = '';
  root.append(tabBar, bodyWrap);
  renderTabs();
  refreshCurrentTab();

  return () => {
    ctx.setWide(false);
  };
}
