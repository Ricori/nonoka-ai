import {
  apiFetch, apiPost, confirmDialog, el, fmtBytes, fmtDateKey, fmtDateTime, fmtUptime, toast,
} from '../api.js';

export function mountOverview(root, ctx) {
  ctx.setHeader('总览', '双机器人健康状态、PM2 进程与快捷运维', [
    el('button', { class: 'btn', onClick: () => load(true) }, '刷新状态'),
    el('button', {
      class: 'btn primary',
      onClick: async () => {
        const ok = await confirmDialog({
          title: '更新全部机器人',
          body: '将依次对 Nonoka AI 和 Assistant Bot 执行 git pull 并 reload 对应 PM2 进程。',
          confirmText: '开始更新',
        });
        if (!ok) return;
        try {
          await apiPost('/api/ops/update?bot=all');
          toast('已触发全部更新，可到「统一日志」或「进程与备份」查看进度');
          load(true);
        } catch (e) {
          toast(`触发失败: ${e.message}`, false);
        }
      },
    }, '一键更新全部'),
  ]);

  let timer = null;

  function findPm2(pm2, botId) {
    if (!pm2?.available) return null;
    return pm2.processes.find((p) => p.managedBotId === botId) || null;
  }

  async function triggerAction(botId, label, action) {
    const isRestart = action === 'restart';
    const ok = await confirmDialog({
      title: `${isRestart ? '重启' : '更新'} ${label}`,
      body: isRestart
        ? `确定要重启 ${label} 的 PM2 进程吗？重启期间会短暂离线。`
        : `确定要对 ${label} 执行 git pull 并 reload 吗？`,
      confirmText: isRestart ? '重启' : '开始更新',
      danger: isRestart,
    });
    if (!ok) return;
    try {
      const endpoint = isRestart ? '/api/ops/restart' : '/api/ops/update';
      await apiPost(`${endpoint}?bot=${encodeURIComponent(botId)}`);
      toast(`已触发${isRestart ? '重启' : '更新'} ${label}`);
      setTimeout(() => load(true), 1200);
    } catch (e) {
      toast(e.message, false);
    }
  }

  function render(data) {
    root.innerHTML = '';

    const aiWs = data.ai?.status?.ws;
    const aiWsOk = !!(data.ai?.online && aiWs?.api && aiWs?.event);
    const asstOk = !!(data.assistant?.online && data.assistant?.status?.ready);
    const aiPm2 = findPm2(data.pm2, 'nonoka-ai');
    const asstPm2 = findPm2(data.pm2, 'nonoka-assistant-bot');
    const backlog = data.ai?.consolidation?.backlog;
    const jobs = data.assistant?.status?.jobs || [];
    const runningJobs = jobs.filter((j) => j.running).length;
    const latestBackup = data.backups?.files?.[0];

    // 1. 顶部指标卡
    const metrics = el(
      'div',
      { class: 'grid-4', style: { marginBottom: '18px' } },
      el(
        'div',
        { class: 'metric-card' },
        el(
          'div',
          { class: 'metric-label' },
          'Nonoka AI',
          el('span', { class: `pill ${aiWsOk ? 'ok' : data.ai?.online ? 'warn' : 'err'}` }, aiWsOk ? 'WS 正常' : data.ai?.online ? 'WS 未就绪' : '离线'),
        ),
        el('div', { class: 'metric-value' }, aiPm2 ? fmtBytes(aiPm2.memory) : (data.ai?.online ? '在线' : '离线')),
        el('div', { class: 'metric-sub' }, aiPm2 ? `运行 ${fmtUptime(aiPm2.uptimeMs)} · 重启 ${aiPm2.restarts} 次` : (data.ai?.online ? 'API 可达' : '未连接 :9616')),
      ),
      el(
        'div',
        { class: 'metric-card' },
        el(
          'div',
          { class: 'metric-label' },
          'Assistant Bot',
          el('span', { class: `pill ${asstOk ? 'ok' : data.assistant?.online ? 'warn' : 'err'}` }, asstOk ? 'QQ 网关在线' : data.assistant?.online ? '未就绪' : '离线'),
        ),
        el('div', { class: 'metric-value' }, data.assistant?.online ? `${runningJobs} / ${jobs.length}` : '离线'),
        el('div', { class: 'metric-sub' }, data.assistant?.online
          ? `活跃推送 · 运行 ${fmtUptime(data.assistant.status?.uptimeMs || 0)}`
          : '未连接 :9617'),
      ),
      el(
        'div',
        { class: 'metric-card' },
        el(
          'div',
          { class: 'metric-label' },
          '待巩固向量积压',
          el('span', { class: `pill ${backlog && (backlog.windows + backlog.memories) > 0 ? 'warn' : 'ok'}` }, backlog ? (backlog.oldestDate ? fmtDateKey(backlog.oldestDate) : '无积压') : '—'),
        ),
        el('div', { class: 'metric-value' }, backlog ? `${backlog.windows} / ${backlog.memories}` : '—'),
        el('div', { class: 'metric-sub' }, '窗口 / 记忆条目'),
      ),
      el(
        'div',
        { class: 'metric-card' },
        el(
          'div',
          { class: 'metric-label' },
          '记忆库与备份',
          el('span', { class: 'pill accent' }, `${data.backups?.files?.length || 0} 份备份`),
        ),
        el('div', { class: 'metric-value' }, data.backups?.dbExists ? fmtBytes(data.backups.dbSize) : '无库'),
        el('div', { class: 'metric-sub' }, latestBackup ? `最新 ${fmtDateTime(latestBackup.mtime).slice(5, 16)}` : '尚无自动备份'),
      ),
    );
    root.appendChild(metrics);

    // 2. 双 Bot 快捷控制卡
    const busy = new Set(data.busyBots || []);
    const botCards = el(
      'div',
      { class: 'grid-2', style: { marginBottom: '18px' } },
      el(
        'div',
        { class: 'card', style: { marginBottom: 0 } },
        el(
          'div',
          { class: 'card-head' },
          el('span', { class: 'section-num' }, '01'),
          el('h2', {}, 'Nonoka AI'),
          el('span', { class: 'sp' }),
          el('span', { class: `pill ${aiWsOk ? 'ok' : data.ai?.online ? 'warn' : 'err'}` },
            aiWs ? `api:${aiWs.api ? '开' : '断'} / event:${aiWs.event ? '开' : '断'}` : '接口离线'),
        ),
        el(
          'div',
          { class: 'hint', style: { marginBottom: '14px' } },
          aiPm2
            ? `PM2: ${aiPm2.status} · PID ${aiPm2.pid} · CPU ${aiPm2.cpu}% · 内存 ${fmtBytes(aiPm2.memory)}`
            : (data.pm2?.available ? '未在 PM2 列表里找到 nonoka-ai 进程' : '当前运行环境无 PM2 进程数据'),
        ),
        el(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
          el('a', { class: 'btn sm', href: '#/ai-config' }, '回复配置'),
          el('a', { class: 'btn sm', href: '#/ai-memory' }, '记忆库'),
          el('a', { class: 'btn sm', href: '#/logs?bot=nonoka-ai' }, '看日志'),
          el('button', {
            class: 'btn sm',
            disabled: busy.has('nonoka-ai'),
            onClick: () => triggerAction('nonoka-ai', 'Nonoka AI', 'update'),
          }, busy.has('nonoka-ai') ? '执行中…' : '更新代码'),
          el('button', {
            class: 'btn sm danger',
            disabled: busy.has('nonoka-ai'),
            onClick: () => triggerAction('nonoka-ai', 'Nonoka AI', 'restart'),
          }, '重启'),
        ),
      ),
      el(
        'div',
        { class: 'card', style: { marginBottom: 0 } },
        el(
          'div',
          { class: 'card-head' },
          el('span', { class: 'section-num' }, '02'),
          el('h2', {}, 'Assistant Bot'),
          el('span', { class: 'sp' }),
          el('span', { class: `pill ${asstOk ? 'ok' : data.assistant?.online ? 'warn' : 'err'}` },
            data.assistant?.online ? `${(data.assistant.status?.mode || '-').toUpperCase()} · ${asstOk ? '已就绪' : '连接中'}` : '接口离线'),
        ),
        el(
          'div',
          { class: 'hint', style: { marginBottom: '14px' } },
          asstPm2
            ? `PM2: ${asstPm2.status} · PID ${asstPm2.pid} · CPU ${asstPm2.cpu}% · 内存 ${fmtBytes(asstPm2.memory)}`
            : (data.assistant?.online
              ? `已记录群聊 ${(data.assistant.status?.seenGroups || []).length} 个 · 本地图库 ${(data.assistant.status?.gallery || []).reduce((s, g) => s + g.count, 0)} 张`
              : '未检测到运行中的 Assistant Bot'),
        ),
        el(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
          el('a', { class: 'btn sm', href: '#/assistant-push' }, '推送订阅'),
          el('a', { class: 'btn sm', href: '#/assistant-messages' }, '活跃群/消息'),
          el('a', { class: 'btn sm', href: '#/logs?bot=nonoka-assistant-bot' }, '看日志'),
          el('button', {
            class: 'btn sm',
            disabled: busy.has('nonoka-assistant-bot'),
            onClick: () => triggerAction('nonoka-assistant-bot', 'Assistant Bot', 'update'),
          }, busy.has('nonoka-assistant-bot') ? '执行中…' : '更新代码'),
          el('button', {
            class: 'btn sm danger',
            disabled: busy.has('nonoka-assistant-bot'),
            onClick: () => triggerAction('nonoka-assistant-bot', 'Assistant Bot', 'restart'),
          }, '重启'),
        ),
      ),
    );
    root.appendChild(botCards);

    // 3. 下方两栏：Assistant 定时任务 + Nonoka AI 最近巩固运行
    const taskList = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });
    if (!data.assistant?.online) {
      taskList.appendChild(el('div', { class: 'empty-state' }, 'Assistant Bot 离线，无法读取定时任务'));
    } else if (!jobs.length) {
      taskList.appendChild(el('div', { class: 'empty-state' }, '暂无已注册的定时推送任务'));
    } else {
      for (const job of jobs) {
        taskList.appendChild(
          el(
            'div',
            { class: 'task-item' },
            el(
              'div',
              {},
              el('div', { class: 'task-name' }, job.label),
              el('div', { class: 'task-sub' }, `${job.id} · ${job.running ? '运行中' : '已停止'}`),
            ),
            el('button', {
              class: `btn sm ${job.running ? 'danger' : 'primary'}`,
              onClick: async () => {
                try {
                  await apiPost(`/api/assistant/tasks/${encodeURIComponent(job.id)}/${job.running ? 'stop' : 'start'}`);
                  toast(`${job.label} 已${job.running ? '停止' : '启动'}`);
                  load(false);
                } catch (e) {
                  toast(`操作失败: ${e.message}`, false);
                }
              },
            }, job.running ? '停止' : '启动'),
          ),
        );
      }
    }

    const runs = (data.ai?.consolidation?.runs || []).slice(0, 6);
    const runList = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });
    if (!data.ai?.online) {
      runList.appendChild(el('div', { class: 'empty-state' }, 'Nonoka AI 离线，无法读取记忆巩固记录'));
    } else if (!runs.length) {
      runList.appendChild(el('div', { class: 'empty-state' }, '尚无定时巩固运行记录'));
    } else {
      for (const r of runs) {
        const cls = r.status === 'success' ? 'ok' : r.status === 'failed' ? 'err' : 'warn';
        const label = r.status === 'success' ? '成功' : r.status === 'failed' ? '失败' : '运行中';
        runList.appendChild(
          el(
            'div',
            { class: 'task-item' },
            el(
              'div',
              {},
              el('div', { class: 'task-name' }, `${fmtDateTime(r.startedAt)}`),
              el('div', { class: 'task-sub' }, `待向量 ${r.pendingBefore} → ${r.pendingAfter ?? '?'} · 窗口 ${r.windows} · 向量 ${r.embedded} · 淘汰 ${r.evicted}${r.error ? ` · ${r.error}` : ''}`),
            ),
            el('span', { class: `pill ${cls}` }, label),
          ),
        );
      }
    }

    root.appendChild(
      el(
        'div',
        { class: 'grid-2' },
        el(
          'div',
          { class: 'card' },
          el(
            'div',
            { class: 'card-head' },
            el('span', { class: 'section-num' }, '03'),
            el('h2', {}, 'Assistant 推送任务'),
            el('span', { class: 'sp' }),
            el('a', { class: 'hint', href: '#/assistant-push' }, '管理订阅 →'),
          ),
          taskList,
        ),
        el(
          'div',
          { class: 'card' },
          el(
            'div',
            { class: 'card-head' },
            el('span', { class: 'section-num' }, '04'),
            el('h2', {}, '最近记忆巩固记录'),
            el('span', { class: 'sp' }),
            el('a', { class: 'hint', href: '#/ai-memory' }, '进入记忆库 →'),
          ),
          runList,
        ),
      ),
    );
  }

  async function load(force = false) {
    try {
      const data = await apiFetch(`/api/overview${force ? '?refresh=1' : ''}`);
      ctx.updateIndicators(data);
      render(data);
    } catch (e) {
      root.innerHTML = '';
      root.appendChild(el('div', { class: 'card empty-state' }, `加载总览失败：${e.message}`));
    }
  }

  root.innerHTML = '<div class="card empty-state">正在读取双机器人状态…</div>';
  load(false);
  timer = setInterval(() => load(false), 15000);

  return () => {
    if (timer) clearInterval(timer);
  };
}
