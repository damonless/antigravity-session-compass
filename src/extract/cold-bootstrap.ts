import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CompassStore } from '../index/store.js';
import { cleanPromptText } from '../rules/title-synthesizer.js';
import { loadProjectRegistry, type ProjectInfo } from './project-registry.js';
import { extractTranscriptSignals } from './transcript-extractor.js';

const BOOTSTRAP_MAX_TRANSCRIPT_BYTES = 256 * 1024;

export function resolveDefaultDataDir(homedir = os.homedir()): string {
  return path.join(homedir, '.gemini', 'plugin-data', 'session-compass');
}

function normalizeForMatch(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function matchProject(
  registry: Map<string, ProjectInfo>,
  firstUserPrompt: string,
  touchedFiles: string[]
): ProjectInfo | null {
  const promptNorm = firstUserPrompt.replace(/\\/g, '/').toLowerCase();
  const filesNorm = touchedFiles.map((f) => f.replace(/\\/g, '/').toLowerCase());
  let bestMatch: ProjectInfo | null = null;
  let bestLen = 0;

  for (const project of registry.values()) {
    for (const folderPath of project.folderPaths) {
      const norm = normalizeForMatch(folderPath);
      if (norm.length < 3 || norm.length <= bestLen) continue;
      const inPrompt = promptNorm.includes(norm);
      const inFiles = filesNorm.some((f) => f === norm || f.startsWith(`${norm}/`) || f.includes(norm));
      if (inPrompt || inFiles) {
        bestMatch = project;
        bestLen = norm.length;
      }
    }
  }
  return bestMatch;
}

interface TranscriptCandidate {
  conversationId: string;
  transcriptPath: string;
  mtimeMs: number;
}

function collectTranscriptCandidates(brainDir: string, maxSessions: number): TranscriptCandidate[] {
  if (!brainDir || !fs.existsSync(brainDir)) return [];
  const candidates: TranscriptCandidate[] = [];

  for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const transcriptPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      if (!fs.existsSync(transcriptPath)) continue;
      const stat = fs.statSync(transcriptPath);
      if (!stat.isFile()) continue;
      candidates.push({
        conversationId: entry.name,
        transcriptPath,
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Ignore unreadable transcript directories during cold-start scan.
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, Math.max(0, maxSessions));
}

export function bootstrapStoreIfEmpty(
  store: CompassStore,
  opts: { projectsDir: string; brainDir: string; maxSessions?: number }
): { bootstrapped: boolean; importedCount: number } {
  if (
    store.getSyncMeta('bootstrapped_at') !== null ||
    store.listSessions({ includeArchived: true, limit: 1 }).length > 0
  ) {
    return { bootstrapped: false, importedCount: 0 };
  }

  const registry = loadProjectRegistry(opts.projectsDir);
  const candidates = collectTranscriptCandidates(opts.brainDir, opts.maxSessions ?? 100);
  let importedCount = 0;

  for (const item of candidates) {
    const signals = extractTranscriptSignals(item.transcriptPath, BOOTSTRAP_MAX_TRANSCRIPT_BYTES);
    const project = matchProject(registry, signals.firstUserPrompt, signals.touchedFiles);
    const cleanedPrompt = cleanPromptText(signals.firstUserPrompt) || null;

    store.upsertSession({
      conversationId: item.conversationId,
      projectId: project?.id ?? null,
      projectName: project?.name ?? null,
      firstPrompt: cleanedPrompt,
      touchedFiles: signals.touchedFiles,
      entities: signals.entities,
      userTurnCount: signals.userTurnCount,
      stage: 0,
      syncStatus: 'synced',
      updatedAt: new Date(item.mtimeMs).toISOString(),
    });
    importedCount += 1;
  }

  store.setSyncMeta('bootstrapped_at', new Date().toISOString());
  store.setSyncMeta('needs_initial_refresh', '1');
  return { bootstrapped: true, importedCount };
}
