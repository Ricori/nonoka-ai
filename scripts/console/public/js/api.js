/**
 * 前端公共工具：请求封装、Toast、弹窗确认、TagInput 组件、离线提示与格式化。
 */

export async function apiFetch(pathname, opts = {}) {
  const res = await fetch(pathname, {
    credentials: 'same-origin',
    ...opts,
  });
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('console:unauthorized'));
    throw new Error('登录已失效，请重新登录');
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json')
    ? await res.json().catch(() => ({}))
    : await res.text().catch(() => '');
  if (!res.ok) {
    const err = new Error((typeof data === 'object' && data?.error) || `HTTP ${res.status}`);
    err.status = res.status;
    err.offline = typeof data === 'object' && !!data?.offline;
    err.payload = data;
    throw err;
  }
  return data;
}

export function apiPost(pathname, payload) {
  return apiFetch(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
}

export function toast(msg, ok = true) {
  const stack = document.getElementById('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${ok ? 'ok' : 'err'}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'opacity 0.16s, transform 0.16s';
    setTimeout(() => el.remove(), 180);
  }, 2600);
}

export function confirmDialog({ title = '确认操作', body = '', confirmText = '确认', danger = false }) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById('modalBackdrop');
    const titleEl = document.getElementById('modalTitle');
    const bodyEl = document.getElementById('modalBody');
    const cancelBtn = document.getElementById('modalCancel');
    const okBtn = document.getElementById('modalConfirm');

    titleEl.textContent = title;
    bodyEl.textContent = body;
    okBtn.textContent = confirmText;
    okBtn.className = `btn ${danger ? 'danger' : 'primary'}`;
    backdrop.hidden = false;

    const cleanup = (result) => {
      backdrop.hidden = true;
      cancelBtn.onclick = null;
      okBtn.onclick = null;
      backdrop.onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(result);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') cleanup(false);
    };

    cancelBtn.onclick = () => cleanup(false);
    okBtn.onclick = () => cleanup(true);
    backdrop.onclick = (e) => {
      if (e.target === backdrop) cleanup(false);
    };
    document.addEventListener('keydown', onKey);
    okBtn.focus();
  });
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset' && typeof v === 'object') Object.assign(node.dataset, v);
    else if (k in node && k !== 'list' && k !== 'type') node[k] = v;
    else node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return node;
}

export function renderOfflineBanner(label, detail) {
  return el(
    'div',
    { class: 'offline-banner' },
    el(
      'div',
      {},
      el('strong', {}, `${label} 当前离线或无法连接`),
      detail ? el('div', { class: 'hint', style: { color: 'inherit', opacity: 0.85 } }, detail) : null,
    ),
    el(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      el('a', { class: 'btn sm', href: '#/logs' }, '查看日志'),
      el('a', { class: 'btn sm primary', href: '#/ops' }, '前往进程运维'),
    ),
  );
}

/** 支持回车/粘贴批量添加与点击删除的标签输入组件 */
export function createTagInput({ values = [], placeholder = '输入后按回车添加…', numericOnly = false, onChange = null }) {
  let items = [...new Set(values.map(String).filter(Boolean))];
  const box = el('div', { class: 'tag-input-box' });
  const input = el('input', {
    class: 'tag-input-field',
    type: 'text',
    placeholder,
  });

  const emit = () => {
    if (onChange) onChange(getValues());
  };

  const render = () => {
    box.innerHTML = '';
    for (const val of items) {
      const chip = el(
        'span',
        { class: 'tag-chip' },
        val,
        el('button', {
          type: 'button',
          title: '移除',
          onClick: () => {
            items = items.filter((v) => v !== val);
            render();
            emit();
          },
        }, '×'),
      );
      box.appendChild(chip);
    }
    box.appendChild(input);
  };

  const addRaw = (raw) => {
    const parts = String(raw || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    let added = false;
    for (const part of parts) {
      if (numericOnly) {
        const n = Number(part);
        if (!Number.isInteger(n) || n <= 0) continue;
        const s = String(n);
        if (!items.includes(s)) {
          items.push(s);
          added = true;
        }
      } else if (!items.includes(part)) {
        items.push(part);
        added = true;
      }
    }
    if (added) {
      render();
      emit();
    }
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
      e.preventDefault();
      if (input.value.trim()) {
        addRaw(input.value);
        input.value = '';
      }
    } else if (e.key === 'Backspace' && !input.value && items.length) {
      items.pop();
      render();
      emit();
    }
  });

  input.addEventListener('blur', () => {
    if (input.value.trim()) {
      addRaw(input.value);
      input.value = '';
    }
  });

  input.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text') || '';
    if (/[,，\s]/.test(text)) {
      e.preventDefault();
      addRaw(text);
    }
  });

  box.addEventListener('click', () => input.focus());
  render();

  const getValues = () => (numericOnly ? items.map(Number) : [...items]);
  const setValues = (next) => {
    items = [...new Set((next || []).map(String).filter(Boolean))];
    render();
  };

  return {
    el: box,
    getValues,
    setValues,
    add: addRaw,
  };
}

export function fmtDate(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function fmtDateTime(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

export function fmtShortTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtDateKey(key) {
  if (!key) return '无';
  const s = String(key);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

export function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

export function fmtUptime(ms) {
  if (!ms || ms <= 0) return '—';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

export async function copyText(text, label = '文本') {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(`已复制 ${label}`);
  } catch {
    toast('复制失败，请手动选择', false);
  }
}
