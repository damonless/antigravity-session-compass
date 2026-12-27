import { compileMultiRepoRules } from './rules-loader.js';
import { resolveEffectiveBranch } from './branch-guard.js';
import {
  PLACEHOLDER_TAG_RE,
  normalizeFinalTitle,
  sanitizeBracketTag,
  truncateVisualWidth,
  visualWidth,
} from './title-normalizer.js';
import type { RenameRulesConfig, SynthesizeInput, SynthesizeResult } from './types.js';

export {
  extractBracketTag,
  hasCustomBracketPrefix,
  isValidTicketEntity,
  normalizeFinalTitle,
  sameBracketTag,
  sanitizeBracketTag,
  titleBigramSimilarity,
  truncateVisualWidth,
  visualWidth,
} from './title-normalizer.js';

const BRACKET_TITLE_RE = /^【([^【】]{1,34})】\s*(.+)$/;
const LOW_VALUE_RE = /^(?:你好|您好|hi|hello|hey|ok|okay|好的|收到|谢谢|感谢|继续|继续上次|test|测试|ping|1|嗯|哦)[!！。.?\s]*$/i;
const ARCHIVE_SUFFIX_RE = /(?:\s*\((?:archive|archived|bak|old|backup)\)|\s*\[(?:archive|archived|bak|old|backup)\]|[-_\s]+(?:archive|archived|bak|old|backup))$/i;
const GENERIC_TOOL_SUFFIX_RE = /-(?:agy-copilot|copilot|plugin|mcp|cli|app|agent)$/i;
const HANDOFF_LEADIN_RE =
  /^在\s*[^，,。]{2,40}?(?:基线|版本|分支)(?:（[^）]*）|\([^)]*\))?上(?:推进|继续|开展)\s*/u;
const CAPACITY_OR_ACRONYM_SEG_RE = /^(?:\d+[kKmMgG]|[A-Z0-9]{2,4})$/;

export function cleanPromptText(raw: string | null | undefined): string {
  if (!raw) return '';
  let text = String(raw);
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch?.[1]) {
    text = reqMatch[1];
  }
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*$/i, '')
    .replace(/(?:The following is a\s+<SYSTEM_MESSAGE>[^\n]*\n\s*)?<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ');

  const hasHandoffCue = /\/?project-handoff\b/i.test(text);

  // Strip leading/stacked slash commands and stray "/" tokens early while preserving newlines.
  for (let i = 0; i < 12; i += 1) {
    const next = text
      .replace(/(^|\s)\/[a-z][a-z0-9_:-]*\b/gi, '$1')
      .replace(/(^|\s)\/(?=\s|$)/g, '$1');
    if (next === text) break;
    text = next;
  }

  const goalMatch = text.match(/(?:^|\n)\s*[-*•]?\s*核心目标\s*[:：]\s*(.+)/);
  if (goalMatch?.[1]) {
    text = goalMatch[1];
  } else if (hasHandoffCue && /(?:^|\s)恢复[。.!！]?\s*(?:[-*•]?\s*)?项目工作区\s*[:：]/i.test(text)) {
    text = text.replace(/^[\s\S]*?恢复[。.!！]?\s*/i, '');
  }

  text = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/@\[[^\]]+\]/g, ' ')
    .replace(/file:\/\/\/[^\s]+/gi, ' ')
    .replace(/[A-Za-z]:[\\/][^\s,，。；;]+/g, ' ');

  text = text
    .replace(/^[#>*\-\d.]+\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

  text = text
    .replace(/^(?:请查看@?你的会话了解背景|请查看该会话了解背景|查看@?该会话了解背景|查看该会话了解背景)[，,。:：\s]*/i, '')
    .replace(/^[A-Za-z0-9_.-]{2,36}\s*分支[。，,：:\s]+/i, '')
    .replace(HANDOFF_LEADIN_RE, '')
    .replace(/[？?。！!]+$/g, '')
    .trim();

  return text;
}

export function isMeaningfulCustomBracketedTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  const m = title.trim().match(BRACKET_TITLE_RE);
  if (!m) return false;
  const tag = (m[1] ?? '').trim();
  const body = (m[2] ?? '').trim();
  if (!tag || PLACEHOLDER_TAG_RE.test(tag)) return false;
  return body.length >= 2;
}

export function isLowValuePrompt(cleanedPrompt: string, userTurnCount = 1): boolean {
  if (userTurnCount <= 0) return true;
  if (!cleanedPrompt || cleanedPrompt.length <= 2) return true;
  return LOW_VALUE_RE.test(cleanedPrompt);
}

