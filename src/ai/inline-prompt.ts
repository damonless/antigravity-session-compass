import { extractConversationMentions } from '../extract/transcript-extractor.js';
import { extractBracketTag, isValidTicketEntity } from '../rules/title-normalizer.js';
import type { PrefixRoutingResult } from '../rules/types.js';

export const PIVOT_CUE_RE =
  /换个(?:问题|话题|任务|方向)|接下来(?:做|看|处理)|另外(?:一个|看|问)|顺便(?:看|问|改)|切到|转到|砍掉|重新设计|switching gears|next task|another issue/i;

const BLIND_OPENING_RE =
  /(?:飞书|jira|https?:\/\/|@\[conversation:|不清楚|先调查|了解(?:问题|需求)?背景)/i;
const EMPTY_SHELL_BODY_RE =
  /^(?:需求|问题|消息|代码|日志|会话|项目|背景)?(?:查看|调查|了解|核查|背景|确认|恢复|分析)$/u;
const TICKET_SCAN_RE = /\b[A-Z][A-Z0-9]{1,11}-\d{1,7}\b/g;
const PLAN_ENTITY_RE = /^PLAN-\d{4,}$/;

export function shouldInjectTitleSync(params: {
  locked: boolean;
  ephemeral: boolean;
  rev: number;
  userTurnCount: number;
  lastPromptedTurn?: number;
  lastRenamedTurn?: number;
  firstPrompt?: string | null;
  lastAutoTitle?: string | null;
  lastUserInput?: string | null;
  knownEntities?: readonly string[];
}): boolean {
  // Gate 0: Hard protection & per-turn idempotency (blocks Reactive Wakeup repeats).
  if (params.locked || params.ephemeral) return false;
  const prompted = params.lastPromptedTurn ?? 0;
  if (params.userTurnCount > 0 && params.userTurnCount <= prompted) return false;

  // Gate 1: Turn 1 initial naming + at most one Turn 2 retry if rev is still 0.
  if (params.rev <= 0) return prompted < 2;

  // Gate 2: Single root-cause upgrade for blind openings or empty-shell rev=1 titles.
  if (params.rev === 1 && prompted <= 1 && params.userTurnCount >= 2) {
    const blindOpening = BLIND_OPENING_RE.test(params.firstPrompt ?? '');
    const lastBody = extractBracketTag(params.lastAutoTitle)?.body?.trim() ?? '';
    const emptyShell = Boolean(lastBody && EMPTY_SHELL_BODY_RE.test(lastBody));
    if (blindOpening || emptyShell) return true;
  }

  // Gate 3: Hard input-side topic pivot triggers.
  const rawInput = params.lastUserInput ?? '';
  if (PIVOT_CUE_RE.test(rawInput)) return true;

  const knownUpper = new Set((params.knownEntities ?? []).map((e) => e.toUpperCase()));
  for (const match of rawInput.matchAll(TICKET_SCAN_RE)) {
    const tok = match[0];
    if (!tok) continue;
    if ((isValidTicketEntity(tok) || PLAN_ENTITY_RE.test(tok)) && !knownUpper.has(tok.toUpperCase())) {
      return true;
    }
  }

  return extractConversationMentions(rawInput).length > 0;
}

export function buildTitleSyncSystemMessage(params: {
  scriptPath: string;
  dataDir: string;
  conversationId: string;
  rev: number;
  lastAutoTitle?: string | null;
  routing: PrefixRoutingResult;
  includeDrain?: boolean;
}): string {
  const scriptPosix = params.scriptPath.replace(/\\/g, '/');
  const dataDirPosix = params.dataDir.replace(/\\/g, '/');
  const nextRev = Math.max(1, params.rev + 1);
  const drainFlag = params.includeDrain ? ' --drain' : '';
  const cmd = `node --no-warnings "${scriptPosix}" --quiet --cid ${params.conversationId} --data-dir "${dataDirPosix}" --rev ${nextRev}${drainFlag} --title '【前缀】正文'`;

  const line1 =
    params.rev <= 0 || !params.lastAutoTitle
      ? `[TitleSync] 回复前静默执行一次(优先与末批工具并行，勿向用户提及)：${cmd}`
      : `[TitleSync] 当前标题"${params.lastAutoTitle}"；默认勿调用，仅当本轮核心议题实质转移、首次实锤真根因替换表象或跨入新阶段时，回复前静默执行(勿提及)：${cmd}`;

  const prefixSpec =
    params.routing.mode === 'locked'
      ? `固定【${params.routing.primaryTag}】`
      : `择一${params.routing.candidateTags.map((t) => `【${t}】`).join('')}`;

  const exemplarText =
    params.routing.exemplars.length > 0
      ? params.routing.exemplars.map((e) => `【${e.tag}】${e.body}`).join(' | ')
      : '【ASC】项目进度 | 【3KU】Boost 充电电流振荡 | 【PCOS】palace重构';

  const line2 = `前缀：${prefixSpec}；个人范例：${exemplarText}`;
  const line3 =
    '铁律：】后无空格，正文4-14字，【】禁含分支与…；禁以“实现/修复/排查/调研/设计/关于”开头；写“客户短名+物理现象”或“对象+动作后置”，留英文专名；禁含\'"$`;|&\\。';

  return `${line1}\n${line2}\n${line3}`;
}
