import { compileMultiRepoRules } from './rules-loader.js';
import { resolveEffectiveBranch } from './branch-guard.js';
import {
  isValidTicketEntity,
  normalizeFinalTitle,
  truncateVisualWidth,
  visualWidth,
} from './title-normalizer.js';
import type { RenameRulesConfig, SynthesizeInput, SynthesizeResult } from './types.js';

export {
  isValidTicketEntity,
  normalizeFinalTitle,
  truncateVisualWidth,
  visualWidth,
} from './title-normalizer.js';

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
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*$/i, '');

  const goalMatch = text.match(/(?:^|\n)\s*[-*•]?\s*核心目标\s*[:：]\s*(.+)/);
  if (goalMatch?.[1]) {
    text = goalMatch[1];
  } else if (/(?:^|\s)\/?project-handoff\s+恢复[。.!！]?\s*(?:[-*•]?\s*)?项目工作区\s*[:：]/i.test(text)) {
    text = text.replace(/^[\s\S]*?恢复[。.!！]?\s*/i, '');
  }

  text = text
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
  const head = cleanedPrompt.slice(0, 24);
  for (const [pattern, verb] of ACTION_RULES) {
    if (pattern.test(head)) return verb;
  }
  return '';
}

export function abbreviateProjectName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'General';
  if (trimmed.length <= 12 && visualWidth(trimmed) <= 16) return trimmed;
  const segments = trimmed.split(/[-_\s./]+/).filter(Boolean);
  if (segments.length >= 2) {
    return segments.map((s) => (Array.from(s)[0] ?? '').toUpperCase()).join('').slice(0, 6);
  }
  const camelParts = trimmed.match(/[A-Z][a-z0-9]*/g);
  if (camelParts && camelParts.length >= 2) {
    return camelParts.map((s) => s[0]!.toUpperCase()).join('').slice(0, 6);
  }
  return truncateVisualWidth(trimmed, 16);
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
    label: aliased || abbreviateProjectName(rawProject || 'General'),
    matchedRuleId: null,
    customBranchRegexes: [],
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deriveTopic(
  cleanedPrompt: string,
  action: string,
  entities: string[],
  maxTopicWidth: number,
  currentTitle?: string | null,
  rawProjectName?: string | null
): string {
  const existingBody = currentTitle?.trim().match(BRACKET_TITLE_RE)?.[2]?.trim();
  let topic = cleanedPrompt || existingBody || '会话整理';
  const rawProj = (rawProjectName ?? '').trim();
  if (rawProj && rawProj.length > 4) {
    topic = topic.replace(new RegExp(escapeRegExp(rawProj), 'gi'), ' ').replace(/\s+/g, ' ').trim();
  }
  if (action && topic.startsWith(action)) {
    topic = topic.slice(action.length).replace(/^[\s:：,，]+/, '');
  }

  const base = topic || cleanedPrompt || existingBody || '会话整理';
  const firstTicket = entities.find((e) => isValidTicketEntity(e));
  if (firstTicket) {
    if (base.includes(firstTicket) && visualWidth(base) <= maxTopicWidth) {
      return base;
    }
    const ticketCost = visualWidth(firstTicket) + 1;
    if (maxTopicWidth >= ticketCost + 3) {
      const cleanedBase = base.includes(firstTicket)
        ? base.replace(new RegExp(escapeRegExp(firstTicket), 'g'), ' ').replace(/\s+/g, ' ').trim()
        : base;
      if (!cleanedBase) return truncateVisualWidth(firstTicket, maxTopicWidth);
      const prefixTopic = truncateVisualWidth(cleanedBase, maxTopicWidth - ticketCost);
      return `${prefixTopic} ${firstTicket}`;
    }
  }

  return truncateVisualWidth(base, maxTopicWidth);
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
  const branch = resolveEffectiveBranch(input.gitBranchHint, cleanedPrompt, customBranchRegexes);

  const rawPrefix = rules.includeGitBranch && branch ? `${label} · ${branch}` : label;
  const prefix = truncateVisualWidth(rawPrefix, rules.includeGitBranch ? 24 : 16);
  const action = lowValue ? '' : detectActionVerb(cleanedPrompt);
  const rawBase = cleanedPrompt || '会话整理';
  const hasActionPrefix = Boolean(action && !/^(?:完成|继续|恢复)/.test(rawBase));
  const actionVisualCost = hasActionPrefix ? visualWidth(action) + 1 : 0;
  const plainBodyBudget = Math.max(12, 48 - (4 + visualWidth(prefix)));
  const topicBudget = Math.max(10, plainBodyBudget - actionVisualCost);

  const topic = lowValue && current
    ? truncateVisualWidth(current, plainBodyBudget)
    : deriveTopic(cleanedPrompt, action, input.entities ?? [], topicBudget, current, input.projectName);

  const bodyWithAction = action && !topic.startsWith(action) && !/^(?:完成|继续|恢复)/.test(topic)
    ? `${action} ${topic}`
    : topic;
  const primary = normalizeFinalTitle(`【${prefix}】${bodyWithAction}`, { maxVisualWidth: 48 });
  const withoutAction = normalizeFinalTitle(
    `【${prefix}】${truncateVisualWidth(topic, plainBodyBudget)}`,
    { maxVisualWidth: 48 }
  );

  const altPrefix = branch && !rules.includeGitBranch
    ? truncateVisualWidth(`${label} · ${branch}`, 24)
    : truncateVisualWidth(label, 16);
  const altBudget = Math.max(12, 48 - (4 + visualWidth(altPrefix)));
  const withBranch = normalizeFinalTitle(
    branch && !rules.includeGitBranch
      ? `【${altPrefix}】${truncateVisualWidth(topic, altBudget)}`
      : `【${altPrefix}】${bodyWithAction}`,
    { maxVisualWidth: 48 }
  );

  const candidates = Array.from(new Set([primary, withoutAction, withBranch])).slice(0, 3);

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
