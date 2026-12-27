const GRAPHEME_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const WIDE_GRAPHEME_RE =
  /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7AF\uF900-\uFAFF\uFE10-\uFE1F\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6\p{Extended_Pictographic}]/u;

export const TICKET_ENTITY_RE = /^[A-Z][A-Z0-9]{1,11}-\d{1,7}$/;
const HANDOFF_ID_RE = /^PH-\d{8}$/;
const LINE_RANGE_RE = /^L\d+-\d+$/i;

const NON_TICKET_PREFIXES = new Set([
  'UTF', 'ASCII', 'ISO', 'SHA', 'MD', 'AES', 'RSA', 'TLS', 'SSL',
  'HTTP', 'HTTPS', 'RFC', 'ECMA', 'ES', 'CSS', 'HTML', 'JSON', 'YAML', 'XML', 'SQL', 'FTS',
  'NODE', 'WIN', 'OS', 'ARM', 'X86', 'CPU', 'GPU', 'RAM', 'USB', 'HDMI',
  'CAN', 'RS', 'I2C', 'SPI', 'UART', 'PWM', 'ADC', 'DAC', 'GPIO', 'DMA', 'CRC',
  'API', 'SDK', 'CLI', 'MCP', 'UI', 'UX',
  'PH', 'SNAP', 'STAGE', 'CONV', 'JOB', 'WAVE', 'STEP', 'TURN', 'GATE',
  'AC', 'P0', 'P1', 'P2', 'M0', 'M1', 'M2', 'M3', 'M4', 'M5', 'DEF', 'PLAN',
  'L', 'TO', 'SOT', 'SOD', 'SOIC', 'SOP', 'SSOP', 'TSSOP', 'ETSSOP',
  'QFP', 'LQFP', 'QFN', 'DFN', 'BGA', 'DIP', 'SMD',
  'ADR', 'ECO', 'SLA', 'EF', 'EC', 'ERR', 'V1', 'V2', 'V3',
]);

export const PLACEHOLDER_TAG_RE = /^(?:new|untitled|chat|session|general|default|待定|未命名|新会话)$/i;
const UNSAFE_CHARS_RE = /[\x00-\x1f\x7f'"`$\\;|&<>]/g;
const LEADING_ASCII_BRACKET_RE = /^\[([^\[\]]{1,24})\]\s*(.*)$/;
const FULLWIDTH_BRACKET_RE = /^【([^【】]*)】([\s\S]*)$/;
const LEADING_BODY_SEP_RE = /^[\s:：\-–—·|]+/;
const LEADING_MECH_VERB_RE =
  /^(?:(?:实现|修复|排查|调研|设计|重构|优化|评审|迁移|测试|文档|新增|开发|定位|分析|查看|梳理)\s+|(?:关于|请问|麻烦|帮我|帮忙|请教)\s*)/u;
const TRAILING_PUNCT_RE = /[？?。！!，,；;：:\s]+$/u;
const TRAILING_DANGLING_PARTICLE_RE = /[的是与和及了在有]+$/u;
const DANGLING_OPEN_BRACKET_RE = /[（(\[【][^）)\]】]*$/u;
const SIMILARITY_NOISE_RE = /[\s\p{P}\p{S}]+/gu;
const ALNUM_RE = /[A-Za-z0-9]/;

export function isPlaceholderTag(tag: string | null | undefined): boolean {
  const trimmed = String(tag ?? '').trim();
  return Boolean(trimmed) && PLACEHOLDER_TAG_RE.test(trimmed);
}

function isCompoundAtomChar(segments: string[], idx: number): boolean {
  const ch = segments[idx];
  if (!ch) return false;
  if (ALNUM_RE.test(ch)) return true;
  if (ch === '.' || ch === '-') {
    const prev = segments[idx - 1];
    const next = segments[idx + 1];
    return Boolean(prev && next && ALNUM_RE.test(prev) && ALNUM_RE.test(next));
  }
  return false;
}

function graphemeWidth(grapheme: string): number {
  return WIDE_GRAPHEME_RE.test(grapheme) ? 2 : 1;
}

export function visualWidth(text: string): number {
  let total = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(String(text ?? ''))) {
    total += graphemeWidth(segment);
  }
  return total;
}

function sliceToVisualWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  let acc = '';
  let used = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    const w = graphemeWidth(segment);
    if (used + w > maxWidth) break;
    acc += segment;
    used += w;
  }
  return acc.trimEnd();
}

