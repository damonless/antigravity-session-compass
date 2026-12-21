import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TARGET = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'session-compass');
const DIST_RUNTIME_DIRS = ['rules', 'extract', 'index', 'sync', 'ai', 'hooks', 'ui'];
const STATIC_RUNTIME_FILES = [
  'plugin.json', 'hooks.json', 'mcp_config.json', 'assets/logo.svg',
  'config/rename_rules.default.json', 'schemas/stage2-refine.schema.json', 'scripts/apply-sync.mjs',
];
const REQUIRED_RUNTIME_FILES = [
  ...STATIC_RUNTIME_FILES, 'package.json', 'dist/mcp/server.js', 'dist/ui/app.html',
  'dist/hooks/stop-handler.js', 'dist/index/store.js',
  'dist/sync/conversation-client.js', 'dist/sync/sync-executor.js',
];

function parseArgs(argv) {
  const opts = { targetDir: DEFAULT_TARGET, skipBuild: false, validate: false, check: false, uninstall: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' || arg === '--stage') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`Missing directory value for ${arg}`);
      opts.targetDir = next;
      i += 1;
    } else if (arg === '--skip-build') opts.skipBuild = true;
    else if (arg === '--validate') opts.validate = true;
    else if (arg === '--check') opts.check = true;
    else if (arg === '--uninstall') opts.uninstall = true;
    else if (arg === '--json') opts.json = true;
    else throw new Error(`Unknown CLI argument: ${arg}`);
  }
  if (opts.check && opts.uninstall) throw new Error('--check and --uninstall cannot be used together.');
  opts.targetDir = path.resolve(opts.targetDir);
  return opts;
}

function runCommand(command, args, cwd = REPO_ROOT) {
  try {
    return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  } catch (err) {
    const details = [err?.stderr, err?.stdout].map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean).join('\n');
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(details ? `${msg}\n${details}` : msg);
  }
}

