import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const HOOK_PATH = path.join(ROOT, '.githooks', 'commit-msg');

function ensureLfOnly(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.includes(0x0d)) {
    const cleaned = buf.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    fs.writeFileSync(filePath, cleaned, 'utf8');
    return true;
  }
  return false;
}

execFileSync('git', ['config', '--local', 'core.hooksPath', '.githooks'], { stdio: 'inherit' });
execFileSync('git', ['config', '--local', 'commit.template', '.gitmessage'], { stdio: 'inherit' });

const normalized = ensureLfOnly(HOOK_PATH);
const finalBuf = fs.readFileSync(HOOK_PATH);
if (finalBuf.includes(0x0d)) {
  console.error('ERROR: .githooks/commit-msg still contains CR bytes.');
  process.exit(1);
}

console.log(
  `Git hooks configured (core.hooksPath=.githooks, commit.template=.gitmessage, lfNormalized=${normalized}).`
);
