import fs from 'node:fs';
import path from 'node:path';
import { resolveDefaultDataDir } from '../dist/extract/cold-bootstrap.js';
import { CompassStore } from '../dist/index/store.js';
import { loadStaticPreferences, resolvePrefixRouting, setWorkspaceTagAlias } from '../dist/rules/preference-learner.js';
import { loadRulesFromFile, writeRulesAtomic } from '../dist/rules/rules-loader.js';
import { normalizeFinalTitle } from '../dist/rules/title-normalizer.js';
import { cleanPromptText, isLowValuePrompt } from '../dist/rules/title-synthesizer.js';
import { ConversationClient } from '../dist/sync/conversation-client.js';
import { pollRemoteConversations } from '../dist/sync/remote-poller.js';
import { buildRollbackJob, executeSyncJob, isNotFoundEphemeralError, refreshConversationsCache } from '../dist/sync/sync-executor.js';

const MAX_DRAIN_PER_RUN = 5;
const BAD_PREFIX_ONLY_RE = /^【(?:PCO|13UH|scratch|Inverter\(archiv[^】]*)】/i;
const BROKEN_LEGACY_PATTERNS = [
  /\/[a-z][a-z0-9_-]{1,}/i, /…/, /请查看@/, /^【[^【】]*·/,
  /^【Inverter\(archiv/i, /^【PCO】/, /^【13UH】/i, /^【scratch】/i,
  /^【[^【】]+】(?:实现|修复|排查|调研|设计)\s+.*[？?]$/,
];

function isBrokenLegacyTitle(title) {
  const value = String(title ?? '').trim();
  if (!value) return false;
  return BROKEN_LEGACY_PATTERNS.some((re) => re.test(value));
}

function parseArgs(argv) {
  const args = { cids: [], tags: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = argv[i + 1];
    const hasVal = i + 1 < argv.length && typeof next === 'string' && !next.startsWith('--');
    if (key === '--job' && hasVal) { args.jobId = next; i += 1; }
    else if (key === '--drain') { args.drain = true; }
    else if (key === '--refresh-only') { args.refreshOnly = true; }
    else if (key === '--refresh-once') { args.refreshOnce = true; }
    else if (key === '--status') { args.status = true; }
    else if (key === '--repair-legacy') { args.repairLegacy = true; }
    else if (key === '--dry-run') { args.dryRun = true; }
    else if (key === '--force') { args.force = true; }
    else if (key === '--quiet') { args.quiet = true; }
    else if (key === '--rollback' && hasVal) { args.rollbackId = next; i += 1; }
    else if (key === '--set-alias' && hasVal) { args.setAlias = next; i += 1; }
    else if (key === '--limit' && hasVal) { args.limit = Number(next); i += 1; }
    else if (key === '--cid' && hasVal) { args.cids.push(next); i += 1; }
    else if (key === '--rev' && hasVal) { args.rev = Number(next); i += 1; }
    else if (key === '--stage' && hasVal) { args.stage = Number(next); i += 1; }
    else if (key === '--outcome' && hasVal) { args.outcome = next; i += 1; }
    else if (key === '--tags' && hasVal) {
      args.tags = next.split(',').map((s) => s.trim()).filter(Boolean);
      i += 1;
    }
    else if (key === '--meta-b64' && hasVal) { args.metaB64 = next; i += 1; }
    else if (key === '--meta-file' && hasVal) { args.metaFile = next; i += 1; }
    else if (key === '--data-dir' && hasVal) { args.dataDir = next; i += 1; }
    else if (key === '--title') {
      // Greedily rejoin tokens split by PowerShell 5.1 quoting until the next "--flag".
      const parts = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        parts.push(argv[i + 1]);
        i += 1;
      }
      if (parts.length > 0) args.title = parts.join(' ');
    }
  }
  return args;
}

function resolveDataDir(dataDirArg) {
  return dataDirArg || process.env.PLUGIN_DATA || resolveDefaultDataDir();
}

function parseMetaJson(rawText, sourceLabel) {
  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`Invalid JSON in ${sourceLabel}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${sourceLabel} must decode to a JSON object.`);
  }
  return parsed;
}

