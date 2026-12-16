import { compileMultiRepoRules } from './rules-loader.js';
import { resolveEffectiveBranch } from './branch-guard.js';
import type { RenameRulesConfig, SynthesizeInput, SynthesizeResult } from './types.js';

const BRACKET_TITLE_RE = /^【([^【】]{1,34})】\s*(.+)$/;
const PLACEHOLDER_TAG_RE = /^(?:new|untitled|chat|session|general|default|待定|未命名|新会话)$/i;
const LOW_VALUE_RE = /^(?:你好|您好|hi|hello|hey|ok|okay|好的|收到|谢谢|感谢|继续|继续上次|test|测试|ping|1|嗯|哦)[!！。.?\s]*$/i;

const ACTION_RULES: Array<[RegExp, string]> = [
  [/修复|fix|bug|报错|异常|崩溃|超时|失败/i, '修复'],
  [/排查|定位|debug|诊断|为啥|为什么|原因/i, '排查'],
  [/调研|头脑风暴|可行性|对比|research|spike/i, '调研'],
  [/设计|架构|方案|prd|规划|蓝图/i, '设计'],
  [/重构|refactor|清理|瘦身|拆分/i, '重构'],
  [/评审|review|审计|audit|挑刺/i, '评审'],
  [/迁移|移植|同步|sync|port/i, '迁移'],
  [/新增|实现|开发|搭建|建仓|feat|add|implement/i, '实现'],
  [/优化|性能|加速|perf|optimize/i, '优化'],
  [/测试|单测|回归|验收|test|verify/i, '测试'],
  [/文档|readme|doc|说明/i, '文档'],
];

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
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/@\[[^\]]+\]/g, ' ')
    .replace(/file:\/\/\/[^\s]+/gi, ' ')
    .replace(/[A-Za-z]:\\[^\s]+/g, ' ')
    .replace(/^\/[a-z0-9_-]+\s*/i, '')
    .replace(/^[#>*\-\d.]+\s+/gm, '')
    .replace(/\s+/g, ' ')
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

export function detectActionVerb(cleanedPrompt: string): string {
  for (const [pattern, verb] of ACTION_RULES) {
    if (pattern.test(cleanedPrompt)) return verb;
  }
  return '';
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - 1).trimEnd() + '…';
}

function resolveProjectLabel(
  input: SynthesizeInput,
  rules: RenameRulesConfig,
  cleanedPrompt: string
): { label: string; matchedRuleId: string | null; customBranchRegexes: RegExp[] } {
  const rawProject = (input.projectName ?? '').trim();
  const aliased = rawProject && rules.projectAliases[rawProject]
    ? rules.projectAliases[rawProject]
    : rawProject;

  const compiled = compileMultiRepoRules(rules.multiRepoRules);
  const haystack = `${rawProject} ${cleanedPrompt}`.toLowerCase();
  for (const rule of compiled) {
    const matched = rule.modelMatchers.some((m) => haystack.includes(m.toLowerCase()));
    if (matched) {
      return {
        label: rule.displayName,
        matchedRuleId: rule.id,
        customBranchRegexes: rule.compiledBranchRegexes,
      };
    }
  }

  return {
    label: aliased || 'General',
    matchedRuleId: null,
    customBranchRegexes: [],
  };
}

function deriveTopic(
  cleanedPrompt: string,
  action: string,
  entities: string[],
  currentTitle?: string | null
): string {
  const existingBody = currentTitle?.trim().match(BRACKET_TITLE_RE)?.[2]?.trim();
  const base = cleanedPrompt || existingBody || '会话整理';
  let topic = base;
  if (action && topic.startsWith(action)) {
    topic = topic.slice(action.length).replace(/^[\s:：,，]+/, '');
  }
  topic = truncateText(topic || base, 34);
  const firstTicket = entities.find((e) => /^[A-Z]{2,10}-\d+$/.test(e));
  if (firstTicket && !topic.includes(firstTicket) && topic.length + firstTicket.length + 1 <= 34) {
    topic = `${topic} ${firstTicket}`;
  }
  return topic;
}

export function synthesizeTitle(input: SynthesizeInput, rules: RenameRulesConfig): SynthesizeResult {
  const cleanedPrompt = cleanPromptText(input.firstPrompt);
  const lowValue = isLowValuePrompt(cleanedPrompt, input.userTurnCount ?? 1);
  const current = (input.currentTitle ?? '').trim();

  if ((rules.preserveExistingTag || rules.keepExistingBracketedPrefix) && isMeaningfulCustomBracketedTitle(current)) {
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
  const branch = rules.includeGitBranch
    ? resolveEffectiveBranch(input.gitBranchHint, cleanedPrompt, customBranchRegexes)
    : null;

  const rawPrefix = branch ? `${label} · ${branch}` : label;
  const prefix = truncateText(rawPrefix, 34);
  const action = lowValue ? '' : detectActionVerb(cleanedPrompt);
  const topic = lowValue && current ? truncateText(current, 34) : deriveTopic(cleanedPrompt, action, input.entities ?? [], current);

  const bodyWithAction = action && !topic.startsWith(action) ? `${action} ${topic}` : topic;
  const primary = `【${prefix}】${bodyWithAction}`;
  const withoutBranch = `【${truncateText(label, 34)}】${bodyWithAction}`;
  const conciseTopic = `【${prefix}】${truncateText(topic, 20)}`;

  const candidates = Array.from(new Set([primary, withoutBranch, conciseTopic])).slice(0, 3);

  return {
    title: primary,
    candidates,
    prefix,
    branch,
    action,
    topic,
    isLowValue: lowValue,
    preservedExisting: false,
    matchedRuleId,
  };
}
