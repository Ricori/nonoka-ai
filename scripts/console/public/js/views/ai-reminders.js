import {
  apiFetch, apiPost, confirmDialog, el, fmtDateTime, renderOfflineBanner, toast,
} from '../api.js';

const STATUS_META = {
  pending: { text: '待触发', cls: 'info' },
  sent: { text: '已触发', cls: 'ok' },
  skipped: { text: '已跳过', cls: 'warn' },
  cancelled: { text: '已取消', cls: '' },
  expired: { text: '已过期', cls: 'err' },
};

function fmtCountdown(triggerAt, now) {
  const diff = triggerAt - now;
  if (diff <= 0) return '即将触发';
  const totalMin = Math.max(1, Math.round(diff / 60000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const parts = [];
  if (days) parts.push(`${days}天`);
  if (hours) parts.push(`${hours}小时`);
  if (mins || !parts.length) parts.push(`${mins}分钟`);
  return `${parts.join(' ')}后`;
}

export function mountAiReminders(root, ctx) {
  let statusFilter = 'pending';
  let groupFilter = '';
  let items = [];
  let pendingCount = 0;
  let timer = null;

  ctx.setHeader('定时提醒', '查看群聊待触发提醒与执行历史，支持手动取消', [
    el('button', { class: 'btn', onClick: () => load() }, '刷新'),
  ]);

  async function cancelItem(item) {
    const ok = await confirmDialog({
      title: `取消提醒 #${item.id}`,
      body: `确定取消群 ${item.groupId} 中 [${item.nick}] 的提醒「${item.task}」吗？`,
      confirmText: '确认取消',
      danger: true,
    });
    if (!ok) return;
    try {
      await apiPost('/api/ai/reminders/cancel', { id: item.id });
      toast(`已取消提醒 #${item.id}`);
      await load();
    } catch (e) {
      toast(`取消失败：${e.message}`, false);
    }
  }

  function render() {
    root.innerHTML = '';
    const now = Date.now();

    const tabs = el(
      'div',
      { class: 'seg-tabs' },
      el('button', {
        type: 'button',
        class: statusFilter === 'pending' ? 'active' : '',
        onClick: () => {
          statusFilter = 'pending';
          load();
        },
      }, `待触发 (${pendingCount})`),
      el('button', {
        type: 'button',
        class: statusFilter === 'all' ? 'active' : '',
        onClick: () => {
          statusFilter = 'all';
          load();
        },
      }, '全部记录'),
    );

    const groupInput = el('input', {
      class: 'input mono',
      style: { maxWidth: '220px' },
      placeholder: '按群号筛选…',
      value: groupFilter,
    });
    groupInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        groupFilter = groupInput.value.trim();
        load();
      }
    });

    const filterBtn = el('button', {
      type: 'button',
      class: 'btn sm',
      onClick: () => {
        groupFilter = groupInput.value.trim();
        load();
      },
    }, '筛选');

    const toolbar = el(
      'div',
      { class: 'toolbar', style: { marginBottom: '14px' } },
      tabs,
      el('span', { class: 'sp' }),
      groupInput,
      filterBtn,
      groupFilter ? el('button', {
        type: 'button',
        class: 'btn sm ghost',
        onClick: () => {
          groupFilter = '';
          load();
        },
      }, '清除') : null,
    );

    const card = el('div', { class: 'card' }, toolbar);

    if (!items.length) {
      card.appendChild(el(
        'div',
        { class: 'empty-state' },
        statusFilter === 'pending' ? '当前没有待触发的定时提醒' : '暂无定时提醒记录',
      ));
      root.appendChild(card);
      return;
    }

    const tbody = el('tbody');
    for (const item of items) {
      const meta = STATUS_META[item.status] || { text: item.status, cls: '' };
      const timeSub = item.status === 'pending'
        ? fmtCountdown(item.triggerAt, now)
        : (item.finishedAt ? `结束于 ${fmtDateTime(item.finishedAt)}` : '');

      const taskCell = el(
        'td',
        {},
        el('div', { style: { fontWeight: 500 } }, item.task),
        item.contextNote
          ? el('div', { class: 'hint', style: { marginTop: '3px' } }, `背景：${item.contextNote}`)
          : null,
      );

      const actionCell = el(
        'td',
        { style: { whiteSpace: 'nowrap', textAlign: 'right' } },
        item.status === 'pending'
          ? el('button', {
            type: 'button',
            class: 'btn sm danger',
            onClick: () => cancelItem(item),
          }, '取消')
          : el('span', { class: 'hint' }, '—'),
      );

      tbody.appendChild(el(
        'tr',
        {},
        el('td', { class: 'num' }, `#${item.id}`),
        el('td', {}, el('span', { class: `tag-badge ${meta.cls}` }, meta.text)),
        el('td', { class: 'num' }, String(item.groupId)),
        el(
          'td',
          {},
          el('div', {}, item.nick),
          el('div', { class: 'hint', style: { fontFamily: 'var(--mono)' } }, String(item.userId)),
        ),
        el(
          'td',
          { style: { whiteSpace: 'nowrap' } },
          el('div', { style: { fontFamily: 'var(--mono)' } }, fmtDateTime(item.triggerAt)),
          timeSub ? el('div', { class: 'hint' }, timeSub) : null,
        ),
        taskCell,
        actionCell,
      ));
    }

    const table = el(
      'table',
      { class: 'data-table' },
      el(
        'thead',
        {},
        el(
          'tr',
          {},
          el('th', {}, 'ID'),
          el('th', {}, '状态'),
          el('th', {}, '群号'),
          el('th', {}, '目标群友'),
          el('th', {}, '触发时间'),
          el('th', {}, '提醒任务'),
          el('th', { style: { textAlign: 'right' } }, '操作'),
        ),
      ),
      tbody,
    );

    card.appendChild(el('div', { class: 'table-wrap' }, table));
    root.appendChild(card);
  }

  async function load(silent = false) {
    if (!silent) root.innerHTML = '<div class="card empty-state">正在读取定时提醒…</div>';
    try {
      const params = new URLSearchParams({ status: statusFilter });
      if (groupFilter) params.set('groupId', groupFilter);
      const data = await apiFetch(`/api/ai/reminders?${params.toString()}`);
      items = data.items || [];
      pendingCount = data.pendingCount ?? items.filter((i) => i.status === 'pending').length;
      render();
    } catch (e) {
      if (silent) return;
      root.innerHTML = '';
      root.appendChild(e.offline
        ? renderOfflineBanner('Nonoka AI', e.message)
        : el('div', { class: 'card empty-state' }, `加载失败：${e.message}`));
    }
  }

  load();
  timer = setInterval(() => load(true), 30000);
  return () => {
    if (timer) clearInterval(timer);
  };
}
