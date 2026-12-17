import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStage2AContinuationReason, hasStage2Signal } from '../ai/stage2-prompt.js';
import { decodeFileUriToPath, loadProjectRegistry, type ProjectInfo } from '../extract/project-registry.js';
import { extractTranscriptSignals, readGitHeadBranch } from '../extract/transcript-extractor.js';
import { CompassStore } from '../index/store.js';
import { loadRulesFromFile } from '../rules/rules-loader.js';
import { cleanPromptText, isLowValuePrompt, synthesizeTitle } from '../rules/title-synthesizer.js';
import type { SyncJobPayload } from '../sync/sync-executor.js';

export interface StopHookInput {
  conversationId?: string;
  rootConversationId?: string;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  workspacePaths?: string[];
  modelName?: string;
  lastUserInput?: string;
  hookEventName?: string;
  cwd?: string;
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

export type StopHookOutput =
  | Record<string, never>
  | { decision: 'continue'; reason: string };

export interface StopHandlerOptions {
  pluginRoot?: string;
  dataDir?: string;
  projectsDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface WorkspaceContext {
  primaryWorkspacePath: string | null;
  projectId: string | null;
  projectName: string | null;
  gitBranchHint: string | null;
}

const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]+$/;

function normalizeWorkspacePath(raw: string): string | null {
  const decoded = decodeFileUriToPath(raw);
  if (!decoded) return null;
  const posix = path.resolve(decoded).replace(/\\/g, '/').replace(/\/+$/, '');
  return posix || '/';
}

function toCompareKey(posixPath: string): string {
  return process.platform === 'win32' ? posixPath.toLowerCase() : posixPath;
}

/** Five-gate anti-loop, anti-recursion & subagent isolation check for Antigravity Stop hooks. */
export function shouldHandleStopEvent(input: StopHookInput, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.COMPASS_INTERNAL_REFINE === '1') return false;
  const conversationId = input.conversationId?.trim() || env.ANTIGRAVITY_CONVERSATION_ID?.trim() || '';
  const rootConversationId = input.rootConversationId?.trim() || '';
  if (!conversationId || !rootConversationId || conversationId !== rootConversationId) return false;
  if (input.terminationReason !== 'NO_TOOL_CALL' || Boolean(input.error?.trim())) return false;
  return input.fullyIdle === true && input.continuationActive !== true;
}

/** Resolve primary workspace path, registered project info, and git branch hint. */
export function resolveWorkspaceContext(
  workspacePaths: string[] | undefined,
  cwd: string | undefined,
  projectsDir: string
): WorkspaceContext {
  const decodedWorkspaces = (workspacePaths ?? []).map(normalizeWorkspacePath).filter((p): p is string => Boolean(p));
  const normalizedCwd = cwd ? normalizeWorkspacePath(cwd) : null;
  const primaryWorkspacePath = decodedWorkspaces[0] ?? normalizedCwd;
  const candidates = decodedWorkspaces.length > 0 ? decodedWorkspaces : primaryWorkspacePath ? [primaryWorkspacePath] : [];

  const registry = loadProjectRegistry(projectsDir);
  let matchedProject: ProjectInfo | null = null;
  let bestTier = 0;
  let bestLength = -1;

  for (const candidate of candidates) {
    const wsKey = toCompareKey(candidate);
    for (const project of registry.values()) {
      for (const rawFolder of project.folderPaths) {
        const normFolder = normalizeWorkspacePath(rawFolder);
        if (!normFolder) continue;
        const folderKey = toCompareKey(normFolder);
        const prefix = folderKey === '/' ? '/' : `${folderKey}/`;
        const tier = wsKey === folderKey ? 2 : wsKey.startsWith(prefix) ? 1 : 0;
        if (tier > bestTier || (tier > 0 && tier === bestTier && folderKey.length > bestLength)) {
          bestTier = tier;
          bestLength = folderKey.length;
          matchedProject = project;
        }
      }
    }
  }

  return {
    primaryWorkspacePath,
    projectId: matchedProject?.id ?? null,
    projectName: matchedProject?.name ?? (primaryWorkspacePath ? path.basename(primaryWorkspacePath) || null : null),
    gitBranchHint: readGitHeadBranch(primaryWorkspacePath) ?? matchedProject?.defaultBranch ?? null,
  };
}

