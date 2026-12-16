import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCommitMessage } from '../../scripts/validate-commit-msg.mjs';

test('accepts valid Tier 1 commit', () => {
  const msg = [
    'docs(tooling): clarify local hook setup steps',
    '',
    'Why: New contributors missed LF normalization on Windows.',
    '',
    'Verify: node scripts/setup-git-hooks.mjs -> ok',
  ].join('\n');
  const res = validateCommitMessage(msg);
  assert.equal(res.ok, true, res.errors.join('; '));
});

test('accepts valid Tier 2 commit with kebab-key trailers', () => {
  const msg = [
    'feat(rules): implement v2 rule parser with chinese branch guard',
    '',
    'Why: Prevent zero-separator regex captures from polluting session prefixes.',
    '',
    'Decision: [rules-v2-compat] preserve v2 schema parity with legacy vault rules',
    'Invariant: [branch-regex-separator] require explicit separator before branch token',
    'Verify: node --test "test/rules/*.test.mjs" -> 12 passed',
  ].join('\n');
  const res = validateCommitMessage(msg);
  assert.equal(res.ok, true, res.errors.join('; '));
});

test('accepts multi scope with Scopes trailer', () => {
  const msg = [
    'feat(multi): wire stop hook stage-1 naming to apply-sync runner',
    '',
    'Why: Hooks cannot access LS CSRF tokens directly and must delegate writeback.',
    '',
    'Scopes: hooks, sync',
    'Decision: [case-b-writeback] delegate ConversationService updates via apply-sync.mjs',
    'Verify: node --test "test/**/*.test.mjs" -> 18 passed',
  ].join('\n');
  const res = validateCommitMessage(msg);
  assert.equal(res.ok, true, res.errors.join('; '));
});

test('rejects missing Why line', () => {
  const msg = [
    'fix(sync): handle empty title fallback',
    '',
    'Fallback to summary when title is blank.',
    '',
    'Verify: node --test -> ok',
  ].join('\n');
  const res = validateCommitMessage(msg);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('Why:')));
});

test('rejects missing or placeholder Verify trailer', () => {
  const msg = [
    'fix(extract): strip trailing slash command',
    '',
    'Why: Prevent /handoff prefixes from dominating titles.',
    '',
    'Verify: todo',
  ].join('\n');
  const res = validateCommitMessage(msg);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('Verify:')));
});

test('rejects Tier 2 commit missing architectural trailer', () => {
  const msg = [
    'feat(index): create fts5 virtual table',
    '',
    'Why: Support fast cross-field search.',
    '',
    'Verify: node --test -> ok',
  ].join('\n');
  const res = validateCommitMessage(msg);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('Tier 2')));
});

test('rejects invalid scope', () => {
  const msg = [
    'fix(unknown): bad scope',
    '',
    'Why: Test scope guard.',
    '',
    'Verify: node --test -> ok',
  ].join('\n');
  const res = validateCommitMessage(msg);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('Invalid scope')));
});

test('rejects banned AI attribution trailers', () => {
  const msg = [
    'fix(ui): fix dark theme contrast',
    '',
    'Why: Improve readability in aux pane.',
    '',
    'Model: gemini-pro',
    'Verify: manual check -> ok',
  ].join('\n');
  const res = validateCommitMessage(msg);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('Banned noise trailer')));
});

test('rejects header > 72 chars or trailing period', () => {
  const longHeader = 'fix(ui): ' + 'a'.repeat(70) + '.';
  const msg = [
    longHeader,
    '',
    'Why: Check header bounds.',
    '',
    'Verify: node --test -> ok',
  ].join('\n');
  const res = validateCommitMessage(msg);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('72 chars')));
  assert.ok(res.errors.some((e) => e.includes('trailing period')));
});

test('exempts merge commits', () => {
  const res = validateCommitMessage('Merge branch \'main\' into feature/stage2');
  assert.equal(res.ok, true, res.errors.join('; '));
});
