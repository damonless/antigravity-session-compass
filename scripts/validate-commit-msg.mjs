import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOWED_TYPES = Object.freeze([
  'feat',
  'refactor',
  'perf',
  'fix',
  'docs',
  'test',
  'chore',
  'build',
  'ci',
  'revert',
]);

export const TIER2_TYPES = Object.freeze(['feat', 'refactor', 'perf']);

export const ALLOWED_SCOPES = Object.freeze([
  'rules',
  'extract',
  'index',
  'sync',
  'ai',
  'hooks',
  'mcp',
  'ui',
  'plugin',
  'tooling',
  'multi',
]);

export const PROTOCOL_TRAILERS = Object.freeze([
  'Scopes',
  'Decision',
  'Rejected',
  'Invariant',
  'Supersedes',
  'Breaking',
  'Verify',
  'Refs',
]);

export const PASSTHROUGH_TRAILERS = Object.freeze([
  'Signed-off-by',
  'Co-authored-by',
  'Reviewed-by',
  'Acked-by',
  'Cherry-picked-from',
]);

const BANNED_TRAILER_SET = new Set(['model', 'assisted-by', 'generated-by']);
const ALLOWED_TYPE_SET = new Set(ALLOWED_TYPES);
const TIER2_TYPE_SET = new Set(TIER2_TYPES);
const ALLOWED_SCOPE_SET = new Set(ALLOWED_SCOPES);
const KNOWN_TRAILER_SET = new Set([...PROTOCOL_TRAILERS, ...PASSTHROUGH_TRAILERS]);
const ARCH_TRAILER_SET = new Set(['Decision', 'Rejected', 'Invariant', 'Supersedes']);

const EXEMPT_HEADER_RE = /^(Merge |Revert "|fixup! |squash! |amend! )/;
const SCISSORS_RE = /^# -+ >8 -+$/m;
const TRAILER_LINE_RE = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/;
const HEADER_STRICT_RE = /^([a-z]+)\(([a-z0-9-]+)\)(!)?: (?! )(.+)$/;
const ARCH_VALUE_RE = /^\[([a-z0-9][a-z0-9-]{1,47})\]\s+(\S.*)$/;
const SUPERSEDES_VALUE_RE = /^(?:([0-9a-f]{7,40})\s+)?\[([a-z0-9][a-z0-9-]{1,47})\]\s+(\S.*)$/;
const PLACEHOLDER_SLOP_RE = /^(?:none|todo|tbd|wip|n\/a|na|tba|pending|\.\.\.|[-?]+)\.?$/i;

function isPlaceholderSlop(value) {
  const trimmed = String(value ?? '').trim();
  return !trimmed || PLACEHOLDER_SLOP_RE.test(trimmed);
}

function isValidVerifyValue(value) {
  const trimmed = String(value ?? '').trim();
  if (isPlaceholderSlop(trimmed)) return false;

  const naMatch = trimmed.match(/^n\/a(?:\s*\((.*)\))?$/i);
  if (naMatch) {
    const reason = (naMatch[1] ?? '').trim();
    if (!reason || isPlaceholderSlop(reason)) return false;
  }
  return true;
}

export function parseCommitMessage(raw) {
  let text = String(raw ?? '').replace(/\r\n/g, '\n');

  const scissorsMatch = text.match(SCISSORS_RE);
  if (scissorsMatch && typeof scissorsMatch.index === 'number') {
    text = text.slice(0, scissorsMatch.index);
  }

  const stripped = text
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '');

  if (!stripped.trim()) {
    return { header: '', body: '', trailers: [] };
  }

  const paragraphs = stripped
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, ''))
    .filter((p) => p.trim().length > 0);

  const header = paragraphs[0].split('\n')[0].trim();
  if (paragraphs.length === 1) {
    const rest = paragraphs[0].split('\n').slice(1).join('\n').trim();
    return { header, body: rest, trailers: [] };
  }

  const lastParaLines = paragraphs[paragraphs.length - 1].split('\n');
  const allTrailerLines = lastParaLines.every((line) => TRAILER_LINE_RE.test(line));

  if (!allTrailerLines) {
    const body = paragraphs
      .map((p, idx) => (idx === 0 ? p.split('\n').slice(1).join('\n') : p))
      .filter((p) => p.trim().length > 0)
      .join('\n\n');
    return { header, body, trailers: [] };
  }

  const trailers = lastParaLines.map((line) => {
    const m = line.match(TRAILER_LINE_RE);
    return { key: m[1], value: m[2].trim(), line };
  });

  const body = paragraphs
    .slice(0, -1)
    .map((p, idx) => (idx === 0 ? p.split('\n').slice(1).join('\n') : p))
    .filter((p) => p.trim().length > 0)
    .join('\n\n');

  return { header, body, trailers };
}

