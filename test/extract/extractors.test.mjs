import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeFileUriToPath, loadProjectRegistry } from '../../dist/extract/project-registry.js';
import { extractTranscriptSignals, readGitHeadBranch } from '../../dist/extract/transcript-extractor.js';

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

test('extractTranscriptSignals extracts first prompt, turns, files, and tickets', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-tr-'));
  try {
    const trPath = path.join(tmpDir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nFix PROJ-204 in src/sync/executor.ts\n</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        content: 'Updated src/sync/executor.ts and test/sync/apply-sync.test.mjs for #42.',
      }),
      '{corrupt json line',
    ];
    fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8');

    const sig = extractTranscriptSignals(trPath);
    assert.equal(sig.firstUserPrompt, 'Fix PROJ-204 in src/sync/executor.ts');
    assert.equal(sig.userTurnCount, 1);
    assert.equal(sig.modelTurnCount, 1);
    assert.ok(sig.touchedFiles.includes('src/sync/executor.ts'));
    assert.ok(sig.touchedFiles.includes('test/sync/apply-sync.test.mjs'));
    assert.ok(sig.entities.includes('PROJ-204'));
    assert.ok(sig.entities.includes('#42'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
