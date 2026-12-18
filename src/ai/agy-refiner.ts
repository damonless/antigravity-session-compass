import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RULES } from '../rules/rules-loader.js';
import type { RenameRulesConfig } from '../rules/types.js';
import {
  buildStage2Fallback,
  buildStage2Prompt,
  parseAndValidateStage2Output,
  type Stage2RefineInput,
  type Stage2RefineOutput,
  type Stage2RefineResult,
} from './stage2-prompt.js';

export const DEFAULT_STAGE2_MODEL = 'gemini-4-hydrogen-low';
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_BATCH_CONCURRENCY = 2;

export interface AgyRefinerOptions {
  agyBin?: string;
  agyArgsPrefix?: string[];
  model?: string;
  schemaPath?: string;
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  rules?: RenameRulesConfig;
}

const BRACKET_PREFIX_RE = /^(【[^【】]+】)/;

/** Resolve the default JSON Schema file path shipped with the plugin. */
export function resolveDefaultSchemaPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'schemas', 'stage2-refine.schema.json');
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function splitPathEntries(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? '';
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);
}

/** Resolve Windows `.exe`/`.cmd`/`.bat` shims so `spawn(..., { shell: false })` works reliably. */
export function resolveWindowsExecutable(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { command: string; prefixArgs: string[] } {
  if (platform !== 'win32') {
    return { command: bin, prefixArgs: [] };
  }
  const trimmed = bin.trim();
  if (!trimmed) {
    return { command: bin, prefixArgs: [] };
  }
  const lower = trimmed.toLowerCase();
  if (lower.endsWith('.exe')) {
    return { command: trimmed, prefixArgs: [] };
  }

  const comSpec = env.ComSpec || env.COMSPEC || 'cmd.exe';
  const hasSep = trimmed.includes('\\') || trimmed.includes('/');
  const pathDirs = hasSep ? [] : splitPathEntries(env);

  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    if (hasSep) {
      return { command: comSpec, prefixArgs: ['/d', '/s', '/c', trimmed] };
    }
    for (const dir of pathDirs) {
      const candidate = path.join(dir, trimmed);
      if (isExistingFile(candidate)) {
        return { command: comSpec, prefixArgs: ['/d', '/s', '/c', candidate] };
      }
    }
    return { command: comSpec, prefixArgs: ['/d', '/s', '/c', trimmed] };
  }

  if (hasSep) {
    if (isExistingFile(`${trimmed}.exe`)) {
      return { command: `${trimmed}.exe`, prefixArgs: [] };
    }
    for (const ext of ['.cmd', '.bat']) {
      if (isExistingFile(`${trimmed}${ext}`)) {
        return { command: comSpec, prefixArgs: ['/d', '/s', '/c', `${trimmed}${ext}`] };
      }
    }
    return { command: trimmed, prefixArgs: [] };
  }

  for (const dir of pathDirs) {
    const exePath = path.join(dir, `${trimmed}.exe`);
    if (isExistingFile(exePath)) {
      return { command: exePath, prefixArgs: [] };
    }
    for (const ext of ['.cmd', '.bat']) {
      const batchPath = path.join(dir, `${trimmed}${ext}`);
      if (isExistingFile(batchPath)) {
        return { command: comSpec, prefixArgs: ['/d', '/s', '/c', batchPath] };
      }
    }
  }
  return { command: trimmed, prefixArgs: [] };
}

/** Build deterministic CLI arguments for headless `agy -p` structured refinement. */
export function buildAgyRefineArgs(
  prompt: string,
  schemaPath: string,
  options: { model?: string; timeoutMs: number; agyArgsPrefix?: string[] }
): string[] {
  const args: string[] = [...(options.agyArgsPrefix ?? [])];
  args.push('-p', '--output-format', 'json', '--json-schema', schemaPath, '--disable-slash-commands');
  const timeoutSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1000));
  args.push('--print-timeout', `${timeoutSeconds}s`);
  const model = options.model?.trim();
  if (model && model !== 'auto') {
    args.push('--model', model);
  }
  args.push(prompt);
  return args;
}

