import {
  apiFetch, apiPost, createTagInput, el, renderOfflineBanner, toast,
} from '../api.js';

const SENDER_KEY_HEADER = 'X-Sender-Key';

function createKvEditor(initialMap, keyPh, valPh, multiline = false) {
  const table = el('table', { class: 'map-table' });

  const addRow = (k = '', v = '') => {
    const kInput = el('input', { class: 'input mono', placeholder: keyPh, value: k });
    const vInput = multiline
      ? el('textarea', { class: 'textarea', rows: 2, style: { minHeight: '56px' }, placeholder: valPh, value: v })
      : el('input', { class: 'input mono', placeholder: valPh, value: v });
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
    addRow(k, typeof v === 'string' ? v : '');
  }

  const hasKey = (k) => [...table.querySelectorAll('tr input')].some((inp) => inp.value.trim() === k);

  const read = () => {
    const out = {};
    for (const tr of table.querySelectorAll('tr')) {
      const k = tr.querySelector('td:first-child input')?.value.trim();
      const vEl = tr.querySelector('td:nth-child(2) input, td:nth-child(2) textarea');
      const v = vEl?.value.trim();
      if (!k || !v) continue;
      out[k] = v;
    }
    return out;
  };

  return { table, addRow, hasKey, read };
}

export function mountAssistantFeatures(root, ctx) {
  let latestCfg = null;
  let seenGroups = [];
  let fields = null;

  function parseNonNegInt(val, fallback) {
    const n = parseInt(val, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  function parsePosInt(val, fallback) {
    const n = parseInt(val, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  async function save() {
    if (!latestCfg || !fields) return;
    const senderKey = fields.askSenderKey.value.trim();
    try {
      const next = {
        ...latestCfg,
        admin: fields.adminTags.getValues(),
        repeater: {
          enable: fields.repeaterEnable.checked,
          blackList: fields.repeaterBlack.getValues(),
        },
        welcome: {
          enable: fields.welcomeEnable.checked,
          groups: fields.welcomeEditor.read(),
        },
        ask: {
          github: {
            webhookUrl: fields.askWebhook.value.trim(),
            groups: fields.askGroups.read(),
            cooldownSec: parseNonNegInt(fields.askCooldown.value, 30),
            timeoutSec: parsePosInt(fields.askTimeout.value, 60),
            retries: parseNonNegInt(fields.askRetries.value, 2),
            retryDelaySec: parseNonNegInt(fields.askRetryDelay.value, 3),
            // 只提交改动的密钥；其余 header 由后端保留磁盘原值
            ...(senderKey ? { headers: { [fields.senderKeyName]: senderKey } } : {}),
          },
        },
        hPic: {
          enable: fields.hPicEnable.checked,
          enableR18: fields.hPicR18.checked,
          whiteGroupIds: fields.hPicWhite.getValues(),
        },
      };
      await apiPost('/api/assistant/config', next);
      if (senderKey) {
        // 保持本地缓存为打码形态，避免明文留在内存里被再次提交
        next.ask.github.headers = { ...(latestCfg.ask?.github?.headers || {}), [fields.senderKeyName]: '******' };
        fields.askSenderKey.value = '';
        fields.askSenderKey.placeholder = '已设置（留空则保持不变）';
      }
      latestCfg = next;
      toast('Assistant 功能配置已保存并热生效');
    } catch (e) {
      toast(`保存失败: ${e.message}`, false);
    }
  }

  ctx.setHeader('功能与权限', '复读机、入群欢迎语、代码问答、涩图与管理员', [
    el('button', { class: 'btn', onClick: () => load() }, '刷新'),
    el('button', { class: 'btn primary', onClick: save }, '保存配置'),
  ]);

  function render() {
    root.innerHTML = '';
    const cfg = latestCfg;

    const repeaterEnable = el('input', { type: 'checkbox', checked: !!cfg.repeater?.enable });
    const repeaterBlack = createTagInput({ values: cfg.repeater?.blackList || [], placeholder: '输入 group_openid 回车添加…' });

    const welcomeEnable = el('input', { type: 'checkbox', checked: !!cfg.welcome?.enable });
    const welcomeEditor = createKvEditor(cfg.welcome?.groups, 'group_openid', '欢迎入群！支持 {at} 与多行文本', true);

    const askGithub = cfg.ask?.github || {};
    const askWebhook = el('input', { class: 'input mono', placeholder: '留空则关闭 /ask', value: askGithub.webhookUrl || '' });
    const askCooldown = el('input', { class: 'input mono', value: String(askGithub.cooldownSec ?? 30) });
    const askTimeout = el('input', { class: 'input mono', value: String(askGithub.timeoutSec ?? 60) });
    const askRetries = el('input', { class: 'input mono', value: String(askGithub.retries ?? 2) });
    const askRetryDelay = el('input', { class: 'input mono', value: String(askGithub.retryDelaySec ?? 3) });
    const askGroups = createKvEditor(askGithub.groups, 'group_openid', 'owner/repo', false);
    // 磁盘上的键名大小写可能不同，沿用原键名，避免写出两个同义 header
    const senderKeyName = Object.keys(askGithub.headers || {})
      .find((k) => k.toLowerCase() === SENDER_KEY_HEADER.toLowerCase()) || SENDER_KEY_HEADER;
    const senderKeySet = !!askGithub.headers?.[senderKeyName];
    const askSenderKey = el('input', {
      class: 'input mono',
      type: 'password',
      autocomplete: 'new-password',
      placeholder: senderKeySet ? '已设置（留空则保持不变）' : '未设置，输入后保存即写入',
    });

    const hPicEnable = el('input', { type: 'checkbox', checked: !!cfg.hPic?.enable });
    const hPicR18 = el('input', { type: 'checkbox', checked: !!cfg.hPic?.enableR18 });
    const hPicWhite = createTagInput({ values: cfg.hPic?.whiteGroupIds || [], placeholder: '输入 group_openid 回车添加；留空则全群禁用…' });

    const adminTags = createTagInput({ values: cfg.admin || [], placeholder: '输入管理员 user_openid 回车添加…' });

    fields = {
      repeaterEnable, repeaterBlack, welcomeEnable, welcomeEditor,
      askWebhook, askCooldown, askTimeout, askRetries, askRetryDelay, askGroups,
      askSenderKey, senderKeyName,
      hPicEnable, hPicR18, hPicWhite, adminTags,
    };

    const quickAddWelcome = seenGroups.length
      ? el('div', { class: 'chip-list', style: { marginTop: '8px' } }, ...seenGroups.slice(0, 8).map((g) => el('button', {
        type: 'button',
        class: 'btn sm ghost',
        style: { border: '1px solid var(--border)', fontFamily: 'var(--mono)' },
        onClick: () => {
          if (welcomeEditor.hasKey(g.groupId)) {
            toast('该群已在欢迎语列表中');
            return;
          }
          welcomeEditor.addRow(g.groupId, '');
          toast('已加入欢迎语配置，请填写文案后保存');
        },
      }, `+ ${g.groupId.slice(0, 10)}…`)))
      : null;

    const quickAddHpic = seenGroups.length
      ? el('div', { class: 'chip-list', style: { marginTop: '8px' } }, ...seenGroups.slice(0, 8).map((g) => el('button', {
        type: 'button',
        class: 'btn sm ghost',
        style: { border: '1px solid var(--border)', fontFamily: 'var(--mono)' },
        onClick: () => {
          hPicWhite.add(g.groupId);
          toast('已加入白名单，别忘了点保存');
        },
      }, `+ ${g.groupId.slice(0, 10)}…`)))
      : null;

    // 1. 复读机
    root.appendChild(
      el(
        'div',
        { class: 'card' },
        el(
          'div',
          { class: 'card-head' },
          el('span', { class: 'section-num' }, '01'),
          el('h2', {}, '复读机（Repeater）'),
          el('span', { class: 'sp' }),
          el('label', { class: 'switch' }, repeaterEnable, el('span', { class: 'slider' })),
        ),
        el(
          'div',
          { class: 'form-row top' },
          el('label', {}, '黑名单群'),
          el('div', {}, repeaterBlack.el, el('div', { class: 'hint', style: { marginTop: '5px' } }, '黑名单中的群不触发自动复读')),
        ),
      ),
    );

    // 2. 入群欢迎语
    root.appendChild(
      el(
        'div',
        { class: 'card' },
        el(
          'div',
          { class: 'card-head' },
          el('span', { class: 'section-num' }, '02'),
          el('h2', {}, '入群欢迎语（Welcome）'),
          el('span', { class: 'sp' }),
          el('label', { class: 'switch' }, welcomeEnable, el('span', { class: 'slider' })),
        ),
        el(
          'div',
          { class: 'form-row top' },
          el('label', {}, '群欢迎语配置'),
          el(
            'div',
            {},
            welcomeEditor.table,
            el('div', { style: { marginTop: '8px' } }, el('button', {
              type: 'button',
              class: 'btn sm',
              onClick: () => welcomeEditor.addRow(),
            }, '+ 添加群')),
            el('div', { class: 'hint', style: { marginTop: '6px' } }, '支持多行与 {at} 占位符，优先 Markdown 发送并在不支持时降级纯文本。WebSocket 模式下首次开启需重启订阅 GROUP_MEMBER_EVENT。'),
            quickAddWelcome,
          ),
        ),
      ),
    );

    // 3. 代码问答 /ask
    root.appendChild(
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'card-head' }, el('span', { class: 'section-num' }, '03'), el('h2', {}, '代码问答（/ask）')),
        el('div', { class: 'form-row' }, el('label', {}, 'webhookUrl'), askWebhook),
        el(
          'div',
          { class: 'form-row top' },
          el('label', {}, senderKeyName),
          el(
            'div',
            {},
            askSenderKey,
            el('div', { class: 'hint', style: { marginTop: '5px' } }, '只写字段：面板不回显明文，留空保存不会改动现有值；填入新值保存后覆盖 config.json 中的 ask.github.headers。'),
          ),
        ),
        el(
          'div',
          { class: 'grid-4', style: { marginBottom: '14px' } },
          el('div', {}, el('label', { class: 'hint', style: { display: 'block', marginBottom: '5px' } }, '冷却（秒）'), askCooldown),
          el('div', {}, el('label', { class: 'hint', style: { display: 'block', marginBottom: '5px' } }, '超时（秒）'), askTimeout),
          el('div', {}, el('label', { class: 'hint', style: { display: 'block', marginBottom: '5px' } }, '连接重试次数'), askRetries),
          el('div', {}, el('label', { class: 'hint', style: { display: 'block', marginBottom: '5px' } }, '重试间隔（秒）'), askRetryDelay),
        ),
        el(
          'div',
          { class: 'form-row top' },
          el('label', {}, '群白名单'),
          el(
            'div',
            {},
            askGroups.table,
            el('div', { style: { marginTop: '8px' } }, el('button', {
              type: 'button',
              class: 'btn sm',
              onClick: () => askGroups.addRow(),
            }, '+ 添加群')),
            el('div', { class: 'hint', style: { marginTop: '6px' } }, '左：group_openid，右：对应的 GitHub 仓库（owner/repo）。'),
          ),
        ),
      ),
    );

    // 4. 涩图 HPic
    root.appendChild(
      el(
        'div',
        { class: 'card' },
        el(
          'div',
          { class: 'card-head' },
          el('span', { class: 'section-num' }, '04'),
          el('h2', {}, '涩图功能（HPic）'),
          el('span', { class: 'sp' }),
          el('label', { class: 'switch' }, hPicEnable, el('span', { class: 'slider' })),
        ),
        el(
          'div',
          { class: 'form-row' },
          el('label', {}, '允许 R18'),
          el('label', { class: 'switch' }, hPicR18, el('span', { class: 'slider' })),
        ),
        el(
          'div',
          { class: 'form-row top' },
          el('label', {}, '严格白名单群'),
          el(
            'div',
            {},
            hPicWhite.el,
            el('div', { class: 'hint', style: { marginTop: '5px' } }, '仅列表中的群可触发涩图指令；留空则所有群均禁用'),
            quickAddHpic,
          ),
        ),
      ),
    );

    // 5. 管理员与安全说明
    root.appendChild(
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'card-head' }, el('span', { class: 'section-num' }, '05'), el('h2', {}, '管理员与安全说明')),
        el('div', { class: 'form-row top' }, el('label', {}, '管理员 user_openid'), adminTags.el),
        el('div', { class: 'hint' }, '服务密钥、API Key 与 ask.github.headers 均不在面板展示明文，保留磁盘原值；X-Sender-Key 可在 /ask 卡片中覆盖写入，其余请直接编辑服务器 config.json。'),
      ),
    );
  }

  async function load() {
    root.innerHTML = '<div class="card empty-state">正在读取 Assistant Bot 功能配置…</div>';
    try {
      const [cfg, st] = await Promise.all([
        apiFetch('/api/assistant/config'),
        apiFetch('/api/assistant/status').catch(() => ({ seenGroups: [] })),
      ]);
      latestCfg = cfg;
      seenGroups = st.seenGroups || [];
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
