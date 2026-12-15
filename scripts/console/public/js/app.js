import { apiFetch, apiPost, toast } from './api.js';
import { mountOverview } from './views/overview.js';
import { mountAiConfig } from './views/ai-config.js';
import { mountAiGroups } from './views/ai-groups.js';
import { mountAiMemory } from './views/ai-memory.js';
import { mountAiReminders } from './views/ai-reminders.js';
import { mountAssistantPush } from './views/assistant-push.js';
import { mountAssistantFeatures } from './views/assistant-features.js';
import { mountAssistantMessages } from './views/assistant-messages.js';
import { mountLogs } from './views/logs.js';
import { mountOps } from './views/ops.js';

const ROUTES = {
  overview: mountOverview,
  'ai-config': mountAiConfig,
  'ai-groups': mountAiGroups,
  'ai-memory': mountAiMemory,
  'ai-reminders': mountAiReminders,
  'assistant-push': mountAssistantPush,
  'assistant-features': mountAssistantFeatures,
  'assistant-messages': mountAssistantMessages,
  logs: mountLogs,
  ops: mountOps,
};

const loginScreen = document.getElementById('loginScreen');
const appShell = document.getElementById('appShell');
const loginForm = document.getElementById('loginForm');
const loginToken = document.getElementById('loginToken');
const loginError = document.getElementById('loginError');
const loginSubmit = document.getElementById('loginSubmit');
const logoutBtn = document.getElementById('logoutBtn');
const themeBtn = document.getElementById('themeBtn');
const sidebar = document.getElementById('sidebar');
const sidebarBackdrop = document.getElementById('sidebarBackdrop');
const menuToggle = document.getElementById('menuToggle');
const viewRoot = document.getElementById('viewRoot');
const pageTitle = document.getElementById('pageTitle');
const pageSub = document.getElementById('pageSub');
const topbarActions = document.getElementById('topbarActions');
const dotAi = document.getElementById('dotAi');
const dotAssistant = document.getElementById('dotAssistant');

let unmountCurrent = null;
let indicatorTimer = null;
let authRequired = true;

// ---- 主题管理 ----
function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('nonoka_console_theme', theme);
  themeBtn.textContent = theme === 'dark' ? '浅色模式' : '深色模式';
}

applyTheme(currentTheme());
themeBtn.addEventListener('click', () => {
  applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
});

// ---- 移动端侧栏 ----
function setMobileMenu(open) {
  sidebar.classList.toggle('open', open);
  sidebarBackdrop.classList.toggle('open', open);
}
menuToggle.addEventListener('click', () => setMobileMenu(!sidebar.classList.contains('open')));
sidebarBackdrop.addEventListener('click', () => setMobileMenu(false));

// ---- 侧栏在线指示灯 ----
function updateIndicators(overview) {
  const aiWs = overview.ai?.status?.ws;
  const aiOk = !!(overview.ai?.online && aiWs?.api && aiWs?.event);
  dotAi.className = `status-dot ${aiOk ? 'ok' : overview.ai?.online ? 'warn' : 'err'}`;
  dotAi.title = aiOk ? 'Nonoka AI: WS 已连接' : overview.ai?.online ? 'Nonoka AI: WS 未就绪' : 'Nonoka AI: 离线';

  const asstOk = !!(overview.assistant?.online && overview.assistant?.status?.ready);
  dotAssistant.className = `status-dot ${asstOk ? 'ok' : overview.assistant?.online ? 'warn' : 'err'}`;
  dotAssistant.title = asstOk ? 'Assistant Bot: 已连接' : overview.assistant?.online ? 'Assistant Bot: 未就绪' : 'Assistant Bot: 离线';
}

async function pollIndicators() {
  try {
    const data = await apiFetch('/api/overview');
    updateIndicators(data);
  } catch {
    /* ignore */
  }
}

// ---- 路由系统 ----
function parseHash() {
  const raw = (location.hash || '#/overview').replace(/^#\/?/, '');
  const [namePart, queryPart] = raw.split('?');
  const route = ROUTES[namePart] ? namePart : 'overview';
  return { route, query: new URLSearchParams(queryPart || '') };
}

const ctx = {
  setHeader(title, sub = '', actions = []) {
    pageTitle.textContent = title;
    pageSub.textContent = sub;
    document.title = `${title} · Nonoka Console`;
    topbarActions.innerHTML = '';
    for (const node of actions) {
      if (node) topbarActions.appendChild(node);
    }
  },
  setWide(wide) {
    viewRoot.classList.toggle('wide', !!wide);
  },
  updateIndicators,
};

function renderRoute() {
  if (appShell.hidden) return;
  const { route, query } = parseHash();
  if (unmountCurrent) {
    try { unmountCurrent(); } catch { /* ignore */ }
    unmountCurrent = null;
  }
  ctx.setWide(false);
  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.classList.toggle('active', btn.dataset.route === route);
  }
  setMobileMenu(false);
  unmountCurrent = ROUTES[route](viewRoot, ctx, query) || null;
}

for (const btn of document.querySelectorAll('.nav-item')) {
  btn.addEventListener('click', () => {
    const route = btn.dataset.route;
    location.hash = `#/${route}`;
  });
}
window.addEventListener('hashchange', renderRoute);

// ---- 登录与鉴权门控 ----
function showLogin() {
  if (unmountCurrent) { unmountCurrent(); unmountCurrent = null; }
  if (indicatorTimer) { clearInterval(indicatorTimer); indicatorTimer = null; }
  appShell.hidden = true;
  loginScreen.hidden = false;
  loginError.hidden = true;
  loginToken.value = '';
  loginToken.focus();
}

function showApp() {
  loginScreen.hidden = true;
  appShell.hidden = false;
  logoutBtn.hidden = !authRequired;
  renderRoute();
  pollIndicators();
  if (indicatorTimer) clearInterval(indicatorTimer);
  indicatorTimer = setInterval(pollIndicators, 20000);
}

window.addEventListener('console:unauthorized', () => {
  if (!loginScreen.hidden) return;
  toast('登录已过期，请重新输入令牌', false);
  showLogin();
});

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  loginSubmit.disabled = true;
  loginSubmit.textContent = '验证中…';
  try {
    await apiPost('/api/auth/login', { token: loginToken.value });
    showApp();
  } catch (err) {
    loginError.textContent = err.message || '登录失败';
    loginError.hidden = false;
  } finally {
    loginSubmit.disabled = false;
    loginSubmit.textContent = '登录控制台';
  }
});

logoutBtn.addEventListener('click', async () => {
  try {
    await apiPost('/api/auth/logout');
  } catch { /* ignore */ }
  showLogin();
});

async function bootstrap() {
  // 兼容从旧日志页带 ?bot=xxx 过来的 URL
  const sp = new URLSearchParams(location.search);
  if (sp.get('bot') && !location.hash) {
    location.hash = `#/logs?bot=${encodeURIComponent(sp.get('bot'))}`;
  }
  try {
    const me = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
    authRequired = !!me.authRequired;
    if (me.authenticated) showApp();
    else showLogin();
  } catch {
    showLogin();
  }
}

bootstrap();
