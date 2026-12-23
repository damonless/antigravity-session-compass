import fs from 'node:fs';
import path from 'node:path';
import { abbreviateProjectName, cleanPromptText } from './title-synthesizer.js';
import { extractBracketTag, sanitizeBracketTag, visualWidth } from './title-normalizer.js';
import type {
  LearnedExemplar,
  PrefixRoutingResult,
  StaticPreferencesConfig,
} from './types.js';

const PLACEHOLDER_TAG_RE = /^(?:new|untitled|chat|session|general|default|待定|未命名|新会话)$/i;
const BAD_BODY_RE = /(?:…|\/[a-z][a-z0-9_-]{1,}|请查看@)/i;
const MECH_QUESTION_RE = /^(?:实现|修复|排查|调研|设计)\s+.*[？?]$/;
const NOISE_BODY_RE = /^(?:test|tmp|demo|ping|debug|测试|\d+)$/i;
const MULTI_PRODUCT_WORKSPACE_RE = /^(?:inverter|scratch|general|workspace|temp|tmp)$/i;
const CUE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'have', 'what', 'how', 'fix', 'bug',
  'main', 'master', 'dev', 'branch', '分支', '问题', '这个', '那个', '怎么', '如何', '为什么',
  '可以', '帮我', '帮忙', '请查看', '了解', '背景', '现在', '目前', '已经', '一个', '以及',
  '修改', '设置', '优化', '对比', '分析', '排查', '检查', '版本', '功能', '逻辑', '会话',
]);

const DEFAULT_PREFS: StaticPreferencesConfig = {
  workspaceTags: {},
  tagCues: {},
  ignoreTags: [],
};

export function loadStaticPreferences(prefsPath: string): StaticPreferencesConfig {
  if (!prefsPath || !fs.existsSync(prefsPath)) return structuredClone(DEFAULT_PREFS);
  try {
    const raw = fs.readFileSync(prefsPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return structuredClone(DEFAULT_PREFS);
    }

    const workspaceTags: Record<string, string> = {};
    if (parsed.workspaceTags && typeof parsed.workspaceTags === 'object' && !Array.isArray(parsed.workspaceTags)) {
      for (const [k, v] of Object.entries(parsed.workspaceTags)) {
        if (typeof v === 'string' && k.trim() && sanitizeBracketTag(v)) {
          workspaceTags[k.trim()] = sanitizeBracketTag(v);
        }
      }
    }

    const tagCues: Record<string, string[]> = {};
    if (parsed.tagCues && typeof parsed.tagCues === 'object' && !Array.isArray(parsed.tagCues)) {
      for (const [k, v] of Object.entries(parsed.tagCues)) {
        const cleanTag = sanitizeBracketTag(k);
        if (cleanTag && Array.isArray(v)) {
          tagCues[cleanTag] = v.filter((item): item is string => typeof item === 'string' && item.trim().length >= 2)
            .map((item) => item.trim());
        }
      }
    }

    const ignoreTags = Array.isArray(parsed.ignoreTags)
      ? parsed.ignoreTags.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
          .map((item) => item.trim())
      : [];

    return { workspaceTags, tagCues, ignoreTags };
  } catch {
    return structuredClone(DEFAULT_PREFS);
  }
}

