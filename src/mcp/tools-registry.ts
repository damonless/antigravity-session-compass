import fs from 'node:fs';
import path from 'node:path';
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CompassService, type CompassState } from './compass-service.js';

export const APP_RESOURCE_URI = 'ui://compass/app.html';

const FILTER_SCHEMA = z.enum(['all', 'active', 'archived', 'low_value', 'locked', 'unnamed']);
const VIEW_SCHEMA = z.enum(['aux_pane', 'global', 'search', 'batch', 'rules', 'snapshots']);

function formatCompassOpenSummary(state: CompassState, query?: string): string {
  const trimmedQuery = query?.trim();
  if (trimmedQuery) {
    if (state.sessions.length === 0) {
      return `未找到匹配“${trimmedQuery}”的会话。`;
    }
    const top = state.sessions.slice(0, 5);
    const lines = top.map((s, idx) => {
      const title = s.liveTitle?.trim() || s.candidates[0] || s.conversationId;
      const scope = [s.projectName, s.gitBranch].filter(Boolean).join(' · ') || '未关联项目';
      const rawNote = (s.outcomeSummary || s.userNote || s.snippet || s.firstPrompt || '').replace(/\s+/g, ' ').trim();
      const note = rawNote.length > 60 ? `${rawNote.slice(0, 59)}…` : rawNote;
      return `${idx + 1}. ${title} [${scope}]${note ? ` — ${note}` : ''}`;
    });
    return `找到 ${state.sessions.length} 条匹配会话（展示前 ${top.length} 条）：\n${lines.join('\n')}`;
  }
  const failedSuffix = state.failedJobs.length > 0 ? `，${state.failedJobs.length} 条同步失败` : '';
  return `Session Compass 已就绪：共 ${state.sessions.length} 条会话、${state.projects.length} 个项目、${state.pendingJobs.length} 条待同步任务${failedSuffix}。`;
}

const APP_ONLY_META = {
  ui: { visibility: ['app' as const] },
};

function toJsonResult<T extends object>(payload: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload as Record<string, unknown>,
  };
}

function toErrorResult(err: unknown) {
  const error = err instanceof Error ? err.message : String(err);
  const payload = { ok: false as const, error };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload as Record<string, unknown>,
  };
}

function resolveHtmlPath(pluginRoot: string): string {
  return process.env.COMPASS_APP_HTML?.trim() || path.join(pluginRoot, 'dist', 'ui', 'app.html');
}

