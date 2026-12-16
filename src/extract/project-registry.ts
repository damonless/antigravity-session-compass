import fs from 'node:fs';
import path from 'node:path';

export interface ProjectInfo {
  id: string;
  name: string;
  folderPaths: string[];
  defaultBranch: string | null;
}

export function decodeFileUriToPath(uri: string): string | null {
  const trimmed = String(uri ?? '').trim();
  if (!trimmed) return null;
  if (!trimmed.toLowerCase().startsWith('file://')) {
    return trimmed;
  }
  try {
    const url = new URL(trimmed);
    let pathname = decodeURIComponent(url.pathname);
    // Windows file:///C:/... arrives as /C:/... in URL.pathname.
    if (/^\/[A-Za-z]:/.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return pathname;
  } catch {
    return null;
  }
}

function collectFolderUris(obj: Record<string, unknown>, out: string[]): { defaultBranch: string | null } {
  let defaultBranch: string | null = null;
  const pr = obj.projectResources as Record<string, unknown> | undefined;
  const resources = Array.isArray(pr?.resources) ? pr.resources : [];

  for (const item of resources) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const gitFolder = rec.gitFolder as Record<string, unknown> | undefined;
    if (gitFolder && typeof gitFolder === 'object') {
      if (typeof gitFolder.folderUri === 'string') out.push(gitFolder.folderUri);
      if (!defaultBranch && typeof gitFolder.defaultBranch === 'string') {
        defaultBranch = gitFolder.defaultBranch;
      }
    }
    if (typeof rec.folderUri === 'string') out.push(rec.folderUri);
    if (Array.isArray(rec.folderUris)) {
      for (const u of rec.folderUris) {
        if (typeof u === 'string') out.push(u);
      }
    }
  }

  if (typeof obj.folderUri === 'string') out.push(obj.folderUri);
  if (Array.isArray(obj.folderUris)) {
    for (const u of obj.folderUris) {
      if (typeof u === 'string') out.push(u);
    }
  }
  return { defaultBranch };
}

export function loadProjectRegistry(projectsDir: string): Map<string, ProjectInfo> {
  const registry = new Map<string, ProjectInfo>();
  if (!fs.existsSync(projectsDir)) return registry;

  for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const fullPath = path.join(projectsDir, entry.name);
    try {
      const raw = fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const id = typeof parsed.id === 'string' && parsed.id.trim()
        ? parsed.id.trim()
        : path.basename(entry.name, '.json');
      const name = typeof parsed.name === 'string' && parsed.name.trim()
        ? parsed.name.trim()
        : id;

      const uris: string[] = [];
      const { defaultBranch } = collectFolderUris(parsed, uris);
      const folderPaths = Array.from(
        new Set(
          uris
            .map((u) => decodeFileUriToPath(u))
            .filter((p): p is string => Boolean(p))
        )
      );

      registry.set(id, { id, name, folderPaths, defaultBranch });
    } catch {
      // Skip malformed project manifests without breaking startup.
    }
  }

  return registry;
}
