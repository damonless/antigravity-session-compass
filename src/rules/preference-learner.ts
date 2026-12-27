import fs from 'node:fs';
import path from 'node:path';
import {
  JACCARD_LOCK_MARGIN, JACCARD_LOCK_THRESHOLD, computeBlacklistedTags, computeRecencyBonus,
  computeWorkspaceTagJaccard, extractCueTokens, findJaccardSiblingMatches, isHomologousTag,
  isInheritedUnverifiedPrefix, isNeutralEscapeTag, isPlaceholderTag, normalizeWorkspaceBase,
} from './cue-tokenizer.js';
import { abbreviateProjectName, cleanPromptText } from './title-synthesizer.js';
import { extractBracketTag, sanitizeBracketTag, visualWidth } from './title-normalizer.js';
import type {
  LearnedExemplar, PrefixRoutingInput, PrefixRoutingOptions,
  PrefixRoutingResult, StaticPreferencesConfig,
} from './types.js';

export {
  computeBlacklistedTags, computeRecencyBonus, computeWorkspaceTagJaccard,
  extractCueTokens, isHomologousTag, isNeutralEscapeTag, isPlaceholderTag,
};

const BAD_BODY_RE = /(?:…|\/[a-z][a-z0-9_-]{1,}|请查看@)/i;
const MECH_PHRASE_RE = /^(?:实现|修复|排查|调研|设计|关于)\s+\S+/u;
const NOISE_BODY_RE = /^(?:test|tmp|demo|ping|debug|测试|\d+)$/i;
const TEMP_NEUTRAL_WORKSPACE_RE = /^(?:scratch|temp|tmp|general|default|workspace)$/i;
const MULTI_PRODUCT_WORKSPACE_RE = /^(?:inverter|scratch|temp|tmp|general|default|workspace)$/i;
const STABLE_CONSENSUS_WEIGHT = 0.25;
const DEFAULT_PREFS: StaticPreferencesConfig = { workspaceTags: {}, tagCues: {}, ignoreTags: [] };

export function makeStableTagWeightKey(projectName: string, tag: string): string {
  return `${projectName.trim().toLowerCase()}\0${tag.trim()}`;
}

