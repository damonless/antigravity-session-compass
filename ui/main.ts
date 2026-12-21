import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { createAuxController } from './aux-view.js';
import { createGlobalController } from './global-view.js';
import {
  BootstrapState,
  CompassViewTarget,
  GlobalTab,
  ToastOptions,
  UiBridge,
  ViewMode,
  escapeHtml,
  extractToolPayload,
} from './types.js';

const app = new App({ name: 'antigravity-session-compass', version: '1.1.0' }, {});

let currentState: BootstrapState | null = null;
let canMessage = false;
let viewMode: ViewMode = 'global';
let hasExplicitView = false;
let hydratedFromToolResult = false;
let initialFetchStarted = false;
let inFlightCalls = 0;

let toastMsg = '';
let toastTone: 'info' | 'ok' | 'err' = 'info';
let toastUndoLabel = '撤销';
let toastUndoFn: (() => void | Promise<void>) | null = null;
let toastUndoing = false;
let toastVersion = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

const appRoot = document.getElementById('app') as HTMLElement;
const GLOBAL_TABS = new Set<GlobalTab>(['search', 'batch', 'rules', 'snapshots']);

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

function clearToast(): void {
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  toastVersion++;
  toastMsg = '';
  toastUndoFn = null;
  toastUndoing = false;
  updateToastDom();
}

function updateToastDom(): void {
  const el = appRoot.querySelector<HTMLElement>('[data-main="toast"]');
  if (!el) return;
  if (!toastMsg) {
    el.style.display = 'none';
    el.innerHTML = '';
    el.className = 'sc-toast';
    return;
  }
  el.style.display = 'flex';
  el.className = `sc-toast ${toastTone === 'info' ? '' : toastTone}`.trim();
  const undoBtn = toastUndoFn
    ? `<button type="button" class="sc-btn sc-btn-xs sc-toast-undo" data-main-act="toast-undo" ${toastUndoing ? 'disabled' : ''}>${escapeHtml(toastUndoing ? '撤销中...' : toastUndoLabel)}</button>`
    : '';
  el.innerHTML = `<span class="sc-toast-msg">${escapeHtml(toastMsg)}</span>${undoBtn}<button type="button" class="sc-toast-close" data-main-act="toast-close" title="关闭" aria-label="关闭">×</button>`;
}

function notify(msg: string, tone: 'info' | 'ok' | 'err' = 'info', opts?: ToastOptions): void {
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  toastVersion++;
  toastMsg = msg;
  toastTone = tone;
  toastUndoFn = opts?.onUndo ?? null;
  toastUndoLabel = opts?.undoLabel || '撤销';
  toastUndoing = false;
  updateToastDom();
  const duration = opts?.durationMs ?? (opts?.onUndo ? 5000 : 3600);
  if (duration > 0) {
    const versionAtSchedule = toastVersion;
    toastTimer = setTimeout(() => {
      if (toastVersion !== versionAtSchedule || toastUndoing) return;
      clearToast();
    }, duration);
  }
}

async function runToastUndo(): Promise<void> {
  if (toastUndoing || !toastUndoFn) return;
  const fn = toastUndoFn;
  const runVersion = toastVersion;
  toastUndoing = true;
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
    toastTimer = undefined;
  }
  updateToastDom();
  try {
    await fn();
    if (toastVersion === runVersion) {
      notify('已撤销', 'ok', { durationMs: 2600 });
    }
  } catch (err) {
    notify(`撤销失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
  } finally {
    if (toastVersion === runVersion) {
      toastUndoing = false;
    }
  }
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
    notify(`${label} 已保存，下轮对话自动写入`, 'info');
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
    notify(`${label} 发送失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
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
    notify(`刷新状态失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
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

function applyInitialView(target: CompassViewTarget | undefined): void {
  if (!target) return;
  if (target === 'aux_pane') {
    hasExplicitView = true;
    viewMode = 'aux_pane';
    return;
  }
  if (target === 'global') {
    hasExplicitView = true;
    viewMode = 'global';
    return;
  }
  if (GLOBAL_TABS.has(target)) {
    hasExplicitView = true;
    viewMode = 'global';
    globalCtrl.setInitialTab(target);
  }
}

function renderApp(): void {
  if (!appRoot.querySelector('[data-main="view-root"]')) {
    appRoot.innerHTML = `
      <div class="sc-shell">
        <div data-main="view-root"></div>
        <div class="sc-toast" data-main="toast" style="display:none;"></div>
      </div>
    `;
    appRoot.addEventListener('click', (e) => {
      const actEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-main-act]');
      if (!actEl) return;
      if (actEl.dataset.mainAct === 'toast-undo') void runToastUndo();
      else if (actEl.dataset.mainAct === 'toast-close') clearToast();
    });
  }

  updateToastDom();
  const viewRoot = appRoot.querySelector<HTMLElement>('[data-main="view-root"]');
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
      applyInitialView(payload.initialView);
      renderApp();
    }
  } catch (err) {
    notify(`初始化结果解析失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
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
    if (!hasExplicitView) {
      viewMode = canMessage ? 'aux_pane' : 'global';
    }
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
      viewRoot.innerHTML = `<div class="sc-empty">连接宿主失败: ${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    }
  }
}

void bootstrap();
