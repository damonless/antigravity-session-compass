import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTitleSyncSystemMessage, shouldInjectTitleSync } from '../ai/inline-prompt.js';
import { resolveDefaultDataDir } from '../extract/cold-bootstrap.js';
import { decodeFileUriToPath, loadProjectRegistry, type ProjectInfo } from '../extract/project-registry.js';
import {
  extractConversationMentions,
  extractHandoffGoalFromFile,
  extractTranscriptSignals,
  readGitHeadBranch,
  type ConversationMention,
  type TranscriptSignals,
} from '../extract/transcript-extractor.js';
import { CompassStore } from '../index/store.js';
import { resolveEffectiveBranch } from '../rules/branch-guard.js';
import {
  isNeutralEscapeTag,
  isPlaceholderTag,
  loadStaticPreferences,
  resolvePrefixRouting,
} from '../rules/preference-learner.js';
import { extractBracketTag, sanitizeBracketTag } from '../rules/title-normalizer.js';
import { cleanPromptText, isLowValuePrompt } from '../rules/title-synthesizer.js';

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

export interface PreInvocationHookInput {
  invocationNum?: number;
  initialNumSteps?: number;
  conversationId?: string;
  rootConversationId?: string;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  workspacePaths?: string[];
  modelName?: string;
  lastUserInput?: string;
  hookEventName?: string;
  cwd?: string;
}

export type StopHookOutput = Record<string, never>;

export type PreInvocationHookOutput =
  | Record<string, never>
  | { injectSteps: Array<{ systemMessage: { systemMessage: string } }> };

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

/** Anti-loop, anti-recursion & subagent isolation gate for passive Stop hooks (compatible with Plan Mode). */
export function shouldHandleStopEvent(input: StopHookInput, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.COMPASS_INTERNAL_REFINE === '1') return false;
  const conversationId = input.conversationId?.trim() || env.ANTIGRAVITY_CONVERSATION_ID?.trim() || '';
  const rootConversationId = input.rootConversationId?.trim() || '';
  if (!conversationId || !rootConversationId || conversationId !== rootConversationId) return false;
  if (Boolean(input.error?.trim())) return false;
  if (input.terminationReason === 'ERROR' || input.terminationReason === 'USER_CANCELED') return false;
  return input.fullyIdle === true && input.continuationActive !== true;
}

/** Anti-recursion, turn-start, & subagent isolation gate for PreInvocation hooks. */
export function shouldHandlePreInvocationEvent(
  input: PreInvocationHookInput,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.COMPASS_INTERNAL_REFINE === '1') return false;
  if (input.invocationNum !== 0) return false;
  const conversationId = input.conversationId?.trim() || env.ANTIGRAVITY_CONVERSATION_ID?.trim() || '';
  const rootConversationId = input.rootConversationId?.trim() || '';
  if (!conversationId || !rootConversationId || conversationId !== rootConversationId) return false;
  return Boolean(input.lastUserInput?.trim() || input.transcriptPath?.trim());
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

function resolveCommandPaths(pluginRoot: string, dataDir: string): { scriptPosix: string; dataDirPosix: string } {
  const scriptPosix = path.resolve(pluginRoot, 'scripts', 'apply-sync.mjs').replace(/\\/g, '/');
  const dataDirPosix = path.resolve(dataDir).replace(/\\/g, '/');
  if (scriptPosix.includes('"') || dataDirPosix.includes('"')) {
    throw new Error('Resolved paths for apply-sync command must not contain double quotes.');
  }
  return { scriptPosix, dataDirPosix };
}

export function buildApplySyncCommand(
  pluginRoot: string,
  dataDir: string,
  jobId: string,
  options?: { drain?: boolean; refreshOnce?: boolean }
): string {
  if (!SAFE_JOB_ID_RE.test(jobId)) {
    throw new Error(`Invalid jobId "${jobId}" for apply-sync command.`);
  }
  const { scriptPosix, dataDirPosix } = resolveCommandPaths(pluginRoot, dataDir);
  const extraFlags = [
    options?.drain ? '--drain' : '',
    options?.refreshOnce ? '--refresh-once' : '',
  ].filter(Boolean);
  const suffix = extraFlags.length > 0 ? ` ${extraFlags.join(' ')}` : '';
  return `node "${scriptPosix}" --job ${jobId} --data-dir "${dataDirPosix}"${suffix}`;
}

function resolveMentionLineageTag(mentions: ConversationMention[], store: CompassStore): string | null {
  for (const mention of mentions) {
    const directTag = mention.tag ? sanitizeBracketTag(mention.tag) : '';
    if (directTag && !isPlaceholderTag(directTag) && !isNeutralEscapeTag(directTag)) {
      return directTag;
    }
    if (mention.conversationId) {
      const prev = store.getSession(mention.conversationId);
      const prevRawTag = extractBracketTag(prev?.liveTitle || prev?.lastAutoTitle)?.tag ?? '';
      const prevTag = prevRawTag ? sanitizeBracketTag(prevRawTag) : '';
      if (prevTag && !isPlaceholderTag(prevTag) && !isNeutralEscapeTag(prevTag)) {
        return prevTag;
      }
    }
  }
  return null;
}