export function loadStaticPreferences(prefsPath: string): StaticPreferencesConfig {
  if (!prefsPath || !fs.existsSync(prefsPath)) return structuredClone(DEFAULT_PREFS);
  try {
    const parsed = JSON.parse(fs.readFileSync(prefsPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return structuredClone(DEFAULT_PREFS);

    const workspaceTags: Record<string, string> = {};
    if (parsed.workspaceTags && typeof parsed.workspaceTags === 'object' && !Array.isArray(parsed.workspaceTags)) {
      for (const [k, v] of Object.entries(parsed.workspaceTags)) {
        const clean = typeof v === 'string' ? sanitizeBracketTag(v) : '';
        if (k.trim() && clean) workspaceTags[k.trim()] = clean;
      }
    }
    const tagCues: Record<string, string[]> = {};
    if (parsed.tagCues && typeof parsed.tagCues === 'object' && !Array.isArray(parsed.tagCues)) {
      for (const [k, v] of Object.entries(parsed.tagCues)) {
        const cleanTag = sanitizeBracketTag(k);
        if (cleanTag && Array.isArray(v)) {
          tagCues[cleanTag] = v.filter((i): i is string => typeof i === 'string' && i.trim().length >= 2).map((i) => i.trim());
        }
      }
    }
    const ignoreTags = Array.isArray(parsed.ignoreTags)
      ? parsed.ignoreTags.filter((i): i is string => typeof i === 'string' && Boolean(i.trim())).map((i) => i.trim())
      : [];
    return { workspaceTags, tagCues, ignoreTags };
  } catch {
    return structuredClone(DEFAULT_PREFS);
  }
}

export function setWorkspaceTagAlias(prefsPath: string, workspace: string, tag: string): StaticPreferencesConfig {
  const ws = workspace.trim();
  const cleanTag = sanitizeBracketTag(tag);
  if (!ws || !cleanTag) throw new Error('Both workspace name and tag must be non-empty.');
  const prefs = loadStaticPreferences(prefsPath);
  for (const key of Object.keys(prefs.workspaceTags)) {
    if (key.toLowerCase() === ws.toLowerCase() && key !== ws) delete prefs.workspaceTags[key];
  }
  prefs.workspaceTags[ws] = cleanTag;

  fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
  const tmpPath = `${prefsPath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(prefs, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, prefsPath);
  } finally {
    if (fs.existsSync(tmpPath)) { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } }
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

  // Gate 1: Valid tag/body shape; block placeholders, neutral escape tags, ellipsis, branch dot, slash.
  if (tag.length < 2 || visualWidth(tag) > 14 || isPlaceholderTag(tag) || isNeutralEscapeTag(tag)) return null;
  if (/[…·/]/.test(tag) || body.length < 2 || visualWidth(body) > 36) return null;
  // Gate 2: Reject truncated, slash-leaking, conversational, or mechanical verb-phrase titles.
  if (BAD_BODY_RE.test(body) || MECH_PHRASE_RE.test(body)) return null;
  // Gate 3: Reject verbatim copy of first prompt prefix (>= 80% overlap).
  const cleanedPrompt = cleanPromptText(firstPrompt).replace(/\s+/g, '').toLowerCase();
  const compactBody = body.replace(/\s+/g, '').toLowerCase();
  if (cleanedPrompt.length >= 10 && compactBody.length >= 4 &&
      cleanedPrompt.startsWith(compactBody) &&
      compactBody.length / Math.min(cleanedPrompt.length, compactBody.length + 2) >= 0.8) {
    return null;
  }
  // Gate 4: Reject pure digits / noise / punctuation-only bodies.
  const stripped = body.replace(/[\s\p{P}\p{S}]+/gu, '');
  if (stripped.length < 2 || NOISE_BODY_RE.test(stripped)) return null;
  return { tag, body };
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
  options?: { limit?: number; lockedTag?: string | null; nowMs?: number }
): LearnedExemplar[] {
  const limit = options?.limit ?? 3;
  const lockedLower = options?.lockedTag?.toLowerCase() ?? null;
  const prefLower = new Set(preferredTags.map((t) => t.toLowerCase()));
  const wsLower = (projectName ?? '').trim().toLowerCase();

  return exemplars
    .filter((ex) => !isInheritedUnverifiedPrefix(ex))
    .map((ex) => {
      let score = 0;
      if (wsLower && ex.projectName && ex.projectName.toLowerCase() === wsLower) score += 4;
      if (prefLower.has(ex.tag.toLowerCase())) score += 3;
      if (lockedLower && ex.tag.toLowerCase() !== lockedLower) score -= 5;
      if (ex.source === 'human_edit') score += 2;
      let cueHits = 0;
      for (const c of ex.cueTokens) if (cueSet.has(c.toLowerCase())) cueHits += 1;
      score += Math.min(cueHits, 3) + computeRecencyBonus(ex.updatedAt, options?.nowMs);
      return { ex, score };
    })
    .sort((a, b) => b.score - a.score || b.ex.updatedAt.localeCompare(a.ex.updatedAt))
    .slice(0, limit)
    .map((s) => s.ex);
}

function addWeightedTagVote(counts: Map<string, number>, tag: string, weight: number): void {
  const tagLower = tag.toLowerCase();
  for (const existing of counts.keys()) {
    if (existing.toLowerCase() === tagLower) {
      counts.set(existing, (counts.get(existing) ?? 0) + weight);
      return;
    }
  }
  counts.set(tag, (counts.get(tag) ?? 0) + weight);
}

function computeLockedWorkspaces(
  exemplars: LearnedExemplar[],
  blockedTags: Set<string>,
  stableTagWeights?: ReadonlyMap<string, number>
): Map<string, string> {
  const byWs = new Map<string, Map<string, number>>();
  const originalWsByKey = new Map<string, string>();
  const knownTagsLower = new Set<string>();

  for (const ex of exemplars) {
    if (!ex.projectName || blockedTags.has(ex.tag.toLowerCase()) || isInheritedUnverifiedPrefix(ex)) continue;
    const wsKey = ex.projectName.trim().toLowerCase();
    originalWsByKey.set(wsKey, ex.projectName);
    knownTagsLower.add(ex.tag.toLowerCase());
    const counts = byWs.get(wsKey) ?? new Map<string, number>();
    addWeightedTagVote(counts, ex.tag, 1);
    byWs.set(wsKey, counts);
  }

  for (const [rawKey, rawCount] of stableTagWeights?.entries() ?? []) {
    if (!Number.isFinite(rawCount) || rawCount <= 0) continue;
    const nulIdx = rawKey.indexOf('\0');
    if (nulIdx <= 0) continue;
    const wsRaw = rawKey.slice(0, nulIdx).trim();
    const wsKey = wsRaw.toLowerCase();
    const tag = rawKey.slice(nulIdx + 1).trim();
    const tagLower = tag.toLowerCase();
    if (!wsKey || !tag || blockedTags.has(tagLower) || isNeutralEscapeTag(tag) || isPlaceholderTag(tag)) continue;

    const originalWs = originalWsByKey.get(wsKey) ?? wsRaw;
    // Allow silent consensus votes only for tags backed by exemplars or lexical homology.
    if (!knownTagsLower.has(tagLower) && !isHomologousTag(originalWs, tag)) continue;
    if (!originalWsByKey.has(wsKey)) originalWsByKey.set(wsKey, originalWs);

    const counts = byWs.get(wsKey) ?? new Map<string, number>();
    addWeightedTagVote(counts, tag, rawCount * STABLE_CONSENSUS_WEIGHT);
    byWs.set(wsKey, counts);
  }

  const locked = new Map<string, string>();
  for (const [wsKey, counts] of byWs.entries()) {
    let total = 0;
    let topTag = '';
    let topCount = 0;
    for (const [tag, c] of counts.entries()) {
      total += c;
      if (c > topCount) { topCount = c; topTag = tag; }
    }
    const purity = total > 0 ? topCount / total : 0;
    const originalWs = originalWsByKey.get(wsKey) ?? wsKey;
    if ((purity >= 0.85 && isHomologousTag(originalWs, topTag)) || (total >= 4 && purity >= 0.90)) {
      locked.set(wsKey, topTag);
    }
  }
  return locked;
}

export function resolvePrefixRouting(
  input: PrefixRoutingInput,
  exemplars: LearnedExemplar[],
  prefs: StaticPreferencesConfig = DEFAULT_PREFS,
  options?: PrefixRoutingOptions
): PrefixRoutingResult {
  const rawWs = (input.projectName ?? '').trim();
  const ignoreSet = new Set(prefs.ignoreTags.map((t) => t.toLowerCase()));
  const blockedTags = new Set<string>([...ignoreSet, ...computeBlacklistedTags(exemplars)]);
  const activeExemplars = exemplars.filter((e) => !blockedTags.has(e.tag.toLowerCase()) && !isNeutralEscapeTag(e.tag));

  const branchTokens = extractCueTokens(input.gitBranch);
  const fileTokens = extractCueTokens((input.touchedFiles ?? []).join(' '));
  const promptTokens = extractCueTokens(`${input.promptText ?? ''} ${(input.entities ?? []).join(' ')}`);
  const allCuesLower = new Set([...branchTokens, ...fileTokens, ...promptTokens].map((t) => t.toLowerCase()));

  const build = (
    mode: 'locked' | 'choose',
    primaryTag: string,
    candidateTags: string[],
    source: PrefixRoutingResult['source'],
    lockedTag: string | null = null
  ): PrefixRoutingResult => ({
    mode, primaryTag, candidateTags, source,
    exemplars: selectTopExemplars(activeExemplars, candidateTags, rawWs, allCuesLower, { lockedTag, nowMs: options?.nowMs }),
  });

  // Priority 1: Explicit static alias in preferences.json.
  const staticTag = findStaticWorkspaceTag(rawWs, prefs);
  if (staticTag) return build('locked', staticTag, [staticTag], 'static_pref', staticTag);

  // Priority 2: Tier 1 single-product workspace locking with lexical homology guard.
  const lockedWorkspaces = computeLockedWorkspaces(activeExemplars, blockedTags, options?.stableTagWeights);
  const wsKey = rawWs.toLowerCase();
  const wsBase = normalizeWorkspaceBase(rawWs);
  if (rawWs && !MULTI_PRODUCT_WORKSPACE_RE.test(wsBase) && lockedWorkspaces.has(wsKey)) {
    const lockedTag = lockedWorkspaces.get(wsKey)!;
    const candidates = [lockedTag];
    const bootTag = `${lockedTag}_BOOT`;
    if (allCuesLower.has('boot') && activeExemplars.some((e) => e.tag.toLowerCase() === bootTag.toLowerCase())) {
      candidates.push(bootTag);
    }
    return build(candidates.length === 1 ? 'locked' : 'choose', lockedTag, candidates, 'workspace_locked',
      candidates.length === 1 ? lockedTag : null);
  }

  // Priority 3: Tier 2 multi-product / empty / scratch / new workspace routing.
  const isTempNeutralWs = TEMP_NEUTRAL_WORKSPACE_RE.test(wsBase);
  const lockedSoftwareTags = isTempNeutralWs
    ? new Set<string>()
    : new Set([...lockedWorkspaces.values(), ...Object.values(prefs.workspaceTags)]
        .filter((tag) => !/^(?:3ku|ups|bms)/i.test(tag)).map((tag) => tag.toLowerCase()));

  const tagCounts = new Map<string, number>();
  const wsTagCounts = new Map<string, number>();
  const tagCuesMap = new Map<string, Set<string>>();
  for (const [tag, cues] of Object.entries(prefs.tagCues)) {
    if (blockedTags.has(tag.toLowerCase()) || isNeutralEscapeTag(tag)) continue;
    const set = tagCuesMap.get(tag) ?? new Set<string>();
    for (const c of cues) set.add(c.toLowerCase());
    tagCuesMap.set(tag, set);
    tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  for (const ex of activeExemplars) {
    if (isInheritedUnverifiedPrefix(ex)) continue;
    if (lockedSoftwareTags.has(ex.tag.toLowerCase()) && !isHomologousTag(rawWs, ex.tag)) continue;
    tagCounts.set(ex.tag, (tagCounts.get(ex.tag) ?? 0) + 1);
    if (rawWs && ex.projectName && ex.projectName.trim().toLowerCase() === wsKey) {
      wsTagCounts.set(ex.tag, (wsTagCounts.get(ex.tag) ?? 0) + 1);
    }
    const set = tagCuesMap.get(ex.tag) ?? new Set<string>();
    for (const c of ex.cueTokens) set.add(c.toLowerCase());
    for (const c of extractCueTokens(ex.body)) set.add(c.toLowerCase());
    tagCuesMap.set(ex.tag, set);
  }

  const rawLineage = input.lineageTag ? sanitizeBracketTag(input.lineageTag) : '';
  const validLineageLower =
    rawLineage.length >= 2 && !blockedTags.has(rawLineage.toLowerCase()) &&
    !isPlaceholderTag(rawLineage) && !isNeutralEscapeTag(rawLineage)
      ? rawLineage.toLowerCase()
      : '';
  if (validLineageLower && !Array.from(tagCounts.keys()).some((t) => t.toLowerCase() === validLineageLower)) {
    tagCounts.set(rawLineage, 0);
  }

  const branchLower = new Set(branchTokens.map((t) => t.toLowerCase()));
  const fileLower = new Set(fileTokens.map((t) => t.toLowerCase()));
  const promptLower = new Set(promptTokens.map((t) => t.toLowerCase()));
  const rawHaystack = `${input.gitBranch ?? ''} ${input.promptText ?? ''}`.toLowerCase();

  const scoredTags = Array.from(tagCounts.entries(), ([tag, count]) => {
    const cues = tagCuesMap.get(tag) ?? new Set<string>();
    const tagLower = tag.toLowerCase();
    let score = 0;
    for (const token of branchLower) if (cues.has(token) || tagLower.includes(token)) score += 3;
    for (const token of fileLower) if (cues.has(token) || tagLower.includes(token)) score += 2;
    for (const token of promptLower) if (cues.has(token) || tagLower.includes(token)) score += 1.5;
    if (rawWs && isHomologousTag(rawWs, tag)) score += 2;
    if (rawWs && !MULTI_PRODUCT_WORKSPACE_RE.test(wsBase)) {
      const localHits = wsTagCounts.get(tag) ?? 0;
      if (localHits > 0) score += Math.min(localHits * 2.5, 6);
    }
    if (validLineageLower && tagLower === validLineageLower) score += 4.5;
    // Domain-specific built-in hardware heuristics only when tag already exists in user's pool.
    if (tagLower.includes('ups 1-3k') && /(?:1k|2k|3k|li24v|cxqd|ylck)/i.test(rawHaystack)) score += 4;
    if (tagLower.includes('ups 6-10k') && /(?:6k|10k|励磁|直流分量)/i.test(rawHaystack)) score += 4;
    if (tagLower === 'bms' && /(?:bms|pyl|slave mode|rto)/i.test(rawHaystack)) score += 4;
    if (tagLower === '3ku' && /(?:3ku|美信|德远|大秦|打嗝|母线)/i.test(rawHaystack)) score += 3.5;
    return { tag, score, count };
  }).sort((a, b) => b.score - a.score || b.count - a.count || a.tag.localeCompare(b.tag));

  const isBrandNewNamedRepo = Boolean(
    rawWs && !MULTI_PRODUCT_WORKSPACE_RE.test(wsBase) &&
    !activeExemplars.some((e) => !isInheritedUnverifiedPrefix(e) && e.projectName?.toLowerCase() === wsKey)
  );
  if (isBrandNewNamedRepo) {
    const jaccardMatches = findJaccardSiblingMatches(rawWs, wsKey, activeExemplars, prefs, lockedWorkspaces, blockedTags);
    if (jaccardMatches.length > 0) {
      const best = jaccardMatches[0]!;
      const isLocked = best.jaccard >= JACCARD_LOCK_THRESHOLD &&
        (jaccardMatches.length === 1 || best.jaccard - jaccardMatches[1]!.jaccard >= JACCARD_LOCK_MARGIN);
      const candidates = isLocked
        ? [best.tag]
        : Array.from(new Set([best.tag, ...jaccardMatches.slice(1, 3).map((m) => m.tag), ...scoredTags.slice(0, 3).map((s) => s.tag)]));
      return build(isLocked ? 'locked' : 'choose', best.tag, candidates, 'cue_routed', isLocked ? best.tag : null);
    }
    if (scoredTags[0] && scoredTags[0].score >= 5) {
      return build('choose', scoredTags[0].tag, scoredTags.slice(0, 4).map((s) => s.tag), 'cue_routed');
    }
    const abbr = sanitizeBracketTag(abbreviateProjectName(rawWs));
    if (abbr) return build('choose', abbr, Array.from(new Set([abbr, ...scoredTags.slice(0, 3).map((s) => s.tag)])), 'fallback');
  }

  if (isTempNeutralWs && (scoredTags.length === 0 || scoredTags[0]!.score <= 0)) {
    return build('choose', '通用', Array.from(new Set(['通用', ...scoredTags.slice(0, 4).map((s) => s.tag)])), 'fallback');
  }

  const topTags = scoredTags.slice(0, 4).map((s) => s.tag);
  if (topTags.length === 0) {
    const fallbackTag = sanitizeBracketTag(abbreviateProjectName(rawWs || 'General')) || 'General';
    return build('locked', fallbackTag, [fallbackTag], 'fallback', fallbackTag);
  }
  const isLocked = scoredTags[0]!.score >= 5 && (scoredTags.length === 1 || scoredTags[0]!.score - scoredTags[1]!.score >= 2.5);
  return build(isLocked ? 'locked' : 'choose', topTags[0]!, topTags, scoredTags[0]!.score > 0 ? 'cue_routed' : 'fallback',
    isLocked ? topTags[0]! : null);
}
