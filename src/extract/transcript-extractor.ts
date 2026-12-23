import fs from 'node:fs';
import path from 'node:path';
import { isValidTicketEntity } from '../rules/title-normalizer.js';

export interface TranscriptSignals {
  firstUserPrompt: string;
  recentUserPrompts: string[];
  userTurnCount: number;
  modelTurnCount: number;
  touchedFiles: string[];
  entities: string[];
}

const TICKET_RE = /\b[A-Z][A-Z0-9]{1,11}-\d{1,7}\b(?![-A-Za-z0-9])/g;
const PR_ISSUE_CTX_RE = /(?:^|[^A-Za-z0-9_&#])(#\d{1,7})\b(?![A-Fa-f0-9])/g;
const CSS_COLOR_PREFIX_RE =
  /(?:color|background|border|fill|stroke|shadow|outline|tint|rgb|rgba|hex)\s*[:=(]\s*[^;\n]*$/i;
const FILE_EXT_PATH_RE =
  /\b(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|cjs|py|cs|c|h|cpp|hpp|json|md|yml|yaml|sql|html|css|sh|ps1)\b/g;
const GENERIC_PLAN_HEADING_RE = /^(?:implementation plan|execution plan|plan|walkthrough|task|todo|计划书|实施计划)$/i;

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
    if (!val || !isValidTicketEntity(val)) continue;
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