export function setWorkspaceTagAlias(prefsPath: string, workspace: string, tag: string): StaticPreferencesConfig {
  const ws = workspace.trim();
  const cleanTag = sanitizeBracketTag(tag);
  if (!ws || !cleanTag) {
    throw new Error('Both workspace name and tag must be non-empty.');
  }
  const prefs = loadStaticPreferences(prefsPath);
  for (const key of Object.keys(prefs.workspaceTags)) {
    if (key.toLowerCase() === ws.toLowerCase() && key !== ws) {
      delete prefs.workspaceTags[key];
    }
  }
  prefs.workspaceTags[ws] = cleanTag;

  fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
  const tmpPath = `${prefsPath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(prefs, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, prefsPath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
  return prefs;
}

export function validateExemplar(
  rawTitle: string | null | undefined,
  firstPrompt?: string | null
): { tag: string; body: string } | null {
  const parsed = extractBracketTag(rawTitle);
  if (!parsed) return null;
  const tag = parsed.tag.trim();
  const body = parsed.body.trim();

  // Gate 1: Valid tag/body shape, no placeholders, ellipsis, branch dot, or slash.
  if (tag.length < 2 || visualWidth(tag) > 14 || PLACEHOLDER_TAG_RE.test(tag)) return null;
  if (/[…·/]/.test(tag)) return null;
  if (body.length < 2 || visualWidth(body) > 36) return null;

  // Gate 2: Reject truncated, slash-leaking, conversational, or mechanical question titles.
  if (BAD_BODY_RE.test(body) || MECH_QUESTION_RE.test(body)) return null;

  // Gate 3: Reject verbatim copy of first prompt prefix (>= 80% overlap).
  const cleanedPrompt = cleanPromptText(firstPrompt).replace(/\s+/g, '').toLowerCase();
  const compactBody = body.replace(/\s+/g, '').toLowerCase();
  if (cleanedPrompt.length >= 10 && compactBody.length >= 4) {
    if (cleanedPrompt.startsWith(compactBody) && compactBody.length / Math.min(cleanedPrompt.length, compactBody.length + 2) >= 0.8) {
      return null;
    }
  }

  // Gate 4: Reject pure digits / noise / punctuation-only bodies.
  const stripped = body.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (stripped.length < 2 || NOISE_BODY_RE.test(stripped)) return null;

  return { tag, body };
}

export function extractCueTokens(text: string | null | undefined): string[] {
  const cleaned = String(text ?? '').replace(/\\/g, '/');
  if (!cleaned) return [];
  const tokens = new Set<string>();

  for (const m of cleaned.matchAll(/\b[A-Za-z][A-Za-z0-9_.-]{1,15}\b/g)) {
    const raw = m[0];
    if (!raw || raw.length < 2) continue;
    const parts = raw.split(/[._-]+/).filter((p) => p.length >= 2);
    for (const part of parts) {
      const lower = part.toLowerCase();
      if (!CUE_STOPWORDS.has(lower) && !/^\d+$/.test(part)) {
        tokens.add(part);
      }
      if (tokens.size >= 24) return Array.from(tokens);
    }
  }

  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]{2,4}/g)) {
    const word = m[0];
    if (word && !CUE_STOPWORDS.has(word)) {
      tokens.add(word);
    }
    if (tokens.size >= 24) break;
  }

  return Array.from(tokens);
}

function normalizeWorkspaceBase(projectName: string): string {
  return projectName
    .replace(/\s*\((?:archive|archived|bak|old|backup)\)\s*$/i, '')
    .replace(/[-_\s]+(?:archive|archived|bak|old|backup)$/i, '')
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
  return false;
}

function findStaticWorkspaceTag(projectName: string, prefs: StaticPreferencesConfig): string | null {
  const lower = projectName.trim().toLowerCase();
  if (!lower) return null;
  for (const [k, v] of Object.entries(prefs.workspaceTags)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function selectTopExemplars(
  exemplars: LearnedExemplar[],
  preferredTags: string[],
  projectName: string | null | undefined,
  cueSet: Set<string>,
  limit = 3
): LearnedExemplar[] {
  const prefLower = new Set(preferredTags.map((t) => t.toLowerCase()));
  const wsLower = (projectName ?? '').trim().toLowerCase();

  const scored = exemplars.map((ex) => {
    let score = 0;
    if (wsLower && ex.projectName && ex.projectName.toLowerCase() === wsLower) score += 4;
    if (prefLower.has(ex.tag.toLowerCase())) score += 3;
    if (ex.source === 'human_edit') score += 2;
    let cueHits = 0;
    for (const c of ex.cueTokens) {
      if (cueSet.has(c.toLowerCase())) cueHits += 1;
    }
    score += Math.min(cueHits, 3);
    return { ex, score };
  });

  scored.sort((a, b) => b.score - a.score || b.ex.updatedAt.localeCompare(a.ex.updatedAt));
  return scored.slice(0, limit).map((s) => s.ex);
}

function isInheritedUnverifiedPrefix(ex: LearnedExemplar): boolean {
  if (!ex.oldAutoTitle || !ex.projectName) return false;
  const oldTag = extractBracketTag(ex.oldAutoTitle)?.tag;
  return Boolean(oldTag && oldTag === ex.tag && !isHomologousTag(ex.projectName, ex.tag));
}

function computeLockedWorkspaces(
  exemplars: LearnedExemplar[],
  ignoreSet: Set<string>
): Map<string, string> {
  const byWs = new Map<string, Map<string, number>>();
  for (const ex of exemplars) {
    if (!ex.projectName || ignoreSet.has(ex.tag.toLowerCase())) continue;
    if (isInheritedUnverifiedPrefix(ex)) continue;
    const wsKey = ex.projectName.trim().toLowerCase();
    const counts = byWs.get(wsKey) ?? new Map<string, number>();
    counts.set(ex.tag, (counts.get(ex.tag) ?? 0) + 1);
    byWs.set(wsKey, counts);
  }

  const locked = new Map<string, string>();
  for (const [wsKey, counts] of byWs.entries()) {
    let total = 0;
    let topTag = '';
    let topCount = 0;
    for (const [tag, c] of counts.entries()) {
      total += c;
      if (c > topCount) {
        topCount = c;
        topTag = tag;
      }
    }
    const purity = total > 0 ? topCount / total : 0;
    const originalWs = exemplars.find((e) => e.projectName?.trim().toLowerCase() === wsKey)?.projectName ?? wsKey;
    if ((purity >= 0.85 && isHomologousTag(originalWs, topTag)) || (total >= 4 && purity >= 0.90)) {
      locked.set(wsKey, topTag);
    }
  }
  return locked;
}

export function resolvePrefixRouting(
  input: {
    projectName?: string | null;
    gitBranch?: string | null;
    promptText?: string | null;
    touchedFiles?: string[];
    entities?: string[];
  },
  exemplars: LearnedExemplar[],
  prefs: StaticPreferencesConfig = DEFAULT_PREFS
): PrefixRoutingResult {
  const rawWs = (input.projectName ?? '').trim();
  const ignoreSet = new Set(prefs.ignoreTags.map((t) => t.toLowerCase()));
  const activeExemplars = exemplars.filter((e) => !ignoreSet.has(e.tag.toLowerCase()));

  const branchTokens = extractCueTokens(input.gitBranch);
  const fileTokens = extractCueTokens((input.touchedFiles ?? []).join(' '));
  const promptTokens = extractCueTokens(`${input.promptText ?? ''} ${(input.entities ?? []).join(' ')}`);
  const allCuesLower = new Set([...branchTokens, ...fileTokens, ...promptTokens].map((t) => t.toLowerCase()));

  // Priority 1: Explicit static alias in preferences.json.
  const staticTag = findStaticWorkspaceTag(rawWs, prefs);
  if (staticTag) {
    return {
      mode: 'locked',
      primaryTag: staticTag,
      candidateTags: [staticTag],
      exemplars: selectTopExemplars(activeExemplars, [staticTag], rawWs, allCuesLower),
      source: 'static_pref',
    };
  }

  // Priority 2: Tier 1 single-product workspace locking with lexical homology guard.
  const lockedWorkspaces = computeLockedWorkspaces(activeExemplars, ignoreSet);
  const wsKey = rawWs.toLowerCase();
  if (rawWs && !MULTI_PRODUCT_WORKSPACE_RE.test(normalizeWorkspaceBase(rawWs)) && lockedWorkspaces.has(wsKey)) {
    const lockedTag = lockedWorkspaces.get(wsKey)!;
    const candidates = [lockedTag];
    const bootTag = `${lockedTag}_BOOT`;
    if (
      allCuesLower.has('boot') &&
      activeExemplars.some((e) => e.tag.toLowerCase() === bootTag.toLowerCase())
    ) {
      candidates.push(bootTag);
    }
    return {
      mode: candidates.length === 1 ? 'locked' : 'choose',
      primaryTag: lockedTag,
      candidateTags: candidates,
      exemplars: selectTopExemplars(activeExemplars, candidates, rawWs, allCuesLower),
      source: 'workspace_locked',
    };
  }

  // Priority 3: Tier 2 multi-product / empty / scratch / new workspace routing.
  const lockedSoftwareTags = new Set(
    [
      ...Array.from(lockedWorkspaces.entries()).map(([, tag]) => tag),
      ...Object.values(prefs.workspaceTags),
    ]
      .filter((tag) => !/^(?:3ku|ups|bms)/i.test(tag))
      .map((tag) => tag.toLowerCase())
  );

  const tagCounts = new Map<string, number>();
  const tagCuesMap = new Map<string, Set<string>>();
  for (const [tag, cues] of Object.entries(prefs.tagCues)) {
    if (ignoreSet.has(tag.toLowerCase())) continue;
    const set = tagCuesMap.get(tag) ?? new Set<string>();
    for (const c of cues) set.add(c.toLowerCase());
    tagCuesMap.set(tag, set);
    tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  for (const ex of activeExemplars) {
    if (isInheritedUnverifiedPrefix(ex)) continue;
    if (lockedSoftwareTags.has(ex.tag.toLowerCase()) && !isHomologousTag(rawWs, ex.tag)) continue;
    tagCounts.set(ex.tag, (tagCounts.get(ex.tag) ?? 0) + 1);
    const set = tagCuesMap.get(ex.tag) ?? new Set<string>();
    for (const c of ex.cueTokens) set.add(c.toLowerCase());
    for (const c of extractCueTokens(ex.body)) set.add(c.toLowerCase());
    tagCuesMap.set(ex.tag, set);
  }

  const branchLower = new Set(branchTokens.map((t) => t.toLowerCase()));
  const fileLower = new Set(fileTokens.map((t) => t.toLowerCase()));
  const promptLower = new Set(promptTokens.map((t) => t.toLowerCase()));

  const scoredTags: Array<{ tag: string; score: number; count: number }> = [];
  for (const [tag, count] of tagCounts.entries()) {
    const cues = tagCuesMap.get(tag) ?? new Set<string>();
    let score = 0;
    for (const token of branchLower) if (cues.has(token) || tag.toLowerCase().includes(token)) score += 3;
    for (const token of fileLower) if (cues.has(token) || tag.toLowerCase().includes(token)) score += 2;
    for (const token of promptLower) if (cues.has(token) || tag.toLowerCase().includes(token)) score += 1.5;
    if (rawWs && isHomologousTag(rawWs, tag)) score += 2;
    // Domain-specific built-in hardware heuristics only when tag already exists in user's pool.
    const tagLower = tag.toLowerCase();
    const rawHaystack = `${input.gitBranch ?? ''} ${input.promptText ?? ''}`.toLowerCase();
    if (tagLower.includes('ups 1-3k') && /(?:1k|2k|3k|li24v|cxqd|ylck)/i.test(rawHaystack)) score += 4;
    if (tagLower.includes('ups 6-10k') && /(?:6k|10k|励磁|直流分量)/i.test(rawHaystack)) score += 4;
    if (tagLower === 'bms' && /(?:bms|pyl|slave mode|rto)/i.test(rawHaystack)) score += 4;
    if (tagLower === '3ku' && /(?:3ku|美信|德远|大秦|打嗝|母线)/i.test(rawHaystack)) score += 3.5;

    scoredTags.push({ tag, score, count });
  }

  scoredTags.sort((a, b) => b.score - a.score || b.count - a.count || a.tag.localeCompare(b.tag));

  const isBrandNewNamedRepo = Boolean(
    rawWs &&
    !MULTI_PRODUCT_WORKSPACE_RE.test(normalizeWorkspaceBase(rawWs)) &&
    !activeExemplars.some((e) => e.projectName?.toLowerCase() === wsKey)
  );
  if (isBrandNewNamedRepo) {
    const abbr = sanitizeBracketTag(abbreviateProjectName(rawWs));
    if (abbr) {
      return {
        mode: 'choose',
        primaryTag: abbr,
        candidateTags: Array.from(new Set([abbr, ...scoredTags.slice(0, 3).map((s) => s.tag)])),
        exemplars: selectTopExemplars(activeExemplars, [abbr], rawWs, allCuesLower),
        source: 'fallback',
      };
    }
  }

  const topTags = scoredTags.slice(0, 4).map((s) => s.tag);
  if (topTags.length === 0) {
    const fallbackTag = sanitizeBracketTag(abbreviateProjectName(rawWs || 'General')) || 'General';
    return {
      mode: 'locked',
      primaryTag: fallbackTag,
      candidateTags: [fallbackTag],
      exemplars: selectTopExemplars(activeExemplars, [fallbackTag], rawWs, allCuesLower),
      source: 'fallback',
    };
  }

  return {
    mode: scoredTags[0]!.score >= 5 && (scoredTags.length === 1 || scoredTags[0]!.score - scoredTags[1]!.score >= 2.5)
      ? 'locked'
      : 'choose',
    primaryTag: topTags[0]!,
    candidateTags: topTags,
    exemplars: selectTopExemplars(activeExemplars, topTags, rawWs, allCuesLower),
    source: scoredTags[0]!.score > 0 ? 'cue_routed' : 'fallback',
  };
}
