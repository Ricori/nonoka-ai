import { apiFetch, el, toast } from '../api.js';

const MSG_TAGS = new Set([
  'Recv', 'Send', 'Audit', 'GroupFlow', 'PrivateFlow', 'Notice',
  'Command', 'Ask', 'HPic', 'ImageSearch', 'SearchImg', 'WhatAnime',
  'LocalPic', 'Repeater', 'Welcome', 'Translate', 'TTS', 'Inspect',
]);
const PUSH_TAGS = new Set([
  'Push', 'Audit', 'Scheduler', 'Material',
  'BiliTask', 'TwitterTask', 'YtLiveTask',
  'Bilibili', 'Twitter', 'YouTube',
]);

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
  let asstMode = 'file'; // 'file' | 'structured'
  let autoScroll = true;
  let filterText = '';
  let errorsOnly = false;
  let archiveVal = '';
  let structLevel = 'all';
  let structScope = 'all';
  let es = null;

  let rawLines = [];
  let structEntries = [];
  const MAX_LINES = 3000;

  const statusPill = el('span', { class: 'pill warn' }, '● 连接中…');
  ctx.setHeader('统一日志', '实时 tail、历史归档回看与 Assistant 结构化日志流', [statusPill]);

  const term = el('div', { class: 'terminal' });
  const archiveSelect = el('select', { class: 'select', style: { maxWidth: '280px' } }, el('option', { value: '' }, '实时日志流'));
  const modeWrap = el('div', { class: 'seg-tabs' });
  const botTabs = el('div', { class: 'seg-tabs' });
  const structToolbar = el('div', { class: 'toolbar', style: { marginTop: '-4px' } });
  const autoBtn = el('button', { type: 'button', class: 'btn sm primary' }, '自动滚动: 开');
  const errOnlyBtn = el('button', { type: 'button', class: 'btn sm' }, '仅看错误');

  function scrollBottom() {
    if (autoScroll) term.scrollTop = term.scrollHeight;
  }

  function closeStream() {
    if (es) {
      es.close();
      es = null;
    }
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
          if (currentBot !== 'nonoka-assistant-bot') asstMode = 'file';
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
    for (const m of [{ id: 'file', label: 'PM2 文件 / 归档' }, { id: 'structured', label: '进程结构化流' }]) {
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
    const visible = currentBot === 'nonoka-assistant-bot' && asstMode === 'structured';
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

    const scopeSeg = el('div', { class: 'seg-tabs' });
    for (const sc of [{ id: 'all', label: '全部模块' }, { id: 'msg', label: '仅消息互动' }, { id: 'push', label: '仅推送任务' }]) {
      scopeSeg.appendChild(el('button', {
        type: 'button',
        class: structScope === sc.id ? 'active' : '',
        onClick: () => {
          structScope = sc.id;
          renderStructToolbar();
          rerender();
        },
      }, sc.label));
    }

    structToolbar.append(lvlSeg, scopeSeg);
  }

  function syncControls() {
    renderBotTabs();
    renderModeTabs();
    renderStructToolbar();
    const isStruct = currentBot === 'nonoka-assistant-bot' && asstMode === 'structured';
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
    if (filterText && !text.toLowerCase().includes(filterText.toLowerCase())) return false;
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
    if (structLevel !== 'all' && entry.level !== structLevel) return false;
    if (structScope === 'msg' && !MSG_TAGS.has(entry.tag)) return false;
    if (structScope === 'push' && !PUSH_TAGS.has(entry.tag)) return false;
    if (filterText && !`${entry.tag} ${entry.text}`.toLowerCase().includes(filterText.toLowerCase())) return false;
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

  function rerender() {
    term.innerHTML = '';
    const frag = document.createDocumentFragment();
    if (currentBot === 'nonoka-assistant-bot' && asstMode === 'structured') {
      for (const e of structEntries) {
        if (matchesStruct(e)) frag.appendChild(makeStructLine(e));
      }
    } else {
      const isLive = !archiveVal;
      for (const line of rawLines) {
        if (matchesRaw(line, isLive)) frag.appendChild(makeRawLine(line, isLive));
      }
    }
    term.appendChild(frag);
    scrollBottom();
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

  function reconnect() {
    closeStream();
    rawLines = [];
    structEntries = [];
    term.innerHTML = '';

    if (currentBot === 'nonoka-assistant-bot' && asstMode === 'structured') {
      statusPill.className = 'pill warn';
      statusPill.textContent = '● 连接结构化流…';
      es = new EventSource('/api/assistant/logs/stream');
      es.onopen = () => {
        statusPill.className = 'pill ok';
        statusPill.textContent = '● 结构化流已连接';
      };
      es.onerror = () => {
        statusPill.className = 'pill err';
        statusPill.textContent = '● Assistant 离线或断开';
      };
      es.onmessage = (ev) => {
        try {
          const entry = JSON.parse(ev.data);
          structEntries.push(entry);
          if (structEntries.length > 1000) structEntries.shift();
          if (matchesStruct(entry)) {
            term.appendChild(makeStructLine(entry));
            while (term.childElementCount > 1000) term.removeChild(term.firstChild);
            scrollBottom();
          }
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
    es = new EventSource(`/stream?bot=${encodeURIComponent(targetBot)}`);
    es.onopen = () => {
      if (targetBot !== currentBot) return;
      statusPill.className = 'pill ok';
      statusPill.textContent = '● 实时连接';
    };
    es.onerror = () => {
      if (targetBot !== currentBot) return;
      statusPill.className = 'pill err';
      statusPill.textContent = '● 断开，重连中…';
    };
    es.onmessage = (ev) => {
      if (targetBot !== currentBot) return;
      const line = ev.data.replace(/\\n/g, '\n');
      rawLines.push(line);
      if (rawLines.length > MAX_LINES) rawLines.shift();
      if (matchesRaw(line, true)) {
        term.appendChild(makeRawLine(line, true));
        while (term.childElementCount > MAX_LINES) term.removeChild(term.firstChild);
        scrollBottom();
      }
    };
  }

  archiveSelect.addEventListener('change', async () => {
    archiveVal = archiveSelect.value;
    if (!archiveVal) {
      reconnect();
      return;
    }
    closeStream();
    statusPill.className = 'pill info';
    statusPill.textContent = '● 历史归档（只读）';
    const slash = archiveVal.indexOf('/');
    const botId = slash >= 0 ? archiveVal.slice(0, slash) : currentBot;
    const file = slash >= 0 ? archiveVal.slice(slash + 1) : archiveVal;
    try {
      const text = await apiFetch(`/archive?bot=${encodeURIComponent(botId)}&file=${encodeURIComponent(file)}`);
      rawLines = String(text).split(/\r?\n/).filter(Boolean);
      rerender();
    } catch (e) {
      toast(`归档加载失败: ${e.message}`, false);
    }
  });

  autoBtn.addEventListener('click', () => {
    autoScroll = !autoScroll;
    autoBtn.textContent = `自动滚动: ${autoScroll ? '开' : '关'}`;
    autoBtn.className = `btn sm ${autoScroll ? 'primary' : ''}`;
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
      filterText = e.target.value.trim();
      rerender();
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
            term.innerHTML = '';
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
    closeStream();
  };
}
