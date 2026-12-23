import type { PrefixRoutingResult } from '../rules/types.js';

export const PIVOT_CUE_RE =
  /换个(?:问题|话题|任务|方向)|接下来(?:做|看|处理)|另外(?:一个|看|问)|顺便(?:看|问|改)|切到|转到|砍掉|重新设计|switching gears|next task|another issue/i;

export function shouldInjectTitleSync(params: {
  locked: boolean;
  ephemeral: boolean;
  rev: number;
  userTurnCount: number;
  lastRenamedTurn: number;
  lastUserInput?: string | null;
}): boolean {
  if (params.locked || params.ephemeral) return false;
  if (params.rev <= 0) return true;
  if (params.rev === 1) return true;
  if (PIVOT_CUE_RE.test(params.lastUserInput ?? '')) return true;
  return params.userTurnCount - params.lastRenamedTurn >= 2;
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
  const cmd = `node "${scriptPosix}" --cid ${params.conversationId} --data-dir "${dataDirPosix}" --rev ${nextRev}${drainFlag} --title '【前缀】正文'`;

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