function readMetaOverrides(args) {
  const merged = {};
  if (args.metaFile) Object.assign(merged, parseMetaJson(fs.readFileSync(args.metaFile, 'utf8'), '--meta-file'));
  if (args.metaB64) {
    const decoded = Buffer.from(args.metaB64, 'base64').toString('utf8');
    Object.assign(merged, parseMetaJson(decoded, '--meta-b64'));
  }
  if (typeof args.title === 'string' && args.title.trim()) merged.title = args.title;
  if (args.tags.length > 0) merged.tags = args.tags;
  if (typeof args.outcome === 'string' && args.outcome.trim()) merged.outcome = args.outcome;
  if (Number.isFinite(args.stage)) merged.stage = args.stage;
  if (Number.isFinite(args.rev)) merged.rev = args.rev;
  return merged;
}

function normalizeOverrideTags(rawTags) {
  if (Array.isArray(rawTags)) return rawTags.map((t) => String(t).trim()).filter(Boolean);
  if (typeof rawTags === 'string') return rawTags.split(',').map((t) => t.trim()).filter(Boolean);
  return [];
}

function applyOverridesToItem(item, kind, overrides) {
  if (!item) return;
  if (typeof overrides.title === 'string' && overrides.title.trim()) {
    const isAuto = kind === 'auto-rename' || kind === 'batch-rename' || kind === 'stop-fallback';
    const nextTitle = isAuto ? normalizeFinalTitle(overrides.title, { maxVisualWidth: 40 }) : overrides.title.trim();
    if (nextTitle) item.annotations = { ...item.annotations, title: nextTitle };
  }
  const tags = normalizeOverrideTags(overrides.tags);
  if (tags.length > 0) item.annotations = { ...item.annotations, tags };
  const rawOutcome = typeof overrides.outcome === 'string'
    ? overrides.outcome
    : typeof overrides.outcomeSummary === 'string' ? overrides.outcomeSummary : '';
  if (rawOutcome.trim()) item.outcomeSummary = rawOutcome.trim();
  if (overrides.rev !== undefined && Number.isFinite(Number(overrides.rev))) item.rev = Number(overrides.rev);
  else if (overrides.stage !== undefined && Number.isFinite(Number(overrides.stage))) item.stage = Number(overrides.stage);
}

async function drainPendingJobs(client, store, prefs, options = {}) {
  const excludeCid = options.excludeCid ?? null;
  const maxCount = Math.max(1, options.maxCount ?? MAX_DRAIN_PER_RUN);
  const pending = store.listPendingJobs();
  const drainedJobs = [];
  let processed = 0;

  for (const job of pending) {
    if (processed >= maxCount) break;
    const payload = job.payload;
    if (excludeCid && Array.isArray(payload?.items) && payload.items.length === 1 && payload.items[0]?.conversationId === excludeCid) {
      continue;
    }
    processed += 1;
    const res = await executeSyncJob(payload, { client, store, prefs });
    store.markJobStatus(job.jobId, res.failed === 0 ? 'done' : 'failed', res);
    drainedJobs.push({ jobId: job.jobId, ...res });
  }
  return drainedJobs;
}

async function runBestEffortRefresh(client, store, prefs) {
  try {
    return await refreshConversationsCache(client, store);
  } catch {
    return null;
  }
}

function buildStatusReport(store, prefs, dataDir, limit = 10) {
  const sessions = store.listSessions({ includeArchived: true, limit: 500 });
  const exemplars = store.listExemplars(500);
  const tagFreq = new Map();
  const workspaceMap = new Map();
  for (const ex of exemplars) {
    tagFreq.set(ex.tag, (tagFreq.get(ex.tag) ?? 0) + 1);
    if (ex.projectName) {
      const counts = workspaceMap.get(ex.projectName) ?? {};
      counts[ex.tag] = (counts[ex.tag] ?? 0) + 1;
      workspaceMap.set(ex.projectName, counts);
    }
  }
  const learnedWorkspaces = {};
  const stableTagWeights = store.listStableAutoTagCounts();
  for (const [ws, counts] of workspaceMap.entries()) {
    const routing = resolvePrefixRouting({ projectName: ws }, exemplars, prefs, { stableTagWeights });
    learnedWorkspaces[ws] = { mode: routing.mode, primaryTag: routing.primaryTag, candidates: routing.candidateTags, counts };
  }
  return {
    ok: true,
    mode: 'status',
    dataDir,
    totals: {
      sessions: sessions.length,
      locked: sessions.filter((s) => s.locked).length,
      ephemeral: sessions.filter((s) => s.ephemeral).length,
      pendingJobs: store.listPendingJobs().length,
      exemplars: exemplars.length,
      snapshots: store.listSnapshots(15).length,
    },
    staticWorkspaceTags: prefs.workspaceTags,
    learnedWorkspaces,
    topTags: Array.from(tagFreq.entries()).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([tag, count]) => ({ tag, count })),
    recentSnapshots: store.listSnapshots(Math.max(1, Math.min(limit, 15))),
    recentExemplars: exemplars.slice(0, Math.max(1, Math.min(limit, 20))).map((e) => ({
      id: e.conversationId.slice(0, 8),
      projectName: e.projectName,
      title: `【${e.tag}】${e.body}`,
      source: e.source,
    })),
  };
}