export function registerCompassTools(
  server: McpServer,
  service: CompassService,
  pluginRoot: string
): void {
  registerAppResource(
    server,
    'Session Compass UI',
    APP_RESOURCE_URI,
    {
      description: 'Interactive Antigravity Session Compass triage, search, and rules workbench.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async (uri) => {
      const htmlPath = resolveHtmlPath(pluginRoot);
      if (!fs.existsSync(htmlPath)) {
        throw new Error(`Compass UI bundle not found at ${htmlPath}. Run "npm run build:ui" first.`);
      }
      const html = fs.readFileSync(htmlPath, 'utf8');
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      };
    }
  );

  registerAppTool(
    server,
    'compass_open',
    {
      title: 'Open Session Compass',
      description: 'Open the Antigravity Session Compass workbench for cross-dimensional search, triage, batch renaming, and rules management.',
      inputSchema: {
        query: z.string().optional().describe('Optional initial search query'),
        filter: FILTER_SCHEMA.optional().describe('Optional initial filter view'),
        projectId: z.string().optional().describe('Optional project ID filter'),
        limit: z.number().int().min(1).max(500).optional().describe('Maximum sessions to return'),
        view: VIEW_SCHEMA.optional().describe('Optional initial view or tab'),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ['model', 'app'],
        },
        'ui/resourceUri': APP_RESOURCE_URI,
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Session Compass', hideFloatingComposer: true },
            { type: 'global', title: 'Session Compass' },
          ],
        },
      },
    },
    async (args) => {
      try {
        const { view, ...stateArgs } = args;
        const state = service.getState(stateArgs);
        const payload: CompassState = view ? { ...state, initialView: view } : state;
        const summary = formatCompassOpenSummary(state, args.query);
        return {
          content: [{ type: 'text' as const, text: summary }],
          structuredContent: payload as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  registerAppTool(
    server,
    'compass_get_state',
    {
      title: 'Get Compass State',
      description: 'Fetch full workbench state including sessions, projects, rules, pending jobs, and rollback snapshots.',
      inputSchema: {
        query: z.string().optional(),
        filter: FILTER_SCHEMA.optional(),
        projectId: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return toJsonResult(service.getState(args));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  registerAppTool(
    server,
    'compass_search_sessions',
    {
      title: 'Search Sessions',
      description: 'Search indexed sessions across title, branch, files, tickets, tags, and summaries.',
      inputSchema: {
        query: z.string().optional(),
        filter: FILTER_SCHEMA.optional(),
        projectId: z.string().optional(),
        includeArchived: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return toJsonResult(service.searchSessions(args));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  registerAppTool(
    server,
    'compass_save_local_meta',
    {
      title: 'Save Local Session Metadata',
      description: 'Persist outcome summary, user note, lock flag, and tags immediately into CompassStore.',
      inputSchema: {
        conversationId: z.string().min(1),
        outcomeSummary: z.string().optional(),
        userNote: z.string().optional(),
        locked: z.boolean().optional(),
        tags: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return toJsonResult(service.saveLocalMeta(args));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  registerAppTool(
    server,
    'compass_queue_sync',
    {
      title: 'Queue Remote Sync Job',
      description: 'Enqueue a manual-update, batch-rename, or rollback job for scripts/apply-sync.mjs.',
      inputSchema: {
        kind: z.enum(['manual-update', 'batch-rename', 'rollback']),
        items: z.array(
          z.object({
            conversationId: z.string().min(1),
            title: z.string().optional(),
            pinned: z.boolean().optional(),
            starred: z.boolean().optional(),
            archived: z.boolean().optional(),
            tags: z.array(z.string()).optional(),
            locked: z.boolean().optional(),
            outcomeSummary: z.string().optional(),
            userNote: z.string().optional(),
            forceUnlock: z.boolean().optional(),
          })
        ).optional(),
        snapshotId: z.string().optional(),
        conversationIds: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return toJsonResult(service.queueSync(args));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  registerAppTool(
    server,
    'compass_manage_jobs',
    {
      title: 'Manage Sync Jobs',
      description: 'Retry or cancel pending or failed background sync jobs.',
      inputSchema: {
        action: z.enum(['retry', 'cancel', 'retry_all', 'dismiss_failed']),
        jobId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return toJsonResult(service.manageJobs(args));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  registerAppTool(
    server,
    'compass_save_rules',
    {
      title: 'Save Rename Rules',
      description: 'Validate and atomically save rename_rules.json in PLUGIN_DATA.',
      inputSchema: {
        rulesJson: z.string().min(2),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return toJsonResult(service.saveRules(args));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  registerAppTool(
    server,
    'compass_import_rules',
    {
      title: 'Import Legacy Rename Rules',
      description: 'Import legacy companion-vault rename_rules.json into PLUGIN_DATA.',
      inputSchema: {
        sourcePath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return toJsonResult(service.importLegacyRules(args));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  registerAppTool(
    server,
    'compass_sandbox_preview',
    {
      title: 'Sandbox Preview Rules',
      description: 'Dry-run rename rules against indexed sessions with zero disk or DB writes.',
      inputSchema: {
        rulesJson: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return toJsonResult(service.sandboxPreview(args));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );

  registerAppTool(
    server,
    'compass_ai_polish_batch',
    {
      title: 'AI Polish Batch',
      description: 'Generate AI-refined titles, tags, and outcome summaries for up to 20 sessions with graceful deterministic fallback.',
      inputSchema: {
        conversationIds: z.array(z.string().min(1)).min(1).max(20),
        model: z.string().optional(),
        timeoutMs: z.number().int().min(50).max(60000).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        return toJsonResult(await service.aiPolishBatch(args));
      } catch (err) {
        return toErrorResult(err);
      }
    }
  );
}