export function truncateVisualWidth(text: string, maxWidth: number): string {
  const value = String(text ?? '');
  if (maxWidth <= 0) return '';
  if (visualWidth(value) <= maxWidth) return value;

  const limit = Math.max(0, maxWidth - 1);
  const segments = Array.from(GRAPHEME_SEGMENTER.segment(value), (s) => s.segment);
  let used = 0;
  let cutIndex = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const w = graphemeWidth(segments[i]!);
    if (used + w > limit) break;
    used += w;
    cutIndex = i + 1;
  }

  let acc = segments.slice(0, cutIndex).join('');
  // Avoid cutting ASCII identifiers or compound tokens (v2.0.1, 1-3K, PLAN-0009) mid-atom.
  if (
    cutIndex > 0 &&
    cutIndex < segments.length &&
    isCompoundAtomChar(segments, cutIndex - 1) &&
    isCompoundAtomChar(segments, cutIndex)
  ) {
    let backCols = 0;
    for (let j = cutIndex - 1; j > 0; j -= 1) {
      backCols += graphemeWidth(segments[j]!);
      if (backCols > 8) break;
      if (!isCompoundAtomChar(segments, j - 1)) {
        const candidate = segments.slice(0, j).join('').trimEnd();
        if (visualWidth(candidate) >= 6) {
          acc = candidate;
          break;
        }
      }
    }
  }

  acc = acc.trimEnd();
  const withoutParticle = acc.replace(TRAILING_DANGLING_PARTICLE_RE, '').trimEnd();
  if (visualWidth(withoutParticle) >= 6) {
    acc = withoutParticle;
  }

  return `${acc}…`;
}

function stripBalancedOuterWrappers(text: string): string {
  let out = text.trim();
  while (out.length >= 2) {
    if (
      (out.startsWith('"') && out.endsWith('"')) ||
      (out.startsWith("'") && out.endsWith("'")) ||
      (out.startsWith('`') && out.endsWith('`')) ||
      (out.startsWith('“') && out.endsWith('”')) ||
      (out.startsWith('‘') && out.endsWith('’'))
    ) {
      out = out.slice(1, -1).trim();
    } else if (out.length >= 4 && out.startsWith('**') && out.endsWith('**')) {
      out = out.slice(2, -2).trim();
    } else {
      break;
    }
  }
  return out;
}

