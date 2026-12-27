import { PLACEHOLDER_TAG_RE, extractBracketTag, isPlaceholderTag } from './title-normalizer.js';
import { abbreviateProjectName } from './title-synthesizer.js';
import type { LearnedExemplar, StaticPreferencesConfig } from './types.js';

export { PLACEHOLDER_TAG_RE, isPlaceholderTag };

export const NEUTRAL_ESCAPE_TAG_RE = /^(?:scratch|temp|tmp|general|default|通用)$/i;
export const JACCARD_MATCH_THRESHOLD = 0.60;
export const JACCARD_LOCK_THRESHOLD = 0.75;
export const JACCARD_LOCK_MARGIN = 0.20;

const LINE_DESIGNATOR_RE = /^[LlRrCcUuQqDdJj]\d{1,5}$/;
const LINE_RANGE_RE = /^L\d+-\d+$/i;
const HEX_HASH_RE = /^[0-9a-f]{7,40}$/i;
const PURE_DIGITS_RE = /^\d+$/;
const CAPACITY_RANGE_RE = /(?<![A-Za-z0-9])(\d+)\s*[-_]\s*(\d+[kKmMgG])([hHlL])?(?![A-Za-z0-9])/g;
const ASCII_RUN_RE = /[A-Za-z0-9][A-Za-z0-9_.-]*/g;
const CJK_RUN_RE = /[\u4e00-\u9fff]+/g;
const CJK_FILLER_SPLIT_RE =
  /(?:请查看|为什么|有没有|这个|那个|这些|那些|怎么|如何|什么|哪些|请问|帮我|帮忙|查看|了解|现在|目前|已经|一个|可以|需要|是否|一下|的|了|是|在|和|与|及|或|把|将|被|给|对|从|向|到)+/u;

const ARCHIVE_SUFFIX_RE =
  /(?:\s*\((?:archive|archived|bak|old|backup)\)|\s*\[(?:archive|archived|bak|old|backup)\]|[-_\s]+(?:archive|archived|bak|old|backup))$/i;
const GENERIC_TOOL_SUFFIX_RE = /-(?:agy-copilot|copilot|plugin|mcp|cli|app|agent)$/i;
const TOPOLOGY_MODIFIER_RE = /(?:^|[-_\s])(?:hv|lv|mv|single|dual|three|ctr|center|main)(?=$|[-_\s])/gi;

const ASCII_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'have', 'what', 'how', 'fix', 'bug',
  'main', 'master', 'dev', 'branch',
  'http', 'https', 'file', 'users', 'administrator', 'desktop', 'projects',
  'gemini', 'antigravity', 'brain', 'scratch', 'commit', 'origin',
]);

const CJK_STOPWORDS = new Set([
  '分支', '问题', '背景', '以及', '修改', '设置', '优化', '对比', '分析', '排查', '检查',
  '版本', '功能', '逻辑', '会话',
]);

export interface ExtractCueTokensOptions {
  boostText?: string | null;
  maxAscii?: number;
  maxCjk?: number;
}

export function isNeutralEscapeTag(tag: string | null | undefined): boolean {
  const trimmed = String(tag ?? '').trim();
  return Boolean(trimmed) && NEUTRAL_ESCAPE_TAG_RE.test(trimmed);
}

export function normalizeWorkspaceBase(projectName: string): string {
  return projectName
    .replace(ARCHIVE_SUFFIX_RE, '')
    .trim()
    .toLowerCase();
}

export function isHomologousTag(projectName: string, tag: string): boolean {
  const ws = projectName.trim();
  const cleanTag = tag.trim();
  if (!ws || cleanTag.length < 2) return false;
  const abbr = abbreviateProjectName(ws).toLowerCase();
  const wsBase = normalizeWorkspaceBase(ws);
  const tagLower = cleanTag.toLowerCase();

  if (tagLower === abbr) return true;
  if (tagLower.startsWith(`${abbr}_`) || tagLower.startsWith(`${abbr}-`)) return true;
  if (wsBase.includes(tagLower) || (wsBase.length >= 2 && tagLower.includes(wsBase))) return true;
  if (computeWorkspaceTagJaccard(ws, cleanTag) >= JACCARD_MATCH_THRESHOLD) return true;
  return false;
}

function isNoiseAsciiToken(token: string): boolean {
  if (token.length < 2) return true;
  if (PURE_DIGITS_RE.test(token)) return true;
  if (LINE_RANGE_RE.test(token)) return true;
  if (LINE_DESIGNATOR_RE.test(token)) return true;
  if (HEX_HASH_RE.test(token)) return true;
  return ASCII_STOPWORDS.has(token.toLowerCase());
}

