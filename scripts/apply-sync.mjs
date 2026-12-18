import fs from 'node:fs';
import path from 'node:path';
import { resolveDefaultDataDir } from '../dist/extract/cold-bootstrap.js';
import { CompassStore } from '../dist/index/store.js';
import { normalizeFinalTitle } from '../dist/rules/title-normalizer.js';
import { ConversationClient } from '../dist/sync/conversation-client.js';
import {
  buildRollbackJob,
  executeSyncJob,
  refreshConversationsCache,
} from '../dist/sync/sync-executor.js';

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
    else if (key === '--rollback' && hasVal) { args.rollbackId = next; i += 1; }
    else if (key === '--cid' && hasVal) { args.cids.push(next); i += 1; }
    else if (key === '--title' && hasVal) { args.title = next; i += 1; }
    else if (key === '--outcome' && hasVal) { args.outcome = next; i += 1; }
    else if (key === '--stage' && hasVal) { args.stage = Number(next); i += 1; }
    else if (key === '--tags' && hasVal) {
      args.tags = next.split(',').map((s) => s.trim()).filter(Boolean);
      i += 1;
    }
    else if (key === '--meta-b64' && hasVal) { args.metaB64 = next; i += 1; }
    else if (key === '--meta-file' && hasVal) { args.metaFile = next; i += 1; }
    else if (key === '--data-dir' && hasVal) { args.dataDir = next; i += 1; }
  }
  return args;
}

function resolveDbPath(dataDirArg) {
  const base = dataDirArg || process.env.PLUGIN_DATA || resolveDefaultDataDir();
  return path.join(base, 'index.db');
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
  if (args.metaFile) {
    Object.assign(merged, parseMetaJson(fs.readFileSync(args.metaFile, 'utf8'), '--meta-file'));
  }
  if (args.metaB64) {
    const decoded = Buffer.from(args.metaB64, 'base64').toString('utf8');
    Object.assign(merged, parseMetaJson(decoded, '--meta-b64'));
  }
  if (typeof args.title === 'string' && args.title.trim()) {
    merged.title = args.title;
  }
  if (args.tags.length > 0) {
    merged.tags = args.tags;
  }
  if (typeof args.outcome === 'string' && args.outcome.trim()) {
    merged.outcome = args.outcome;
  }
  if (Number.isFinite(args.stage)) {
    merged.stage = args.stage;
  }
  return merged;
}

function normalizeOverrideTags(rawTags) {
  if (Array.isArray(rawTags)) {
    return rawTags.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof rawTags === 'string') {
    return rawTags.split(',').map((t) => t.trim()).filter(Boolean);
  }
  return [];
}

function applyOverridesToItem(item, kind, overrides) {
  if (!item) return;
  if (typeof overrides.title === 'string' && overrides.title.trim()) {
    const isAutoOrBatch = kind === 'auto-rename' || kind === 'batch-rename';
    const nextTitle = isAutoOrBatch
      ? normalizeFinalTitle(overrides.title, { maxVisualWidth: 48 })
      : overrides.title.trim();
    if (nextTitle) {
      item.annotations = { ...item.annotations, title: nextTitle };
    }
  }
  const tags = normalizeOverrideTags(overrides.tags);
  if (tags.length > 0) {
    item.annotations = { ...item.annotations, tags };
  }
  const rawOutcome = typeof overrides.outcome === 'string'
    ? overrides.outcome
    : typeof overrides.outcomeSummary === 'string'
      ? overrides.outcomeSummary
      : '';
  if (rawOutcome.trim()) {
    item.outcomeSummary = rawOutcome.trim();
  }
  if (overrides.stage !== undefined && Number.isFinite(Number(overrides.stage))) {
    item.stage = Number(overrides.stage);
  }
}

async function drainPendingJobs(client, store) {
  const pending = store.listPendingJobs();
  const drainedJobs = [];
  for (const job of pending) {
    const res = await executeSyncJob(job.payload, { client, store });
    store.markJobStatus(job.jobId, res.failed === 0 ? 'done' : 'failed', res);
    drainedJobs.push({ jobId: job.jobId, ...res });
  }
  return drainedJobs;
}

