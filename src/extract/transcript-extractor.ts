import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeFileUriToPath } from './project-registry.js';
import { extractBracketTag, isValidTicketEntity } from '../rules/title-normalizer.js';
import { cleanPromptText } from '../rules/title-synthesizer.js';

export interface TranscriptSignals {
  firstUserPrompt: string;
  recentUserPrompts: string[];
  userTurnCount: number;
  modelTurnCount: number;
  touchedFiles: string[];
  entities: string[];
}

export interface ConversationMention {
  conversationId: string | null;
  title: string | null;
  tag: string | null;
  topic: string | null;
}

export interface HandoffGoalOptions {
  homeDir?: string;
  nowMs?: number;
  maxAgeMs?: number;
}

const TICKET_RE = /\b[A-Z][A-Z0-9]{1,11}-\d{1,7}\b(?![-A-Za-z0-9])/g;
const PR_ISSUE_CTX_RE = /(?:^|[^A-Za-z0-9_&#])(#\d{1,7})\b(?![A-Fa-f0-9])/g;
const CSS_COLOR_PREFIX_RE =
  /(?:color|background|border|fill|stroke|shadow|outline|tint|rgb|rgba|hex)\s*[:=(]\s*[^;\n]*$/i;
const FILE_EXT_PATH_RE =
  /\b(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|cjs|py|cs|c|h|cpp|hpp|json|md|yml|yaml|sql|html|css|sh|ps1)\b/g;
const GENERIC_PLAN_HEADING_RE = /^(?:implementation plan|execution plan|plan|walkthrough|task|todo|计划书|实施计划)$/i;
const CONVERSATION_MENTION_RE = /@\[conversation:(?:"([^"]+)"|([^\]]+))\]/g;
const METADATA_CONVERSATION_RE =
  /is a \[Conversation\]:\s*Conversation ID:\s*([0-9a-fA-F-]{36})(?:,\s*Title:\s*([^\r\n]+))?/g;
const HANDOFF_TRIGGER_RE = /project-handoff|PROJECT_STATE/i;
const HANDOFF_CARRIER_RE = /交接载体\s*[:：]\s*([^\r\n]+)/;
const EXPLICIT_STATE_PATH_RE =
  /(?:file:\/\/\/[^\s"'`<>()]+PROJECT_STATE\.md|[A-Za-z]:[\\/][^\s"'`<>()]+PROJECT_STATE\.md|\/[^\s"'`<>()]+PROJECT_STATE\.md)/i;
const HANDOFF_GOAL_LINE_RE = /(?:^|\r?\n)\s*[-*•]?\s*核心目标\s*[:：]\s*(.+)/;
const HANDOFF_MAX_READ_BYTES = 4096;
const HANDOFF_DEFAULT_MAX_AGE_MS = 86_400_000;

function parseMentionTitle(rawTitle: string | null): { title: string | null; tag: string | null; topic: string | null } {
  const cleaned = String(rawTitle ?? '').replace(/<\/ADDITIONAL_METADATA>.*$/i, '').trim();
  if (!cleaned) return { title: null, tag: null, topic: null };
  const parsed = extractBracketTag(cleaned);
  if (parsed) {
    return { title: cleaned, tag: parsed.tag || null, topic: parsed.body || null };
  }
  return { title: cleaned, tag: null, topic: cleaned };
}

export function extractConversationMentions(raw: string | null | undefined): ConversationMention[] {
  const text = String(raw ?? '');
  if (!text) return [];

  const mentions: ConversationMention[] = [];
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const metaMatch = text.match(/<ADDITIONAL_METADATA>([\s\S]*?)(?:<\/ADDITIONAL_METADATA>|$)/i);
  const mentionScope = reqMatch?.[1] ?? text.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '');
  const metaScope = metaMatch?.[1] ?? text;

  for (const match of mentionScope.matchAll(CONVERSATION_MENTION_RE)) {
    const rawRef = (match[1] ?? match[2] ?? '').trim();
    if (!rawRef) continue;
    const parsed = parseMentionTitle(rawRef);
    const exists = mentions.some((m) => m.title?.toLowerCase() === parsed.title?.toLowerCase());
    if (!exists) {
      mentions.push({ conversationId: null, ...parsed });
    }
  }

  for (const match of metaScope.matchAll(METADATA_CONVERSATION_RE)) {
    const conversationId = match[1]?.trim() || null;
    const parsed = parseMentionTitle(match[2] ?? null);
    const byId = conversationId ? mentions.find((m) => m.conversationId?.toLowerCase() === conversationId.toLowerCase()) : undefined;
    if (byId) continue;

    const byTitle = mentions.find(
      (m) =>
        m.conversationId === null &&
        ((parsed.title && m.title?.toLowerCase() === parsed.title.toLowerCase()) ||
          (conversationId && m.title?.toLowerCase() === conversationId.toLowerCase()))
    );
    if (byTitle) {
      byTitle.conversationId = conversationId;
      if (parsed.title) {
        byTitle.title = parsed.title;
        byTitle.tag = parsed.tag;
        byTitle.topic = parsed.topic;
      }
    } else {
      mentions.push({ conversationId, ...parsed });
    }
  }

  return mentions;
}

function normalizeCarrierPath(rawCandidate: string, workspacePath?: string | null): string | null {
  let candidate = rawCandidate.trim();
  const mdLinkMatch = candidate.match(/\(([^)]+)\)/);
  if (mdLinkMatch?.[1]) candidate = mdLinkMatch[1].trim();
  candidate = candidate.replace(/^[`'"]+|[`'"。，,；;]+$/g, '').trim();
  if (!candidate) return null;
  if (candidate.toLowerCase().startsWith('file://')) {
    candidate = decodeFileUriToPath(candidate) ?? '';
  }
  if (!candidate) return null;
  if (path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate)) {
    return candidate;
  }
  if (workspacePath) {
    return path.resolve(workspacePath, candidate);
  }
  return null;
}

export function extractHandoffGoalFromFile(
  raw: string | null | undefined,
  workspacePath?: string | null,
  projectName?: string | null,
  options?: HandoffGoalOptions
): string | null {
  const text = String(raw ?? '');
  if (!HANDOFF_TRIGGER_RE.test(text)) return null;

  const candidates: string[] = [];
  const addCandidate = (p: string | null): void => {
    if (!p) return;
    const normalized = path.normalize(p);
    if (!candidates.some((existing) => existing.toLowerCase() === normalized.toLowerCase())) {
      candidates.push(normalized);
    }
  };

  const carrierMatch = text.match(HANDOFF_CARRIER_RE);
  if (carrierMatch?.[1]) {
    addCandidate(normalizeCarrierPath(carrierMatch[1], workspacePath));
  } else {
    const explicitMatch = text.match(EXPLICIT_STATE_PATH_RE);
    if (explicitMatch?.[0]) {
      addCandidate(normalizeCarrierPath(explicitMatch[0], workspacePath));
    }
  }

  const ws = (workspacePath ?? '').trim();
  if (ws) {
    addCandidate(path.join(ws, 'PROJECT_STATE.md'));
  }

  const proj = (projectName ?? '').trim();
  if (proj && !proj.includes('..') && !/[\\/]/.test(proj)) {
    const homeDir = options?.homeDir ?? os.homedir();
    addCandidate(path.join(homeDir, '.gemini', 'handoffs', proj, 'PROJECT_STATE.md'));
  }

  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? HANDOFF_DEFAULT_MAX_AGE_MS;

  for (const filePath of candidates.slice(0, 3)) {
    let fd: number | null = null;
    try {
      if (!fs.existsSync(filePath)) continue;
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      if (Math.max(0, nowMs - stat.mtimeMs) > maxAgeMs) continue;

      fd = fs.openSync(filePath, 'r');
      const buf = Buffer.allocUnsafe(Math.min(HANDOFF_MAX_READ_BYTES, stat.size));
      const bytesRead = buf.length > 0 ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
      const head = buf.toString('utf8', 0, bytesRead);
      const goalMatch = head.match(HANDOFF_GOAL_LINE_RE);
      if (goalMatch?.[1]) {
        const cleaned = cleanPromptText(goalMatch[1]);
        if (cleaned.length >= 2) return cleaned;
      }
    } catch {
      continue;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  return null;
}

export function readGitHeadBranch(repoPath: string | null | undefined): string | null {
  if (!repoPath || !fs.existsSync(repoPath)) return null;
  const dotGit = path.join(repoPath, '.git');
  if (!fs.existsSync(dotGit)) return null;

  let headPath = '';
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) {
      headPath = path.join(dotGit, 'HEAD');
    } else if (stat.isFile()) {
      const pointer = fs.readFileSync(dotGit, 'utf8');
      const m = pointer.match(/^gitdir:\s*(.+)$/im);
      if (m?.[1]) {
        const gitDir = path.resolve(repoPath, m[1].trim());
        headPath = path.join(gitDir, 'HEAD');
      }
    }
    if (!headPath || !fs.existsSync(headPath)) return null;
    const headContent = fs.readFileSync(headPath, 'utf8').trim();
    const refMatch = headContent.match(/^ref:\s*refs\/heads\/(.+)$/i);
    return refMatch?.[1] ? refMatch[1].trim() : null;
  } catch {
    return null;
  }
}

function readTranscriptWindow(transcriptPath: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const stat = fs.statSync(transcriptPath);
  if (stat.size <= maxBytes) {
    return fs.readFileSync(transcriptPath, 'utf8');
  }

  const headBytes = Math.floor(maxBytes / 2);
  const tailBytes = maxBytes - headBytes;
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    const headBuf = Buffer.allocUnsafe(headBytes);
    const headRead = headBytes > 0 ? fs.readSync(fd, headBuf, 0, headBytes, 0) : 0;
    let headRaw = headBuf.toString('utf8', 0, headRead);
    const lastNl = headRaw.lastIndexOf('\n');
    if (lastNl >= 0) {
      headRaw = headRaw.slice(0, lastNl);
    }

    const tailBuf = Buffer.allocUnsafe(tailBytes);
    const tailStart = Math.max(0, stat.size - tailBytes);
    const tailRead = tailBytes > 0 ? fs.readSync(fd, tailBuf, 0, tailBytes, tailStart) : 0;
    let tailRaw = tailBuf.toString('utf8', 0, tailRead);
    const firstNl = tailRaw.indexOf('\n');
    tailRaw = firstNl >= 0 ? tailRaw.slice(firstNl + 1) : '';

    return `${headRaw}\n${tailRaw}`;
  } finally {
    fs.closeSync(fd);
  }
}

function addTicketMatches(text: string, target: Set<string>, limit: number): void {
  if (target.size >= limit) return;
  for (const match of text.matchAll(TICKET_RE)) {
    const val = match[0]?.trim();
    if (!val || (!isValidTicketEntity(val) && !/^PLAN-\d{4,}$/.test(val))) continue;
    target.add(val);
    if (target.size >= limit) break;
  }
}

function isLikelyHexColor(token: string, textBeforeToken: string): boolean {
  if (/^#([0-9])\1{2}$/.test(token)) return true;
  if (/^#([0-9])\1{5}$/.test(token) || /^#\d{6}$/.test(token)) return true;
  if (token.length === 4 || token.length === 7) {
    return CSS_COLOR_PREFIX_RE.test(textBeforeToken);
  }
  return false;
}

function addPrIssueMatches(text: string, target: Set<string>, limit: number): void {
  if (target.size >= limit) return;
  for (const match of text.matchAll(PR_ISSUE_CTX_RE)) {
    const token = match[1]?.trim();
    if (!token) continue;
    const tokenStart = (match.index ?? 0) + match[0].length - match[1]!.length;
    const before = text.slice(Math.max(0, tokenStart - 28), tokenStart);
    if (isLikelyHexColor(token, before)) continue;
    target.add(token);
    if (target.size >= limit) break;
  }
}

function addFileMatches(text: string, target: Set<string>, limit: number): void {
  if (target.size >= limit) return;
  for (const match of text.matchAll(FILE_EXT_PATH_RE)) {
    const val = match[0]?.trim();
    if (!val) continue;
    target.add(val);
    if (target.size >= limit) break;
  }
}

export function extractLatestPlanHeading(artifactDirectoryPath: string | null | undefined): string | null {
  if (!artifactDirectoryPath || !fs.existsSync(artifactDirectoryPath)) return null;
  try {
    const mdFiles = fs.readdirSync(artifactDirectoryPath, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
      .map((e) => {
        const full = path.join(artifactDirectoryPath, e.name);
        const stat = fs.statSync(full);
        const isPlan = /plan/i.test(e.name) ? 1 : 0;
        return { full, mtimeMs: stat.mtimeMs, isPlan };
      })
      .sort((a, b) => b.isPlan - a.isPlan || b.mtimeMs - a.mtimeMs);

    for (const file of mdFiles.slice(0, 3)) {
      const head = fs.readFileSync(file.full, 'utf8').slice(0, 4096);
      for (const line of head.split(/\r?\n/)) {
        const match = line.match(/^#\s+(.+)$/);
        if (!match?.[1]) continue;
        let heading = match[1].trim();
        heading = heading.replace(/^(?:implementation\s+plan|execution\s+plan|plan|实施计划|计划书)\s*[:：—-]\s*/i, '').trim();
        if (heading.length >= 2 && !GENERIC_PLAN_HEADING_RE.test(heading)) {
          return heading;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function extractTranscriptSignals(
  transcriptPath: string | null | undefined,
  maxBytes = 2 * 1024 * 1024
): TranscriptSignals {
  const empty: TranscriptSignals = {
    firstUserPrompt: '',
    recentUserPrompts: [],
    userTurnCount: 0,
    modelTurnCount: 0,
    touchedFiles: [],
    entities: [],
  };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return empty;

  let raw = '';
  try {
    raw = readTranscriptWindow(transcriptPath, maxBytes);
  } catch {
    return empty;
  }

  let firstUserPrompt = '';
  const recentUserPrompts: string[] = [];
  let userTurnCount = 0;
  let modelTurnCount = 0;
  const files = new Set<string>();
  const entities = new Set<string>();

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = String(entry.type ?? '').toUpperCase();
    const source = String(entry.source ?? '').toUpperCase();
    const content = typeof entry.content === 'string' ? entry.content : '';

    if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
      userTurnCount += 1;
      if (content) {
        const reqMatch = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
        const prompt = (reqMatch?.[1] ?? content).trim();
        if (!firstUserPrompt) firstUserPrompt = prompt;
        if (prompt) {
          recentUserPrompts.push(prompt);
          if (recentUserPrompts.length > 2) recentUserPrompts.shift();
        }
      }
    } else if (
      type === 'PLANNER_RESPONSE' ||
      (source === 'MODEL' && type !== 'GENERIC' && type !== 'EPHEMERAL_MESSAGE')
    ) {
      modelTurnCount += 1;
    }

    if (content) {
      addTicketMatches(content, entities, 20);
      addPrIssueMatches(content, entities, 20);
      addFileMatches(content, files, 20);
    }
  }

  return {
    firstUserPrompt,
    recentUserPrompts,
    userTurnCount,
    modelTurnCount,
    touchedFiles: Array.from(files).map((f) => f.replace(/\\/g, '/')),
    entities: Array.from(entities),
  };
}
