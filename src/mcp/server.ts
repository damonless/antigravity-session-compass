import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { resolveDefaultDataDir } from '../extract/cold-bootstrap.js';
import { CompassService, type CompassServiceOptions } from './compass-service.js';
import { registerCompassTools } from './tools-registry.js';

export interface CompassServerCliOptions {
  pluginRoot?: string;
  dataDir?: string;
  projectsDir?: string;
  brainDir?: string;
  legacyRulesPath?: string;
}

function readPluginVersion(pluginRoot: string): string {
  try {
    const raw = fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '1.0.0';
  } catch {
    return '1.0.0';
  }
}

export function parseCompassServerArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env
): CompassServiceOptions {
  const defaultPluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  let pluginRoot = env.PLUGIN_ROOT?.trim() || defaultPluginRoot;
  let dataDir = env.PLUGIN_DATA?.trim() || '';
  let projectsDir = '';
  let brainDir = env.COMPASS_BRAIN_DIR?.trim() || '';
  let legacyRulesPath = '';

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (!next) continue;
    if (flag === '--plugin-root') {
      pluginRoot = next;
      i += 1;
    } else if (flag === '--data-dir') {
      dataDir = next;
      i += 1;
    } else if (flag === '--projects-dir') {
      projectsDir = next;
      i += 1;
    } else if (flag === '--brain-dir') {
      brainDir = next;
      i += 1;
    } else if (flag === '--legacy-rules') {
      legacyRulesPath = next;
      i += 1;
    }
  }

  const resolvedPluginRoot = path.resolve(pluginRoot);
  const resolvedDataDir = path.resolve(dataDir || resolveDefaultDataDir());
  const resolvedProjectsDir = projectsDir
    ? path.resolve(projectsDir)
    : path.join(os.homedir(), '.gemini', 'config', 'projects');
  const resolvedBrainDir = brainDir
    ? path.resolve(brainDir)
    : path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  const resolvedLegacyRules = legacyRulesPath
    ? path.resolve(legacyRulesPath)
    : path.join(os.homedir(), '.gemini', 'companion-vault', 'rename_rules.json');

  return {
    pluginRoot: resolvedPluginRoot,
    dataDir: resolvedDataDir,
    projectsDir: resolvedProjectsDir,
    brainDir: resolvedBrainDir,
    legacyRulesPath: resolvedLegacyRules,
  };
}

export function createCompassMcpServer(options: CompassServerCliOptions = {}): McpServer {
  const defaultOpts = parseCompassServerArgs([], process.env);
  const resolved: CompassServiceOptions = {
    pluginRoot: options.pluginRoot ? path.resolve(options.pluginRoot) : defaultOpts.pluginRoot,
    dataDir: options.dataDir ? path.resolve(options.dataDir) : defaultOpts.dataDir,
    projectsDir: options.projectsDir ? path.resolve(options.projectsDir) : defaultOpts.projectsDir,
    brainDir: options.brainDir ? path.resolve(options.brainDir) : defaultOpts.brainDir,
    legacyRulesPath: options.legacyRulesPath ? path.resolve(options.legacyRulesPath) : defaultOpts.legacyRulesPath,
  };

  const server = new McpServer({
    name: 'antigravity-session-compass',
    version: readPluginVersion(resolved.pluginRoot),
  });
  const service = new CompassService(resolved);
  registerCompassTools(server, service, resolved.pluginRoot);
  return server;
}

export async function runMcpStdioServer(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<McpServer> {
  const options = parseCompassServerArgs(argv, env);
  const server = createCompassMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

function normalizeEntryPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const isMainModule =
  process.argv[1] !== undefined &&
  normalizeEntryPath(process.argv[1]) === normalizeEntryPath(fileURLToPath(import.meta.url));

if (isMainModule) {
  runMcpStdioServer().catch((err) => {
    process.stderr.write(`compass-mcp fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