async function runBestEffortRefresh(client, store) {
  try {
    return await refreshConversationsCache(client, store);
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '';
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';

  const client = new ConversationClient(lsAddress, csrfToken);
  const store = new CompassStore(resolveDbPath(args.dataDir));

  try {
    if (args.refreshOnly) {
      const synced = await refreshConversationsCache(client, store);
      console.log(JSON.stringify({ ok: true, mode: 'refresh-only', synced }));
      return;
    }

    if (args.rollbackId) {
      const job = buildRollbackJob(store, args.rollbackId, args.cids);
      const res = await executeSyncJob(job, { client, store });
      console.log(JSON.stringify({ ok: res.failed === 0, mode: 'rollback', ...res }));
      if (res.failed > 0) process.exitCode = 1;
      return;
    }

    if (args.jobId) {
      const record = store.getJob(args.jobId);
      if (!record) throw new Error(`Pending job "${args.jobId}" not found.`);
      if (record.status === 'done' || record.status === 'cancelled') {
        const drainedJobs = args.drain ? await drainPendingJobs(client, store) : undefined;
        const refreshSynced = args.refreshOnce ? await runBestEffortRefresh(client, store) : undefined;
        const drainFailed = (drainedJobs ?? []).reduce((acc, r) => acc + r.failed, 0);
        console.log(JSON.stringify({
          ok: drainFailed === 0,
          mode: 'job',
          jobId: args.jobId,
          idempotent: true,
          status: record.status,
          updated: 0,
          skipped: 0,
          failed: 0,
          outcomes: [],
          ...(drainedJobs !== undefined ? { drainedJobs } : {}),
          ...(refreshSynced !== undefined ? { refreshSynced } : {}),
        }));
        if (drainFailed > 0) process.exitCode = 1;
        return;
      }

      const payload = record.payload;
      const overrides = readMetaOverrides(args);
      if (payload.items?.[0]) {
        applyOverridesToItem(payload.items[0], payload.kind, overrides);
      }
      const res = await executeSyncJob(payload, { client, store });
      store.markJobStatus(args.jobId, res.failed === 0 ? 'done' : 'failed', res);
      const drainedJobs = args.drain ? await drainPendingJobs(client, store) : [];
      const refreshSynced = args.refreshOnce ? await runBestEffortRefresh(client, store) : null;
      const drainFailed = drainedJobs.reduce((acc, r) => acc + r.failed, 0);
      const totalFailed = res.failed + drainFailed;
      console.log(JSON.stringify({
        ok: totalFailed === 0,
        mode: 'job',
        jobId: args.jobId,
        ...res,
        drainedJobs,
        refreshSynced,
      }));
      if (totalFailed > 0) process.exitCode = 1;
      return;
    }

    if (args.drain) {
      const results = await drainPendingJobs(client, store);
      const refreshSynced = args.refreshOnce ? await runBestEffortRefresh(client, store) : null;
      const totalFailed = results.reduce((acc, r) => acc + r.failed, 0);
      console.log(JSON.stringify({
        ok: totalFailed === 0,
        mode: 'drain',
        jobsProcessed: results.length,
        results,
        ...(args.refreshOnce ? { refreshSynced } : {}),
      }));
      if (totalFailed > 0) process.exitCode = 1;
      return;
    }

    if (args.refreshOnce && args.cids.length === 0) {
      const synced = await runBestEffortRefresh(client, store);
      console.log(JSON.stringify({ ok: synced !== null, mode: 'refresh-once', synced }));
      return;
    }

    if (args.cids.length === 1) {
      const overrides = readMetaOverrides(args);
      const inlineItem = { conversationId: args.cids[0], annotations: {} };
      applyOverridesToItem(inlineItem, 'auto-rename', overrides);
      if (
        inlineItem.annotations.title ||
        (inlineItem.annotations.tags?.length ?? 0) > 0 ||
        inlineItem.outcomeSummary
      ) {
        const res = await executeSyncJob(
          { kind: 'auto-rename', items: [inlineItem] },
          { client, store }
        );
        console.log(JSON.stringify({ ok: res.failed === 0, mode: 'inline', ...res }));
        if (res.failed > 0) process.exitCode = 1;
        return;
      }
    }

    throw new Error('Specify --job <id>, --drain, --refresh-only, --rollback <snapshotId>, or --cid <id> --title <title>.');
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