function isPureSystemWakeupInput(raw: string | undefined): boolean {
  if (!raw) return false;
  return !/<USER_REQUEST>/i.test(raw) && /<SYSTEM_MESSAGE>/i.test(raw);
}

function mergeUniqueStrings(existing: string[] | undefined, incoming: string[]): string[] {
  return Array.from(new Set([...(existing ?? []), ...incoming]));
}

function computeUserTurnCount(
  signals: TranscriptSignals,
  lastUserInput: string | undefined,
  existingTurns: number
): number {
  const cleanedLast = cleanPromptText(lastUserInput);
  const lastTranscriptPrompt = signals.recentUserPrompts[signals.recentUserPrompts.length - 1] ?? '';
  const cleanedTranscriptLast = cleanPromptText(lastTranscriptPrompt);
  const unflushed = Boolean(cleanedLast && cleanedLast !== cleanedTranscriptLast);
  const raw = unflushed ? signals.userTurnCount + 1 : signals.userTurnCount;
  return Math.max(raw, cleanedLast ? Math.max(existingTurns, 1) : existingTurns);
}

function resolveHookPaths(options?: StopHandlerOptions) {
  const env = options?.env ?? process.env;
  const defaultPluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const pluginRoot = options?.pluginRoot ?? (env.PLUGIN_ROOT?.trim() || defaultPluginRoot);
  const dataDir = options?.dataDir ?? (env.PLUGIN_DATA?.trim() || resolveDefaultDataDir());
  const projectsDir = options?.projectsDir ?? path.join(os.homedir(), '.gemini', 'config', 'projects');
  return { env, pluginRoot, dataDir, projectsDir };
}

/** Evaluate PreInvocation(invocationNum=0) and inject compact [TitleSync] contract for continuous naming. */
export function handlePreInvocationEvent(
  input: PreInvocationHookInput,
  options?: StopHandlerOptions
): PreInvocationHookOutput {
  const { env, pluginRoot, dataDir, projectsDir } = resolveHookPaths(options);
  if (!shouldHandlePreInvocationEvent(input, env)) return {};

  const conversationId = input.conversationId?.trim() || env.ANTIGRAVITY_CONVERSATION_ID?.trim() || '';
  const store = new CompassStore(path.join(dataDir, 'index.db'));
  try {
    const existing = store.getSession(conversationId);
    if (existing?.ephemeral || existing?.locked) {
      return {};
    }

    const wsCtx = resolveWorkspaceContext(input.workspacePaths, input.cwd, projectsDir);
    const signals = extractTranscriptSignals(input.transcriptPath);
    const prevEntities = existing?.entities ?? [];
    const mergedFiles = mergeUniqueStrings(existing?.touchedFiles, signals.touchedFiles);
    const mergedEntities = mergeUniqueStrings(prevEntities, signals.entities);
    const userLastInput = isPureSystemWakeupInput(input.lastUserInput) ? undefined : input.lastUserInput;
    const cleanedFirst = cleanPromptText(signals.firstUserPrompt);
    const cleanedLast = cleanPromptText(userLastInput);
    const rawFirstSource = signals.firstUserPrompt || userLastInput || '';
    let effectiveFirst = cleanedFirst || cleanedLast || existing?.firstPrompt || '';
    if (/project-handoff|PROJECT_STATE/i.test(rawFirstSource) && !/核心目标\s*[:：]/.test(rawFirstSource)) {
      const handoffGoal = extractHandoffGoalFromFile(rawFirstSource, wsCtx.primaryWorkspacePath, wsCtx.projectName);
      if (handoffGoal) effectiveFirst = handoffGoal;
    }

    const firstMentions = extractConversationMentions(rawFirstSource);
    const lastMentions = extractConversationMentions(userLastInput);
    const lastLineageTag = resolveMentionLineageTag(lastMentions, store);
    const firstLineageTag = resolveMentionLineageTag(firstMentions, store);
    const lineageTag = lastLineageTag ?? firstLineageTag;

    const branch = resolveEffectiveBranch(wsCtx.gitBranchHint, effectiveFirst) ?? existing?.gitBranch ?? null;
    const rawTurnCount = computeUserTurnCount(signals, userLastInput, existing?.userTurnCount ?? 0);
    const userTurnCount = effectiveFirst && rawTurnCount === 0 ? 1 : rawTurnCount;
    const effectiveRev = existing ? Math.max(existing.rev, existing.stage) : 0;

    const promptForLowValueCheck =
      effectiveFirst && /project-handoff|PROJECT_STATE/i.test(rawFirstSource)
        ? effectiveFirst
        : (cleanedLast || effectiveFirst);
    const shouldInject =
      !(effectiveRev === 0 && isLowValuePrompt(promptForLowValueCheck, userTurnCount)) &&
      shouldInjectTitleSync({
        locked: false,
        ephemeral: false,
        rev: effectiveRev,
        userTurnCount,
        lastPromptedTurn: existing?.lastPromptedTurn ?? 0,
        lastRenamedTurn: existing?.lastRenamedTurn ?? 0,
        firstPrompt: signals.firstUserPrompt || existing?.firstPrompt || userLastInput || null,
        lastAutoTitle: existing?.lastAutoTitle ?? null,
        lastUserInput: userLastInput,
        knownEntities: prevEntities,
      });

    store.upsertSession({
      conversationId,
      projectId: wsCtx.projectId ?? existing?.projectId ?? null,
      projectName: wsCtx.projectName ?? existing?.projectName ?? null,
      gitBranch: branch,
      firstPrompt: effectiveFirst || null,
      touchedFiles: mergedFiles,
      entities: mergedEntities,
      userTurnCount,
      rev: effectiveRev,
      ...(shouldInject ? { lastPromptedTurn: userTurnCount } : {}),
    });

    if (!shouldInject) {
      return {};
    }

    const prefs = loadStaticPreferences(path.join(dataDir, 'preferences.json'));
    let routing = resolvePrefixRouting(
      {
        projectName: wsCtx.projectName ?? existing?.projectName ?? null,
        gitBranch: branch,
        promptText: `${effectiveFirst} ${cleanedLast}`,
        touchedFiles: mergedFiles,
        entities: mergedEntities,
        lineageTag,
      },
      store.listExemplars(),
      prefs,
      { stableTagWeights: store.listStableAutoTagCounts() }
    );

    if (
      userTurnCount >= 2 &&
      lastLineageTag &&
      routing.mode === 'locked' &&
      lastLineageTag.toLowerCase() !== routing.primaryTag.toLowerCase()
    ) {
      routing = {
        ...routing,
        mode: 'choose',
        candidateTags: [lastLineageTag, routing.primaryTag],
      };
    }

    const scriptPath = path.resolve(pluginRoot, 'scripts', 'apply-sync.mjs');
    const systemMessage = buildTitleSyncSystemMessage({
      scriptPath,
      dataDir,
      conversationId,
      rev: effectiveRev,
      lastAutoTitle: existing?.lastAutoTitle ?? null,
      routing,
      includeDrain: false,
    });

    return {
      injectSteps: [{ systemMessage: { systemMessage } }],
    };
  } finally {
    store.close();
  }
}

