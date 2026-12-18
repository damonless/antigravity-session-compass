export const IGNORED_BRANCHES = new Set([
  'main',
  'master',
  'head',
  'develop',
  'dev',
  'default',
  '当前',
  '这个',
  '那个',
  '哪个',
  '公版',
  '该',
  '主',
  '分支',
]);

export const CHINESE_ACTION_VERBS = new Set([
  '排查',
  '修改',
  '查看',
  '同步',
  '合并',
  '切换',
  '提交',
  '测试',
  '调试',
  '分析',
  '修复',
  '处理',
  '开发',
  '回滚',
  '重构',
  '评审',
  '对比',
  '检查',
  '定位',
  '梳理',
  '确认',
  '验证',
]);

const PURE_CJK_RE = /^[\u4e00-\u9fff]+$/;
const FILE_EXTENSION_RE = /\.(?:md|ts|tsx|js|mjs|cjs|json|py|c|h|cpp|hpp|css|html|yml|yaml|sql|sh|ps1|txt|log|png|jpg|jpeg|svg|webp)$/i;
const EXPLICIT_SEPARATOR_RE = /(?:分支|branch)[\s:：=/\-_"'`]+/i;
const DEFAULT_BRANCH_PATTERNS = [
  /(?:分支|branch)[\s:：=/\-_"'`]+([A-Za-z0-9_.\-\/]{2,48})/i,
  /\b((?:feat|fix|bugfix|hotfix|chore|refactor|release)\/[A-Za-z0-9_.-]{2,48})(?!\/)\b/i,
];

export function isGluedChineseBranchKeyword(fullMatch: string, captured: string): boolean {
  const trimmed = captured.trim();
  if (!trimmed) return true;
  if (IGNORED_BRANCHES.has(trimmed.toLowerCase())) return true;
  if (CHINESE_ACTION_VERBS.has(trimmed)) return true;

  if (PURE_CJK_RE.test(trimmed)) {
    // Reject zero-separator glued Chinese prose like "分支排查" -> "排查".
    if (/^(?:分支|branch)/i.test(fullMatch.trim()) && !EXPLICIT_SEPARATOR_RE.test(fullMatch)) {
      return true;
    }
    if (trimmed.length <= 2) return true;
  }
  return false;
}

export function normalizeBranchName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^refs\/heads\//i, '').replace(/^['"`]|['"`]$/g, '');
  if (!cleaned || IGNORED_BRANCHES.has(cleaned.toLowerCase())) return null;
  if (CHINESE_ACTION_VERBS.has(cleaned)) return null;
  if (FILE_EXTENSION_RE.test(cleaned)) return null;
  return cleaned;
}

export function extractBranchFromText(
  text: string | null | undefined,
  customRegexes: RegExp[] = []
): string | null {
  if (!text) return null;
  const patterns = customRegexes.length > 0 ? [...customRegexes, ...DEFAULT_BRANCH_PATTERNS] : DEFAULT_BRANCH_PATTERNS;

  for (const regex of patterns) {
    const match = text.match(regex);
    if (!match) continue;
    const captured = (match[1] ?? match[0] ?? '').trim();
    if (!captured) continue;
    if (isGluedChineseBranchKeyword(match[0], captured)) continue;
    const normalized = normalizeBranchName(captured);
    if (normalized) return normalized;
  }
  return null;
}

export function resolveEffectiveBranch(
  gitBranchHint: string | null | undefined,
  promptText: string | null | undefined,
  customRegexes: RegExp[] = []
): string | null {
  const fromHint = normalizeBranchName(gitBranchHint);
  if (fromHint) return fromHint;
  return extractBranchFromText(promptText, customRegexes);
}
