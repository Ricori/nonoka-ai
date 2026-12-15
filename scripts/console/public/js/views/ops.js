import {
  apiFetch, apiPost, confirmDialog, el, fmtBytes, fmtDateTime, fmtUptime, toast,
} from '../api.js';

export function mountOps(root, ctx) {
  let es = null;
  const term = el('div', { class: 'terminal compact' });
  const pm2Container = el('div', {});
  const backupsContainer = el('div', {});

  async function triggerUpdate(botId, label) {
    const ok = await confirmDialog({
      title: `更新 ${label}`,
      body: botId === 'all'
        ? '将依次对全部机器人执行 git pull 并 reload PM2 进程。'
        : `确定对 ${label} 执行 git pull 并 reload 吗？`,
      confirmText: '开始更新',
    });
    if (!ok) return;
    try {
      await apiPost(`/api/ops/update?bot=${encodeURIComponent(botId)}`);
      toast(`已触发更新 ${label}，下方实时展示执行输出`);
      setTimeout(() => loadPm2(true), 1200);
    } catch (e) {
      toast(e.message, false);
    }
  }

  async function triggerRestart(botId, label) {
    const ok = await confirmDialog({
      title: `重启 ${label}`,
      body: `将执行 pm2 restart 重启 ${label}，期间服务会短暂中断。`,
      confirmText: '确认重启',
      danger: true,
    });
    if (!ok) return;
    try {
      await apiPost(`/api/ops/restart?bot=${encodeURIComponent(botId)}`);
      toast(`已触发重启 ${label}`);
      setTimeout(() => loadPm2(true), 1200);
    } catch (e) {
      toast(e.message, false);
    }
  }

  ctx.setHeader('进程与备份', 'PM2 进程监控、代码更新与记忆库快照管理', [
    el('button', { class: 'btn', onClick: () => loadAll(true) }, '刷新'),
    el('button', { class: 'btn primary', onClick: () => triggerUpdate('all', '全部机器人') }, '一键更新全部'),
  ]);

  function renderPm2(data) {
    pm2Container.innerHTML = '';
    const busy = new Set(data.busyBots || []);
    const bots = data.bots || [];

    // 快捷操作行
    const quickBar = el(
      'div',
      { class: 'grid-2', style: { marginBottom: '14px' } },
      ...bots.map((b) => {
        const proc = (data.processes || []).find((p) => p.managedBotId === b.id);
        return el(
          'div',
          { class: 'task-item' },
          el(
            'div',
            {},
            el(
              'div',
              { class: 'task-name', style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              b.label,
              el('span', { class: `pill ${proc?.status === 'online' ? 'ok' : proc ? 'err' : ''}` }, proc ? proc.status : (b.exists ? '未在 PM2 中' : '目录不存在')),
            ),
            el('div', { class: 'task-sub' }, proc
              ? `PID ${proc.pid} · CPU ${proc.cpu}% · 内存 ${fmtBytes(proc.memory)} · 运行 ${fmtUptime(proc.uptimeMs)} · 重启 ${proc.restarts} 次`
              : `应用名: ${(b.updateApps || []).join(', ') || '未配置'}`),
          ),
          el(
            'div',
            { style: { display: 'flex', gap: '6px', flexShrink: 0 } },
            el('button', {
              class: 'btn sm',
              disabled: busy.has(b.id) || !b.exists,
              onClick: () => triggerUpdate(b.id, b.label),
            }, busy.has(b.id) ? '执行中…' : '更新代码'),
            el('button', {
              class: 'btn sm danger',
              disabled: busy.has(b.id),
              onClick: () => triggerRestart(b.id, b.label),
            }, '重启'),
          ),
        );
      }),
    );
    pm2Container.appendChild(quickBar);

    if (!data.available) {
      pm2Container.appendChild(el('div', { class: 'hint' }, data.error || '当前环境未检测到 PM2'));
      return;
    }

    const tbody = el('tbody');
    for (const p of data.processes || []) {
      const cls = p.status === 'online' ? 'ok' : p.status === 'stopped' ? 'warn' : 'err';
      tbody.appendChild(
        el(
          'tr',
          {},
          el('td', { style: { fontFamily: 'var(--mono)', fontWeight: 600 } }, p.name),
          el('td', {}, el('span', { class: `pill ${cls}` }, p.status)),
          el('td', { class: 'num' }, String(p.pid || '—')),
          el('td', { class: 'num' }, `${p.cpu}%`),
          el('td', { class: 'num' }, fmtBytes(p.memory)),
          el('td', { class: 'num' }, fmtUptime(p.uptimeMs)),
          el('td', { class: 'num' }, String(p.restarts)),
        ),
      );
    }

    pm2Container.appendChild(
      el(
        'div',
        { class: 'table-wrap' },
        el(
          'table',
          { class: 'data-table' },
          el('thead', {}, el('tr', {},
            el('th', {}, 'PM2 进程名'),
            el('th', {}, '状态'),
            el('th', { class: 'num' }, 'PID'),
            el('th', { class: 'num' }, 'CPU'),
            el('th', { class: 'num' }, '内存'),
            el('th', { class: 'num' }, '运行时长'),
            el('th', { class: 'num' }, '重启次数'),
          )),
          tbody,
        ),
      ),
    );
  }

  function renderBackups(data) {
    backupsContainer.innerHTML = '';

    const summary = el(
      'div',
      { class: 'grid-3', style: { marginBottom: '14px' } },
      el('div', { class: 'metric-card' },
        el('div', { class: 'metric-label' }, '当前记忆库 (nonoka.db)'),
        el('div', { class: 'metric-value' }, data.dbExists ? fmtBytes(data.dbSize) : '未找到'),
        el('div', { class: 'metric-sub' }, data.dbExists ? `修改于 ${fmtDateTime(data.dbMtime)}` : 'data/memory/nonoka.db 不存在')),
      el('div', { class: 'metric-card' },
        el('div', { class: 'metric-label' }, '自动备份策略'),
        el('div', { class: 'metric-value' }, data.intervalDays > 0 ? `每 ${data.intervalDays} 天` : '已关闭'),
        el('div', { class: 'metric-sub' }, `保留最近 ${data.keepCount} 份自动快照`)),
      el('div', { class: 'metric-card' },
        el('div', { class: 'metric-label' }, '下次计划自动备份'),
        el('div', { class: 'metric-value', style: { fontSize: '18px', marginTop: '14px' } }, data.nextAutoAt ? fmtDateTime(data.nextAutoAt) : '—'),
        el('div', { class: 'metric-sub' }, `现存 ${data.files.length} 份备份文件`)),
    );

    const tbody = el('tbody');
    if (!data.files.length) {
      tbody.appendChild(el('tr', {}, el('td', { colSpan: 4, class: 'empty-state' }, 'backups 目录下暂无备份文件')));
    } else {
      for (const f of data.files) {
        const badgeCls = f.kind === 'auto' ? 'accent' : f.kind === 'manual' ? 'info' : '';
        const badgeText = f.kind === 'auto' ? '自动快照' : f.kind === 'manual' ? '手动快照' : '其他';
        tbody.appendChild(
          el(
            'tr',
            {},
            el('td', { style: { fontFamily: 'var(--mono)' } }, f.name),
            el('td', {}, el('span', { class: `tag-badge ${badgeCls}` }, badgeText)),
            el('td', { class: 'num' }, fmtBytes(f.size)),
            el('td', { style: { fontFamily: 'var(--mono)', fontSize: '12px', color: 'var(--muted)', whiteSpace: 'nowrap' } }, fmtDateTime(f.mtime)),
            el('td', { style: { textAlign: 'right' } },
              el('a', {
                class: 'btn sm',
                href: `/api/ops/backups/download?file=${encodeURIComponent(f.name)}`,
                download: f.name,
              }, '下载')),
          ),
        );
      }
    }

    backupsContainer.append(
      summary,
      el(
        'div',
        { class: 'table-wrap' },
        el(
          'table',
          { class: 'data-table' },
          el('thead', {}, el('tr', {},
            el('th', {}, '备份文件名'),
            el('th', {}, '类型'),
            el('th', { class: 'num' }, '大小'),
            el('th', {}, '创建时间'),
            el('th', { style: { textAlign: 'right' } }, '下载'),
          )),
          tbody,
        ),
      ),
    );
  }

  async function loadPm2(force = false) {
    try {
      const data = await apiFetch(`/api/ops/pm2${force ? '?refresh=1' : ''}`);
      renderPm2(data);
    } catch (e) {
      pm2Container.innerHTML = `<div class="empty-state">加载 PM2 状态失败：${e.message}</div>`;
    }
  }

  async function loadBackups() {
    try {
      const data = await apiFetch('/api/ops/backups');
      renderBackups(data);
    } catch (e) {
      backupsContainer.innerHTML = `<div class="empty-state">加载备份列表失败：${e.message}</div>`;
    }
  }

  async function loadAll(force = false) {
    await Promise.all([loadPm2(force), loadBackups()]);
  }

  function connectOpsOutput() {
    es = new EventSource('/stream?bot=all&tail=0');
    es.onmessage = (ev) => {
      const line = ev.data.replace(/\\n/g, '\n');
      if (!/\[update\]/.test(line)) return;
      const isErr = /❌|error|fail/i.test(line);
      term.appendChild(el('div', { class: `log-line ${isErr ? 'is-err' : 'is-upd'}` }, line));
      while (term.childElementCount > 400) term.removeChild(term.firstChild);
      term.scrollTop = term.scrollHeight;
    };
  }

  const snapBtn = el('button', {
    class: 'btn sm primary',
    onClick: async () => {
      snapBtn.disabled = true;
      snapBtn.textContent = '备份中…';
      try {
        const res = await apiPost('/api/ops/backups/trigger');
        toast(`快照已创建：${res.name} (${fmtBytes(res.size)})`);
        loadBackups();
      } catch (e) {
        toast(`备份失败: ${e.message}`, false);
      } finally {
        snapBtn.disabled = false;
        snapBtn.textContent = '立即创建快照';
      }
    },
  }, '立即创建快照');

  root.innerHTML = '';
  root.append(
    el(
      'div',
      { class: 'card' },
      el('div', { class: 'card-head' }, el('span', { class: 'section-num' }, '01'), el('h2', {}, 'PM2 进程与代码更新')),
      pm2Container,
    ),
    el(
      'div',
      { class: 'card' },
      el(
        'div',
        { class: 'card-head' },
        el('span', { class: 'section-num' }, '02'),
        el('h2', {}, '运维命令输出'),
        el('span', { class: 'hint' }, '实时展示 git pull / pm2 reload / pm2 restart 的输出'),
        el('span', { class: 'sp' }),
        el('button', { class: 'btn sm', onClick: () => { term.innerHTML = ''; } }, '清屏'),
      ),
      term,
    ),
    el(
      'div',
      { class: 'card' },
      el(
        'div',
        { class: 'card-head' },
        el('span', { class: 'section-num' }, '03'),
        el('h2', {}, '记忆库备份管理'),
        el('span', { class: 'sp' }),
        el('a', { class: 'btn sm', href: '/memory-archive', download: '' }, '打包下载 memory.zip'),
        snapBtn,
      ),
      backupsContainer,
    ),
  );

  term.appendChild(el('div', { class: 'log-line', style: { color: 'var(--term-dim)' } }, '等待运维命令输出…'));
  loadAll(false);
  connectOpsOutput();

  return () => {
    if (es) { es.close(); es = null; }
  };
}