function addAsciiToken(
  token: string,
  target: string[],
  seenLower: Set<string>,
  maxAscii: number
): void {
  if (target.length >= maxAscii) return;
  const lower = token.toLowerCase();
  if (seenLower.has(lower) || isNoiseAsciiToken(token)) return;
  seenLower.add(lower);
  target.push(token);
}

function collectCueTokens(
  rawText: string | null | undefined,
  asciiOut: string[],
  seenAsciiLower: Set<string>,
  cjkOut: string[],
  seenCjk: Set<string>,
  maxAscii: number,
  maxCjk: number
): void {
  const cleaned = String(rawText ?? '').replace(/\\/g, '/');
  if (!cleaned) return;

  if (asciiOut.length < maxAscii) {
    for (const runMatch of cleaned.matchAll(ASCII_RUN_RE)) {
      if (asciiOut.length >= maxAscii) break;
      const run = runMatch[0];
      if (!run || run.length < 2 || LINE_RANGE_RE.test(run) || HEX_HASH_RE.test(run)) continue;

      // Preserve capacity ranges such as 1-3k and 6-10k before splitting on "-" or "_".
      const withoutRanges = run.replace(CAPACITY_RANGE_RE, (_, left: string, right: string) => {
        addAsciiToken(`${left}-${right}`.toLowerCase(), asciiOut, seenAsciiLower, maxAscii);
        return ' ';
      });

      for (const part of withoutRanges.split(/[._\-\s]+/)) {
        if (asciiOut.length >= maxAscii) break;
        if (part) addAsciiToken(part, asciiOut, seenAsciiLower, maxAscii);
      }
    }
  }

  if (cjkOut.length < maxCjk) {
    for (const runMatch of cleaned.matchAll(CJK_RUN_RE)) {
      if (cjkOut.length >= maxCjk) break;
      const segments = runMatch[0].split(CJK_FILLER_SPLIT_RE);
      for (const seg of segments) {
        if (cjkOut.length >= maxCjk) break;
        if (seg.length < 2) continue;
        if (seg.length <= 4) {
          if (!CJK_STOPWORDS.has(seg) && !seenCjk.has(seg)) {
            seenCjk.add(seg);
            cjkOut.push(seg);
          }
          continue;
        }
        // For >4-char content spans, take head and tail 2..3-char blocks to avoid mid-word cuts.
        const headLen = seg.length === 5 ? 3 : 2;
        const chunks = [seg.slice(0, headLen), seg.slice(-2)];
        for (const chunk of chunks) {
          if (cjkOut.length >= maxCjk) break;
          if (!CJK_STOPWORDS.has(chunk) && !seenCjk.has(chunk)) {
            seenCjk.add(chunk);
            cjkOut.push(chunk);
          }
        }
      }
    }
  }
}

export function extractCueTokens(
  text: string | null | undefined,
  options?: ExtractCueTokensOptions
): string[] {
  const maxAscii = Math.max(0, options?.maxAscii ?? 12);
  const maxCjk = Math.max(0, options?.maxCjk ?? 12);
  const asciiOut: string[] = [];
  const seenAsciiLower = new Set<string>();
  const cjkOut: string[] = [];
  const seenCjk = new Set<string>();

  if (options?.boostText) {
    collectCueTokens(options.boostText, asciiOut, seenAsciiLower, cjkOut, seenCjk, maxAscii, maxCjk);
  }
  collectCueTokens(text, asciiOut, seenAsciiLower, cjkOut, seenCjk, maxAscii, maxCjk);

  return [...asciiOut, ...cjkOut];
}

export function computeBlacklistedTags(exemplars: LearnedExemplar[]): Set<string> {
  const rejectedCount = new Map<string, number>();
  const activelyChosenCount = new Map<string, number>();

  for (const ex of exemplars) {
    const exTagLower = ex.tag.trim().toLowerCase();
    if (!exTagLower || isPlaceholderTag(ex.tag) || isNeutralEscapeTag(ex.tag)) continue;

    if (ex.source === 'bootstrap') {
      if (!isInheritedUnverifiedPrefix(ex)) {
        activelyChosenCount.set(exTagLower, (activelyChosenCount.get(exTagLower) ?? 0) + 1);
      }
      continue;
    }
    if (ex.source !== 'human_edit') continue;

    const oldTag = ex.oldAutoTitle ? extractBracketTag(ex.oldAutoTitle)?.tag?.trim() ?? '' : '';
    const oldTagLower = oldTag.toLowerCase();

    if (oldTag && oldTagLower !== exTagLower) {
      rejectedCount.set(oldTagLower, (rejectedCount.get(oldTagLower) ?? 0) + 1);
    }

    if (
      !ex.oldAutoTitle ||
      oldTagLower !== exTagLower ||
      isHomologousTag(ex.projectName ?? '', ex.tag)
    ) {
      activelyChosenCount.set(exTagLower, (activelyChosenCount.get(exTagLower) ?? 0) + 1);
    }
  }

  const blacklisted = new Set<string>();
  for (const [tagLower, count] of rejectedCount.entries()) {
    if (count >= 2 && (activelyChosenCount.get(tagLower) ?? 0) === 0) {
      blacklisted.add(tagLower);
    }
  }
  return blacklisted;
}