function runBuild() {
  const tscBin = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  if (fs.existsSync(tscBin)) {
    runCommand(process.execPath, [tscBin, '-p', 'tsconfig.json']);
  } else {
    runCommand(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:ts']);
  }
  runCommand(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-ui.mjs')]);
}

function copyFileToStaging(relPath, stagingDir) {
  const src = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(src)) throw new Error(`Missing source runtime file: ${relPath}`);
  const dst = path.join(stagingDir, relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function copyDistDir(srcDir, dstDir, allowAppHtml) {
  if (!fs.existsSync(srcDir)) throw new Error(`Missing compiled directory: ${path.relative(REPO_ROOT, srcDir)}`);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyDistDir(src, dst, allowAppHtml);
    else if (entry.isFile() && (entry.name.endsWith('.js') || (allowAppHtml && entry.name === 'app.html'))) {
      fs.copyFileSync(src, dst);
    }
  }
}

function writeMinimalPackageJson(stagingDir) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const minimal = { name: rootPkg.name, version: rootPkg.version, private: true, type: 'module', engines: rootPkg.engines };
  fs.writeFileSync(path.join(stagingDir, 'package.json'), JSON.stringify(minimal, null, 2) + '\n', 'utf8');
}

async function renameWithRetry(src, dst) {
  const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fs.promises.rename(src, dst);
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (!retryCodes.has(String(code)) || attempt === 5) throw err;
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

function syncDirectoryInPlace(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true });
  const srcNames = new Set(srcEntries.map((entry) => entry.name));

  for (const dstEntry of fs.readdirSync(dstDir, { withFileTypes: true })) {
    if (!srcNames.has(dstEntry.name)) {
      fs.rmSync(path.join(dstDir, dstEntry.name), { recursive: true, force: true });
    }
  }

  for (const entry of srcEntries) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      syncDirectoryInPlace(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

async function atomicSwap(stagingDir, targetDir) {
  const backupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-compass-bak-'));
  const backupDir = path.join(backupRoot, 'session-compass');
  const hadTarget = fs.existsSync(targetDir);
  const lockCodes = new Set(['EPERM', 'EBUSY', 'EACCES', 'EXDEV']);
  try {
    if (hadTarget) {
      try {
        await renameWithRetry(targetDir, backupDir);
      } catch (err) {
        const code = err && typeof err === 'object' ? String(err.code ?? '') : '';
        if (lockCodes.has(code)) {
          syncDirectoryInPlace(stagingDir, targetDir);
          return;
        }
        throw err;
      }
    }
    try {
      await renameWithRetry(stagingDir, targetDir);
    } catch (err) {
      const code = err && typeof err === 'object' ? String(err.code ?? '') : '';
      if (code === 'EXDEV') {
        syncDirectoryInPlace(stagingDir, targetDir);
        return;
      }
      if (hadTarget && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
        await renameWithRetry(backupDir, targetDir);
      }
      throw err;
    }
  } finally {
    fs.rmSync(backupRoot, { recursive: true, force: true });
  }
}

function runAgyValidate(targetDir) {
  const agyBin = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const raw = runCommand(agyBin, ['plugin', 'validate', targetDir, '--strict', '--json'], targetDir);
  return JSON.parse(raw);
}

function assertValidTargetContents(targetDir) {
  if (!fs.existsSync(targetDir)) throw new Error(`Target plugin directory does not exist: ${targetDir}`);
  if (fs.existsSync(path.join(targetDir, 'node_modules'))) {
    throw new Error(`Unexpected node_modules directory in standalone target: ${targetDir}`);
  }
  for (const relPath of REQUIRED_RUNTIME_FILES) {
    if (!fs.existsSync(path.join(targetDir, relPath))) {
      throw new Error(`Missing required runtime file in ${targetDir}: ${relPath}`);
    }
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8'));
  if (!manifest || manifest.name !== 'session-compass') {
    throw new Error(`Invalid plugin.json manifest in ${targetDir}`);
  }
  return manifest;
}

function buildSummary(mode, targetDir, manifest, validated) {
  const mcpPath = path.join(targetDir, 'dist', 'mcp', 'server.js');
  const uiPath = path.join(targetDir, 'dist', 'ui', 'app.html');
  return {
    ok: true,
    mode,
    target: targetDir,
    version: typeof manifest?.version === 'string' ? manifest.version : 'unknown',
    mcpBundleBytes: fs.existsSync(mcpPath) ? fs.statSync(mcpPath).size : 0,
    uiHtmlBytes: fs.existsSync(uiPath) ? fs.statSync(uiPath).size : 0,
    validated,
  };
}

function uninstallPlugin(targetDir) {
  if (targetDir === REPO_ROOT || targetDir === path.parse(targetDir).root) {
    throw new Error(`Refusing to uninstall protected directory: ${targetDir}`);
  }
  const manifestPath = path.join(targetDir, 'plugin.json');
  if (!fs.existsSync(manifestPath)) throw new Error(`Refusing uninstall: missing plugin.json in ${targetDir}`);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error(`Refusing uninstall: invalid plugin.json in ${targetDir}`);
  }
  if (!manifest || manifest.name !== 'session-compass') {
    throw new Error(`Refusing uninstall: target is not session-compass (${targetDir})`);
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
  return buildSummary('uninstall', targetDir, manifest, false);
}

async function installPlugin(opts) {
  if (!opts.skipBuild) runBuild();
  fs.mkdirSync(path.dirname(opts.targetDir), { recursive: true });
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-compass-stage-'));
  const stagingDir = path.join(stagingRoot, 'session-compass');

  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    for (const relPath of STATIC_RUNTIME_FILES) copyFileToStaging(relPath, stagingDir);
    writeMinimalPackageJson(stagingDir);
    for (const dir of DIST_RUNTIME_DIRS) {
      copyDistDir(path.join(REPO_ROOT, 'dist', dir), path.join(stagingDir, 'dist', dir), dir === 'ui');
    }
    await esbuild.build({
      entryPoints: [path.join(REPO_ROOT, 'src', 'mcp', 'server.ts')],
      bundle: true,
      minify: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      external: ['node:*'],
      banner: {
        js: "import { createRequire as __compassCreateRequire } from 'node:module'; const require = __compassCreateRequire(import.meta.url);",
      },
      outfile: path.join(stagingDir, 'dist', 'mcp', 'server.js'),
    });
    const manifest = assertValidTargetContents(stagingDir);
    await atomicSwap(stagingDir, opts.targetDir);
    assertValidTargetContents(opts.targetDir);
    if (opts.validate) runAgyValidate(opts.targetDir);
    return buildSummary('install', opts.targetDir, manifest, opts.validate);
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

function formatHumanOutput(summary) {
  const mcpKiB = (summary.mcpBundleBytes / 1024).toFixed(1);
  const uiKiB = (summary.uiHtmlBytes / 1024).toFixed(1);
  const validateText = summary.validated
    ? '已通过 agy plugin validate --strict（0 告警）'
    : '未执行校验（可加 --validate 校验）';
  if (summary.mode === 'uninstall') {
    return [
      `Antigravity Session Compass v${summary.version} 已卸载`,
      `移除目录: ${summary.target}`,
      '数据保留: 会话索引 (index.db) 与私有规则 (rename_rules.json) 仍保留在宿主 ${PLUGIN_DATA} 数据目录（常见为 ~/.gemini/antigravity/plugin_data/session-compass，独立运行回退 ~/.gemini/plugin-data/session-compass），不会被删除。',
      '提示: 机器解析输出请加 --json。',
    ].join('\n') + '\n';
  }
  if (summary.mode === 'check') {
    return [
      `Antigravity Session Compass v${summary.version} 校验正常`,
      `安装目录: ${summary.target}`,
      `产物大小: MCP ${mcpKiB} KiB · UI ${uiKiB} KiB`,
      `校验状态: ${validateText}`,
      '提示: 机器解析输出请加 --json。',
    ].join('\n') + '\n';
  }
  return [
    `Antigravity Session Compass v${summary.version} 安装成功`,
    `安装目录: ${summary.target}`,
    `产物大小: MCP ${mcpKiB} KiB · UI ${uiKiB} KiB`,
    `校验状态: ${validateText}`,
    '数据保留: 会话索引 (index.db) 与私有规则 (rename_rules.json) 独立存放于宿主 ${PLUGIN_DATA}（常见为 ~/.gemini/antigravity/plugin_data/session-compass，独立运行回退 ~/.gemini/plugin-data/session-compass）；重装、升级或卸载均不会删除历史数据。',
    '推荐权限白名单（复制至命令允许列表即可免弹窗静默写回）:',
    '  command(node *apply-sync.mjs*)',
    '后续步骤: 在 Antigravity 客户端刷新 MCP 或打开左侧栏 / 侧栏的 Session Compass 即可使用（机器解析输出请加 --json）。',
  ].join('\n') + '\n';
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let summary;
  if (opts.uninstall) {
    summary = uninstallPlugin(opts.targetDir);
  } else if (opts.check) {
    const manifest = assertValidTargetContents(opts.targetDir);
    if (opts.validate) runAgyValidate(opts.targetDir);
    summary = buildSummary('check', opts.targetDir, manifest, opts.validate);
  } else {
    summary = await installPlugin(opts);
  }
  process.stdout.write(opts.json ? JSON.stringify(summary) + '\n' : formatHumanOutput(summary));
}

main().catch((err) => {
  process.stderr.write(`install-plugin failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
