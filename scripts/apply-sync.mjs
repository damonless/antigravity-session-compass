import path from 'node:path';
import { CompassStore } from '../dist/index/store.js';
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
    if (key === '--job' && next) { args.jobId = next; i += 1; }
    else if (key === '--drain') { args.drain = true; }
    else if (key === '--refresh-only') { args.refreshOnly = true; }
    else if (key === '--rollback' && next) { args.rollbackId = next; i += 1; }
    else if (key === '--cid' && next) { args.cids.push(next); i += 1; }
    else if (key === '--title' && next) { args.title = next; i += 1; }
    else if (key === '--outcome' && next) { args.outcome = next; i += 1; }
    else if (key === '--stage' && next) { args.stage = Number(next); i += 1; }
    else if (key === '--tags' && next) {
      args.tags = next.split(',').map((s) => s.trim()).filter(Boolean);
      i += 1;
    }
    else if (key === '--data-dir' && next) { args.dataDir = next; i += 1; }
  }
  return args;
}

function resolveDbPath(dataDirArg) {
  const base = dataDirArg || process.env.PLUGIN_DATA || path.join(process.cwd(), '.compass-data');
  return path.join(base, 'index.db');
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
      const payload = record.payload;
      if (args.title && payload.items?.[0]) {
        payload.items[0].annotations = { ...payload.items[0].annotations, title: args.title };
      }
      if (args.tags.length > 0 && payload.items?.[0]) {
        payload.items[0].annotations = { ...payload.items[0].annotations, tags: args.tags };
      }
      if (args.outcome && payload.items?.[0]) {
        payload.items[0].outcomeSummary = args.outcome;
      }
      if (Number.isFinite(args.stage) && payload.items?.[0]) {
        payload.items[0].stage = args.stage;
      }
      const res = await executeSyncJob(payload, { client, store });
      store.markJobStatus(args.jobId, res.failed === 0 ? 'done' : 'failed', res);
      console.log(JSON.stringify({ ok: res.failed === 0, mode: 'job', jobId: args.jobId, ...res }));
      if (res.failed > 0) process.exitCode = 1;
      return;
    }

    if (args.drain) {
      const pending = store.listPendingJobs();
      const results = [];
      for (const job of pending) {
        const res = await executeSyncJob(job.payload, { client, store });
        store.markJobStatus(job.jobId, res.failed === 0 ? 'done' : 'failed', res);
        results.push({ jobId: job.jobId, ...res });
      }
      const totalFailed = results.reduce((acc, r) => acc + r.failed, 0);
      console.log(JSON.stringify({ ok: totalFailed === 0, mode: 'drain', jobsProcessed: results.length, results }));
      if (totalFailed > 0) process.exitCode = 1;
      return;
    }

    if (args.cids.length === 1 && (args.title || args.tags.length > 0 || args.outcome)) {
      const res = await executeSyncJob(
        {
          kind: 'auto-rename',
          items: [{
            conversationId: args.cids[0],
            annotations: {
              ...(args.title ? { title: args.title } : {}),
              ...(args.tags.length > 0 ? { tags: args.tags } : {}),
            },
            ...(args.outcome ? { outcomeSummary: args.outcome } : {}),
            ...(Number.isFinite(args.stage) ? { stage: args.stage } : {}),
          }],
        },
        { client, store }
      );
      console.log(JSON.stringify({ ok: res.failed === 0, mode: 'inline', ...res }));
      if (res.failed > 0) process.exitCode = 1;
      return;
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
