import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CompassStore } from '../../dist/index/store.js';
import { decodeFileUriToPath, loadProjectRegistry } from '../../dist/extract/project-registry.js';
import { extractTranscriptSignals, readGitHeadBranch } from '../../dist/extract/transcript-extractor.js';
import { bootstrapStoreIfEmpty, resolveDefaultDataDir } from '../../dist/extract/cold-bootstrap.js';

test('decodes Windows and POSIX file URIs accurately', () => {
  assert.equal(decodeFileUriToPath('file:///c%3A/Users/dev/payments-api'), 'c:/Users/dev/payments-api');
  assert.equal(decodeFileUriToPath('file:///D:/Repos/web-app'), 'D:/Repos/web-app');
  assert.equal(decodeFileUriToPath('file:///home/dev/app'), '/home/dev/app');
});

test('loadProjectRegistry reads gitFolder and folderUris arrays', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-proj-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'proj-1.json'),
      JSON.stringify({
        id: 'proj-1',
        name: 'payments-api',
        projectResources: {
          resources: [
            { gitFolder: { folderUri: 'file:///C:/repos/payments-api', defaultBranch: 'main' } },
          ],
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'proj-2.json'),
      JSON.stringify({
        id: 'proj-2',
        name: 'monorepo',
        folderUris: ['file:///C:/repos/app-a', 'file:///C:/repos/app-b'],
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, 'broken.json'), '{bad json', 'utf8');

    const reg = loadProjectRegistry(tmpDir);
    assert.equal(reg.size, 2);
    assert.deepEqual(reg.get('proj-1')?.folderPaths, ['C:/repos/payments-api']);
    assert.equal(reg.get('proj-1')?.defaultBranch, 'main');
    assert.deepEqual(reg.get('proj-2')?.folderPaths, ['C:/repos/app-a', 'C:/repos/app-b']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readGitHeadBranch reads .git/HEAD without spawning git', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-git-'));
  try {
    const gitDir = path.join(tmpDir, '.git');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feat/fts5-search\n', 'utf8');
    assert.equal(readGitHeadBranch(tmpDir), 'feat/fts5-search');

    fs.writeFileSync(path.join(gitDir, 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n', 'utf8');
    assert.equal(readGitHeadBranch(tmpDir), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractTranscriptSignals filters non-ticket tokens and hex colors while keeping valid tickets and issues', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-tr-'));
  try {
    const trPath = path.join(tmpDir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nFix PROJ-204 and PLAT002-123 in src/sync/executor.ts\n</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        content: 'Checked UTF-8, PH-20261217, PH-20261218-slug, #333, color: #444, #333333; updated test/sync/apply-sync.test.mjs for #42.',
      }),
      '{corrupt json line',
    ];
    fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8');

    const sig = extractTranscriptSignals(trPath);
    assert.equal(sig.firstUserPrompt, 'Fix PROJ-204 and PLAT002-123 in src/sync/executor.ts');
    assert.equal(sig.userTurnCount, 1);
    assert.equal(sig.modelTurnCount, 1);
    assert.ok(sig.touchedFiles.includes('src/sync/executor.ts'));
    assert.ok(sig.touchedFiles.includes('test/sync/apply-sync.test.mjs'));
    assert.ok(sig.entities.includes('PROJ-204'));
    assert.ok(sig.entities.includes('PLAT002-123'));
    assert.ok(sig.entities.includes('#42'));
    assert.equal(sig.entities.includes('PH-20261217'), false);
    assert.equal(sig.entities.includes('PH-20261218-slug'), false);
    assert.equal(sig.entities.includes('UTF-8'), false);
    assert.equal(sig.entities.includes('#333'), false);
    assert.equal(sig.entities.includes('#444'), false);
    assert.equal(sig.entities.includes('#333333'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractTranscriptSignals performs head+tail dual read when transcript exceeds maxBytes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-tr-dual-'));
  try {
    const trPath = path.join(tmpDir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nInitial prompt from line 1\n</USER_REQUEST>',
      }),
    ];
    for (let i = 0; i < 20; i += 1) {
      lines.push(JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        content: `Intermediate padding message ${i} with enough text to exceed maxBytes threshold cleanly.`,
      }));
    }
    lines.push(JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: 'Final turn verifying PLAT002-999 in src/final.ts',
    }));
    fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8');

    const sig = extractTranscriptSignals(trPath, 600);
    assert.equal(sig.firstUserPrompt, 'Initial prompt from line 1');
    assert.ok(sig.entities.includes('PLAT002-999'));
    assert.ok(sig.touchedFiles.includes('src/final.ts'));
    assert.ok(sig.userTurnCount >= 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveDefaultDataDir and bootstrapStoreIfEmpty import transcripts once and short-circuit afterwards', () => {
  assert.equal(
    resolveDefaultDataDir(path.join('C:', 'Users', 'alice')),
    path.join('C:', 'Users', 'alice', '.gemini', 'plugin-data', 'session-compass')
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-boot-'));
  try {
    const projectsDir = path.join(tmpDir, 'projects');
    const brainDir = path.join(tmpDir, 'brain');
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(path.join(brainDir, 'conv-1', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(brainDir, 'conv-2', '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(brainDir, 'conv-no-logs'), { recursive: true });

    fs.writeFileSync(
      path.join(projectsDir, 'payments.json'),
      JSON.stringify({
        id: 'proj-pay',
        name: 'payments-api',
        folderUris: ['file:///C:/Repos/payments-api'],
      }),
      'utf8'
    );

    const tr1 = path.join(brainDir, 'conv-1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.writeFileSync(
      tr1,
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nFix C:\\Repos\\payments-api\\src\\pay.ts PROJ-101\n</USER_REQUEST>',
      }) + '\n',
      'utf8'
    );

    const tr2 = path.join(brainDir, 'conv-2', '.system_generated', 'logs', 'transcript.jsonl');
    fs.writeFileSync(
      tr2,
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: 'Investigate generic timeout',
      }) + '\n',
      'utf8'
    );

    const store = new CompassStore(':memory:');
    try {
      const first = bootstrapStoreIfEmpty(store, { projectsDir, brainDir });
      assert.equal(first.bootstrapped, true);
      assert.equal(first.importedCount, 2);
      assert.ok(store.getSyncMeta('bootstrapped_at'));
      assert.equal(store.getSyncMeta('needs_initial_refresh'), '1');

      const s1 = store.getSession('conv-1');
      assert.ok(s1);
      assert.equal(s1.projectId, 'proj-pay');
      assert.equal(s1.projectName, 'payments-api');
      assert.equal(s1.stage, 0);
      assert.equal(s1.syncStatus, 'synced');
      assert.equal(s1.userTurnCount, 1);
      assert.ok(s1.entities.includes('PROJ-101'));

      const s2 = store.getSession('conv-2');
      assert.ok(s2);
      assert.equal(s2.projectId, null);
      assert.equal(s2.firstPrompt, 'Investigate generic timeout');

      const second = bootstrapStoreIfEmpty(store, { projectsDir, brainDir });
      assert.deepEqual(second, { bootstrapped: false, importedCount: 0 });
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