function buildFallbackResult(
  fallback: Stage2RefineOutput,
  reason: string,
  durationMs: number,
  model?: string
): Stage2RefineResult {
  return {
    title: fallback.title,
    tags: fallback.tags,
    outcomeSummary: fallback.outcomeSummary,
    source: 'fallback',
    fallbackReason: reason,
    durationMs,
    ...(model ? { model } : {}),
  };
}

/** Refine one session using headless `agy -p`, always resolving with fallback on error or timeout. */
export async function refineSessionWithAgy(
  input: Stage2RefineInput,
  options?: AgyRefinerOptions
): Promise<Stage2RefineResult> {
  const startedAt = Date.now();
  const env = options?.env ?? process.env;
  const rules = options?.rules ?? DEFAULT_RULES;
  const fallback = buildStage2Fallback(input, rules);
  const rawModel =
    options?.model !== undefined
      ? options.model
      : (env.COMPASS_STAGE2_MODEL?.trim() || DEFAULT_STAGE2_MODEL);
  const model = rawModel.trim() && rawModel.trim() !== 'auto' ? rawModel.trim() : undefined;
  const timeoutMs = Math.max(50, options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const schemaPath = options?.schemaPath ?? resolveDefaultSchemaPath();
  const agyBin = options?.agyBin ?? (env.COMPASS_AGY_BIN?.trim() || 'agy');

  if (!fs.existsSync(schemaPath)) {
    return buildFallbackResult(fallback, 'schema_missing', Date.now() - startedAt, model);
  }

  const prompt = buildStage2Prompt(input, fallback, rules);
  const fallbackPrefix = fallback.title.match(BRACKET_PREFIX_RE)?.[1];
  const args = buildAgyRefineArgs(prompt, schemaPath, {
    model,
    timeoutMs,
    agyArgsPrefix: options?.agyArgsPrefix,
  });
  const resolved = resolveWindowsExecutable(agyBin, env);

  return new Promise<Stage2RefineResult>((resolve) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    let child;
    try {
      // Spawn without shell to avoid Windows quoting hazards and mark internal calls against recursion.
      child = spawn(resolved.command, [...resolved.prefixArgs, ...args], {
        cwd: options?.cwd,
        env: { ...env, COMPASS_INTERNAL_REFINE: '1' },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      resolve(buildFallbackResult(fallback, `spawn_error:${msg}`, Date.now() - startedAt, model));
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // Ignore kill error if process already exited.
      }
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Ignore stream destroy errors.
      }
      resolve(buildFallbackResult(fallback, 'timeout', Date.now() - startedAt, model));
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(buildFallbackResult(fallback, `spawn_error:${err.message}`, Date.now() - startedAt, model));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const durationMs = Date.now() - startedAt;
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        const reason = `exit_${code ?? 'null'}${stderrText ? `:${stderrText.slice(0, 120)}` : ''}`;
        resolve(buildFallbackResult(fallback, reason, durationMs, model));
        return;
      }

      const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
      const parsed = parseAndValidateStage2Output(rawStdout, fallbackPrefix);
      if (!parsed.ok) {
        resolve(buildFallbackResult(fallback, parsed.error, durationMs, model));
        return;
      }

      resolve({
        title: parsed.data.title,
        tags: parsed.data.tags,
        outcomeSummary: parsed.data.outcomeSummary,
        source: 'ai',
        durationMs,
        ...(model ? { model } : {}),
      });
    });
  });
}

/** Batch-refine multiple sessions with bounded concurrency while preserving input order. */
export async function refineSessionsBatch(
  inputs: Stage2RefineInput[],
  options?: AgyRefinerOptions & { concurrency?: number }
): Promise<Array<{ conversationId: string; result: Stage2RefineResult }>> {
  if (inputs.length === 0) return [];
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? DEFAULT_BATCH_CONCURRENCY, 4));
  const results = new Array<{ conversationId: string; result: Stage2RefineResult }>(inputs.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < inputs.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const item = inputs[idx]!;
      const result = await refineSessionWithAgy(item, options);
      results[idx] = { conversationId: item.conversationId, result };
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, inputs.length) }, () => worker()));
  return results;
}
