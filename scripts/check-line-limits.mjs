import fs from 'node:fs';
import path from 'node:path';

const MAX_LINES = 600;
const TARGET_DIRS = ['src', 'scripts', 'ui'];
const ALLOWED_EXTS = new Set(['.mjs', '.js', '.ts', '.tsx', '.css', '.html']);
const IGNORE_DIRS = new Set(['node_modules', 'dist', 'build', '.git']);

function collectFiles(dirPath, out) {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile() && ALLOWED_EXTS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
}

const files = [];
for (const dir of TARGET_DIRS) {
  collectFiles(path.join(process.cwd(), dir), files);
}

const violations = [];
let maxSeen = 0;

for (const file of files) {
  const content = fs.readFileSync(file, 'utf8');
  const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
  if (lines > maxSeen) maxSeen = lines;
  if (lines > MAX_LINES) {
    violations.push({ file: path.relative(process.cwd(), file), lines });
  }
}

if (violations.length > 0) {
  console.error(`Line-limit violation (> ${MAX_LINES} lines):`);
  for (const v of violations) {
    console.error(`  - ${v.file}: ${v.lines} lines`);
  }
  process.exit(1);
}

console.log(`check-line-limits: ${files.length} file(s) checked, max=${maxSeen} lines (limit=${MAX_LINES}).`);
