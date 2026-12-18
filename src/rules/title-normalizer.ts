const GRAPHEME_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const WIDE_GRAPHEME_RE =
  /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7AF\uF900-\uFAFF\uFE10-\uFE1F\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6\p{Extended_Pictographic}]/u;

export const TICKET_ENTITY_RE = /^[A-Z][A-Z0-9]{1,11}-\d{1,7}$/;
const HANDOFF_ID_RE = /^PH-\d{8}$/;

const NON_TICKET_PREFIXES = new Set([
  'UTF', 'ASCII', 'ISO', 'SHA', 'MD', 'AES', 'RSA', 'TLS', 'SSL',
  'HTTP', 'HTTPS', 'RFC', 'ECMA', 'ES', 'CSS', 'HTML', 'JSON', 'YAML', 'XML', 'SQL', 'FTS',
  'NODE', 'WIN', 'OS', 'ARM', 'X86', 'CPU', 'GPU', 'RAM', 'USB', 'HDMI',
  'CAN', 'RS', 'I2C', 'SPI', 'UART', 'PWM', 'ADC', 'DAC', 'GPIO', 'DMA', 'CRC',
  'API', 'SDK', 'CLI', 'MCP', 'UI', 'UX',
  'PH', 'SNAP', 'STAGE', 'CONV', 'JOB', 'WAVE', 'STEP', 'TURN', 'GATE',
  'AC', 'P0', 'P1', 'P2', 'M0', 'M1', 'M2', 'M3', 'M4', 'M5', 'DEF', 'PLAN',
]);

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

export function truncateVisualWidth(text: string, maxWidth: number): string {
  const value = String(text ?? '');
  if (maxWidth <= 0) return '';
  if (visualWidth(value) <= maxWidth) return value;

  const limit = Math.max(0, maxWidth - 1);
  let acc = '';
  let used = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(value)) {
    const w = graphemeWidth(segment);
    if (used + w > limit) break;
    acc += segment;
    used += w;
  }
  return `${acc.trimEnd()}…`;
}

function stripBalancedOuterQuotes(text: string): string {
  let out = text;
  while (
    out.length >= 2 &&
    ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith("'") && out.endsWith("'")))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

export function normalizeFinalTitle(
  rawTitle: string,
  options?: { requiredPrefix?: string; maxVisualWidth?: number }
): string {
  let title = stripBalancedOuterQuotes(String(rawTitle ?? '').replace(/\s+/g, ' ').trim());

  const req = options?.requiredPrefix?.replace(/\s+/g, ' ').trim();
  if (req && !title.includes('【')) {
    const innerMatch = req.match(/^【([^【】]+)】$/);
    const cleanPrefix = (innerMatch?.[1] ?? req.replace(/[【】]/g, '')).trim();
    if (cleanPrefix) {
      title = title ? `【${cleanPrefix}】${title}` : `【${cleanPrefix}】`;
    }
  }

  return truncateVisualWidth(title, options?.maxVisualWidth ?? 48);
}

export function isValidTicketEntity(token: string): boolean {
  const trimmed = String(token ?? '').trim();
  if (!TICKET_ENTITY_RE.test(trimmed)) return false;
  if (HANDOFF_ID_RE.test(trimmed)) return false;
  const dashIdx = trimmed.indexOf('-');
  const prefix = dashIdx > 0 ? trimmed.slice(0, dashIdx) : '';
  return !NON_TICKET_PREFIXES.has(prefix);
}