export function validateCommitMessage(raw) {
  const errors = [];
  const { header, body, trailers } = parseCommitMessage(raw);

  if (!header) {
    return { ok: false, errors: ['Commit message header is empty.'] };
  }

  if (EXEMPT_HEADER_RE.test(header)) {
    return { ok: true, errors: [] };
  }

  if (header.length > 72) {
    errors.push(`Header exceeds 72 chars (${header.length}).`);
  }
  if (header.endsWith('.')) {
    errors.push('Header must not end with a trailing period.');
  }

  const hm = header.match(HEADER_STRICT_RE);
  if (!hm) {
    errors.push('Header must match "<type>(<scope>)[!]: <subject>".');
    return { ok: false, errors };
  }

  const [, type, scope, bang, subject] = hm;
  if (!ALLOWED_TYPE_SET.has(type)) {
    errors.push(`Invalid type "${type}". Allowed: ${ALLOWED_TYPES.join(', ')}.`);
  }
  if (!ALLOWED_SCOPE_SET.has(scope)) {
    errors.push(`Invalid scope "${scope}". Allowed: ${ALLOWED_SCOPES.join(', ')}.`);
  }
  if (/^[A-Z]/.test(subject)) {
    errors.push('Subject must start with lowercase (or digit/backtick).');
  }

  if (!body || !/^Why:\s+\S/m.test(body)) {
    errors.push('Body must contain a "Why: <reason>" line.');
  } else {
    const whyMatch = body.match(/^Why:\s+(.*)$/m);
    if (whyMatch && isPlaceholderSlop(whyMatch[1])) {
      errors.push('"Why:" must not be a placeholder.');
    }
  }

  const trailerKeys = new Set();
  let archCount = 0;
  let verifySeen = false;

  for (const t of trailers) {
    const lower = t.key.toLowerCase();
    if (BANNED_TRAILER_SET.has(lower)) {
      errors.push(`Banned noise trailer "${t.key}:". Remove AI attribution trailers.`);
      continue;
    }
    if (!KNOWN_TRAILER_SET.has(t.key)) {
      errors.push(`Unknown trailer "${t.key}:".`);
      continue;
    }
    trailerKeys.add(t.key);

    if (t.key === 'Verify') {
      verifySeen = true;
      if (!isValidVerifyValue(t.value)) {
        errors.push('"Verify:" must state a concrete command/result or n/a (<reason>).');
      }
    } else if (t.key === 'Supersedes') {
      if (!SUPERSEDES_VALUE_RE.test(t.value)) {
        errors.push('"Supersedes:" must match "[<sha> ] [<kebab-key>] <description>".');
      } else {
        archCount += 1;
      }
    } else if (ARCH_TRAILER_SET.has(t.key)) {
      if (!ARCH_VALUE_RE.test(t.value)) {
        errors.push(`"${t.key}:" must match "[kebab-key] <description>".`);
      } else {
        archCount += 1;
      }
    } else if (t.key === 'Scopes') {
      const list = t.value.split(',').map((s) => s.trim()).filter(Boolean);
      const valid = list.every((s) => ALLOWED_SCOPE_SET.has(s) && s !== 'multi');
      if (list.length < 2 || !valid) {
        errors.push('"Scopes:" must list >= 2 canonical non-multi scopes.');
      }
    } else if (t.key === 'Breaking' && isPlaceholderSlop(t.value)) {
      errors.push('"Breaking:" must not be empty or placeholder.');
    }
  }

  if (!verifySeen) {
    errors.push('Missing required "Verify:" trailer.');
  }

  const isTier2 = TIER2_TYPE_SET.has(type) || Boolean(bang) || scope === 'multi';
  if (isTier2 && archCount < 1) {
    errors.push('Tier 2 commit requires >= 1 of {Decision, Rejected, Invariant, Supersedes}.');
  }
  if (scope === 'multi' && !trailerKeys.has('Scopes')) {
    errors.push('Scope "multi" requires a "Scopes:" trailer.');
  }
  if (bang && !trailerKeys.has('Breaking')) {
    errors.push('Breaking header "!" requires a "Breaking:" trailer.');
  }

  return { ok: errors.length === 0, errors };
}

function runCli() {
  const fileArg = process.argv[2];
  if (!fileArg) {
    console.error('Usage: node scripts/validate-commit-msg.mjs <commit-msg-file>');
    process.exit(2);
  }
  const resolved = path.resolve(process.cwd(), fileArg);
  const raw = fs.readFileSync(resolved, 'utf8');
  const result = validateCommitMessage(raw);
  if (!result.ok) {
    console.error('Commit message rejected by .githooks/commit-msg:');
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
