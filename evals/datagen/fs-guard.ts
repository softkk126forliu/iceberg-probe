/** Agents may only write under `annotations/candidates/` (issue #13 §5.2 rule 5). Enforced here, not in prompts. */

import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

export class CandidateWriteError extends Error {
  readonly code = 'WRITE_OUTSIDE_CANDIDATES';
}

export function resolveCandidatePath(annotationsDir: string, ...segments: string[]): string {
  const root = resolve(annotationsDir, 'candidates');
  const target = resolve(root, ...segments);
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || resolve(root, rel) !== target || rel.split(sep).includes('..')) {
    throw new CandidateWriteError(`refusing to write outside ${root}: ${target}`);
  }
  return target;
}

/**
 * Verify neither `root` nor any existing path segment from `root` down to `target`
 * is a symbolic link, and that the deepest existing ancestor's realpath stays within `root`.
 */
export function assertNoSymlinkEscape(rootDir: string, targetPath: string): void {
  const root = resolve(rootDir);
  const target = resolve(targetPath);

  if (existsSync(root)) {
    if (lstatSync(root).isSymbolicLink()) {
      throw new CandidateWriteError(`refusing to traverse symlink candidates root: ${root}`);
    }
  }

  const rel = relative(root, target);
  const parts = rel.split(sep).filter((p) => p.length > 0 && p !== '.');
  let cursor = root;
  let deepestExisting = existsSync(root) ? root : null;

  for (const part of parts) {
    cursor = join(cursor, part);
    if (existsSync(cursor)) {
      if (lstatSync(cursor).isSymbolicLink()) {
        throw new CandidateWriteError(`refusing to write through symlink: ${cursor}`);
      }
      deepestExisting = cursor;
    } else {
      break;
    }
  }

  if (existsSync(root) && deepestExisting !== null) {
    const realRoot = realpathSync(root);
    const realCursor = realpathSync(deepestExisting);
    const realRel = relative(realRoot, realCursor);
    if (realRel.startsWith('..') || realRel.split(sep).includes('..')) {
      throw new CandidateWriteError(`resolved path escapes candidates root ${realRoot}: ${realCursor}`);
    }
  }
}

export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // best effort cleanup
    }
    throw err;
  }
}

export function writeCandidateFile(annotationsDir: string, relPath: string, content: string): string {
  const root = resolve(annotationsDir, 'candidates');
  const target = resolveCandidatePath(annotationsDir, relPath);
  assertNoSymlinkEscape(root, target);
  mkdirSync(dirname(target), { recursive: true });
  assertNoSymlinkEscape(root, target);
  writeFileAtomic(target, content);
  return target;
}

export const candidatesDir = (annotationsDir: string): string => join(resolve(annotationsDir), 'candidates');
