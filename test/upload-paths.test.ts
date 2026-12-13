import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

import { RefusedPath, uploadRoots, vetUploadPaths } from '../dist/upload-paths.js';

function sandbox(): { root: string; outside: string } {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'yoke-upload-')));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, '.ssh'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(root, 'docs', 'cv.pdf'), 'pdf');
  writeFileSync(join(root, '.ssh', 'id_ed25519'), 'key');
  writeFileSync(join(root, '.env'), 'SECRET=1');
  writeFileSync(join(outside, 'elsewhere.txt'), 'x');
  return { root, outside };
}

test('a regular file under a root is accepted and resolved', () => {
  const { root } = sandbox();
  assert.deepEqual(vetUploadPaths([join(root, 'docs', 'cv.pdf')], [root]), [join(root, 'docs', 'cv.pdf')]);
});

test('hidden files and anything inside a hidden folder are refused', () => {
  const { root } = sandbox();
  assert.throws(() => vetUploadPaths([join(root, '.env')], [root]), /hidden file or folder/);
  assert.throws(() => vetUploadPaths([join(root, '.ssh', 'id_ed25519')], [root]), /hidden file or folder/);
});

test('a symlink is judged by where it points, not by its own name', () => {
  const { root } = sandbox();
  const link = join(root, 'docs', 'innocent.txt');
  symlinkSync(join(root, '.ssh', 'id_ed25519'), link);
  assert.throws(() => vetUploadPaths([link], [root]), /hidden file or folder/);
});

test('paths outside every root, relative paths, folders and missing files are refused', () => {
  const { root, outside } = sandbox();
  assert.throws(() => vetUploadPaths([join(outside, 'elsewhere.txt')], [root]), /outside the folders/);
  assert.throws(() => vetUploadPaths(['docs/cv.pdf'], [root]), /not an absolute path/);
  assert.throws(() => vetUploadPaths([join(root, 'docs')], [root]), /not a regular file/);
  assert.throws(() => vetUploadPaths([join(root, 'nope.pdf')], [root]), /does not exist/);
  assert.throws(() => vetUploadPaths([], [root]), RefusedPath);
  assert.throws(() => vetUploadPaths('cv.pdf', [root]), RefusedPath);
});

test('YOKE_UPLOAD_ROOTS replaces the default folders and drops ones that do not exist', () => {
  const { root, outside } = sandbox();
  const roots = uploadRoots({ YOKE_UPLOAD_ROOTS: [outside, join(root, 'missing')].join(delimiter) });
  assert.deepEqual(roots, [outside]);
  assert.ok(uploadRoots({}).length > 0);
});

test('application data under home is refused, but a deeper root inside it is still usable', () => {
  const { root } = sandbox();
  mkdirSync(join(root, 'Library', 'Cookies'), { recursive: true });
  writeFileSync(join(root, 'Library', 'Cookies', 'Cookies.binarycookies'), 'x');
  mkdirSync(join(root, 'AppData', 'Local', 'Temp'), { recursive: true });
  writeFileSync(join(root, 'AppData', 'Local', 'Temp', 'shot.png'), 'png');
  assert.throws(
    () => vetUploadPaths([join(root, 'Library', 'Cookies', 'Cookies.binarycookies')], [root], root),
    /keychains, cookies and saved logins/);
  const temp = join(root, 'AppData', 'Local', 'Temp');
  assert.deepEqual(vetUploadPaths([join(temp, 'shot.png')], [root, temp], root), [join(temp, 'shot.png')]);
});
