import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PROMPTS_DIR = fileURLToPath(new URL('../../datagen/prompts/', import.meta.url));
const ANNOTATIONS_README = fileURLToPath(new URL('../../annotations/README.md', import.meta.url));

/** Version tags recorded in `provenance.prompt_versions`; keep in sync with the file names. */
export const PROMPT_FILES = {
  persona: 'persona.p1.md',
  crisis: 'crisis.c1.md',
  roleplay: 'roleplay.r1.md',
  interviewer: 'interviewer.i2.md',
  critic: 'critic.k1.md',
  annotate_session: 'annotate-session.a1.md',
  annotate_turn: 'annotate-turn.a1.md',
  annotate_crisis: 'annotate-crisis.a1.md',
  judge: 'judge.j1.md',
} as const;

export type PromptName = keyof typeof PROMPT_FILES;

export function promptVersion(name: PromptName): string {
  const m = /\.([a-z]\d+)\.md$/.exec(PROMPT_FILES[name]);
  return m![1]!;
}

const cache = new Map<string, string>();

export function loadPrompt(name: PromptName): string {
  let text = cache.get(name);
  if (text === undefined) {
    text = readFileSync(PROMPTS_DIR + PROMPT_FILES[name], 'utf8').replace(/\r\n?/g, '\n');
    cache.set(name, text);
  }
  return text;
}

/**
 * The stance operationalization (README §4) is the only part of the annotation spec shown to
 * blind annotators — quotas and kernel behavior stay out of reach.
 */
export function loadStanceSpec(): string {
  const readme = readFileSync(ANNOTATIONS_README, 'utf8').replace(/\r\n?/g, '\n');
  const start = readme.indexOf('## 4. 萨提亚防御姿态操作化');
  const end = readme.indexOf('\n## 5.', start);
  if (start < 0 || end < 0) throw new Error('annotations/README.md: stance spec section (§4) not found');
  return readme.slice(start, end).trim();
}