/**
 * Build a validated single-line Node command invoking scripts/apply-sync.mjs.
 */
export function buildApplySyncCommand(
  pluginRoot: string,
  dataDir: string,
  jobId: string
): string {
  if (!SAFE_JOB_ID_RE.test(jobId)) {
    throw new Error(`Invalid jobId "${jobId}" for apply-sync command.`);
  }
  const scriptPosix = path.resolve(pluginRoot, 'scripts', 'apply-sync.mjs').replace(/\\/g, '/');
  const dataDirPosix = path.resolve(dataDir).replace(/\\/g, '/');
  if (scriptPosix.includes('"') || dataDirPosix.includes('"')) {
    throw new Error('Resolved paths for apply-sync command must not contain double quotes.');
  }
  return `node "${scriptPosix}" --job ${jobId} --data-dir "${dataDirPosix}"`;
}

function enqueueStageJob(
  store: CompassStore,
  stage: 1 | 2,
  params: {
    jobId: string;
    preserveExistingTag: boolean;
    title: string;
    baseSession: {
      conversationId: string;
      projectName: string | null;
      gitBranch: string | null;
      firstPrompt: string | null;
      touchedFiles: string[];
      entities: string[];
    };
  }
): void {
  const { baseSession } = params;
  const jobPayload: SyncJobPayload = {
    jobId: params.jobId,
    kind: 'auto-rename',
    preserveExistingTag: params.preserveExistingTag,
    items: [{
      conversationId: baseSession.conversationId,
      annotations: { title: params.title },
      stage,
      ...(baseSession.projectName ? { projectName: baseSession.projectName } : {}),
      ...(baseSession.gitBranch ? { gitBranch: baseSession.gitBranch } : {}),
      touchedFiles: baseSession.touchedFiles,
      entities: baseSession.entities,
      ...(baseSession.firstPrompt ? { firstPrompt: baseSession.firstPrompt } : {}),
    }],
  };
  store.enqueueJob(params.jobId, jobPayload);
  // Defer lastAutoTitle / liveTitle writes to apply-sync.mjs after ConversationService succeeds.
  store.upsertSession({ ...baseSession, stage });
}