function fixLegacyIncludeGitBranch(dataDir) {
  const rulesPath = path.join(dataDir, 'rename_rules.json');
  if (!fs.existsSync(rulesPath)) return false;
  const { rules, warning } = loadRulesFromFile(rulesPath);
  if (warning || !rules.includeGitBranch) return false;
  writeRulesAtomic(rulesPath, { ...rules, includeGitBranch: false });
  return true;
}

function isUsableSummaryForRepair(summary, brokenTitle) {
  const trimmed = String(summary ?? '').trim();
  if (trimmed.length < 2 || trimmed === brokenTitle) return false;
  if (trimmed.startsWith('/') || trimmed.includes('…') || trimmed.includes('请查看@')) return false;
  return !isLowValuePrompt(trimmed, 2);
}

async function runRepairLegacy(client, store, prefs, dataDir, opts) {
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
  const candidates = store
    .listSessions({ includeArchived: true, limit: 500 })
    .filter((s) => !s.locked && !s.ephemeral && Boolean(s.lastAutoTitle))
    .slice(0, limit);

  const exemplars = store.listExemplars();
  const planned = [];
  const skipped = [];

  for (const s of candidates) {
    let remote;
    try {
      remote = await client.getConversation(s.conversationId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isNotFoundEphemeralError(msg)) {
        if (!opts.dryRun) {
          store.upsertSession({ conversationId: s.conversationId, ephemeral: true, locked: s.locked, syncStatus: 'synced', syncError: null }, { touchUpdatedAt: false });
        }
        skipped.push({ conversationId: s.conversationId, reason: 'ephemeral_404' });
        continue;
      }
      skipped.push({ conversationId: s.conversationId, reason: `error:${msg.slice(0, 80)}` });
      continue;
    }

    const remoteAnnTitle = (remote.annotations?.title ?? '').trim() || null;
    const remoteSummary = (remote.state?.summary ?? '').trim() || null;
    if (!remoteAnnTitle || remoteAnnTitle !== s.lastAutoTitle) {
      if (!opts.dryRun && remoteAnnTitle && remoteAnnTitle !== s.lastAutoTitle) {
        store.markLocked(s.conversationId, remoteAnnTitle);
        store.upsertExemplar({
          conversationId: s.conversationId,
          projectName: s.projectName,
          gitBranch: s.gitBranch,
          title: remoteAnnTitle,
          oldAutoTitle: s.lastAutoTitle,
          firstPrompt: s.firstPrompt,
          entities: s.entities,
          source: 'human_edit',
        });
      }
      skipped.push({ conversationId: s.conversationId, reason: 'human_edited_or_empty' });
      continue;
    }

    const needsRepair = s.stage === 1 || isBrokenLegacyTitle(remoteAnnTitle);
    if (!needsRepair) {
      skipped.push({ conversationId: s.conversationId, reason: 'already_clean' });
      continue;
    }

    const routing = resolvePrefixRouting(
      {
        projectName: s.projectName,
        gitBranch: s.gitBranch,
        promptText: `${s.firstPrompt ?? ''} ${remoteSummary ?? ''}`,
        touchedFiles: s.touchedFiles,
        entities: s.entities,
      },
      exemplars,
      prefs,
      { stableTagWeights: store.listStableAutoTagCounts() }
    );
    const bracketMatch = remoteAnnTitle.match(/^【([^【】]+)】([\s\S]*)$/);
    const existingBody = (bracketMatch?.[2] ?? '').trim();
    const keepExistingBody =
      BAD_PREFIX_ONLY_RE.test(remoteAnnTitle) &&
      existingBody.length >= 2 && !existingBody.includes('…') && !existingBody.includes('/');
    const chosenBody = keepExistingBody
      ? existingBody
      : isUsableSummaryForRepair(remoteSummary, remoteAnnTitle)
        ? cleanPromptText(remoteSummary) || remoteSummary
        : cleanPromptText(s.firstPrompt) || remoteSummary || '';
    if (!chosenBody) {
      skipped.push({ conversationId: s.conversationId, reason: 'no_topic_source' });
      continue;
    }
    const newTitle = normalizeFinalTitle(`【${routing.primaryTag}】${chosenBody}`, {
      requiredPrefix: routing.primaryTag,
      forcePrefix: true,
      maxVisualWidth: 40,
    });
    if (!newTitle || newTitle === remoteAnnTitle) {
      skipped.push({ conversationId: s.conversationId, reason: 'unchanged' });
      continue;
    }
    planned.push({
      conversationId: s.conversationId,
      projectName: s.projectName,
      oldTitle: remoteAnnTitle,
      newTitle,
      remoteSummary,
    });
  }

  if (opts.dryRun) {
    return { ok: true, mode: 'repair-legacy', dryRun: true, count: planned.length, planned, skipped };
  }

  const rulesUpdated = fixLegacyIncludeGitBranch(dataDir);
  if (planned.length === 0) {
    return { ok: true, mode: 'repair-legacy', dryRun: false, rulesUpdated, updated: 0, skippedCount: skipped.length, snapshotId: null, planned, skipped };
  }

  const res = await executeSyncJob(
    {
      kind: 'batch-rename', sourceKindOverride: 'legacy-repair', preserveExistingTag: true,
      items: planned.map((p) => ({ conversationId: p.conversationId, annotations: { title: p.newTitle }, rev: 1, force: true })),
    },
    { client, store, prefs }
  );
  return { ok: res.failed === 0, mode: 'repair-legacy', dryRun: false, rulesUpdated, ...res, skippedCount: skipped.length };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataDir = resolveDataDir(args.dataDir);
  const prefsPath = path.join(dataDir, 'preferences.json');
  const prefs = loadStaticPreferences(prefsPath);
  const store = new CompassStore(path.join(dataDir, 'index.db'));

  try {
    if (args.status) {
      console.log(JSON.stringify(buildStatusReport(store, prefs, dataDir, args.limit ?? 10)));
      return;
    }

    if (args.setAlias) {
      const eq = args.setAlias.indexOf('=');
      if (eq <= 0 || eq === args.setAlias.length - 1) {
        throw new Error('Use --set-alias "<workspace>=<tag>".');
      }
      const ws = args.setAlias.slice(0, eq).trim();
      const tag = args.setAlias.slice(eq + 1).trim();
      const updatedPrefs = setWorkspaceTagAlias(prefsPath, ws, tag);
      console.log(JSON.stringify({ ok: true, mode: 'set-alias', workspace: ws, tag: updatedPrefs.workspaceTags[ws], preferencesPath: prefsPath }));
      return;
    }

    const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '';
    const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
    const client = new ConversationClient(lsAddress, csrfToken);

    if (args.repairLegacy) {
      const report = await runRepairLegacy(client, store, prefs, dataDir, args);
      console.log(JSON.stringify(report));
      if (!report.ok) process.exitCode = 1;
      return;
    }

    if (args.refreshOnly) {
      const synced = await refreshConversationsCache(client, store);
      console.log(JSON.stringify({ ok: true, mode: 'refresh-only', synced }));
      return;
    }

    if (args.rollbackId) {
      const targetSnapshot = args.rollbackId === 'last'
        ? store.listSnapshots(1)[0]?.snapshotId
        : args.rollbackId;
      if (!targetSnapshot) throw new Error('No snapshot available to roll back.');
      const job = buildRollbackJob(store, targetSnapshot, args.cids);
      const res = await executeSyncJob(job, { client, store, prefs });
      console.log(JSON.stringify({ ok: res.failed === 0, mode: 'rollback', ...res }));
      if (res.failed > 0) process.exitCode = 1;
      return;
    }

    if (args.jobId) {
      const record = store.getJob(args.jobId);
      if (!record) throw new Error(`Pending job "${args.jobId}" not found.`);
      if (record.status === 'done' || record.status === 'cancelled') {
        const drainedJobs = args.drain ? await drainPendingJobs(client, store, prefs) : undefined;
        const refreshSynced = args.refreshOnce ? await runBestEffortRefresh(client, store, prefs) : undefined;
        const drainFailed = (drainedJobs ?? []).reduce((acc, r) => acc + r.failed, 0);
        console.log(JSON.stringify({
          ok: drainFailed === 0, mode: 'job', jobId: args.jobId, idempotent: true, status: record.status,
          updated: 0, skipped: 0, failed: 0, outcomes: [],
          ...(drainedJobs !== undefined ? { drainedJobs } : {}),
          ...(refreshSynced !== undefined ? { refreshSynced } : {}),
        }));
        if (drainFailed > 0) process.exitCode = 1;
        return;
      }

      const payload = record.payload;
      const overrides = readMetaOverrides(args);
      if (payload.items?.[0]) applyOverridesToItem(payload.items[0], payload.kind, overrides);
      const res = await executeSyncJob(payload, { client, store, prefs });
      store.markJobStatus(args.jobId, res.failed === 0 ? 'done' : 'failed', res);
      const drainedJobs = args.drain ? await drainPendingJobs(client, store, prefs) : [];
      const refreshSynced = args.refreshOnce ? await runBestEffortRefresh(client, store, prefs) : null;
      const totalFailed = res.failed + drainedJobs.reduce((acc, r) => acc + r.failed, 0);
      console.log(JSON.stringify({ ok: totalFailed === 0, mode: 'job', jobId: args.jobId, ...res, drainedJobs, refreshSynced }));
      if (totalFailed > 0) process.exitCode = 1;
      return;
    }

    if (args.cids.length === 1) {
      const overrides = readMetaOverrides(args);
      const inlineItem = { conversationId: args.cids[0], annotations: {}, ...(args.force ? { force: true } : {}) };
      applyOverridesToItem(inlineItem, 'auto-rename', overrides);
      if (inlineItem.annotations.title || (inlineItem.annotations.tags?.length ?? 0) > 0 || inlineItem.outcomeSummary) {
        store.supersedePendingJobsForConversation(args.cids[0], ['stop-fallback', 'auto-rename']);
        const res = await executeSyncJob({ kind: 'auto-rename', items: [inlineItem] }, { client, store, prefs });
        const drainedJobs = args.drain
          ? await drainPendingJobs(client, store, prefs, { excludeCid: args.cids[0] })
          : [];
        await pollRemoteConversations(client, store, { currentCid: args.cids[0] ?? null, force: Boolean(args.refreshOnce) });
        const totalFailed = res.failed + drainedJobs.reduce((acc, r) => acc + r.failed, 0);
        if (args.quiet && totalFailed === 0) process.stdout.write('ok\n');
        else console.log(JSON.stringify({ ok: totalFailed === 0, mode: 'inline', ...res, ...(args.drain ? { drainedJobs } : {}) }));
        if (totalFailed > 0) process.exitCode = 1;
        return;
      }
    }

    if (args.drain) {
      const results = await drainPendingJobs(client, store, prefs);
      const refreshSynced = args.refreshOnce ? await runBestEffortRefresh(client, store, prefs) : null;
      const totalFailed = results.reduce((acc, r) => acc + r.failed, 0);
      console.log(JSON.stringify({
        ok: totalFailed === 0, mode: 'drain', jobsProcessed: results.length, results,
        ...(args.refreshOnce ? { refreshSynced } : {}),
      }));
      if (totalFailed > 0) process.exitCode = 1;
      return;
    }

    if (args.refreshOnce) {
      const poll = await pollRemoteConversations(client, store, { currentCid: args.cids[0] ?? null, force: true });
      if (args.quiet && poll.polled) process.stdout.write('ok\n');
      else console.log(JSON.stringify({ ok: poll.polled, mode: 'refresh-once', synced: poll.scanned, ...poll }));
      return;
    }

    throw new Error('Specify --status, --set-alias, --repair-legacy, --rollback <last|id>, --cid <id> --title <title>, --job <id>, --drain, or --refresh-only.');
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
