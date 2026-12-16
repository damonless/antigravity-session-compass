import fs from 'node:fs';
import path from 'node:path';

export interface TranscriptSignals {
  firstUserPrompt: string;
  userTurnCount: number;
  modelTurnCount: number;
  touchedFiles: string[];
  entities: string[];
}

const TICKET_RE = /\b[A-Z]{2,10}-\d+\b/g;
const PR_ISSUE_RE = /#\d{2,7}\b/g;
const FILE_EXT_PATH_RE = /\b(?:[A-Za-z0-9_.-]+[\\/])*[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|cjs|py|cs|c|h|cpp|hpp|json|md|yml|yaml|sql|html|css|sh|ps1)\b/g;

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

function addMatches(text: string, regex: RegExp, target: Set<string>, limit: number): void {
  if (target.size >= limit) return;
  for (const match of text.matchAll(regex)) {
    const val = match[0]?.trim();
    if (!val) continue;
    target.add(val);
    if (target.size >= limit) break;
  }
}

export function extractTranscriptSignals(
  transcriptPath: string | null | undefined,
  maxBytes = 2 * 1024 * 1024
): TranscriptSignals {
  const empty: TranscriptSignals = {
    firstUserPrompt: '',
    userTurnCount: 0,
    modelTurnCount: 0,
    touchedFiles: [],
    entities: [],
  };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return empty;

  let raw = '';
  try {
    const stat = fs.statSync(transcriptPath);
    if (stat.size <= maxBytes) {
      raw = fs.readFileSync(transcriptPath, 'utf8');
    } else {
      const fd = fs.openSync(transcriptPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
        raw = buf.toString('utf8', 0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return empty;
  }

  let firstUserPrompt = '';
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
      if (!firstUserPrompt && content) {
        const reqMatch = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
        firstUserPrompt = (reqMatch?.[1] ?? content).trim();
      }
    } else if (
      type === 'PLANNER_RESPONSE' ||
      (source === 'MODEL' && type !== 'GENERIC' && type !== 'EPHEMERAL_MESSAGE')
    ) {
      modelTurnCount += 1;
    }

    if (content) {
      addMatches(content, TICKET_RE, entities, 20);
      addMatches(content, PR_ISSUE_RE, entities, 20);
      addMatches(content, FILE_EXT_PATH_RE, files, 20);
    }
  }

  return {
    firstUserPrompt,
    userTurnCount,
    modelTurnCount,
    touchedFiles: Array.from(files).map((f) => f.replace(/\\/g, '/')),
    entities: Array.from(entities),
  };
}
