import path from 'node:path';
import { DEFAULT_RULES } from '../rules/rules-loader.js';
import { normalizeFinalTitle } from '../rules/title-normalizer.js';
import { cleanPromptText, isLowValuePrompt, synthesizeTitle } from '../rules/title-synthesizer.js';
import type { RenameRulesConfig } from '../rules/types.js';

export interface Stage2RefineInput {
  conversationId: string;
  projectName?: string | null;
  gitBranch?: string | null;
  currentTitle?: string | null;
  firstPrompt?: string | null;
  lastUserInput?: string | null;
  userTurnCount?: number;
  touchedFiles?: string[];
  entities?: string[];
}

export interface Stage2RefineOutput {
  title: string;
  tags: string[];
  outcomeSummary: string;
}

export interface Stage2RefineResult extends Stage2RefineOutput {
  source: 'ai' | 'fallback';
  fallbackReason?: string;
  durationMs: number;
  model?: string;
}

const ALLOWED_KEYS = new Set(['title', 'tags', 'outcomeSummary']);
const BRACKET_PREFIX_RE = /^(【[^【】]+】)/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - 1).trimEnd() + '…';
}

function normalizeTags(candidates: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    const cleaned = collapseWhitespace(raw).slice(0, 24).trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 5) break;
  }
  return out;
}

function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced?.[1] ? fenced[1].trim() : trimmed;
}

/** Determine whether a session has enough semantic signal for Stage 2 refinement. */
export function hasStage2Signal(input: {
  userTurnCount: number;
  touchedFiles: string[];
  entities: string[];
  lastUserInput?: string | null;
}): boolean {
  if (input.userTurnCount < 2) return false;
  if (input.touchedFiles.length > 0 || input.entities.length > 0) return true;
  if (input.userTurnCount >= 3) {
    const cleaned = cleanPromptText(input.lastUserInput);
    return Boolean(cleaned) && !isLowValuePrompt(cleaned, input.userTurnCount);
  }
  return false;
}

/** Build deterministic fallback title, tags, and outcome summary without AI calls. */
export function buildStage2Fallback(
  input: Stage2RefineInput,
  rules: RenameRulesConfig = DEFAULT_RULES
): Stage2RefineOutput {
  const synth = synthesizeTitle({
    conversationId: input.conversationId,
    projectName: input.projectName,
    gitBranchHint: input.gitBranch,
    currentTitle: input.currentTitle,
    firstPrompt: input.firstPrompt || input.lastUserInput || '',
    userTurnCount: input.userTurnCount ?? 2,
    touchedFiles: input.touchedFiles,
    entities: input.entities,
  }, rules);

  const fileTags = (input.touchedFiles ?? [])
    .map((file) => {
      const base = path.posix.basename(file.replace(/\\/g, '/'));
      const ext = path.posix.extname(base);
      return ext ? base.slice(0, -ext.length) : base;
    })
    .filter(Boolean)
    .slice(0, 2);

  const tags = normalizeTags([...(input.entities ?? []), ...(synth.branch ? [synth.branch] : []), ...fileTags]);
  const rawSummary =
    cleanPromptText(input.lastUserInput) || cleanPromptText(input.firstPrompt) ||
    collapseWhitespace(synth.topic) || '已完成会话初步整理';

  return {
    title: normalizeFinalTitle(synth.title, { maxVisualWidth: 48 }),
    tags,
    outcomeSummary: truncateText(collapseWhitespace(rawSummary), 140),
  };
}

function buildAliasesHint(input: Stage2RefineInput, rules: RenameRulesConfig): string | null {
  const hints: string[] = [];
  const rawProject = (input.projectName ?? '').trim().toLowerCase();
  const aliasEntries = Object.entries(rules.projectAliases ?? {});
  aliasEntries.sort(([a], [b]) => {
    const aMatch = rawProject && a.toLowerCase() === rawProject ? -1 : 0;
    const bMatch = rawProject && b.toLowerCase() === rawProject ? -1 : 0;
    return aMatch - bMatch;
  });
  for (const [k, v] of aliasEntries.slice(0, 6)) {
    hints.push(`${k}=>${v}`);
  }

  const haystack = `${input.projectName ?? ''} ${input.firstPrompt ?? ''} ${input.lastUserInput ?? ''}`.toLowerCase();
  for (const rule of rules.multiRepoRules ?? []) {
    if (rule.modelMatchers.some((m) => haystack.includes(m.toLowerCase()))) {
      hints.push(`${rule.displayName}[${rule.modelMatchers.slice(0, 3).join('/')}]`);
    }
  }
  return hints.length > 0 ? hints.join(', ') : null;
}

