import { realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, relative, sep } from 'node:path';

export class RefusedPath extends Error {}

const APP_DATA = new Set(['Library', 'AppData']);

const resolved = (path: string): string | undefined => {
  try { return realpathSync.native(path); } catch { return undefined; }
};

export function uploadRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env['YOKE_UPLOAD_ROOTS']?.split(delimiter).filter((entry) => entry.trim() !== '');
  const candidates = configured !== undefined && configured.length > 0
    ? configured
    : [homedir(), tmpdir(), '/tmp'];
  return [...new Set(candidates.map(resolved).filter((root): root is string => root !== undefined))];
}

function within(root: string, path: string): string | undefined {
  const rest = relative(root, path);
  if (rest === '' || rest.startsWith('..') || isAbsolute(rest)) { return undefined; }
  return rest;
}

// The deepest root wins, so Windows temp (inside AppData) is judged as temp, not as home.
function placed(roots: string[], path: string): { root: string; segments: string[] } | undefined {
  const matches = roots
    .map((root) => ({ root, rest: within(root, path) }))
    .filter((match): match is { root: string; rest: string } => match.rest !== undefined)
    .sort((a, b) => b.root.length - a.root.length);
  const best = matches[0];
  return best === undefined ? undefined : { root: best.root, segments: best.rest.split(sep) };
}

function vetOne(path: unknown, roots: string[], home: string | undefined): string {
  if (typeof path !== 'string' || !isAbsolute(path)) {
    throw new RefusedPath(`${JSON.stringify(path)} is not an absolute path`);
  }
  const real = resolved(path);
  if (real === undefined) { throw new RefusedPath(`${path} does not exist`); }
  if (!statSync(real).isFile()) { throw new RefusedPath(`${path} is not a regular file`); }
  const place = placed(roots, real);
  if (place === undefined) {
    throw new RefusedPath(
      `${path} is outside the folders yoke uploads from (${roots.join(', ')}). `
      + 'Set YOKE_UPLOAD_ROOTS on the MCP server to change them.');
  }
  const top = place.segments[0] ?? '';
  if (place.root === home && APP_DATA.has(top)) {
    throw new RefusedPath(
      `${path} is inside ${top}, where applications keep keychains, cookies and saved logins, so `
      + 'yoke never uploads from it. Copy the file somewhere else first.');
  }
  if (place.segments.some((segment) => segment.startsWith('.'))) {
    throw new RefusedPath(
      `${path} is or sits in a hidden file or folder, which yoke never uploads, because that is `
      + 'where keys and credentials live. Copy the file somewhere visible first.');
  }
  return real;
}

// Checked after symlinks resolve, so a link cannot point a page at ~/.ssh.
export function vetUploadPaths(
  paths: unknown,
  given: string[] = uploadRoots(),
  home: string | undefined = resolved(homedir()),
): string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new RefusedPath('paths must be a non-empty array of absolute file paths');
  }
  const roots = given.map((root) => resolved(root) ?? root);
  const realHome = home === undefined ? undefined : resolved(home) ?? home;
  return paths.map((path: unknown) => vetOne(path, roots, realHome));
}
