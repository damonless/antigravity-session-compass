import fs from 'node:fs';
import path from 'node:path';
import type { CompiledMultiRepoRule, MultiRepoRule, RenameRulesConfig } from './types.js';

export const DEFAULT_RULES: RenameRulesConfig = {
  version: 2,
  defaultFormat: '【{project}】{topic}',
  preserveExistingTag: true,
  keepExistingBracketedPrefix: false,
  includeGitBranch: false,
  projectAliases: {},
  multiRepoRules: [],
};

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function asStringArray(value: unknown, fieldName: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(`Field "${fieldName}" must be an array.`);
  }
  return value.map((item, idx) => {
    if (typeof item !== 'string') {
      throw new Error(`Field "${fieldName}[${idx}]" must be a string.`);
    }
    return item.trim();
  }).filter(Boolean);
}

export function compileMultiRepoRules(rules: MultiRepoRule[]): CompiledMultiRepoRule[] {
  return rules.map((rule) => ({
    ...rule,
    compiledBranchRegexes: rule.branchRegexes.map((pattern) => new RegExp(pattern, 'i')),
  }));
}

export function parseRulesJson(jsonText: string): {
  rules: RenameRulesConfig;
  compiledMultiRepoRules: CompiledMultiRepoRule[];
} {
  const cleaned = stripBom(String(jsonText ?? '').trim());
  if (!cleaned) {
    throw new Error('Rules JSON text is empty.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Invalid rules JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Rules JSON root must be an object.');
  }

  const obj = parsed as Record<string, unknown>;
  const defaultFormat =
    typeof obj.defaultFormat === 'string' && obj.defaultFormat.trim()
      ? obj.defaultFormat.trim()
      : DEFAULT_RULES.defaultFormat;

  const preserveExistingTag =
    typeof obj.preserveExistingTag === 'boolean'
      ? obj.preserveExistingTag
      : DEFAULT_RULES.preserveExistingTag;

  const keepExistingBracketedPrefix =
    typeof obj.keepExistingBracketedPrefix === 'boolean'
      ? obj.keepExistingBracketedPrefix
      : false;

  const includeGitBranch =
    typeof obj.includeGitBranch === 'boolean'
      ? obj.includeGitBranch
      : DEFAULT_RULES.includeGitBranch;

  const projectAliases: Record<string, string> = {};
  if (obj.projectAliases !== undefined) {
    if (!obj.projectAliases || typeof obj.projectAliases !== 'object' || Array.isArray(obj.projectAliases)) {
      throw new Error('Field "projectAliases" must be an object.');
    }
    for (const [k, v] of Object.entries(obj.projectAliases)) {
      if (typeof v === 'string' && k.trim() && v.trim()) {
        projectAliases[k.trim()] = v.trim();
      }
    }
  }

  const multiRepoRules: MultiRepoRule[] = [];
  if (obj.multiRepoRules !== undefined) {
    if (!Array.isArray(obj.multiRepoRules)) {
      throw new Error('Field "multiRepoRules" must be an array.');
    }
    for (let i = 0; i < obj.multiRepoRules.length; i += 1) {
      const rawRule = obj.multiRepoRules[i];
      if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
        throw new Error(`Field "multiRepoRules[${i}]" must be an object.`);
      }
      const r = rawRule as Record<string, unknown>;
      const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `rule-${i + 1}`;
      const displayName = typeof r.displayName === 'string' ? r.displayName.trim() : '';
      if (!displayName) {
        throw new Error(`Field "multiRepoRules[${i}].displayName" is required.`);
      }
      const modelMatchers = asStringArray(r.modelMatchers, `multiRepoRules[${i}].modelMatchers`);
      const branchRegexes = asStringArray(r.branchRegexes, `multiRepoRules[${i}].branchRegexes`);
      // Validate regexes eagerly so broken patterns fail on load/import instead of runtime.
      for (const pattern of branchRegexes) {
        new RegExp(pattern, 'i');
      }
      multiRepoRules.push({ id, displayName, modelMatchers, branchRegexes });
    }
  }

  const rules: RenameRulesConfig = {
    version: 2,
    defaultFormat,
    preserveExistingTag,
    keepExistingBracketedPrefix,
    includeGitBranch,
    projectAliases,
    multiRepoRules,
  };

  return {
    rules,
    compiledMultiRepoRules: compileMultiRepoRules(multiRepoRules),
  };
}

export function loadRulesFromFile(filePath: string): {
  rules: RenameRulesConfig;
  warning: string | null;
} {
  if (!fs.existsSync(filePath)) {
    return { rules: structuredClone(DEFAULT_RULES), warning: null };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const { rules } = parseRulesJson(raw);
    return { rules, warning: null };
  } catch (err) {
    return {
      rules: structuredClone(DEFAULT_RULES),
      warning: `Failed to load ${filePath}; fell back to defaults: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function writeRulesAtomic(filePath: string, rules: RenameRulesConfig): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(rules, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, filePath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure after rename.
      }
    }
  }
}

export function importLegacyRules(legacyPath: string, targetPath: string): RenameRulesConfig {
  const raw = fs.readFileSync(legacyPath, 'utf8');
  const { rules } = parseRulesJson(raw);
  writeRulesAtomic(targetPath, rules);
  return rules;
}
