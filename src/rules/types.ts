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
