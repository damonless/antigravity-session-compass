import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { createAuxController } from './aux-view.js';
import { createGlobalController } from './global-view.js';
import {
  BootstrapState,
  UiBridge,
  ViewMode,
  escapeHtml,
  extractToolPayload,
} from './types.js';

const app = new App({ name: 'antigravity-session-compass', version: '0.1.0' }, {});

let currentState: BootstrapState | null = null;
let canMessage = false;
let viewMode: ViewMode = 'global';
let hydratedFromToolResult = false;
let initialFetchStarted = false;
let inFlightCalls = 0;
let toastMsg = '';
let toastTone: 'info' | 'ok' | 'err' = 'info';
let toastTimer: ReturnType<typeof setTimeout> | undefined;

const appRoot = document.getElementById('app') as HTMLElement;

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

function isBootstrapState(data: unknown): data is BootstrapState {
  if (!data || typeof data !== 'object') return false;
  const d = data as Partial<BootstrapState>;
  return Boolean(d.ok && Array.isArray(d.sessions) && Array.isArray(d.projects) && d.rules);
}

function updateToastDom(): void {
  const el = appRoot.querySelector<HTMLElement>('[data-main="toast"]');
  if (!el) return;
  if (!toastMsg) {
    el.style.display = 'none';
    el.textContent = '';
    el.className = 'sc-toast';
    return;
  }
  el.style.display = 'block';
  el.textContent = toastMsg;
  el.className = `sc-toast ${toastTone === 'info' ? '' : toastTone}`;
}

function notify(msg: string, tone: 'info' | 'ok' | 'err' = 'info'): void {
  toastMsg = msg;
  toastTone = tone;
  updateToastDom();
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMsg = '';
    updateToastDom();
  }, 3600);
}

async function copyToClipboard(text: string, label = '内容'): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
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
    notify(`已复制${label}`, 'ok');
  } catch {
    notify(`复制${label}失败，请手动复制`, 'err');
  }
}

async function callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
  while (inFlightCalls >= 2) {
    await new Promise((r) => setTimeout(r, 40));
  }
  inFlightCalls++;
  try {
    const raw = await app.callServerTool({ name, arguments: args });
    const parsed = extractToolPayload<T>(raw);
    if (!parsed) throw new Error(`工具 ${name} 返回空数据`);
    return parsed;
  } finally {
    inFlightCalls = Math.max(0, inFlightCalls - 1);
  }
}

async function sendSyncCommand(command: string, label: string): Promise<boolean> {
  if (!canMessage) {
    notify(`${label} 已入队，请在侧栏或下一轮同步`, 'info');
    return false;
  }
  try {
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: command }],
    });
    if (res.isError) {
      notify(`${label} 消息被宿主拒绝`, 'err');
      return false;
    }
    notify(`${label} 已触发同步`, 'ok');
    return true;
  } catch (err) {
    notify(`${label} 发送失败: ${(err as Error).message}`, 'err');
    return false;
  }
}

async function refreshState(opts?: { query?: string; filter?: string; projectId?: string }): Promise<void> {
  try {
    const next = await callTool<BootstrapState>('compass_get_state', {
      ...(opts?.query ? { query: opts.query } : {}),
      ...(opts?.filter ? { filter: opts.filter } : {}),
      ...(opts?.projectId ? { projectId: opts.projectId } : {}),
    });
    if (isBootstrapState(next)) {
      currentState = next;
      renderApp();
    }
  } catch (err) {
    notify(`刷新状态失败: ${(err as Error).message}`, 'err');
  }
}

const bridge: UiBridge = {
  callTool,
  sendSyncCommand,
  notify,
  refreshState,
  copyToClipboard,
};

const auxCtrl = createAuxController(bridge);
const globalCtrl = createGlobalController(bridge);
let activeContentMode: ViewMode | null = null;

function renderApp(): void {
  if (!appRoot.querySelector('[data-main="view-root"]')) {
    appRoot.innerHTML = `
      <div class="sc-shell">
        <div class="sc-topbar">
          <div class="sc-brand">
            <span>Session Compass</span>
            <span class="sc-pill" data-main="mode-pill"></span>
          </div>
          <div class="sc-top-actions">
            <button class="sc-btn sc-btn-xs" data-main-act="switch-mode"></button>
          </div>
        </div>
        <div class="sc-toast" data-main="toast" style="display:none;"></div>
        <div data-main="view-root"></div>
      </div>
    `;
    appRoot.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-main-act="switch-mode"]');
      if (!btn) return;
      viewMode = viewMode === 'aux_pane' ? 'global' : 'aux_pane';
      renderApp();
    });
  }

  const modePill = appRoot.querySelector<HTMLElement>('[data-main="mode-pill"]');
  const switchBtn = appRoot.querySelector<HTMLElement>('[data-main-act="switch-mode"]');
  const viewRoot = appRoot.querySelector<HTMLElement>('[data-main="view-root"]');
  if (modePill) modePill.textContent = viewMode === 'aux_pane' ? '侧栏热区' : '全页工作台';
  if (switchBtn) switchBtn.textContent = viewMode === 'aux_pane' ? '切至全页视图' : '切至侧栏视图';
  updateToastDom();

  if (!viewRoot) return;
  if (!currentState) {
    viewRoot.innerHTML = '<div class="sc-empty">正在加载会话索引...</div>';
    return;
  }

  if (activeContentMode !== viewMode) {
    viewRoot.innerHTML = '';
    activeContentMode = viewMode;
  }

  if (viewMode === 'aux_pane') auxCtrl.render(viewRoot, currentState, canMessage);
  else globalCtrl.render(viewRoot, currentState, canMessage);
}

app.ontoolinput = (_params) => {
  // Handshake pre-registration; bootstrap payload arrives via ontoolresult or fallback get_state.
};

app.ontoolresult = (params) => {
  try {
    const payload = extractToolPayload<unknown>(params);
    if (isBootstrapState(payload)) {
      hydratedFromToolResult = true;
      currentState = payload;
      renderApp();
    }
  } catch (err) {
    notify(`初始化结果解析失败: ${(err as Error).message}`, 'err');
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function bootstrap(): Promise<void> {
  renderApp();
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    canMessage = Boolean(app.getHostCapabilities()?.message);
    viewMode = canMessage ? 'aux_pane' : 'global';
    renderApp();

    setTimeout(() => {
      if (!hydratedFromToolResult && !initialFetchStarted && !currentState) {
        initialFetchStarted = true;
        void refreshState();
      }
    }, 80);
  } catch (err) {
    const viewRoot = appRoot.querySelector<HTMLElement>('[data-main="view-root"]');
    if (viewRoot) {
      viewRoot.innerHTML = `<div class="sc-empty">连接宿主失败: ${escapeHtml((err as Error).message)}</div>`;
    }
  }
}

void bootstrap();