function tokenizeMorphemes(text: string): Set<string> {
  const out = new Set<string>();
  const masked = text
    .toLowerCase()
    .replace(CAPACITY_RANGE_RE, (_, left: string, right: string) => {
      out.add(`${left}-${right}`);
      return ' ';
    });
  for (const part of masked.split(/[-_\s./()\[\]]+/)) {
    const clean = part.trim();
    if (clean) out.add(clean);
  }
  return out;
}

export function computeWorkspaceTagJaccard(workspaceName: string, tag: string): number {
  const rawWs = String(workspaceName ?? '').trim();
  const rawTag = String(tag ?? '').trim();
  if (!rawWs || !rawTag) return 0;

  let wsClean = rawWs.replace(ARCHIVE_SUFFIX_RE, '').trim() || rawWs;
  wsClean = wsClean.replace(GENERIC_TOOL_SUFFIX_RE, '').trim() || wsClean;
  const wsWithoutMod = wsClean.replace(TOPOLOGY_MODIFIER_RE, ' ').trim();
  if (wsWithoutMod) wsClean = wsWithoutMod;

  const wsSet = tokenizeMorphemes(wsClean);
  const tagSet = tokenizeMorphemes(rawTag);
  if (wsSet.size === 0 || tagSet.size === 0) return 0;

  let intersection = 0;
  for (const token of wsSet) {
    if (tagSet.has(token)) intersection += 1;
  }
  const union = wsSet.size + tagSet.size - intersection;
  return union > 0 ? intersection / union : 0;
}

export function computeRecencyBonus(updatedAtIso: string, nowMs?: number): number {
  const ms = Date.parse(updatedAtIso);
  if (!Number.isFinite(ms)) return 0;
  const days = Math.max(0, ((nowMs ?? Date.now()) - ms) / 86_400_000);
  return 1.5 * Math.exp(-days / 45);
}

export function isInheritedUnverifiedPrefix(ex: LearnedExemplar): boolean {
  if (!ex.oldAutoTitle || !ex.projectName) return false;
  const oldTag = extractBracketTag(ex.oldAutoTitle)?.tag;
  return Boolean(oldTag && oldTag === ex.tag && !isHomologousTag(ex.projectName, ex.tag));
}

export function findJaccardSiblingMatches(
  rawWs: string,
  wsKey: string,
  activeExemplars: LearnedExemplar[],
  prefs: StaticPreferencesConfig,
  lockedWorkspaces: Map<string, string>,
  blockedTags: Set<string>
): Array<{ tag: string; jaccard: number; count: number }> {
  const knownTags = new Map<string, { tag: string; count: number }>();
  const addKnown = (rawTag: string): void => {
    const tag = rawTag.trim();
    const lower = tag.toLowerCase();
    if (!tag || blockedTags.has(lower) || isNeutralEscapeTag(tag) || isPlaceholderTag(tag)) return;
    const existing = knownTags.get(lower);
    if (existing) existing.count += 1;
    else knownTags.set(lower, { tag, count: 1 });
  };
  for (const ex of activeExemplars) {
    if (!isInheritedUnverifiedPrefix(ex)) addKnown(ex.tag);
  }
  for (const tag of Object.values(prefs.workspaceTags)) addKnown(tag);

  const lockedByOtherWs = new Set<string>();
  for (const [otherWsKey, tag] of lockedWorkspaces.entries()) {
    if (otherWsKey !== wsKey) lockedByOtherWs.add(tag.toLowerCase());
  }

  const matches: Array<{ tag: string; jaccard: number; count: number }> = [];
  for (const [tagLower, entry] of knownTags.entries()) {
    const jaccard = computeWorkspaceTagJaccard(rawWs, entry.tag);
    // Tags locked by another differently-named workspace require Jaccard >= threshold to cross-link.
    if (jaccard < JACCARD_MATCH_THRESHOLD && lockedByOtherWs.has(tagLower)) continue;
    if (jaccard < JACCARD_MATCH_THRESHOLD) continue;
    matches.push({ tag: entry.tag, jaccard, count: entry.count });
  }
  matches.sort((a, b) => b.jaccard - a.jaccard || b.count - a.count || a.tag.localeCompare(b.tag));
  return matches;
}
