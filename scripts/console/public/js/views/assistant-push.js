import {
  apiFetch, apiPost, copyText, el, renderOfflineBanner, toast,
} from '../api.js';

function parseStrList(text) {
  return (text || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
}

function createMapEditor(initialMap, keyPh, valPh) {
  const table = el('table', { class: 'map-table' });

  const addRow = (k = '', v = '') => {
    const kInput = el('input', { class: 'input mono', placeholder: keyPh, value: k });
    const vInput = el('input', { class: 'input mono', placeholder: valPh, value: v });
    const tr = el(
      'tr',
      {},
      el('td', {}, kInput),
      el('td', {}, vInput),
      el('td', { class: 'op' }, el('button', {
        type: 'button',
        class: 'btn sm danger',
        onClick: () => tr.remove(),
      }, '×')),
    );
    table.appendChild(tr);
  };

  for (const [k, v] of Object.entries(initialMap || {})) {
    addRow(k, Array.isArray(v) ? v.join(', ') : String(v || ''));
  }

  const read = () => {
    const out = {};
    for (const tr of table.querySelectorAll('tr')) {
      const inputs = tr.querySelectorAll('input');
      const k = inputs[0]?.value.trim();
      if (!k) continue;
      out[k] = parseStrList(inputs[1]?.value || '');
    }
    return out;
  };

  return { table, addRow, read };
}

export function mountAssistantPush(root, ctx) {
  let latestCfg = null;
  let latestStatus = null;
  let editors = null;

  async function save() {
    if (!latestCfg || !editors) return;
    try {
      const next = {
        ...latestCfg,
        tweetPush: {
          enable: editors.tweetEnable.checked,
          config: editors.tweetMap.read(),
        },
        biliDynamicPush: {
          enable: editors.biliEnable.checked,
          cookie: editors.biliCookie.value,
          refreshToken: editors.biliRefresh.value,
          config: editors.biliMap.read(),
        },
        ytLivePush: {
          enable: editors.ytEnable.checked,
          config: editors.ytMap.read(),
        },
      };
      await apiPost('/api/assistant/config', next);
      latestCfg = next;
      toast('推送配置已保存并热生效');
      loadStatusOnly();
    } catch (e) {
      toast(`保存失败: ${e.message}`, false);
    }
  }

  ctx.setHeader('推送与任务', 'Twitter / B 站 / YouTube 订阅映射及轮询调度', [
    el('button', { class: 'btn', onClick: () => load() }, '刷新'),
    el('button', { class: 'btn primary', onClick: save }, '保存配置'),
  ]);

  function findJob(matcher) {
    const jobs = latestStatus?.jobs || [];
    return jobs.find((j) => matcher.test(`${j.id} ${j.label}`.toLowerCase())) || null;
  }

  function makeJobControl(job) {
    if (!job) return null;
    return el(
      'div',
      { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } },
      el('span', { class: `pill ${job.running ? 'ok' : ''}` }, job.running ? '轮询运行中' : '轮询已停'),
      el('button', {
        type: 'button',
        class: `btn sm ${job.running ? 'danger' : ''}`,
        onClick: async () => {
          try {
            await apiPost(`/api/assistant/tasks/${encodeURIComponent(job.id)}/${job.running ? 'stop' : 'start'}`);
            toast(`${job.label} 已${job.running ? '停止' : '启动'}`);
            load();
          } catch (e) {
            toast(`操作失败: ${e.message}`, false);
          }
        },
      }, job.running ? '停止任务' : '启动任务'),
    );
  }

  function render() {
    root.innerHTML = '';
    const cfg = latestCfg;
    const seenGroups = latestStatus?.seenGroups || [];

    const tweetEnable = el('input', { type: 'checkbox', checked: !!cfg.tweetPush?.enable });
    const tweetMap = createMapEditor(cfg.tweetPush?.config, 'Twitter 用户名（不含 @）', '目标群 group_openid，逗号分隔');

    const biliEnable = el('input', { type: 'checkbox', checked: !!cfg.biliDynamicPush?.enable });
    const biliCookie = el('textarea', {
      class: 'textarea mono',
      placeholder: 'SESSDATA=...; bili_jct=...',
      value: cfg.biliDynamicPush?.cookie || '',
    });
    const biliRefresh = el('input', {
      class: 'input mono',
      placeholder: 'localStorage 中的 ac_time_value，用于自动续期',
      value: cfg.biliDynamicPush?.refreshToken || '',
    });
    const biliMap = createMapEditor(cfg.biliDynamicPush?.config, 'B 站数字 UID', '目标群 group_openid，逗号分隔');

    const ytEnable = el('input', { type: 'checkbox', checked: !!cfg.ytLivePush?.enable });
    const ytMap = createMapEditor(cfg.ytLivePush?.config, '频道名或 ID（如 @Kotoha_ktnh）', '目标群 group_openid，逗号分隔');

    editors = {
      tweetEnable, tweetMap, biliEnable, biliCookie, biliRefresh, biliMap, ytEnable, ytMap,
    };

    if (seenGroups.length) {
      root.appendChild(
        el(
          'div',
          { class: 'card' },
          el('div', { class: 'card-head' }, el('h2', {}, '快捷复制活跃群 group_openid'), el('span', { class: 'hint' }, '点击直接复制后粘贴到下方目标群')),
          el(
            'div',
            { class: 'chip-list' },
            ...seenGroups.slice(0, 12).map((g) => el(
              'span',
              { class: 'chip' },
              el('span', {}, g.groupId),
              el('button', { type: 'button', onClick: () => copyText(g.groupId, 'group_openid') }, '复制'),
            )),
          ),
        ),
      );
    }

    // Twitter
    root.appendChild(
      el(
        'div',
        { class: 'card' },
        el(
          'div',
          { class: 'card-head' },
          el('span', { class: 'section-num' }, '01'),
          el('h2', {}, 'Twitter 推文推送'),
          el('span', { class: 'sp' }),
          makeJobControl(findJob(/twit|tweet/)),
          el('label', { class: 'switch', title: '总开关' }, tweetEnable, el('span', { class: 'slider' })),
        ),
        tweetMap.table,
        el('div', { style: { marginTop: '8px', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
          el('button', { type: 'button', class: 'btn sm', onClick: () => tweetMap.addRow() }, '+ 添加推特用户名'),
          el('span', { class: 'hint' }, '左：Twitter 用户名（不带 @），右：目标群 group_openid（逗号分隔）')),
      ),
    );

    // Bilibili
    root.appendChild(
      el(
        'div',
        { class: 'card' },
        el(
          'div',
          { class: 'card-head' },
          el('span', { class: 'section-num' }, '02'),
          el('h2', {}, 'B 站动态推送'),
          el('span', { class: 'sp' }),
          makeJobControl(findJob(/bili/)),
          el('label', { class: 'switch', title: '总开关' }, biliEnable, el('span', { class: 'slider' })),
        ),
        el('div', { class: 'form-row top' }, el('label', {}, 'Cookie'), biliCookie),
        el('div', { class: 'form-row' }, el('label', {}, 'refreshToken'), biliRefresh),
        el(
          'div',
          { class: 'form-row top' },
          el('label', {}, '推送映射'),
          el(
            'div',
            {},
            biliMap.table,
            el('div', { style: { marginTop: '8px', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
              el('button', { type: 'button', class: 'btn sm', onClick: () => biliMap.addRow() }, '+ 添加 UP 主 UID'),
              el('span', { class: 'hint' }, '左：B 站数字 UID，右：目标群 group_openid（逗号分隔）')),
          ),
        ),
      ),
    );

    // YouTube
    root.appendChild(
      el(
        'div',
        { class: 'card' },
        el(
          'div',
          { class: 'card-head' },
          el('span', { class: 'section-num' }, '03'),
          el('h2', {}, 'YouTube 开播推送'),
          el('span', { class: 'sp' }),
          makeJobControl(findJob(/yt|youtube/)),
          el('label', { class: 'switch', title: '总开关' }, ytEnable, el('span', { class: 'slider' })),
        ),
        ytMap.table,
        el('div', { style: { marginTop: '8px', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
          el('button', { type: 'button', class: 'btn sm', onClick: () => ytMap.addRow() }, '+ 添加频道'),
          el('span', { class: 'hint' }, '左：频道名或 ID（如 @Kotoha_ktnh），右：目标群 group_openid（逗号分隔）')),
      ),
    );
  }

  async function loadStatusOnly() {
    try {
      latestStatus = await apiFetch('/api/assistant/status');
    } catch {
      /* ignore */
    }
  }

  async function load() {
    root.innerHTML = '<div class="card empty-state">正在读取 Assistant Bot 推送配置…</div>';
    try {
      const [cfg, st] = await Promise.all([
        apiFetch('/api/assistant/config'),
        apiFetch('/api/assistant/status'),
      ]);
      latestCfg = cfg;
      latestStatus = st;
      render();
    } catch (e) {
      root.innerHTML = '';
      root.appendChild(e.offline
        ? renderOfflineBanner('Assistant Bot', e.message)
        : el('div', { class: 'card empty-state' }, `加载失败：${e.message}`));
    }
  }

  load();
  return () => {};
}