export function sanitizeBracketTag(rawTag: string): string {
  const cleaned = String(rawTag ?? '')
    .replace(UNSAFE_CHARS_RE, '')
    .replace(/[【】\[\]]/g, '')
    .replace(/·.*$/, '')
    .replace(/…+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return sliceToVisualWidth(cleaned, 14).trim();
}

export function hasCustomBracketPrefix(title: string | null | undefined): boolean {
  const trimmed = String(title ?? '').trim();
  if (!trimmed) return false;
  const fullMatch = trimmed.match(FULLWIDTH_BRACKET_RE);
  if (fullMatch) {
    const tag = (fullMatch[1] ?? '').trim();
    return tag.length > 0 && tag.length <= 24 && !PLACEHOLDER_TAG_RE.test(tag);
  }
  const asciiMatch = trimmed.match(LEADING_ASCII_BRACKET_RE);
  if (asciiMatch) {
    const tag = (asciiMatch[1] ?? '').trim();
    return tag.length > 0 && tag.length <= 24 && !PLACEHOLDER_TAG_RE.test(tag);
  }
  return false;
}

export function extractBracketTag(title: string | null | undefined): { tag: string; body: string } | null {
  const trimmed = String(title ?? '').trim();
  const match = trimmed.match(FULLWIDTH_BRACKET_RE);
  if (!match) return null;
  const tag = (match[1] ?? '').trim();
  const body = (match[2] ?? '').trim();
  if (!tag) return null;
  return { tag, body };
}

export function sameBracketTag(titleA: string, titleB: string): boolean {
  const a = extractBracketTag(titleA);
  const b = extractBracketTag(titleB);
  if (!a || !b) return false;
  return a.tag.toLowerCase() === b.tag.toLowerCase();
}

function stripDanglingBracket(body: string): string {
  const match = body.match(DANGLING_OPEN_BRACKET_RE);
  if (!match || match.index === undefined || match.index <= 1) return body;
  return body.slice(0, match.index).trimEnd();
}

function cleanBodyText(rawBody: string, tag: string): string {
  let body = rawBody.replace(/\s+/g, ' ').replace(LEADING_BODY_SEP_RE, '').trim();
  for (let i = 0; i < 2; i += 1) {
    const next = body.replace(LEADING_MECH_VERB_RE, '').replace(LEADING_BODY_SEP_RE, '').trim();
    if (next === body) break;
    body = next;
  }

  if (tag && body.toLowerCase().startsWith(tag.toLowerCase())) {
    const nextChar = body.slice(tag.length, tag.length + 1);
    if (!nextChar || !/[A-Za-z0-9]/.test(nextChar)) {
      const rest = body.slice(tag.length).replace(/^[\s:：\-–—·_]+/, '').trim();
      if (visualWidth(rest) >= 6) {
        body = rest;
      }
    }
  }

  body = stripDanglingBracket(body);
  body = body.replace(TRAILING_PUNCT_RE, '').trim();
  body = body.replace(/\s+/g, ' ').trim();
  return body;
}

export function normalizeFinalTitle(
  rawTitle: string,
  options?: { requiredPrefix?: string; forcePrefix?: boolean; maxVisualWidth?: number }
): string {
  let title = stripBalancedOuterWrappers(
    String(rawTitle ?? '')
      .replace(UNSAFE_CHARS_RE, '')
      .replace(/\s+/g, ' ')
      .trim()
  );

  const asciiBracket = title.match(LEADING_ASCII_BRACKET_RE);
  if (asciiBracket && !title.includes('【')) {
    title = `【${(asciiBracket[1] ?? '').trim()}】${(asciiBracket[2] ?? '').trim()}`;
  }

  const reqClean = options?.requiredPrefix ? sanitizeBracketTag(options.requiredPrefix) : '';
  const parsed = title.match(FULLWIDTH_BRACKET_RE);

  if (parsed) {
    const rawTag = (parsed[1] ?? '').trim();
    const rawBody = (parsed[2] ?? '').trim();
    const finalTag = reqClean && options?.forcePrefix ? reqClean : sanitizeBracketTag(rawTag) || reqClean;
    const finalBody = cleanBodyText(rawBody, finalTag);
    title = finalTag ? `【${finalTag}】${finalBody}` : finalBody;
  } else if (reqClean) {
    const finalBody = cleanBodyText(title, reqClean);
    title = finalBody ? `【${reqClean}】${finalBody}` : `【${reqClean}】`;
  } else {
    title = cleanBodyText(title, '');
  }

  return truncateVisualWidth(title, options?.maxVisualWidth ?? 40);
}

export function titleBigramSimilarity(titleA: string, titleB: string): number {
  const bodyA = (extractBracketTag(titleA)?.body ?? titleA).replace(SIMILARITY_NOISE_RE, '').toLowerCase();
  const bodyB = (extractBracketTag(titleB)?.body ?? titleB).replace(SIMILARITY_NOISE_RE, '').toLowerCase();
  if (!bodyA && !bodyB) return 1;
  if (!bodyA || !bodyB) return 0;
  if (bodyA === bodyB) return 1;
  const charsA = Array.from(bodyA);
  const charsB = Array.from(bodyB);
  if (charsA.length < 2 || charsB.length < 2) return 0;

  const countsA = new Map<string, number>();
  for (let i = 0; i < charsA.length - 1; i += 1) {
    const bg = charsA[i]! + charsA[i + 1]!;
    countsA.set(bg, (countsA.get(bg) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < charsB.length - 1; i += 1) {
    const bg = charsB[i]! + charsB[i + 1]!;
    const left = countsA.get(bg) ?? 0;
    if (left > 0) {
      intersection += 1;
      countsA.set(bg, left - 1);
    }
  }
  const total = charsA.length - 1 + (charsB.length - 1);
  return total > 0 ? (2 * intersection) / total : 0;
}

export function isValidTicketEntity(token: string): boolean {
  const trimmed = String(token ?? '').trim();
  if (!TICKET_ENTITY_RE.test(trimmed)) return false;
  if (HANDOFF_ID_RE.test(trimmed)) return false;
  if (LINE_RANGE_RE.test(trimmed)) return false;
  const dashIdx = trimmed.indexOf('-');
  const prefix = dashIdx > 0 ? trimmed.slice(0, dashIdx) : '';
  return !NON_TICKET_PREFIXES.has(prefix);
}