export function abbreviateProjectName(name: string): string {
  let cleaned = String(name ?? '').trim();
  if (!cleaned) return 'General';
  cleaned = cleaned.replace(ARCHIVE_SUFFIX_RE, '').trim() || cleaned;

  const toolStripped = cleaned.replace(GENERIC_TOOL_SUFFIX_RE, '').trim();
  if (
    toolStripped &&
    toolStripped !== cleaned &&
    !/[-_\s./]/.test(toolStripped) &&
    visualWidth(toolStripped) <= 12
  ) {
    return toolStripped;
  }

  if (cleaned.length <= 10 && visualWidth(cleaned) <= 12) return cleaned;

  const segments = cleaned.split(/[-_\s./()\[\]]+/).filter(Boolean);
  if (segments.length >= 2) {
    const abbr = segments
      .map((s) => (CAPACITY_OR_ACRONYM_SEG_RE.test(s) ? s.toUpperCase() : (Array.from(s)[0] ?? '').toUpperCase()))
      .join('')
      .slice(0, 8);
    if (abbr.length >= 2) return abbr;
  }
  const camelParts = cleaned.match(/[A-Z]{2,4}(?![a-z])|[A-Z][a-z0-9]*/g);
  if (camelParts && camelParts.length >= 2) {
    return camelParts
      .map((s) => (CAPACITY_OR_ACRONYM_SEG_RE.test(s) ? s.toUpperCase() : s[0]!.toUpperCase()))
      .join('')
      .slice(0, 8);
  }
  return truncateVisualWidth(cleaned, 12);
}

function findProjectAlias(rawProject: string, aliases: Record<string, string>): string | null {
  if (!rawProject) return null;
  if (aliases[rawProject]) return aliases[rawProject];
  const lower = rawProject.toLowerCase();
  for (const [k, v] of Object.entries(aliases)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function resolveProjectLabel(
  input: SynthesizeInput,
  rules: RenameRulesConfig,
  cleanedPrompt: string
): { label: string; matchedRuleId: string | null; customBranchRegexes: RegExp[] } {
  const rawProject = (input.projectName ?? '').trim();
  const aliased = findProjectAlias(rawProject, rules.projectAliases);

  const compiled = compileMultiRepoRules(rules.multiRepoRules);
  const haystack = `${rawProject} ${cleanedPrompt}`.toLowerCase();
  for (const rule of compiled) {
    if (rule.modelMatchers.some((m) => haystack.includes(m.toLowerCase()))) {
      return {
        label: rule.displayName,
        matchedRuleId: rule.id,
        customBranchRegexes: rule.compiledBranchRegexes,
      };
    }
  }

  return {
    label: aliased || abbreviateProjectName(rawProject || 'General'),
    matchedRuleId: null,
    customBranchRegexes: [],
  };
}

function isUsableSummaryText(text: string | null | undefined): text is string {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length < 2) return false;
  if (trimmed.startsWith('/') || trimmed.includes('…') || trimmed.includes('请查看@')) return false;
  if (PLACEHOLDER_TAG_RE.test(trimmed)) return false;
  return !isLowValuePrompt(trimmed, 2);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deriveTopic(
  preferredSummary: string | null,
  cleanedPrompt: string,
  maxTopicWidth: number,
  rawProjectName?: string | null
): string {
  let topic = preferredSummary || cleanedPrompt || '会话整理';
  const rawProj = (rawProjectName ?? '').trim();
  if (rawProj && rawProj.length > 4) {
    topic = topic.replace(new RegExp(escapeRegExp(rawProj), 'gi'), ' ').replace(/\s+/g, ' ').trim();
  }
  if (!topic) topic = preferredSummary || cleanedPrompt || '会话整理';
  return truncateVisualWidth(topic, maxTopicWidth);
}

export function synthesizeTitle(input: SynthesizeInput, rules: RenameRulesConfig): SynthesizeResult {
  const cleanedPrompt = cleanPromptText(input.firstPrompt);
  const lowValue = isLowValuePrompt(cleanedPrompt, input.userTurnCount ?? 1);
  const current = (input.currentTitle ?? '').trim();

  if (
    (rules.preserveExistingTag || rules.keepExistingBracketedPrefix) &&
    isMeaningfulCustomBracketedTitle(current)
  ) {
    const match = current.match(BRACKET_TITLE_RE)!;
    return {
      title: current,
      candidates: [current],
      prefix: (match[1] ?? '').trim(),
      branch: null,
      action: '',
      topic: (match[2] ?? '').trim(),
      isLowValue: lowValue,
      preservedExisting: true,
      matchedRuleId: null,
    };
  }

  const { label, matchedRuleId, customBranchRegexes } = resolveProjectLabel(input, rules, cleanedPrompt);
  const branch = resolveEffectiveBranch(input.gitBranchHint, cleanedPrompt, customBranchRegexes);

  const allowBranch = Boolean(
    rules.includeGitBranch &&
    branch &&
    visualWidth(`${label} · ${branch}`) <= 14
  );
  const prefix = sanitizeBracketTag(allowBranch ? `${label} · ${branch}` : label) || 'General';
  const bodyBudget = Math.max(10, 40 - (4 + visualWidth(prefix)));

  const currentUnbracketed = current && !current.includes('【') ? current : null;
  const preferredSummary = isUsableSummaryText(input.remoteSummary)
    ? cleanPromptText(input.remoteSummary)
    : isUsableSummaryText(currentUnbracketed)
      ? cleanPromptText(currentUnbracketed)
      : null;

  const topic = lowValue && !preferredSummary && current
    ? truncateVisualWidth(current, bodyBudget)
    : deriveTopic(preferredSummary, cleanedPrompt, bodyBudget, input.projectName);

  const primary = normalizeFinalTitle(`【${prefix}】${topic}`, { maxVisualWidth: 40 });
  const candidates = [primary];

  return {
    title: primary,
    candidates,
    prefix,
    branch,
    action: '',
    topic,
    isLowValue: lowValue && !preferredSummary,
    preservedExisting: false,
    matchedRuleId,
  };
}