/** Passive Stop hook: persist latest TranscriptSignals only; always returns "{}". */
export function handleStopEvent(input: StopHookInput, options?: StopHandlerOptions): StopHookOutput {
  const { env, dataDir, projectsDir } = resolveHookPaths(options);
  if (!shouldHandleStopEvent(input, env)) return {};

  const conversationId = input.conversationId?.trim() || env.ANTIGRAVITY_CONVERSATION_ID?.trim() || '';
  const store = new CompassStore(path.join(dataDir, 'index.db'));
  try {
    const existing = store.getSession(conversationId);
    if (existing?.ephemeral) return {};

    const wsCtx = resolveWorkspaceContext(input.workspacePaths, input.cwd, projectsDir);
    const signals = extractTranscriptSignals(input.transcriptPath);
    const userLastInput = isPureSystemWakeupInput(input.lastUserInput) ? undefined : input.lastUserInput;
    const cleanedFirst = cleanPromptText(signals.firstUserPrompt);
    const cleanedLast = cleanPromptText(userLastInput);
    const effectivePrompt = cleanedFirst || cleanedLast || existing?.firstPrompt || '';
    const branch = resolveEffectiveBranch(wsCtx.gitBranchHint, effectivePrompt) ?? existing?.gitBranch ?? null;
    const userTurnCount = Math.max(signals.userTurnCount, existing?.userTurnCount ?? 0);
    const mergedFiles = mergeUniqueStrings(existing?.touchedFiles, signals.touchedFiles);
    const mergedEntities = mergeUniqueStrings(existing?.entities, signals.entities);
    const effectiveRev = existing ? Math.max(existing.rev, existing.stage) : 0;

    store.upsertSession({
      conversationId,
      projectId: wsCtx.projectId ?? existing?.projectId ?? null,
      projectName: wsCtx.projectName ?? existing?.projectName ?? null,
      gitBranch: branch,
      firstPrompt: effectivePrompt || null,
      touchedFiles: mergedFiles,
      entities: mergedEntities,
      userTurnCount,
      rev: effectiveRev,
      locked: existing?.locked ?? false,
    });

    return {};
  } finally {
    store.close();
  }
}

/** CLI entrypoint for Antigravity PreInvocation/Stop hooks: fails open with "{}" on any error. */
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
    const record = parsed as Record<string, unknown>;
    const isPreInvocation =
      record.hookEventName === 'PreInvocation' ||
      (record.hookEventName === undefined && typeof record.invocationNum === 'number');
    const result = isPreInvocation
      ? handlePreInvocationEvent(parsed as PreInvocationHookInput)
      : handleStopEvent(parsed as StopHookInput);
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
