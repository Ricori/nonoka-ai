import { apiFetch, el, toast } from '../api.js';

const PAGE_SIZE = 200;
const BASE_MAX_LINES = 2000;
const FILTER_DEBOUNCE_MS = 150;

function isGroupMessageEntry(entry) {
  return Boolean(entry && entry.tag === 'Recv' && typeof entry.text === 'string' && entry.text.startsWith('群消息'));
}

function appendHighlighted(parent, text, keyword) {
  if (!keyword) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  const lower = text.toLowerCase();
  const q = keyword.toLowerCase();
  let start = 0;
  while (start < text.length) {
    const idx = lower.indexOf(q, start);
    if (idx < 0) {
      parent.appendChild(document.createTextNode(text.slice(start)));
      break;
    }
    if (idx > start) parent.appendChild(document.createTextNode(text.slice(start, idx)));
    parent.appendChild(el('mark', { class: 'log-mark' }, text.slice(idx, idx + q.length)));
    start = idx + q.length;
  }
}

export function mountLogs(root, ctx, query) {
  ctx.setWide(true);

  let currentBot = query.get('bot') || 'nonoka-ai';
  if (!['nonoka-ai', 'nonoka-assistant-bot', 'all'].includes(currentBot)) currentBot = 'nonoka-ai';
  let asstMode = currentBot === 'nonoka-assistant-bot' ? 'structured' : 'file'; // 'structured' | 'file'
  let autoScroll = true;
  let filterText = '';
  let filterLower = '';
  let errorsOnly = false;
  let archiveVal = '';
  let structLevel = 'all';
  let showGroupMessages = false;
  let es = null;

  let rawLines = [];
  let structEntries = [];
  let structIds = new Set();
  let nextCursor = null;
  let hasMore = false;
  let loadingOlder = false;
  let maxBufferLines = BASE_MAX_LINES;
  let streamToken = 0;

  // 实时消息批处理队列，合并到单次 rAF 插入 DOM 避免高频 reflow
  let pendingRaw = [];
  let pendingStruct = [];
  let flushRaf = 0;
  let filterTimer = null;

  const statusPill = el('span', { class: 'pill warn' }, '● 连接中…');
  ctx.setHeader('统一日志', '从最新日志开始按页读取，支持历史归档回看与 Assistant 结构化流', [statusPill]);

  const topBar = el('div', { class: 'log-load-more' });
  const linesBox = el('div', { class: 'log-lines' });
  const term = el('div', { class: 'terminal' }, topBar, linesBox);
  const archiveSelect = el('select', { class: 'select', style: { maxWidth: '280px' } }, el('option', { value: '' }, '实时日志流'));
  const modeWrap = el('div', { class: 'seg-tabs' });
  const botTabs = el('div', { class: 'seg-tabs' });
  const structToolbar = el('div', { class: 'toolbar', style: { marginTop: '-4px' } });
  const autoBtn = el('button', { type: 'button', class: 'btn sm primary' }, '自动滚动: 开');
  const errOnlyBtn = el('button', { type: 'button', class: 'btn sm' }, '仅看错误');

  function isStructMode() {
    return currentBot === 'nonoka-assistant-bot' && asstMode === 'structured';
  }

  function setAutoScroll(next) {
    autoScroll = Boolean(next);
    autoBtn.textContent = `自动滚动: ${autoScroll ? '开' : '关'}`;
    autoBtn.className = `btn sm ${autoScroll ? 'primary' : ''}`;
  }

  function scrollBottom() {
    if (autoScroll) term.scrollTop = term.scrollHeight;
  }

  function cancelPendingFlush() {
    if (flushRaf) {
      cancelAnimationFrame(flushRaf);
      flushRaf = 0;
    }
    pendingRaw = [];
    pendingStruct = [];
  }

  function closeStream() {
    cancelPendingFlush();
    if (es) {
      es.close();
      es = null;
    }
  }

  function renderTopBar() {
    topBar.innerHTML = '';
    const total = isStructMode() ? structEntries.length : rawLines.length;
    const shown = linesBox.childElementCount;
    const suffix = total > 0 && shown !== total ? `，当前筛选显示 ${shown} 条` : '';
    if (loadingOlder) {
      topBar.appendChild(el('span', { class: 'log-load-meta' }, '正在加载更早日志…'));
      return;
    }
    if (hasMore) {
      topBar.append(
        el('button', {
          type: 'button',
          class: 'btn sm',
          onClick: () => { void loadOlder(); },
        }, `加载更早 ${PAGE_SIZE} 条`),
        el('span', { class: 'log-load-meta' }, `已加载最新 ${total} 条${suffix}`),
      );
      return;
    }
    topBar.appendChild(
      el('span', { class: 'log-load-meta' }, total > 0 ? `已到达最早日志（共 ${total} 条${suffix}）` : '暂无日志'),
    );
  }

  function renderBotTabs() {
    botTabs.innerHTML = '';
    const defs = [
      { id: 'nonoka-ai', label: 'Nonoka AI' },
      { id: 'nonoka-assistant-bot', label: 'Assistant Bot' },
      { id: 'all', label: '全部合并' },
    ];
    for (const d of defs) {
      botTabs.appendChild(el('button', {
        type: 'button',
        class: currentBot === d.id ? 'active' : '',
        onClick: () => {
          if (currentBot === d.id) return;
          currentBot = d.id;
          archiveVal = '';
          archiveSelect.value = '';
          asstMode = currentBot === 'nonoka-assistant-bot' ? 'structured' : 'file';
          syncControls();
          reconnect();
        },
      }, d.label));
    }
  }

  function renderModeTabs() {
    modeWrap.innerHTML = '';
    const showMode = currentBot === 'nonoka-assistant-bot';
    modeWrap.hidden = !showMode;
    if (!showMode) return;
    const modes = [
      { id: 'structured', label: '进程结构化流' },
      { id: 'file', label: 'PM2 文件 / 归档' },
    ];
    for (const m of modes) {
      modeWrap.appendChild(el('button', {
        type: 'button',
        class: asstMode === m.id ? 'active' : '',
        onClick: () => {
          if (asstMode === m.id) return;
          asstMode = m.id;
          archiveVal = '';
          archiveSelect.value = '';
          syncControls();
          reconnect();
        },
      }, m.label));
    }
  }

  function renderStructToolbar() {
    structToolbar.innerHTML = '';
    const visible = isStructMode();
    structToolbar.hidden = !visible;
    if (!visible) return;

    const lvlSeg = el('div', { class: 'seg-tabs' });
    for (const lvl of ['all', 'info', 'warn', 'error', 'debug']) {
      lvlSeg.appendChild(el('button', {
        type: 'button',
        class: structLevel === lvl ? 'active' : '',
        onClick: () => {
          structLevel = lvl;
          renderStructToolbar();
          rerender();
        },
      }, lvl === 'all' ? '全部级别' : lvl.toUpperCase()));
    }

    const groupToggleInput = el('input', {
      type: 'checkbox',
      checked: showGroupMessages,
      onChange: (e) => {
        showGroupMessages = Boolean(e.target.checked);
        reconnect();
      },
    });
    const groupToggle = el(
      'label',
      { class: 'log-toggle' },
      el('span', { class: 'switch' }, groupToggleInput, el('span', { class: 'slider' })),
      el('span', {}, '显示群消息'),
    );

    structToolbar.append(lvlSeg, groupToggle);
  }

  function syncControls() {
    renderBotTabs();
    renderModeTabs();
    renderStructToolbar();
    const isStruct = isStructMode();
    archiveSelect.hidden = isStruct;
    errOnlyBtn.hidden = isStruct;
  }

  function makeRawLine(text, isLive) {
    const isErr = (isLive ? /\[error\.log\]|❌|\berror\b|\bfail\b|exception/i : /\berror\b|\bfail\b|exception/i).test(text);
    const isWarn = !isErr && /\bwarn\b|⚠️/i.test(text);
    const isUpd = isLive && !isErr && /\[update\]/.test(text);
    const div = el('div', { class: `log-line${isErr ? ' is-err' : isUpd ? ' is-upd' : isWarn ? ' is-warn' : ''}` });

    const m = isLive && currentBot === 'all' ? text.match(/^(\[[^\]]+\])(.*)$/) : null;
    if (m) {
      div.appendChild(el('span', { class: m[1] === '[nonoka-ai]' ? 'bot-ai' : 'bot-asst' }, m[1]));
      appendHighlighted(div, m[2], filterText);
    } else {
      appendHighlighted(div, text, filterText);
    }
    return div;
  }

  function matchesRaw(text, isLive) {
    if (errorsOnly) {
      const isErr = (isLive ? /\[error\.log\]|❌|\berror\b|\bfail\b|exception/i : /\berror\b|\bfail\b|exception/i).test(text);
      if (!isErr) return false;
    }
    if (filterLower && !text.toLowerCase().includes(filterLower)) return false;
    return true;
  }

  function tagCls(tag) {
    if (tag === 'Recv') return ' recv';
    if (tag === 'Send') return ' send';
    if (tag === 'Push') return ' push';
    if (/Task$|Bilibili|Twitter|YouTube/.test(tag)) return ' task';
    return '';
  }

  function matchesStruct(entry) {
    if (!showGroupMessages && isGroupMessageEntry(entry)) return false;
    if (structLevel !== 'all' && entry.level !== structLevel) return false;
    if (filterLower && !`${entry.tag || ''} ${entry.text || ''}`.toLowerCase().includes(filterLower)) return false;
    return true;
  }

  function makeStructLine(entry) {
    const textSpan = el('span', {});
    appendHighlighted(textSpan, entry.text || '', filterText);
    return el(
      'div',
      { class: `struct-line${entry.level === 'error' ? ' is-err' : ''}` },
      el('span', { class: 'struct-time' }, entry.time || ''),
      el('span', { class: `struct-lvl ${entry.level || 'info'}` }, entry.level || 'info'),
      el('span', { class: `struct-tag${tagCls(entry.tag || '')}` }, `[${entry.tag || ''}]`),
      textSpan,
    );
  }

  function rerender(keepScroll = false) {
    const prevTop = term.scrollTop;
    linesBox.innerHTML = '';
    const frag = document.createDocumentFragment();
    if (isStructMode()) {
      for (const e of structEntries) {
        if (matchesStruct(e)) frag.appendChild(makeStructLine(e));
      }
    } else {
      const isLive = !archiveVal;
      for (const line of rawLines) {
        if (matchesRaw(line, isLive)) frag.appendChild(makeRawLine(line, isLive));
      }
    }
    linesBox.appendChild(frag);
    renderTopBar();
    if (keepScroll) {
      term.scrollTop = prevTop;
    } else {
      scrollBottom();
    }
  }

  function flushLiveQueue() {
    flushRaf = 0;
    if (isStructMode()) {
      if (pendingStruct.length === 0) return;
      const batch = pendingStruct;
      pendingStruct = [];
      const frag = document.createDocumentFragment();
      let appended = 0;
      for (const entry of batch) {
        if (entry?.id != null && structIds.has(entry.id)) continue;
        if (entry?.id != null) structIds.add(entry.id);
        structEntries.push(entry);
        if (matchesStruct(entry)) {
          frag.appendChild(makeStructLine(entry));
          appended += 1;
        }
      }
      while (structEntries.length > maxBufferLines) {
        const removed = structEntries.shift();
        if (removed?.id != null) structIds.delete(removed.id);
      }
      if (appended > 0) {
        linesBox.appendChild(frag);
        while (linesBox.childElementCount > maxBufferLines) linesBox.removeChild(linesBox.firstChild);
        scrollBottom();
      }
      renderTopBar();
      return;
    }

    if (pendingRaw.length === 0) return;
    const batch = pendingRaw;
    pendingRaw = [];
    const frag = document.createDocumentFragment();
    let appended = 0;
    for (const line of batch) {
      rawLines.push(line);
      if (matchesRaw(line, true)) {
        frag.appendChild(makeRawLine(line, true));
        appended += 1;
      }
    }
    while (rawLines.length > maxBufferLines) rawLines.shift();
    if (appended > 0) {
      linesBox.appendChild(frag);
      while (linesBox.childElementCount > maxBufferLines) linesBox.removeChild(linesBox.firstChild);
      scrollBottom();
    }
    renderTopBar();
  }

  function scheduleLiveFlush() {
    if (!flushRaf) flushRaf = requestAnimationFrame(flushLiveQueue);
  }

  async function loadOlder() {
    if (loadingOlder || !hasMore) return;
    const token = streamToken;
    loadingOlder = true;
    renderTopBar();

    try {
      let addedNodes = null;
      if (isStructMode()) {
        const earliestId = structEntries[0]?.id;
        if (earliestId == null) {
          hasMore = false;
          return;
        }
        const page = await apiFetch(
          `/api/assistant/logs?paged=1&limit=${PAGE_SIZE}&group=${showGroupMessages ? '1' : '0'}&beforeId=${earliestId}`,
        );
        if (token !== streamToken) return;
        const incoming = Array.isArray(page?.entries) ? page.entries : [];
        const unique = incoming.filter((e) => e && (e.id == null || !structIds.has(e.id)));
        for (const e of unique) {
          if (e.id != null) structIds.add(e.id);
        }
        structEntries = unique.concat(structEntries);
        hasMore = Boolean(page?.hasMore);
        maxBufferLines = Math.max(maxBufferLines, structEntries.length + PAGE_SIZE);
        addedNodes = document.createDocumentFragment();
        for (const e of unique) {
          if (matchesStruct(e)) addedNodes.appendChild(makeStructLine(e));
        }
      } else if (archiveVal) {
        const slash = archiveVal.indexOf('/');
        const botId = slash >= 0 ? archiveVal.slice(0, slash) : currentBot;
        const file = slash >= 0 ? archiveVal.slice(slash + 1) : archiveVal;
        const qs = new URLSearchParams({
          bot: botId,
          file,
          limit: String(PAGE_SIZE),
          ...(nextCursor ? { cursor: nextCursor } : {}),
        });
        const page = await apiFetch(`/api/logs/archive?${qs.toString()}`);
        if (token !== streamToken) return;
        const incoming = Array.isArray(page?.lines) ? page.lines : [];
        rawLines = incoming.concat(rawLines);
        nextCursor = page?.cursor || null;
        hasMore = Boolean(page?.hasMore);
        maxBufferLines = Math.max(maxBufferLines, rawLines.length + PAGE_SIZE);
        addedNodes = document.createDocumentFragment();
        for (const line of incoming) {
          if (matchesRaw(line, false)) addedNodes.appendChild(makeRawLine(line, false));
        }
      } else {
        const qs = new URLSearchParams({
          bot: currentBot,
          limit: String(PAGE_SIZE),
          ...(nextCursor ? { cursor: nextCursor } : {}),
        });
        const page = await apiFetch(`/api/logs/tail?${qs.toString()}`);
        if (token !== streamToken) return;
        const incoming = Array.isArray(page?.lines) ? page.lines : [];
        rawLines = incoming.concat(rawLines);
        nextCursor = page?.cursor || null;
        hasMore = Boolean(page?.hasMore);
        maxBufferLines = Math.max(maxBufferLines, rawLines.length + PAGE_SIZE);
        addedNodes = document.createDocumentFragment();
        for (const line of incoming) {
          if (matchesRaw(line, true)) addedNodes.appendChild(makeRawLine(line, true));
        }
      }

      if (addedNodes && addedNodes.childNodes.length > 0) {
        // 向上翻看历史时暂停自动滚底，并锚定当前阅读位置
        if (autoScroll) setAutoScroll(false);
        const prevHeight = term.scrollHeight;
        const prevTop = term.scrollTop;
        linesBox.insertBefore(addedNodes, linesBox.firstChild);
        term.scrollTop = prevTop + (term.scrollHeight - prevHeight);
      }
    } catch (e) {
      if (token === streamToken) toast(`加载更早日志失败: ${e.message}`, false);
    } finally {
      if (token === streamToken) {
        loadingOlder = false;
        renderTopBar();
      }
    }
  }

  async function loadArchives() {
    const reqBot = currentBot;
    try {
      const list = await apiFetch(`/archives?bot=${encodeURIComponent(reqBot)}`);
      if (reqBot !== currentBot) return;
      archiveSelect.innerHTML = '<option value="">实时日志流</option>';
      for (const a of list) {
        const opt = el('option', { value: `${a.bot}/${a.name}` }, `${reqBot === 'all' ? `[${a.botLabel}] ` : ''}[${a.tag}] ${a.name}`);
        archiveSelect.appendChild(opt);
      }
      archiveSelect.value = archiveVal;
    } catch {
      /* 忽略归档加载失败 */
    }
  }

  function resetState() {
    rawLines = [];
    structEntries = [];
    structIds = new Set();
    nextCursor = null;
    hasMore = false;
    loadingOlder = false;
    maxBufferLines = BASE_MAX_LINES;
    linesBox.innerHTML = '';
    renderTopBar();
  }

  function reconnect() {
    streamToken += 1;
    const token = streamToken;
    closeStream();
    resetState();
    setAutoScroll(true);

    if (isStructMode()) {
      statusPill.className = 'pill warn';
      statusPill.textContent = '● 连接结构化流…';
      const url = `/api/assistant/logs/stream?format=batch&limit=${PAGE_SIZE}&group=${showGroupMessages ? '1' : '0'}`;
      es = new EventSource(url);
      es.onopen = () => {
        if (token !== streamToken) return;
        statusPill.className = 'pill ok';
        statusPill.textContent = '● 结构化流已连接';
      };
      es.onerror = () => {
        if (token !== streamToken) return;
        statusPill.className = 'pill err';
        statusPill.textContent = '● Assistant 离线或断开';
      };
      es.addEventListener('init', (ev) => {
        if (token !== streamToken) return;
        try {
          const page = JSON.parse(ev.data);
          const entries = Array.isArray(page?.entries) ? page.entries : [];
          cancelPendingFlush();
          structEntries = entries;
          structIds = new Set(entries.map((e) => e?.id).filter((id) => id != null));
          hasMore = Boolean(page?.hasMore);
          rerender();
        } catch {
          /* ignore */
        }
      });
      es.onmessage = (ev) => {
        if (token !== streamToken) return;
        try {
          const entry = JSON.parse(ev.data);
          pendingStruct.push(entry);
          scheduleLiveFlush();
        } catch {
          /* ignore */
        }
      };
      return;
    }

    loadArchives();
    statusPill.className = 'pill warn';
    statusPill.textContent = '● 连接实时流…';
    const targetBot = currentBot;
    es = new EventSource(`/stream?bot=${encodeURIComponent(targetBot)}&limit=${PAGE_SIZE}&format=batch`);
    es.onopen = () => {
      if (token !== streamToken) return;
      statusPill.className = 'pill ok';
      statusPill.textContent = '● 实时连接';
    };
    es.onerror = () => {
      if (token !== streamToken) return;
      statusPill.className = 'pill err';
      statusPill.textContent = '● 断开，重连中…';
    };
    es.addEventListener('init', (ev) => {
      if (token !== streamToken) return;
      try {
        const page = JSON.parse(ev.data);
        cancelPendingFlush();
        rawLines = Array.isArray(page?.lines) ? page.lines : [];
        nextCursor = page?.cursor || null;
        hasMore = Boolean(page?.hasMore);
        rerender();
      } catch {
        /* ignore */
      }
    });
    es.onmessage = (ev) => {
      if (token !== streamToken) return;
      const line = ev.data.replace(/\\n/g, '\n');
      pendingRaw.push(line);
      scheduleLiveFlush();
    };
  }

  archiveSelect.addEventListener('change', async () => {
    archiveVal = archiveSelect.value;
    if (!archiveVal) {
      reconnect();
      return;
    }
    streamToken += 1;
    const token = streamToken;
    closeStream();
    resetState();
    setAutoScroll(true);

    statusPill.className = 'pill info';
    statusPill.textContent = '● 历史归档（只读）';
    const slash = archiveVal.indexOf('/');
    const botId = slash >= 0 ? archiveVal.slice(0, slash) : currentBot;
    const file = slash >= 0 ? archiveVal.slice(slash + 1) : archiveVal;
    try {
      const qs = new URLSearchParams({ bot: botId, file, limit: String(PAGE_SIZE) });
      const page = await apiFetch(`/api/logs/archive?${qs.toString()}`);
      if (token !== streamToken) return;
      rawLines = Array.isArray(page?.lines) ? page.lines : [];
      nextCursor = page?.cursor || null;
      hasMore = Boolean(page?.hasMore);
      rerender();
    } catch (e) {
      if (token === streamToken) toast(`归档加载失败: ${e.message}`, false);
    }
  });

  autoBtn.addEventListener('click', () => {
    setAutoScroll(!autoScroll);
    if (autoScroll) scrollBottom();
  });

  errOnlyBtn.addEventListener('click', () => {
    errorsOnly = !errorsOnly;
    errOnlyBtn.className = `btn sm ${errorsOnly ? 'danger' : ''}`;
    rerender();
  });

  const filterInput = el('input', {
    class: 'input mono',
    style: { width: '230px', height: '30px', padding: '4px 10px' },
    placeholder: '过滤并高亮关键字…',
    onInput: (e) => {
      const next = e.target.value.trim();
      if (filterTimer) clearTimeout(filterTimer);
      filterTimer = setTimeout(() => {
        filterTimer = null;
        filterText = next;
        filterLower = next.toLowerCase();
        rerender();
      }, FILTER_DEBOUNCE_MS);
    },
  });

  root.innerHTML = '';
  root.appendChild(
    el(
      'div',
      { class: 'card', style: { padding: '16px 18px', marginBottom: 0 } },
      el(
        'div',
        { class: 'toolbar' },
        botTabs,
        modeWrap,
        archiveSelect,
        el('span', { class: 'sp' }),
        filterInput,
        errOnlyBtn,
        autoBtn,
        el('button', { type: 'button', class: 'btn sm', onClick: () => { term.scrollTop = term.scrollHeight; } }, '跳到底部'),
        el('button', {
          type: 'button',
          class: 'btn sm',
          onClick: () => {
            rawLines = [];
            structEntries = [];
            structIds = new Set();
            linesBox.innerHTML = '';
            renderTopBar();
          },
        }, '清屏'),
      ),
      structToolbar,
      term,
    ),
  );

  syncControls();
  reconnect();

  return () => {
    ctx.setWide(false);
    if (filterTimer) clearTimeout(filterTimer);
    closeStream();
  };
}