/** Evaluate a Stop event and enqueue Stage 1 / Stage 2A auto-rename when eligible. */
export function handleStopEvent(input: StopHookInput, options?: StopHandlerOptions): StopHookOutput {
  const env = options?.env ?? process.env;
  if (!shouldHandleStopEvent(input, env)) return {};

  const conversationId = input.conversationId?.trim() || env.ANTIGRAVITY_CONVERSATION_ID?.trim() || '';
  const defaultPluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const pluginRoot = options?.pluginRoot ?? (env.PLUGIN_ROOT?.trim() || defaultPluginRoot);
  const dataDir = options?.dataDir ?? (env.PLUGIN_DATA?.trim() || path.join(pluginRoot, '.compass-data'));
  const projectsDir = options?.projectsDir ?? path.join(os.homedir(), '.gemini', 'config', 'projects');

  const store = new CompassStore(path.join(dataDir, 'index.db'));
  try {
    const existing = store.getSession(conversationId);
    if (existing?.locked || (existing && existing.stage >= 2)) return {};
    const isStage2Candidate = existing?.stage === 1;

    const { rules } = loadRulesFromFile(path.join(dataDir, 'rename_rules.json'));
    const wsCtx = resolveWorkspaceContext(input.workspacePaths, input.cwd, projectsDir);
    const signals = extractTranscriptSignals(input.transcriptPath);

    const cleanedFirst = cleanPromptText(signals.firstUserPrompt);
    const cleanedLast = cleanPromptText(input.lastUserInput);
    const firstIsLow = !cleanedFirst || isLowValuePrompt(cleanedFirst, Math.max(signals.userTurnCount, 1));
    const effectivePrompt =
      firstIsLow && cleanedLast && !isLowValuePrompt(cleanedLast, 1)
        ? input.lastUserInput!
        : (signals.firstUserPrompt || input.lastUserInput || '');
    const userTurnCount = Math.max(signals.userTurnCount, effectivePrompt.trim() ? 1 : 0);

    // Stage 1's synced title equals lastAutoTitle; exclude it so Stage 2A does not mistake it for a manual lock.
    const isOwnAutoTitle = Boolean(existing?.lastAutoTitle && existing?.liveTitle === existing.lastAutoTitle);
    const synth = synthesizeTitle(
      {
        conversationId,
        projectName: wsCtx.projectName,
        gitBranchHint: wsCtx.gitBranchHint,
        currentTitle: isOwnAutoTitle ? null : (existing?.liveTitle ?? null),
        firstPrompt: effectivePrompt,
        userTurnCount,
        touchedFiles: signals.touchedFiles,
        entities: signals.entities,
      },
      rules
    );

    const cleanedPrompt = cleanPromptText(effectivePrompt) || null;
    const effectiveBranch = synth.branch ?? wsCtx.gitBranchHint;
    const baseSession = {
      conversationId,
      projectId: wsCtx.projectId,
      projectName: wsCtx.projectName,
      gitBranch: effectiveBranch,
      firstPrompt: cleanedPrompt,
      touchedFiles: signals.touchedFiles,
      entities: signals.entities,
    };
    const convSlug = conversationId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'conv';
    const stamp = (options?.now?.() ?? Date.now()).toString(36);

    if (isStage2Candidate) {
      if (!hasStage2Signal({
        userTurnCount,
        touchedFiles: signals.touchedFiles,
        entities: signals.entities,
        lastUserInput: input.lastUserInput,
      })) {
        store.upsertSession({ ...baseSession, stage: 1 });
        return {};
      }
      if (synth.preservedExisting) {
        store.upsertSession({ ...baseSession, stage: 2, locked: true });
        return {};
      }
      const jobId = `stage2-${convSlug}-${stamp}`;
      enqueueStageJob(store, 2, {
        jobId,
        preserveExistingTag: rules.preserveExistingTag,
        title: synth.title,
        baseSession,
      });
      return {
        decision: 'continue',
        reason: buildStage2AContinuationReason({
          command: buildApplySyncCommand(pluginRoot, dataDir, jobId),
          fallbackTitle: synth.title,
          prefix: synth.prefix,
          touchedFiles: signals.touchedFiles,
          entities: signals.entities,
        }),
      };
    }

    if (synth.isLowValue) {
      store.upsertSession({ ...baseSession, stage: 0 });
      return {};
    }
    if (synth.preservedExisting) {
      store.upsertSession({ ...baseSession, stage: 1, locked: true });
      return {};
    }

    const jobId = `stage1-${convSlug}-${stamp}`;
    enqueueStageJob(store, 1, {
      jobId,
      preserveExistingTag: rules.preserveExistingTag,
      title: synth.title,
      baseSession,
    });

    const cmd = buildApplySyncCommand(pluginRoot, dataDir, jobId);
    return {
      decision: 'continue',
      reason: `[antigravity-session-compass] Stage 1 session title queued. Run this single command via run_command to apply via ConversationService, then stop briefly without repeating your previous reply:\n${cmd}`,
    };
  } finally {
    store.close();
  }
}

/**
 * CLI entrypoint for Antigravity Stop hook: fails open with "{}" on any malformed input or error.
 */
export async function runStopCli(): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) {
      process.stdout.write('{}\n');
      return;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      process.stdout.write('{}\n');
      return;
    }
    const result = handleStopEvent(parsed as StopHookInput);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    process.stdout.write('{}\n');
  }
}

const entryArg = process.argv[1];
const isMainModule =
  Boolean(entryArg) &&
  path.resolve(entryArg as string).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isMainModule) {
  await runStopCli();
}