/** Build a compact structured prompt for Stage 2B headless refinement. */
export function buildStage2Prompt(
  input: Stage2RefineInput,
  fallback: Stage2RefineOutput,
  rules: RenameRulesConfig = DEFAULT_RULES
): string {
  const expectedPrefix = fallback.title.match(BRACKET_PREFIX_RE)?.[1] ?? '';
  const firstPrompt = truncateText(cleanPromptText(input.firstPrompt) || collapseWhitespace(input.firstPrompt ?? ''), 400);
  const lastUserInput = truncateText(cleanPromptText(input.lastUserInput) || collapseWhitespace(input.lastUserInput ?? ''), 300);
  const files = (input.touchedFiles ?? []).slice(0, 10);
  const entities = (input.entities ?? []).slice(0, 10);
  const aliasesHint = buildAliasesHint(input, rules);

  return [
    'Refine this coding session metadata into high-entropy, concise search fields.',
    'Output ONLY valid JSON matching {"title","tags","outcomeSummary"} with no extra keys.',
    `Project: ${input.projectName?.trim() || 'General'}`,
    `GitBranch: ${input.gitBranch?.trim() || 'none'}`,
    `DefaultFormat: ${rules.defaultFormat}`,
    `IncludeGitBranch: ${rules.includeGitBranch ? 'true' : 'false'}`,
    ...(aliasesHint ? [`AliasesHint: ${aliasesHint}`] : []),
    `RequiredTitlePrefix: ${expectedPrefix || 'none'}`,
    `FallbackTitle: ${fallback.title}`,
    `FirstPrompt: ${firstPrompt || 'none'}`,
    `LastUserInput: ${lastUserInput || 'none'}`,
    `TouchedFiles: ${files.length > 0 ? files.join(', ') : 'none'}`,
    `Entities: ${entities.length > 0 ? entities.join(', ') : 'none'}`,
    'Constraints: write concise Chinese topic/outcome; title <= 28 chars (visual width <= 48) preserving RequiredTitlePrefix; tags <= 5 items (each <= 24 chars); outcomeSummary 1 Chinese sentence <= 140 chars.',
  ].join('\n');
}

/** Parse and strictly validate stdout returned by headless `agy -p --output-format json`. */
export function parseAndValidateStage2Output(
  rawStdout: string,
  fallbackTitlePrefix?: string
): { ok: true; data: Stage2RefineOutput } | { ok: false; error: string } {
  const trimmed = rawStdout.trim();
  if (!trimmed) return { ok: false, error: 'empty_output' };

  let outer: unknown;
  try { outer = JSON.parse(trimmed); } catch (err) {
    return { ok: false, error: `invalid_outer_json:${err instanceof Error ? err.message : String(err)}` };
  }
  if (!isPlainObject(outer)) return { ok: false, error: 'outer_not_object' };
  if (outer.status === 'ERROR') {
    const detail = typeof outer.error === 'string' && outer.error.trim() ? outer.error.trim() : 'status_error';
    return { ok: false, error: `agy_error:${detail}` };
  }

  let payload: Record<string, unknown>;
  if (isPlainObject(outer.structured_output)) {
    payload = outer.structured_output;
  } else if (typeof outer.response === 'string') {
    try {
      const inner = JSON.parse(stripJsonFences(outer.response));
      if (!isPlainObject(inner)) return { ok: false, error: 'response_not_object' };
      payload = inner;
    } catch (err) {
      return { ok: false, error: `invalid_response_json:${err instanceof Error ? err.message : String(err)}` };
    }
  } else {
    payload = outer;
  }

  for (const key of Object.keys(payload)) {
    if (!ALLOWED_KEYS.has(key)) return { ok: false, error: `unexpected_key:${key}` };
  }
  if (typeof payload.title !== 'string') return { ok: false, error: 'invalid_title_type' };
  const cleanedTitle = collapseWhitespace(payload.title);
  if (cleanedTitle.length < 2) return { ok: false, error: 'title_too_short' };

  const title = normalizeFinalTitle(cleanedTitle, {
    requiredPrefix: fallbackTitlePrefix,
    maxVisualWidth: 48,
  });
  if (title.length < 2) return { ok: false, error: 'title_too_short' };

  if (!Array.isArray(payload.tags) || payload.tags.some((item) => typeof item !== 'string')) {
    return { ok: false, error: 'invalid_tags' };
  }
  if (typeof payload.outcomeSummary !== 'string') return { ok: false, error: 'invalid_outcome_type' };
  const outcomeSummary = truncateText(collapseWhitespace(payload.outcomeSummary), 140);
  if (!outcomeSummary) return { ok: false, error: 'empty_outcome_summary' };

  return { ok: true, data: { title, tags: normalizeTags(payload.tags as string[]), outcomeSummary } };
}

/** Build the Stage 2A hot-context instruction for PreInvocation hooks. */
export function buildStage2AContinuationReason(params: {
  command: string;
  fallbackTitle: string;
  prefix: string;
  touchedFiles: string[];
  entities: string[];
}): string {
  const bracketPrefix = params.prefix.startsWith('【') ? params.prefix : `【${params.prefix}】`;
  return [
    `[antigravity-session-compass] Stage 2A semantic refinement queued (once per session; signals: ${params.touchedFiles.length} files, ${params.entities.length} entities).`,
    `Keep required prefix ${bracketPrefix} and keep refined title <= 28 chars (fallback: "${params.fallbackTitle}").`,
    'Silently run this single command via run_command BEFORE writing your final user-facing reply, and do NOT mention it in your reply:',
    `${params.command} --stage 2 --title '<refined title>' --tags '<tag1,tag2>' --outcome '<1-sentence outcome>'`,
    "Note: if title/outcome contains quotes or '$', pass --meta-b64 <base64-utf8-json> instead.",
  ].join('\n');
}
