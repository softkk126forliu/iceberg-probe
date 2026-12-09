/** Agents may only write under `annotations/candidates/` (issue #13 §5.2 rule 5). Enforced here, not in prompts. */

import { mkdirSync, writeFileSync } from 'node:fs';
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

export function writeCandidateFile(annotationsDir: string, relPath: string, content: string): string {
  const target = resolveCandidatePath(annotationsDir, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
  return target;
}

export const candidatesDir = (annotationsDir: string): string => join(resolve(annotationsDir), 'candidates');
