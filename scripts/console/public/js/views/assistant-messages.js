import {
  apiFetch, copyText, el, fmtShortTime, renderOfflineBanner,
} from '../api.js';

export function mountAssistantMessages(root, ctx) {
  ctx.setWide(true);
  let seenGroups = [];
  let recentMessages = [];
  let gallery = [];
  let search = '';
  let es = null;

  const livePill = el('span', { class: 'pill' }, '连接实时流…');
  ctx.setHeader('活跃群与消息', '查看最近活跃的 group_openid、实时消息流与本地图库', [
    livePill,
    el('button', { class: 'btn', onClick: () => load() }, '刷新'),
  ]);

  const groupsBox = el('div', { class: 'chip-list' });
  const galleryBox = el('div', { class: 'chip-list' });
  const msgCountHint = el('span', { class: 'hint' }, '');
  const msgBody = el('tbody');

  function renderGroups() {
    groupsBox.innerHTML = '';
    if (!seenGroups.length) {
      groupsBox.appendChild(el('span', { class: 'hint' }, '暂无记录，在群里发任意消息后会自动出现'));
      return;
    }
    for (const g of seenGroups) {
      groupsBox.appendChild(
        el(
          'span',
          { class: 'chip' },
          el('span', {}, g.groupId),
          el('span', { class: 'hint' }, fmtShortTime(g.lastSeenAt)),
          el('button', { type: 'button', onClick: () => copyText(g.groupId, 'group_openid') }, '复制'),
        ),
      );
    }
  }

  function renderGallery() {
    galleryBox.innerHTML = '';
    if (!gallery.length) {
      galleryBox.appendChild(el('span', { class: 'hint' }, '暂无词条'));
      return;
    }
    for (const g of gallery) {
      galleryBox.appendChild(el('span', { class: 'chip' }, `${g.keyword} (${g.count})`));
    }
  }

  function renderMessages() {
    const q = search.toLowerCase();
    const list = q
      ? recentMessages.filter((m) => `${m.groupId || ''} ${m.userId || ''} ${m.userName || ''} ${m.content || ''}`.toLowerCase().includes(q))
      : recentMessages;
    msgCountHint.textContent = `共 ${recentMessages.length} 条${q ? `（筛选出 ${list.length} 条）` : ''}`;
    msgBody.innerHTML = '';
    if (!list.length) {
      msgBody.appendChild(el('tr', {}, el('td', { colSpan: 5, class: 'empty-state' }, recentMessages.length ? '没有匹配筛选条件的消息' : '暂无收到的消息')));
      return;
    }
    for (const m of list) {
      const isGroup = m.scene === 'group';
      const idVal = isGroup ? (m.groupId || '—') : (m.userId || '—');
      const badgeCls = isGroup ? (m.subType === 'at' ? 'accent' : 'info') : 'ok';
      const badgeLabel = isGroup ? (m.subType === 'at' ? '群聊 @bot' : '群聊') : '私聊';

      msgBody.appendChild(
        el(
          'tr',
          {},
          el('td', { style: { fontFamily: 'var(--mono)', whiteSpace: 'nowrap', color: 'var(--muted)' }, title: m.time || '' },
            (m.time || '').slice(11) || fmtShortTime(m.timestamp)),
          el('td', {}, el('span', { class: `pill ${badgeCls}` }, badgeLabel)),
          el(
            'td',
            { style: { fontFamily: 'var(--mono)', fontSize: '12px' } },
            el('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', wordBreak: 'break-all' } },
              el('span', {}, idVal),
              idVal !== '—' ? el('button', {
                type: 'button',
                class: 'btn sm ghost',
                style: { height: '22px', padding: '0 6px', fontSize: '11px', border: '1px solid var(--border)' },
                onClick: () => copyText(idVal, isGroup ? 'group_openid' : 'user_openid'),
              }, '复制') : null),
          ),
          el('td', { style: { fontFamily: 'var(--mono)', fontSize: '12px', color: 'var(--muted)', maxWidth: '180px', wordBreak: 'break-all' }, title: m.userId || '' },
            m.userName ? `${m.userName} (${(m.userId || '').slice(0, 8)}…)` : (m.userId || '—')),
          el('td', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', minWidth: '200px' } }, m.content || ''),
        ),
      );
    }
  }

  function renderLayout() {
    root.innerHTML = '';
    const searchInput = el('input', {
      class: 'input',
      style: { maxWidth: '300px' },
      placeholder: '按 group_openid / 发送者 / 内容筛选…',
      value: search,
      onInput: (e) => {
        search = e.target.value.trim();
        renderMessages();
      },
    });

    root.append(
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'card-head' }, el('span', { class: 'section-num' }, '01'), el('h2', {}, '最近活跃群聊（group_openid）'), el('span', { class: 'hint' }, '收到消息或进群事件后自动更新')),
        groupsBox,
      ),
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'card-head' }, el('span', { class: 'section-num' }, '02'), el('h2', {}, '最近收到的消息（实时）'), el('span', { class: 'sp' }), msgCountHint),
        el(
          'div',
          { class: 'toolbar' },
          searchInput,
          el('span', { class: 'sp' }),
          el('button', {
            type: 'button',
            class: 'btn sm',
            onClick: () => {
              recentMessages = [];
              renderMessages();
            },
          }, '清空视图'),
        ),
        el(
          'div',
          { class: 'table-wrap', style: { maxHeight: '460px', overflowY: 'auto' } },
          el(
            'table',
            { class: 'data-table' },
            el('thead', {}, el('tr', {},
              el('th', {}, '时间'),
              el('th', {}, '类型'),
              el('th', {}, 'group_openid / 会话 ID'),
              el('th', {}, '发送者'),
              el('th', {}, '消息内容'),
            )),
            msgBody,
          ),
        ),
      ),
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'card-head' }, el('span', { class: 'section-num' }, '03'), el('h2', {}, '本地图库词条'), el('span', { class: 'hint' }, 'data/picture 下的关键词目录')),
        galleryBox,
      ),
    );
    renderGroups();
    renderMessages();
    renderGallery();
  }

  function connectStream() {
    if (es) { es.close(); es = null; }
    es = new EventSource('/api/assistant/logs/stream?limit=0');
    es.onopen = () => {
      livePill.className = 'pill ok';
      livePill.textContent = '● 实时连接';
    };
    es.onerror = () => {
      livePill.className = 'pill warn';
      livePill.textContent = '● 连接中断';
    };
    es.addEventListener('incoming_message', (ev) => {
      try {
        const rec = JSON.parse(ev.data);
        if (!rec || recentMessages.some((m) => m.id === rec.id)) return;
        recentMessages.unshift(rec);
        if (recentMessages.length > 100) recentMessages.length = 100;
        if (rec.scene === 'group' && rec.groupId) {
          seenGroups = [{ groupId: rec.groupId, lastSeenAt: rec.timestamp || Date.now() }, ...seenGroups.filter((g) => g.groupId !== rec.groupId)];
          renderGroups();
        }
        renderMessages();
      } catch {
        /* ignore */
      }
    });
  }

  async function load() {
    root.innerHTML = '<div class="card empty-state">正在读取 Assistant Bot 群聊与消息…</div>';
    try {
      const st = await apiFetch('/api/assistant/status');
      seenGroups = st.seenGroups || [];
      recentMessages = st.recentMessages || [];
      gallery = st.gallery || [];
      renderLayout();
      connectStream();
    } catch (e) {
      livePill.className = 'pill err';
      livePill.textContent = '● 离线';
      root.innerHTML = '';
      root.appendChild(e.offline
        ? renderOfflineBanner('Assistant Bot', e.message)
        : el('div', { class: 'card empty-state' }, `加载失败：${e.message}`));
    }
  }

  load();
  return () => {
    ctx.setWide(false);
    if (es) { es.close(); es = null; }
  };
}
