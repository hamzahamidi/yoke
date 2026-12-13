import { realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, relative, sep } from 'node:path';

export class RefusedPath extends Error {}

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

// Checked after symlinks resolve, so a link cannot point a page at ~/.ssh.
export function vetUploadPaths(paths: unknown, roots: string[] = uploadRoots()): string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new RefusedPath('paths must be a non-empty array of absolute file paths');
  }
  return paths.map((path: unknown) => {
    if (typeof path !== 'string' || !isAbsolute(path)) {
      throw new RefusedPath(`${JSON.stringify(path)} is not an absolute path`);
    }
    const real = resolved(path);
    if (real === undefined) { throw new RefusedPath(`${path} does not exist`); }
    if (!statSync(real).isFile()) { throw new RefusedPath(`${path} is not a regular file`); }
    const rest = roots.map((root) => within(root, real)).find((found) => found !== undefined);
    if (rest === undefined) {
      throw new RefusedPath(
        `${path} is outside the folders yoke uploads from (${roots.join(', ')}). `
        + 'Set YOKE_UPLOAD_ROOTS on the MCP server to change them.');
    }
    if (rest.split(sep).some((segment) => segment.startsWith('.'))) {
      throw new RefusedPath(
        `${path} is or sits in a hidden file or folder, which yoke never uploads, because that is `
        + 'where keys and credentials live. Copy the file somewhere visible first.');
    }
    return real;
  });
}
