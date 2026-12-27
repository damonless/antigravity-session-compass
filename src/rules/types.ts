export interface MultiRepoRule {
  id: string;
  displayName: string;
  modelMatchers: string[];
  branchRegexes: string[];
}

export interface RenameRulesConfig {
  version: number;
  defaultFormat: string;
  preserveExistingTag: boolean;
  keepExistingBracketedPrefix?: boolean;
  includeGitBranch: boolean;
  projectAliases: Record<string, string>;
  multiRepoRules: MultiRepoRule[];
}

export interface CompiledMultiRepoRule extends MultiRepoRule {
  compiledBranchRegexes: RegExp[];
}

export interface SynthesizeInput {
  conversationId?: string;
  projectName?: string | null;
  gitBranchHint?: string | null;
  currentTitle?: string | null;
  remoteSummary?: string | null;
  firstPrompt?: string | null;
  userTurnCount?: number;
  touchedFiles?: string[];
  entities?: string[];
}

export interface SynthesizeResult {
  title: string;
  candidates: string[];
  prefix: string;
  branch: string | null;
  action: string;
  topic: string;
  isLowValue: boolean;
  preservedExisting: boolean;
  matchedRuleId: string | null;
}

export type ExemplarSource = 'bootstrap' | 'human_edit';

export interface LearnedExemplar {
  conversationId: string;
  projectName: string | null;
  gitBranch: string | null;
  tag: string;
  body: string;
  oldAutoTitle: string | null;
  cueTokens: string[];
  source: ExemplarSource;
  updatedAt: string;
}

export interface StaticPreferencesConfig {
  workspaceTags: Record<string, string>;
  tagCues: Record<string, string[]>;
  ignoreTags: string[];
}

export interface PrefixRoutingInput {
  projectName?: string | null;
  gitBranch?: string | null;
  promptText?: string | null;
  touchedFiles?: string[];
  entities?: string[];
  lineageTag?: string | null;
}

export interface PrefixRoutingOptions {
  nowMs?: number;
  /**
   * Key format: `${projectNameLower}\0${tag}` (see `makeStableTagWeightKey`).
   * Values are raw stable-session counts, multiplied by 0.25x inside workspace locking.
   */
  stableTagWeights?: ReadonlyMap<string, number>;
}

export interface PrefixRoutingResult {
  mode: 'locked' | 'choose';
  primaryTag: string;
  candidateTags: string[];
  exemplars: LearnedExemplar[];
  source: 'static_pref' | 'workspace_locked' | 'cue_routed' | 'fallback';
}
